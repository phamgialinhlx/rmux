//! Terminals.
//!
//! A terminal is a PTY on **this** machine running a [`ResolvedCommand`]. For a
//! local target that command is the user's shell; for an SSH target it is
//! `ssh -tt host -- "$SHELL" -l`. Either way the PTY, the emulator and the
//! rendering are local, and SSH is only the pipe the bytes travel through.
//!
//! That is deliberately not the obvious design. The tempting alternative is to
//! run the PTY on the remote host and tunnel keystrokes and screen updates
//! through an RPC, which is effectively what the previous generation did through
//! the relay server. It buys nothing — a terminal is already a byte stream, and
//! SSH is already a reliable ordered byte-stream transport — while adding a hop
//! to the most latency-sensitive path in the product and requiring the remote
//! side to stay in lockstep with the client. Running `ssh` in a local PTY deletes
//! that whole class of problem: keystroke latency becomes exactly `ssh`'s
//! latency, and local and remote terminals share one code path.
//!
//! Output fans out over a broadcast channel, and a bounded scrollback buffer lets
//! a reattaching view replay what it missed — so switching tabs or reloading the
//! window does not lose the session.

use std::collections::VecDeque;
use std::io::{Read, Write};
use std::sync::Arc;

use bytes::Bytes;
use camino::Utf8Path;
use parking_lot::Mutex;
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize, native_pty_system};
use rmux_transport::ResolvedCommand;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast;

mod modes;

/// How much output to retain for replay on reattach.
///
/// A reattaching view needs enough context to look continuous, not the entire
/// history — xterm.js keeps its own scrollback once attached. 256 KiB is roughly
/// a few thousand lines of ordinary output.
const SCROLLBACK_BYTES: usize = 256 * 1024;

/// Read size. Large enough that a `cat` of a big file does not thrash, small
/// enough that an interactive keystroke echo is never delayed waiting for a full
/// buffer.
const READ_CHUNK: usize = 8 * 1024;

/// How many output chunks may queue for a slow view before it has to catch up
/// from the scrollback instead (see [`View::recv`]). Bounds what one stalled view
/// can make this process hold.
const BROADCAST_CAPACITY: usize = 512;

pub type TerminalId = String;

/// Terminal dimensions in cells.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TermSize {
    pub cols: u16,
    pub rows: u16,
}

impl Default for TermSize {
    fn default() -> Self {
        Self { cols: 80, rows: 24 }
    }
}

impl TermSize {
    fn to_pty(self) -> PtySize {
        PtySize {
            // A zero dimension makes some programs divide by zero when computing
            // layout, so clamp to at least one cell.
            rows: self.rows.max(1),
            cols: self.cols.max(1),
            pixel_width: 0,
            pixel_height: 0,
        }
    }
}

/// Something that happened on a terminal.
#[derive(Clone, Debug)]
pub enum TerminalEvent {
    Output(Bytes),
    /// The child exited. No further output will arrive.
    Exited { code: i32 },
}

/// After a drain, how far to look for a sequence boundary before giving up and
/// keeping the ring as it is.
const RESYNC_LIMIT: usize = 4 * 1024;

/// A bounded ring of recent output, plus the terminal modes in force at its
/// first byte.
///
/// The ring alone is not enough to replay a fullscreen program: it sets its
/// modes (alternate screen, mouse tracking, …) once and then redraws, so after
/// a few minutes those bytes have been drained and a late view replays a
/// stream that never turns them on. See [`modes`]. Every drained byte goes
/// through the tracker, and [`Scrollback::snapshot`] puts the state back in
/// front of the ring.
#[derive(Debug, Default)]
struct Scrollback {
    /// A real ring, so dropping the oldest bytes moves nothing. Once full this
    /// happens on every chunk, and shifting 256 KiB each time was most of what
    /// the daemon spent on a flood.
    buf: VecDeque<u8>,
    /// Mode state as of `buf[0]` — fed exactly the bytes that left the ring.
    base: modes::ModeTracker,
    /// Every byte ever pushed: the stream offset just past the ring's last one.
    end: u64,
    /// The child's exit code, once [`TerminalEvent::Exited`] has been broadcast.
    exited: Option<i32>,
}

