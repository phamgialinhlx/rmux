//! The attach client's steady state: keyboard → daemon, daemon → screen.
//!
//! One of these runs per open terminal, on the host, for as long as the terminal
//! is open — so what it costs is multiplied by every pane, and it sits on the
//! path every keystroke and every byte of output takes.
//!
//! On Unix it is two plain threads doing blocking I/O, **not async**. tokio has
//! no asynchronous stdin or stdout: both are emulated by handing each operation
//! to a helper thread and waiting for it, so every chunk of output paid for two
//! extra thread switches and a copy. The two directions must stay independent —
//! a `Ctrl-C` has to get through while the screen is backed up with the output
//! being interrupted — and two threads is the smallest thing that gives that.

use crate::detach::Filter;
use crate::ipc;
use crate::protocol::{Frame, encode_data_into};

/// Why the relay stopped.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum End {
    /// The session ended, or the daemon hung up (`0`).
    Exited(i32),
    /// The operator detached; the session is still running.
    Detached,
}

/// Append every complete output frame in `buf[*start..]` to `out`, advancing
/// `start` past what was consumed. `Some(code)` once the session has ended.
fn take_output(buf: &[u8], start: &mut usize, out: &mut Vec<u8>) -> anyhow::Result<Option<i32>> {
    while let Some((frame, used)) = Frame::decode(&buf[*start..])? {
        *start += used;
        match frame {
            Frame::Data(bytes) => out.extend_from_slice(&bytes),
            Frame::Exited { code } => return Ok(Some(code)),
            // The daemon never sends anything else to an *attached* client —
            // the rest are requests, or answers given during a handshake that
            // is already over by the time this runs.
            _ => {}
        }
    }
    Ok(None)
}