impl Scrollback {
    fn push(&mut self, chunk: &[u8]) {
        // Grown by hand to just past the cap: a ring writes over all of its
        // capacity in turn, so doubling to 512 KiB would cost every busy session
        // twice the memory it can use.
        let need = self.buf.len() + chunk.len();
        if need > self.buf.capacity() {
            let room = (need * 2).min(SCROLLBACK_BYTES + READ_CHUNK).max(need);
            self.buf.reserve_exact(room - self.buf.len());
        }
        self.buf.extend(chunk);
        self.end += chunk.len() as u64;

        if self.buf.len() > SCROLLBACK_BYTES {
            // Drop from the front. The cut can land inside an escape sequence,
            // and a replay that began with its tail (`8;5;200m`) would print
            // it as text and could swallow the mode prefix written before it.
            // So keep dropping to the next ESC or line start — bounded, and
            // every byte dropped still passes through the tracker.
            let mut cut = self.buf.len() - SCROLLBACK_BYTES;
            let limit = (cut + RESYNC_LIMIT).min(self.buf.len());
            if let Some(i) = self.buf.range(cut..limit).position(|&b| b == 0x1b || b == b'\n') {
                cut += i + usize::from(self.buf[cut + i] == b'\n');
            } else {
                // No boundary in reach; at least never begin inside a character.
                while cut < limit && self.buf[cut] & 0xc0 == 0x80 {
                    cut += 1;
                }
            }
            let (head, tail) = self.buf.as_slices();
            let split = cut.min(head.len());
            self.base.feed(&head[..split]);
            self.base.feed(&tail[..cut - split]);
            self.buf.drain(..cut);
        }
    }

    /// Append the ring's contents from `from` on.
    fn copy_from(&self, from: usize, out: &mut Vec<u8>) {
        let (head, tail) = self.buf.as_slices();
        out.extend_from_slice(&head[from.min(head.len())..]);
        out.extend_from_slice(&tail[from.saturating_sub(head.len())..]);
    }

    fn snapshot(&self) -> Bytes {
        let mut out = Vec::with_capacity(modes::MAX_PREFIX + self.buf.len());
        self.base.prefix(&mut out);
        self.copy_from(0, &mut out);
        Bytes::from(out)
    }

    /// What a view that has everything up to stream offset `next` must be sent
    /// to be current.
    ///
    /// When the ring still reaches back that far, just the bytes it is missing.
    /// Otherwise the gap cannot be filled, and the view is brought to where a
    /// freshly attached one would be: its terminal is put into a known state,
    /// then given the same replay. It is **not** wiped with a full reset (`ESC
    /// c`) — everything already delivered is right and stays in its history, and
    /// state we do not mirror (a keyboard protocol, a cursor shape) is better
    /// left as the program last set it than lost.
    fn catch_up(&self, next: u64, rows: u16) -> Bytes {
        let start = self.end - self.buf.len() as u64;
        if next >= start {
            let mut out = Vec::with_capacity((self.end - next) as usize);
            self.copy_from((next - start) as usize, &mut out);
            return Bytes::from(out);
        }

        let mut out = Vec::with_capacity(modes::MAX_PREFIX + 512 + self.buf.len());
        // The view may have stopped anywhere, inside a character or a sequence
        // included. CAN and not just the next ESC: xterm.js takes an ESC as the
        // end of a string and *acts* on it, so half an OSC 52 would be put on the
        // clipboard. CAN throws it away.
        out.push(0x18);
        // The right buffer first: margins and the saved cursor belong to one.
        self.base.prefix(&mut out);
        // Whatever decides where and how text lands goes back to its default,
        // which is what a fresh view starts from: synchronized output, an open
        // hyperlink, colours, line-drawing characters, margins, origin and
        // insert mode, autowrap.
        out.extend_from_slice(b"\x1b[?2026l\x1b]8;;\x1b\\\x1b[m\x0f\x1b(B\x1b[r\x1b[?6l\x1b[4l\x1b[?7h");
        if !self.base.alt_screen() {
            // Say that something is missing, then scroll it and the old screen
            // into the view's history, so the replay follows on from both. A
            // fullscreen program has no history to keep or mark.
            let skipped = (start - next).div_ceil(1024);
            let rows = rows.max(1);
            out.extend_from_slice(
                format!("\x1b[{rows};1H\n\x1b[2m[rmux: fell behind, {skipped} KB of output skipped here]\x1b[m")
                    .as_bytes(),
            );
            out.resize(out.len() + usize::from(rows), b'\n');
        }
        out.extend_from_slice(b"\x1b[H\x1b[2J");
        self.copy_from(0, &mut out);
        Bytes::from(out)
    }
}

/// A live view of a terminal, handed out by [`Terminal::attach`].
///
/// It never skips output silently. Every view shares one bounded queue, and a
/// view that falls a whole queue behind is overtaken — it must be, or one
/// stalled reader would block the shell or grow memory without limit. Instead of
/// reporting the hole and carrying on past it, which splices two unrelated
/// halves of a byte stream together mid-sequence, [`View::recv`] catches up from
/// the scrollback.
pub struct View {
    events: broadcast::Receiver<TerminalEvent>,
    scrollback: Arc<Mutex<Scrollback>>,
    size: Arc<Mutex<TermSize>>,
    /// Stream offset of the next byte this view needs.
    next: u64,
    /// An exit that catching up moved past, still to be reported.
    exited: Option<i32>,
}