#[cfg(unix)]
mod imp {
    use std::io::{ErrorKind, Read as _, Write as _};
    use std::mem::ManuallyDrop;
    use std::os::fd::{AsRawFd as _, FromRawFd as _, RawFd};
    use std::os::unix::net::UnixStream;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};

    use super::{End, Filter, Frame, encode_data_into, ipc, take_output};

    /// How much output is read at once. Large, so a burst costs few syscalls —
    /// see [`read_into`] for why an idle terminal does not pay for it.
    const CHUNK: usize = 64 * 1024;

    /// Where the signal handler writes. A pipe rather than a flag, because the
    /// reader is asleep in `poll` and a flag set just before it slept would not
    /// be noticed until the next keystroke.
    static WAKE: AtomicI32 = AtomicI32::new(-1);

    extern "C" fn on_signal(signal: libc::c_int) {
        let byte = if signal == libc::SIGUSR1 { b'd' } else { b'w' };
        let saved = std::io::Error::last_os_error().raw_os_error().unwrap_or(0);
        // SAFETY: `write` is async-signal-safe and `byte` outlives the call. The
        // socket is non-blocking: when it is full a wake is already pending.
        unsafe { libc::write(WAKE.load(Ordering::Relaxed), std::ptr::from_ref(&byte).cast(), 1) };
        set_errno(saved);
    }

    fn set_errno(value: i32) {
        // SAFETY: both return this thread's own errno slot.
        #[cfg(any(target_os = "macos", target_os = "ios", target_os = "freebsd"))]
        unsafe {
            *libc::__error() = value;
        }
        #[cfg(target_os = "linux")]
        unsafe {
            *libc::__errno_location() = value;
        }
    }

    fn handle(signal: libc::c_int) -> std::io::Result<()> {
        // SAFETY: a zeroed `sigaction` is valid, and `on_signal` only does
        // async-signal-safe work.
        unsafe {
            let mut action: libc::sigaction = std::mem::zeroed();
            action.sa_sigaction = on_signal as *const () as libc::sighandler_t;
            action.sa_flags = libc::SA_RESTART;
            libc::sigemptyset(&mut action.sa_mask);
            if libc::sigaction(signal, &action, std::ptr::null_mut()) != 0 {
                return Err(std::io::Error::last_os_error());
            }
        }
        Ok(())
    }

    /// Wait until one of `fds` has something to say. A negative fd is skipped,
    /// which is how a closed stdin is turned off.
    fn poll<const N: usize>(fds: [(RawFd, libc::c_short); N]) -> std::io::Result<[bool; N]> {
        let mut set = fds.map(|(fd, events)| libc::pollfd { fd, events, revents: 0 });
        loop {
            // SAFETY: `set` is a valid array of `N` pollfds.
            if unsafe { libc::poll(set.as_mut_ptr(), N as libc::nfds_t, -1) } >= 0 {
                return Ok(set.map(|p| p.revents != 0));
            }
            let e = std::io::Error::last_os_error();
            if e.kind() != ErrorKind::Interrupted {
                return Err(e);
            }
        }
    }

    /// A standard stream without std's buffering, and without closing it on drop.
    fn raw(fd: RawFd) -> ManuallyDrop<std::fs::File> {
        // SAFETY: 0 and 1 stay open for the life of the process, and
        // `ManuallyDrop` keeps this from closing them.
        ManuallyDrop::new(unsafe { std::fs::File::from_raw_fd(fd) })
    }

    /// `write_all`, tolerating a terminal some earlier program left non-blocking.
    fn write_all(mut to: &std::fs::File, mut bytes: &[u8]) -> std::io::Result<()> {
        while !bytes.is_empty() {
            match to.write(bytes) {
                Ok(0) => return Err(ErrorKind::WriteZero.into()),
                Ok(n) => bytes = &bytes[n..],
                Err(e) if e.kind() == ErrorKind::Interrupted => {}
                Err(e) if e.kind() == ErrorKind::WouldBlock => {
                    poll([(to.as_raw_fd(), libc::POLLOUT)])?;
                }
                Err(e) => return Err(e),
            }
        }
        Ok(())
    }

    /// Read up to [`CHUNK`] bytes onto the end of `buf`; `0` is end of stream.
    ///
    /// Straight into spare capacity rather than through a zeroed scratch buffer:
    /// zeroing 64 KiB makes every page of it resident, in every terminal, to
    /// receive what is usually a few dozen bytes.
    fn read_into(from: &UnixStream, buf: &mut Vec<u8>) -> std::io::Result<usize> {
        buf.reserve(CHUNK);
        loop {
            // SAFETY: `reserve` guarantees `CHUNK` writable bytes past `len`.
            let n = unsafe {
                libc::read(from.as_raw_fd(), buf.as_mut_ptr().add(buf.len()).cast(), CHUNK)
            };
            if let Ok(n) = usize::try_from(n) {
                // SAFETY: the kernel just initialised exactly these `n` bytes.
                unsafe { buf.set_len(buf.len() + n) };
                return Ok(n);
            }
            let e = std::io::Error::last_os_error();
            if e.kind() != ErrorKind::Interrupted {
                return Err(e);
            }
        }
    }

    /// Relay until the session ends or the operator detaches.
    ///
    /// **Blocks the calling thread**, deliberately: by now there is nothing else
    /// for this process to do.
    #[allow(clippy::unused_async)]
    pub async fn run(stream: ipc::Stream, pending: Vec<u8>, filter: Option<Filter>) -> anyhow::Result<End> {
        let stream = stream.into_std()?;
        stream.set_nonblocking(false)?;

        // Window changes have to be forwarded explicitly.
        //
        // Resizing rmux resizes the local PTY, and `ssh` passes that on to *this*
        // process's terminal — but the shell lives in the daemon, on the far side
        // of a socket that knows nothing about signals. Without this, a
        // full-screen program keeps drawing at the size it started with and the
        // display is wrong until it is restarted.
        let (wake, notify) = UnixStream::pair()?;
        wake.set_nonblocking(true)?;
        notify.set_nonblocking(true)?;
        WAKE.store(notify.as_raw_fd(), Ordering::Relaxed);
        // The handler may run at any time until the process ends.
        std::mem::forget(notify);
        handle(libc::SIGWINCH)?;
        // `rmux detach`, typed inside the session. Only a CLI attach can be
        // detached that way; the app's views are never registered for it.
        if filter.is_some() {
            handle(libc::SIGUSR1)?;
        }

        let detached = Arc::new(AtomicBool::new(false));
        let to_daemon = stream.try_clone()?;
        let flag = Arc::clone(&detached);
        std::thread::Builder::new()
            .name("input".into())
            .spawn(move || input(&to_daemon, &wake, filter, &flag))?;

        output(&stream, pending, &detached)
    }

    /// stdin → daemon, plus window changes and detaching.
    ///
    /// Everything written to the daemon is written here, by one thread: two
    /// would need to share the writer behind a lock, and that lock would sit on
    /// the keystroke path.
    fn input(mut daemon: &UnixStream, mut wake: &UnixStream, mut filter: Option<Filter>, detached: &AtomicBool) {
        let stdin = raw(libc::STDIN_FILENO);
        let mut keyboard = libc::STDIN_FILENO;
        let mut chunk = [0u8; 8192];
        // Reused: keystrokes are small but frequent, and this is the path whose
        // latency the user feels directly.
        let mut frame = Vec::new();

        while let Ok([typed, woken]) = poll([(keyboard, libc::POLLIN), (wake.as_raw_fd(), libc::POLLIN)]) {
            let mut detach = false;

            // Input first: a burst of resize events during a window drag must
            // never hold up typing.
            if typed {
                match (&*stdin).read(&mut chunk) {
                    // Nothing more will be typed, but output keeps draining and
                    // the window can still change.
                    Ok(0) => keyboard = -1,
                    Ok(n) => {
                        let (bytes, leave) = match filter.as_mut() {
                            Some(f) => {
                                let out = f.feed(&chunk[..n]);
                                (std::borrow::Cow::Owned(out.forward), out.detach)
                            }
                            None => (std::borrow::Cow::Borrowed(&chunk[..n]), false),
                        };
                        if !bytes.is_empty() {
                            encode_data_into(&mut frame, &bytes);
                            if daemon.write_all(&frame).is_err() {
                                return;
                            }
                        }
                        detach = leave;
                    }
                    Err(e) if matches!(e.kind(), ErrorKind::Interrupted | ErrorKind::WouldBlock) => {}
                    Err(_) => keyboard = -1,
                }
            }

            if woken {
                let mut signals = [0u8; 64];
                let n = wake.read(&mut signals).unwrap_or(0);
                detach |= signals[..n].contains(&b'd');
                if signals[..n].contains(&b'w')
                    && let Some((cols, rows)) = crate::tty::window_size()
                    && daemon.write_all(&Frame::Resize { cols, rows }.encode()).is_err()
                {
                    return;
                }
            }

            if detach {
                detached.store(true, Ordering::SeqCst);
                // Wakes the other thread, which is blocked reading this socket.
                let _ = daemon.shutdown(std::net::Shutdown::Both);
                return;
            }
        }
    }

    /// daemon → stdout.
    fn output(daemon: &UnixStream, mut buf: Vec<u8>, detached: &AtomicBool) -> anyhow::Result<End> {
        let stdout = raw(libc::STDOUT_FILENO);
        let mut out = Vec::new();

        loop {
            // Everything that has already arrived goes out in one write. Nothing
            // is held back waiting for more, so this costs no latency.
            let mut start = 0;
            let ended = take_output(&buf, &mut start, &mut out)?;
            buf.drain(..start);
            write_all(&stdout, &out)?;
            out.clear();
            if let Some(code) = ended {
                return Ok(End::Exited(code));
            }

            let read = read_into(daemon, &mut buf);
            if detached.load(Ordering::SeqCst) {
                return Ok(End::Detached);
            }
            if read? == 0 {
                return Ok(End::Exited(0));
            }
        }
    }
}