impl View {
    /// The next thing to show. Cancel safe.
    ///
    /// Never returns [`RecvError::Lagged`](broadcast::error::RecvError::Lagged):
    /// a view that fell behind gets one `Output` that brings it up to date — the
    /// exact missing bytes when the scrollback still has them, otherwise a
    /// resynchronised replay (see `Scrollback::catch_up`) — and then live output
    /// again. Catching up always jumps to the present and costs at most one
    /// scrollback, so however long a flood lasts, a slow view is behind by a
    /// bounded amount and settles once the flood does.
    pub async fn recv(&mut self) -> Result<TerminalEvent, broadcast::error::RecvError> {
        loop {
            if let Some(code) = self.exited.take() {
                return Ok(TerminalEvent::Exited { code });
            }
            match self.events.recv().await {
                Err(broadcast::error::RecvError::Lagged(chunks)) => {
                    let missed = self.catch_up();
                    tracing::debug!(chunks, bytes = missed.len(), "view fell behind; caught up from scrollback");
                    if !missed.is_empty() {
                        return Ok(TerminalEvent::Output(missed));
                    }
                }
                event => {
                    if let Ok(TerminalEvent::Output(chunk)) = &event {
                        self.next += chunk.len() as u64;
                    }
                    return event;
                }
            }
        }
    }

    /// Jump to the present: what to show for it, with the live stream following
    /// on exactly. Atomic for the reason [`Terminal::attach`] is.
    fn catch_up(&mut self) -> Bytes {
        let rows = self.size.lock().rows;
        let scrollback = self.scrollback.lock();
        self.events = self.events.resubscribe();
        // The announcement is behind the new subscription, so nothing else would
        // ever deliver it.
        self.exited = scrollback.exited;
        let missed = scrollback.catch_up(self.next, rows);
        self.next = scrollback.end;
        missed
    }
}

/// A running terminal.
pub struct Terminal {
    id: TerminalId,
    // Behind a mutex so `Terminal` is `Sync`. `MasterPty` is only `Send`, and the
    // app stores terminals in shared state reachable from many IPC handlers at
    // once — without this the whole registry would be single-threaded.
    master: Mutex<Box<dyn MasterPty + Send>>,
    writer: Mutex<Box<dyn Write + Send>>,
    child: Arc<Mutex<Box<dyn Child + Send + Sync>>>,
    scrollback: Arc<Mutex<Scrollback>>,
    events: broadcast::Sender<TerminalEvent>,
    size: Arc<Mutex<TermSize>>,
}

impl std::fmt::Debug for Terminal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Terminal").field("id", &self.id).field("size", &*self.size.lock()).finish()
    }
}

impl Terminal {
    /// Spawn `command` in a new PTY.
    pub fn spawn(
        command: &ResolvedCommand,
        cwd: Option<&Utf8Path>,
        size: TermSize,
    ) -> anyhow::Result<Self> {
        let pair = native_pty_system().openpty(size.to_pty())?;

        let mut builder = CommandBuilder::new(&command.program);
        builder.args(&command.args);
        for (key, value) in &command.env {
            builder.env(key, value);
        }
        if let Some(cwd) = cwd {
            builder.cwd(cwd.as_std_path());
        }

        let child = pair.slave.spawn_command(builder)?;
        // Close our handle to the slave side immediately. Holding it open means
        // the master never sees EOF when the child exits, so the reader thread
        // would block forever and the terminal would look alive after its shell
        // had gone.
        drop(pair.slave);

        let reader = pair.master.try_clone_reader()?;
        let writer = pair.master.take_writer()?;

        let (events, _) = broadcast::channel(BROADCAST_CAPACITY);
        let scrollback = Arc::new(Mutex::new(Scrollback::default()));
        let child = Arc::new(Mutex::new(child));

        let terminal = Self {
            id: uuid::Uuid::new_v4().to_string(),
            master: Mutex::new(pair.master),
            writer: Mutex::new(writer),
            child: Arc::clone(&child),
            scrollback: Arc::clone(&scrollback),
            events: events.clone(),
            size: Arc::new(Mutex::new(size)),
        };

        spawn_reader(reader, events, scrollback, child, terminal.id.clone());

        Ok(terminal)
    }

    pub fn id(&self) -> &str {
        &self.id
    }

    pub fn size(&self) -> TermSize {
        *self.size.lock()
    }

    /// Subscribe to output without catching up. Prefer [`Terminal::attach`].
    pub fn subscribe(&self) -> broadcast::Receiver<TerminalEvent> {
        self.events.subscribe()
    }

    /// Recent output, for a view that is attaching or reattaching.
    pub fn replay(&self) -> Bytes {
        self.scrollback.lock().snapshot()
    }

    /// Catch up and subscribe **atomically**.
    ///
    /// Doing these separately is subtly wrong in both orders: snapshot-then-
    /// subscribe drops anything emitted in between, and subscribe-then-snapshot
    /// replays it twice. Either way a reattaching terminal shows corrupted
    /// output, and because the window is microseconds wide it reproduces roughly
    /// never in development and constantly under load.
    ///
    /// Taking the scrollback lock is what makes this atomic: the reader thread
    /// holds that same lock across *both* appending to the scrollback and
    /// broadcasting, so it can never be halfway between the two here.
    pub fn attach(&self) -> (Bytes, View) {
        let scrollback = self.scrollback.lock();
        let view = View {
            events: self.events.subscribe(),
            scrollback: Arc::clone(&self.scrollback),
            size: Arc::clone(&self.size),
            next: scrollback.end,
            exited: None,
        };
        (scrollback.snapshot(), view)
    }

    /// Send input to the child.
    pub fn write(&self, data: &[u8]) -> anyhow::Result<()> {
        let mut writer = self.writer.lock();
        writer.write_all(data)?;
        // Flushed on every write: buffering here would add latency to exactly the
        // keystroke path this design exists to keep fast.
        writer.flush()?;
        Ok(())
    }

    /// Tell the child its window changed. This is what makes full-screen programs
    /// redraw correctly after the pane is resized.
    pub fn resize(&self, size: TermSize) -> anyhow::Result<()> {
        self.master.lock().resize(size.to_pty())?;
        *self.size.lock() = size;
        Ok(())
    }

    /// The child's process id on this machine.
    ///
    /// Exposed so a session can be correlated with `ps`. That matters because
    /// these processes deliberately outlive the app: when one is left behind,
    /// the pid is the only thing that ties what the daemon reports to what the
    /// operator sees on the host.
    ///
    /// `None` once the child has been reaped — `portable_pty` drops the id with
    /// the process, and reporting a stale pid would point at whatever the OS
    /// has since reused it for.
    pub fn pid(&self) -> Option<u32> {
        self.child.lock().process_id()
    }

    /// Terminate the child.
    pub fn kill(&self) -> anyhow::Result<()> {
        self.child.lock().kill()?;
        Ok(())
    }

    /// The child's exit code, if it has exited.
    pub fn exit_code(&self) -> Option<i32> {
        self.child
            .lock()
            .try_wait()
            .ok()
            .flatten()
            .map(|status| if status.success() { 0 } else { 1 })
    }
}

/// Record a chunk of output and hand it to every view.
fn publish(scrollback: &Mutex<Scrollback>, events: &broadcast::Sender<TerminalEvent>, chunk: &[u8]) {
    // The scrollback lock is held across BOTH the append and the broadcast. That
    // is what lets `Terminal::attach` catch up and subscribe atomically —
    // released early, a reattaching view could see this chunk twice or not at
    // all. See the note on `attach`.
    let mut scrollback = scrollback.lock();
    scrollback.push(chunk);
    // A send error only means nobody is currently watching. The terminal keeps
    // running — that is the entire point of a session surviving a closed view.
    let _ = events.send(TerminalEvent::Output(Bytes::copy_from_slice(chunk)));
}