/// Windows: a named pipe cannot be read and written from two blocking threads at
/// once, so this side stays on tokio. No window changes to forward and no
/// `SIGUSR1` — neither signal exists there.
#[cfg(not(unix))]
mod imp {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    use super::{End, Filter, encode_data_into, ipc, take_output};

    pub async fn run(stream: ipc::Stream, mut buf: Vec<u8>, mut filter: Option<Filter>) -> anyhow::Result<End> {
        let (mut reader, mut writer) = tokio::io::split(stream);
        let (detach_tx, mut detach_rx) = tokio::sync::mpsc::channel::<()>(1);
        let mut stdin = tokio::io::stdin();
        let mut stdout = tokio::io::stdout();

        let to_daemon = tokio::spawn(async move {
            let mut chunk = [0u8; 8192];
            let mut frame = Vec::with_capacity(8 * 1024 + 5);
            while let Ok(n) = stdin.read(&mut chunk).await {
                if n == 0 {
                    break;
                }
                let (bytes, detach) = match filter.as_mut() {
                    Some(f) => {
                        let out = f.feed(&chunk[..n]);
                        (std::borrow::Cow::Owned(out.forward), out.detach)
                    }
                    None => (std::borrow::Cow::Borrowed(&chunk[..n]), false),
                };
                if !bytes.is_empty() {
                    encode_data_into(&mut frame, &bytes);
                    if writer.write_all(&frame).await.is_err() {
                        break;
                    }
                }
                if detach {
                    let _ = writer.flush().await;
                    let _ = detach_tx.send(()).await;
                    break;
                }
            }
        });

        let mut out = Vec::new();
        let mut chunk = [0u8; 8192];
        let end = loop {
            let mut start = 0;
            let ended = take_output(&buf, &mut start, &mut out)?;
            buf.drain(..start);
            if !out.is_empty() {
                stdout.write_all(&out).await?;
                stdout.flush().await?;
                out.clear();
            }
            if let Some(code) = ended {
                break End::Exited(code);
            }
            let n = tokio::select! {
                read = reader.read(&mut chunk) => read?,
                // Disabled once the sender is gone (stdin closed): a `None` does
                // not match, so the output keeps draining.
                Some(()) = detach_rx.recv() => break End::Detached,
            };
            if n == 0 {
                break End::Exited(0);
            }
            buf.extend_from_slice(&chunk[..n]);
        };
        to_daemon.abort();
        Ok(end)
    }
}

pub use imp::run;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whole_frames_are_joined_and_a_partial_one_waits() {
        let mut wire = Frame::Data(b"one ".to_vec()).encode();
        wire.extend(Frame::Data(b"two".to_vec()).encode());
        let whole = wire.len();
        wire.extend(&Frame::Data(b"three".to_vec()).encode()[..6]);

        let (mut start, mut out) = (0, Vec::new());
        assert_eq!(take_output(&wire, &mut start, &mut out).unwrap(), None);
        assert_eq!(out, b"one two");
        assert_eq!(start, whole, "a partial frame must be left for the next read");
    }

    #[test]
    fn output_before_an_exit_is_kept() {
        let mut wire = Frame::Data(b"bye".to_vec()).encode();
        wire.extend(Frame::Exited { code: 7 }.encode());
        let (mut start, mut out) = (0, Vec::new());
        assert_eq!(take_output(&wire, &mut start, &mut out).unwrap(), Some(7));
        assert_eq!(out, b"bye");
    }
}