/// Pump the PTY into the broadcast channel.
///
/// The read is blocking, so this is a dedicated OS thread rather than a tokio
/// task — parking a runtime worker on a blocking read would starve unrelated
/// futures.
fn spawn_reader(
    mut reader: Box<dyn Read + Send>,
    events: broadcast::Sender<TerminalEvent>,
    scrollback: Arc<Mutex<Scrollback>>,
    child: Arc<Mutex<Box<dyn Child + Send + Sync>>>,
    id: TerminalId,
) {
    std::thread::Builder::new()
        .name(format!("rmux-pty-{id}"))
        .spawn(move || {
            let mut buf = vec![0u8; READ_CHUNK];

            loop {
                match reader.read(&mut buf) {
                    // EOF: the child closed the PTY.
                    Ok(0) => break,
                    Ok(n) => {
                        publish(&scrollback, &events, &buf[..n]);
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                    Err(e) => {
                        tracing::debug!(terminal = %id, error = %e, "pty read ended");
                        break;
                    }
                }
            }

            // The PTY is closed, so the child is gone or going; `wait` will not
            // block meaningfully here.
            let code = child
                .lock()
                .wait()
                .map(|status| if status.success() { 0 } else { 1 })
                .unwrap_or(-1);

            // Recorded and announced under one lock, like output: a view catching
            // up sees either the record or the announcement, never neither.
            let mut scrollback = scrollback.lock();
            scrollback.exited = Some(code);
            let _ = events.send(TerminalEvent::Exited { code });
        })
        .expect("failed to spawn pty reader thread");
}

#[cfg(test)]
mod tests {
    use super::*;
    use rmux_transport::{CommandSpec, LocalTarget, Target};

    fn local(program: &str, args: &[&str]) -> ResolvedCommand {
        let spec = CommandSpec::new(program).args(args.to_vec());
        LocalTarget::new().build_command(&spec).unwrap()
    }

    /// Poll the scrollback until `needle` appears or time runs out.
    fn read_until(term: &Terminal, needle: &str, timeout: std::time::Duration) -> String {
        let deadline = std::time::Instant::now() + timeout;
        let mut seen = String::new();

        while std::time::Instant::now() < deadline {
            seen = String::from_utf8_lossy(&term.replay()).into_owned();
            if seen.contains(needle) {
                return seen;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        seen
    }

    #[test]
    fn a_command_runs_and_its_output_is_captured() {
        let term =
            Terminal::spawn(&local("sh", &["-c", "echo hello-from-pty"]), None, TermSize::default())
                .unwrap();

        let out = read_until(&term, "hello-from-pty", std::time::Duration::from_secs(5));
        assert!(out.contains("hello-from-pty"), "got: {out:?}");
    }

    #[test]
    fn input_reaches_the_child() {
        let term = Terminal::spawn(
            &local("sh", &["-c", "read line; echo GOT:$line"]),
            None,
            TermSize::default(),
        )
        .unwrap();

        term.write(b"ping\n").unwrap();

        let out = read_until(&term, "GOT:ping", std::time::Duration::from_secs(5));
        assert!(out.contains("GOT:ping"), "got: {out:?}");
    }

    #[test]
    fn the_child_sees_the_size_we_asked_for() {
        // Proves the PTY is a real terminal, not a pipe — `tput` reads the window
        // size via ioctl, which only works on a TTY.
        let term = Terminal::spawn(
            &local("sh", &["-c", "tput cols; sleep 0.2"]),
            None,
            TermSize { cols: 123, rows: 40 },
        )
        .unwrap();

        let out = read_until(&term, "123", std::time::Duration::from_secs(5));
        assert!(out.contains("123"), "expected the child to see 123 columns, got: {out:?}");
    }

    #[test]
    fn resize_is_reported_to_the_child() {
        let term = Terminal::spawn(
            // Print the new width whenever the window changes.
            &local("sh", &["-c", "trap 'tput cols' WINCH; sleep 2 & wait"]),
            None,
            TermSize { cols: 80, rows: 24 },
        )
        .unwrap();

        std::thread::sleep(std::time::Duration::from_millis(300));
        term.resize(TermSize { cols: 111, rows: 30 }).unwrap();

        let out = read_until(&term, "111", std::time::Duration::from_secs(5));
        assert!(out.contains("111"), "expected a SIGWINCH redraw at 111 columns, got: {out:?}");
        assert_eq!(term.size(), TermSize { cols: 111, rows: 30 });
    }

    #[test]
    fn a_reattaching_view_replays_what_it_missed() {
        let term =
            Terminal::spawn(&local("sh", &["-c", "echo earlier-output"]), None, TermSize::default())
                .unwrap();

        read_until(&term, "earlier-output", std::time::Duration::from_secs(5));

        // Subscribing now — as a reopened tab would — must still be able to show
        // what already happened.
        let _late = term.subscribe();
        let replayed = String::from_utf8_lossy(&term.replay()).into_owned();
        assert!(replayed.contains("earlier-output"), "got: {replayed:?}");
    }

    /// Attaching mid-stream must lose nothing and duplicate nothing.
    ///
    /// The child emits numbered lines steadily; a view attaches partway through.
    /// Concatenating what it caught up on with what it then streamed must
    /// reproduce the sequence exactly — every line present, exactly once.
    ///
    /// **What this does and does not prove.** It confirms the handover is
    /// coherent, and the assertions genuinely bite: widening the snapshot-to-
    /// subscribe window to 50ms makes it fail with a dropped line. But the real
    /// non-atomic window is nanoseconds against output arriving every 10ms, so
    /// this test would almost never catch that narrow race by chance. The
    /// atomicity in `attach` is justified by construction — holding the lock
    /// across both the append and the broadcast — not by this test alone. Treat a
    /// pass as necessary, not sufficient.
    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn attaching_mid_stream_neither_drops_nor_duplicates_output() {
        const LINES: usize = 60;

        // Emitted slowly and steadily, so output is genuinely still arriving when
        // the view attaches. A tight loop finishes before the attach and the test
        // degrades into the trivial "everything was already in the scrollback"
        // case, which passes even against a broken `attach` — the assertions
        // below fail loudly if that ever starts happening again.
        let term = Terminal::spawn(
            &local(
                "sh",
                &["-c", &format!("i=1; while [ $i -le {LINES} ]; do echo L$i; sleep 0.01; i=$((i+1)); done")],
            ),
            None,
            TermSize::default(),
        )
        .unwrap();

        tokio::time::sleep(std::time::Duration::from_millis(150)).await;
        let (replayed, mut rx) = term.attach();

        let caught_up = String::from_utf8_lossy(&replayed).into_owned();
        let mut streamed = String::new();
        while let Ok(Ok(TerminalEvent::Output(chunk))) =
            tokio::time::timeout(std::time::Duration::from_secs(10), rx.recv()).await
        {
            streamed.push_str(&String::from_utf8_lossy(&chunk));
        }

        // Both halves must have contributed, or the handover was never tested.
        assert!(!caught_up.is_empty(), "attached too late — nothing to catch up on");
        assert!(!streamed.is_empty(), "attached too late — no live output followed");

        let seen = format!("{caught_up}{streamed}");
        for i in 1..=LINES {
            let needle = format!("L{i}\r\n");
            let count = seen.matches(&needle).count();
            assert_eq!(
                count, 1,
                "line L{i} appeared {count} times (expected exactly once) — \
                 0 means the handover dropped it, 2 means it was replayed and streamed"
            );
        }
    }

    #[test]
    fn exit_is_reported_and_does_not_hang() {
        // Regression guard for holding the slave PTY open: if we did, the reader
        // would never see EOF and the exit would never be observed.
        let term =
            Terminal::spawn(&local("sh", &["-c", "exit 3"]), None, TermSize::default()).unwrap();

        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(5);
        while term.exit_code().is_none() && std::time::Instant::now() < deadline {
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(term.exit_code().is_some(), "child exit was never observed");
    }

    #[test]
    fn scrollback_is_bounded() {
        let mut sb = Scrollback::default();
        for _ in 0..64 {
            sb.push(&vec![b'x'; 16 * 1024]);
        }
        // A terminal streaming logs for hours must not grow without limit.
        assert!(sb.snapshot().len() <= SCROLLBACK_BYTES, "scrollback grew past its cap");
    }

    /// The mode state a fresh terminal ends in after replaying `bytes`.
    fn replayed_modes(bytes: &[u8]) -> modes::ModeTracker {
        let mut t = modes::ModeTracker::default();
        t.feed(bytes);
        t
    }

    /// A fullscreen redraw: cursor home, clear, styled text — no mode changes.
    fn redraw(i: usize) -> Vec<u8> {
        format!("\x1b[H\x1b[2J\x1b[1;34mframe {i}\x1b[0m {}\r\n", "x".repeat(900)).into_bytes()
    }

    #[test]
    fn the_ring_holds_exactly_the_end_of_the_stream() {
        // Chunks of every awkward size, so the ring wraps at every kind of place.
        let mut sb = Scrollback::default();
        let mut all = Vec::new();
        for i in 0..4_000usize {
            let chunk: Vec<u8> = (0..(i * 37) % 1_021).map(|j| ((i * 31 + j * 7) % 251) as u8).collect();
            sb.push(&chunk);
            all.extend_from_slice(&chunk);
            if i % 50 == 0 {
                let back = all.len().min(1 + i * 3);
                assert!(sb.catch_up((all.len() - back) as u64, 24) == all[all.len() - back..], "after chunk {i}");
            }
        }
        assert!(sb.buf.capacity() <= SCROLLBACK_BYTES + READ_CHUNK, "{} allocated", sb.buf.capacity());
        // One chunk larger than the whole ring.
        let big = vec![b'z'; SCROLLBACK_BYTES * 2];
        sb.push(&big);
        assert!(sb.snapshot().ends_with(&big[..SCROLLBACK_BYTES]));
    }

    #[test]
    fn modes_set_at_startup_survive_the_ring_draining() {
        let mut sb = Scrollback::default();
        sb.push(b"\x1b[?1049h\x1b[?1002h\x1b[?1006h\x1b[?2004h\x1b[?25l");
        for i in 0..400 {
            sb.push(&redraw(i)); // ~370 KiB, past the 256 KiB ring
        }
        let snap = sb.snapshot();
        let m = replayed_modes(&snap);
        for mode in [1049, 1002, 1006, 2004] {
            assert_eq!(m.mode(mode), Some(true), "mode {mode} lost from the replay");
        }
        assert_eq!(m.mode(25), Some(false), "hidden cursor lost from the replay");
        assert_eq!(m.mode(1000), None, "a mode never touched must not be mentioned");
    }

    #[test]
    fn modes_turned_off_later_are_not_re_enabled() {
        let mut sb = Scrollback::default();
        sb.push(b"\x1b[?1049h\x1b[?1002h\x1b[?1006h");
        for i in 0..400 {
            sb.push(&redraw(i));
        }
        sb.push(b"\x1b[?1002l\x1b[?1049l");
        for i in 0..400 {
            sb.push(&redraw(i));
        }
        let m = replayed_modes(&sb.snapshot());
        assert_eq!(m.mode(1002), Some(false));
        assert_eq!(m.mode(1049), Some(false));
        assert_eq!(m.mode(1006), Some(true));
    }

    #[test]
    fn a_mode_sequence_split_across_pushes_at_the_drain_point_is_tracked() {
        let mut sb = Scrollback::default();
        sb.push(b"\x1b[?10");
        sb.push(b"02h");
        for i in 0..400 {
            sb.push(&redraw(i));
        }
        assert_eq!(replayed_modes(&sb.snapshot()).mode(1002), Some(true));
    }

    #[test]
    fn nothing_is_prefixed_when_no_mode_was_set() {
        let mut sb = Scrollback::default();
        for i in 0..400 {
            sb.push(&redraw(i));
        }
        let snap = sb.snapshot();
        assert!(!snap.starts_with(b"\x1b[?"), "unexpected prefix: {:?}", &snap[..16]);
        let mut small = Scrollback::default();
        small.push(b"hello");
        assert_eq!(&small.snapshot()[..], b"hello");
    }

    #[test]
    fn a_cut_sequence_does_not_swallow_the_prefix() {
        // Drain so the cut lands inside a long SGR sequence: what follows the
        // prefix must start at a sequence boundary, never mid-parameter.
        let mut sb = Scrollback::default();
        sb.push(b"\x1b[?1002h");
        let mut chunk = Vec::new();
        while chunk.len() < SCROLLBACK_BYTES * 2 {
            chunk.extend_from_slice(b"\x1b[38;2;10;20;30mab");
        }
        sb.push(&chunk);
        let snap = sb.snapshot();
        let prefix = b"\x1b[?1002h";
        assert!(snap.starts_with(prefix), "prefix missing: {:?}", &snap[..24]);
        assert_eq!(snap[prefix.len()], 0x1b, "ring resumes mid-sequence: {:?}", &snap[..24]);
    }

    #[test]
    fn snapshot_with_prefix_stays_bounded() {
        let mut sb = Scrollback::default();
        sb.push(b"\x1b[?1049h\x1b[?1000h\x1b[?1002h\x1b[?1003h\x1b[?1005h\x1b[?1006h");
        sb.push(b"\x1b[?1015h\x1b[?1004h\x1b[?2004h\x1b[?1h\x1b[?25l\x1b[?1047h\x1b[?47h");
        for i in 0..400 {
            sb.push(&redraw(i));
        }
        assert!(sb.snapshot().len() <= SCROLLBACK_BYTES + modes::MAX_PREFIX);
    }

    struct Dims;

    impl alacritty_terminal::grid::Dimensions for Dims {
        fn total_lines(&self) -> usize {
            24
        }
        fn screen_lines(&self) -> usize {
            24
        }
        fn columns(&self) -> usize {
            80
        }
    }

    /// What a real terminal shows after `parts`: styled cells, cursor, modes.
    fn shown(parts: &[&[u8]]) -> String {
        use alacritty_terminal::index::{Column, Line};
        let mut term =
            alacritty_terminal::Term::new(Default::default(), &Dims, alacritty_terminal::event::VoidListener);
        let mut parser = alacritty_terminal::vte::ansi::Processor::<alacritty_terminal::vte::ansi::StdSyncHandler>::new();
        for part in parts {
            parser.advance(&mut term, part);
        }
        let mut out = format!("{:?} {:?}\n", term.mode(), term.grid().cursor.point);
        for row in 0..24 {
            for col in 0..80 {
                let cell = &term.grid()[Line(row)][Column(col)];
                out.push_str(&format!("{}{:?}{:?}{:?}", cell.c, cell.fg, cell.flags, cell.hyperlink().is_some()));
            }
            out.push('\n');
        }
        out
    }

    /// State that would spoil a replay written on top of it, every kind of
    /// sequence that can be cut in half, and multi-byte characters.
    const HOSTILE: &[u8] = "\x1b[1;31mred \x1b[4;12r\x1b[?6h\x1b[4h\x1b[?7l\x1b(0lqqk\x0e\
        \x1b]0;a title\x07\x1b]8;;https://example.test\x1b\\link é─😀\
        \x1bPq#0;2;0;0;0~~\x1b\\\x1b[?2026h\x1b[38;2;1;2;3mend"
        .as_bytes();

    #[test]
    fn a_view_cut_off_at_any_byte_recovers_the_screen_of_a_fresh_one() {
        for (enter, leave) in [("", ""), ("\x1b[?1049h\x1b[?1002h", ""), ("\x1b[?1049h", "\x1b[?1049l")] {
            let mut sb = Scrollback::default();
            let mut delivered = enter.as_bytes().to_vec();
            delivered.extend_from_slice(HOSTILE);
            sb.push(&delivered);
            // The program itself puts all of it back, unseen by this view.
            sb.push(b"\x1b[?2026l\x1b[r\x1b[?6l\x1b[4l\x1b[?7h\x1b(B\x0f\x1b]8;;\x1b\\\x1b[m");
            sb.push(leave.as_bytes());
            for i in 0..400 {
                sb.push(&redraw(i));
            }
            sb.push(b"no newline at the end");
            let fresh = shown(&[&sb.snapshot()]);
            for cut in 0..=delivered.len() {
                let seen = shown(&[&delivered[..cut], &sb.catch_up(cut as u64, 24)]);
                assert!(seen == fresh, "wrong screen after a cut at byte {cut} ({enter:?}, {leave:?})");
            }
        }
    }

    /// A view on a stream the test writes itself, so falling behind is exact
    /// rather than a matter of timing.
    fn scripted() -> (Arc<Mutex<Scrollback>>, broadcast::Sender<TerminalEvent>, View) {
        let (events, rx) = broadcast::channel(BROADCAST_CAPACITY);
        let scrollback = Arc::new(Mutex::new(Scrollback::default()));
        let view = View {
            events: rx,
            scrollback: Arc::clone(&scrollback),
            size: Arc::default(),
            next: 0,
            exited: None,
        };
        (scrollback, events, view)
    }

    async fn output(view: &mut View) -> Bytes {
        match view.recv().await {
            Ok(TerminalEvent::Output(bytes)) => bytes,
            other => panic!("expected output, got {other:?}"),
        }
    }

    #[tokio::test]
    async fn a_gap_the_scrollback_still_covers_is_filled_exactly() {
        // Small chunks — a spinner behind a laptop lid — overrun the queue long
        // before they overrun the scrollback. Nothing needs to be lost.
        let (scrollback, events, mut view) = scripted();
        let mut want = Vec::new();
        let mut got = Vec::new();
        for i in 0..BROADCAST_CAPACITY * 4 {
            let chunk = format!("\x1b[3{}mtick {i}\r", i % 8);
            publish(&scrollback, &events, chunk.as_bytes());
            want.extend_from_slice(chunk.as_bytes());
            if i < 10 {
                got.extend_from_slice(&output(&mut view).await);
            }
        }
        got.extend_from_slice(&output(&mut view).await);
        assert!(got == want, "not byte-identical");

        publish(&scrollback, &events, b"live again");
        assert_eq!(&output(&mut view).await[..], b"live again");
    }

    #[tokio::test]
    async fn a_flood_costs_a_slow_view_one_bounded_catch_up_at_a_time() {
        let (scrollback, events, mut view) = scripted();
        for round in 0..5 {
            for i in 0..BROADCAST_CAPACITY * 2 {
                publish(&scrollback, &events, &redraw(round * 10_000 + i));
            }
            let caught_up = output(&mut view).await;
            assert!(caught_up.len() <= SCROLLBACK_BYTES + modes::MAX_PREFIX + 512, "{}", caught_up.len());
            // One step to the present: the next thing is what happens next.
            publish(&scrollback, &events, b"now");
            assert_eq!(&output(&mut view).await[..], b"now");
        }
    }

    #[tokio::test]
    async fn an_exit_announced_during_the_gap_is_still_reported() {
        let (scrollback, events, mut view) = scripted();
        for i in 0..BROADCAST_CAPACITY * 2 {
            publish(&scrollback, &events, &redraw(i));
        }
        scrollback.lock().exited = Some(7);
        let _ = events.send(TerminalEvent::Exited { code: 7 });

        let last = output(&mut view).await;
        assert!(last.ends_with(&redraw(BROADCAST_CAPACITY * 2 - 1)));
        assert!(matches!(view.recv().await, Ok(TerminalEvent::Exited { code: 7 })));
        // And a stream that is over says so rather than hanging.
        drop(events);
        assert!(view.recv().await.is_err());
    }

    #[test]
    fn zero_sized_terminals_are_clamped() {
        // A pane can measure 0x0 for a frame during layout; forwarding that makes
        // programs divide by zero while computing their own layout.
        let pty = TermSize { cols: 0, rows: 0 }.to_pty();
        assert_eq!((pty.cols, pty.rows), (1, 1));
    }
}
