//! What an attached viewer ends up with when it cannot keep up.
//!
//! Everything here drives the real [`handle`] over an in-memory socket, with a
//! real shell behind it. The viewer's "terminal" is `alacritty_terminal`, so a
//! screen is compared as cells and modes rather than by searching for text.

use std::time::{Duration, Instant};

use alacritty_terminal::Term;
use alacritty_terminal::event::VoidListener;
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::{Config, TermMode};
use alacritty_terminal::vte::ansi::Processor;
use tokio::io::DuplexStream;

use super::*;

const COLS: u16 = 80;
const ROWS: u16 = 24;
const DONE: &str = "THE-END";
/// Said in the stream where output was left out.
const SKIPPED: &str = "[rmux: fell behind";

struct Dims;

impl Dimensions for Dims {
    fn total_lines(&self) -> usize {
        ROWS.into()
    }
    fn screen_lines(&self) -> usize {
        ROWS.into()
    }
    fn columns(&self) -> usize {
        COLS.into()
    }
}

/// A terminal fed `bytes`: every visible cell with its style, the cursor, and
/// the modes in force.
fn screen(bytes: &[u8]) -> (Vec<String>, String, TermMode) {
    let mut term = Term::new(Config::default(), &Dims, VoidListener);
    Processor::<alacritty_terminal::vte::ansi::StdSyncHandler>::new().advance(&mut term, bytes);
    let grid = term.grid();
    let rows = (0..ROWS)
        .map(|r| {
            (0..COLS)
                .map(|c| {
                    let cell = &grid[Line(r.into())][Column(c.into())];
                    format!("{}{:?}{:?}", cell.c, cell.fg, cell.flags)
                })
                .collect()
        })
        .collect();
    (rows, format!("{:?}", grid.cursor.point), *term.mode())
}

struct Viewer {
    socket: DuplexStream,
    pending: Vec<u8>,
    /// Everything the daemon put on this viewer's terminal.
    seen: Vec<u8>,
    exited: Option<i32>,
}

impl Viewer {
    /// Attach to `name`, creating it with `script` when it does not exist.
    async fn attach(sessions: &Arc<Mutex<Sessions>>, name: &str, script: &str) -> Self {
        let (mut socket, server) = tokio::io::duplex(16 * 1024);
        let sessions = Arc::clone(sessions);
        tokio::spawn(async move {
            let _ = handle(server, sessions).await;
        });
        let hello = Hello {
            session: name.into(),
            cwd: None,
            program: Some("sh".into()),
            args: vec!["-c".into(), script.into()],
            login_command: None,
            env: Default::default(),
            cols: COLS,
            rows: ROWS,
        };
        socket.write_all(&Frame::Hello(hello).encode()).await.unwrap();
        Self { socket, pending: Vec::new(), seen: Vec::new(), exited: None }
    }

    /// Read until nothing has arrived for `quiet`.
    async fn read_for(&mut self, quiet: Duration) {
        let mut chunk = [0u8; 8192];
        while let Ok(Ok(n)) = tokio::time::timeout(quiet, self.socket.read(&mut chunk)).await {
            if n == 0 {
                return;
            }
            self.pending.extend_from_slice(&chunk[..n]);
            while let Some((frame, used)) = Frame::decode(&self.pending).unwrap() {
                self.pending.drain(..used);
                match frame {
                    Frame::Data(bytes) => self.seen.extend(bytes),
                    Frame::Exited { code } => self.exited = Some(code),
                    other => panic!("an attached viewer was sent {other:?}"),
                }
            }
        }
    }

    /// Read until `needle` has been shown.
    async fn read_until(&mut self, needle: &str) {
        let start = Instant::now();
        while !tail_has(&self.seen, needle) {
            assert!(start.elapsed() < Duration::from_secs(60), "never saw {needle}");
            self.read_for(Duration::from_millis(50)).await;
        }
    }

    async fn send(&mut self, data: &[u8]) {
        self.socket.write_all(&Frame::Data(data.to_vec()).encode()).await.unwrap();
    }
}

fn tail_has(bytes: &[u8], needle: &str) -> bool {
    let tail = &bytes[bytes.len().saturating_sub(8192)..];
    tail.windows(needle.len()).any(|w| w == needle.as_bytes())
}

/// Wait until the shell itself has written [`DONE`] — whether or not any viewer
/// has read it, which is how these tests know the shell was never held up.
async fn shell_finished(sessions: &Arc<Mutex<Sessions>>, name: &str) {
    let start = Instant::now();
    loop {
        let terminal = sessions.lock().by_name.get(name).map(|s| s.terminal());
        if terminal.is_some_and(|t| tail_has(&t.replay(), DONE)) {
            return;
        }
        assert!(start.elapsed() < Duration::from_secs(60), "the shell was blocked by a viewer");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

/// `n` numbered lines, far more than the daemon will hold for a viewer.
fn flood(n: usize) -> String {
    format!(
        "awk 'BEGIN{{for(i=1;i<={n};i++) \
         printf \"\\033[3%dmline %07d \\303\\251\\342\\224\\200\\360\\237\\230\\200 abcdefghijklmnop\\033[0m\\n\", i%8, i}}'"
    )
}

/// `n` redraws of a fullscreen program.
fn redraws(n: usize) -> String {
    format!("awk 'BEGIN{{for(i=1;i<={n};i++) printf \"\\033[H\\033[2J\\033[1mframe %07d\\033[0m\\033[5;9Hbody\", i}}'")
}

/// Run `script` past a viewer that reads nothing until it is over, then compare
/// what that viewer shows with what a view attaching afresh shows.
async fn stalled_then_compared(name: &str, script: &str) -> Vec<u8> {
    let sessions = Arc::new(Mutex::new(Sessions::default()));
    // `-echo` so the keystroke that starts it is not part of the output.
    let script = format!("stty -echo; printf READY; read go; {script}; printf {DONE}; exec cat >/dev/null");
    let mut slow = Viewer::attach(&sessions, name, &script).await;
    slow.read_until("READY").await;
    slow.send(b"go\n").await;

    shell_finished(&sessions, name).await;
    slow.read_until(DONE).await;
    slow.read_for(Duration::from_millis(300)).await;

    let mut fresh = Viewer::attach(&sessions, name, "unused").await;
    fresh.read_until(DONE).await;
    fresh.read_for(Duration::from_millis(300)).await;

    let (got, want) = (screen(&slow.seen), screen(&fresh.seen));
    assert_eq!(got.2, want.2, "the slow viewer ended in the wrong terminal modes");
    assert_eq!(got.1, want.1, "the slow viewer's cursor is in the wrong place");
    assert_eq!(got.0, want.0, "the slow viewer's screen is wrong");

    let _ = sessions.lock().by_name.remove(name).unwrap().terminal().kill();
    slow.seen
}

/// Every numbered line follows the one before it, or the stream says it does
/// not. Returns the last number.
fn assert_no_silent_gap(seen: &[u8]) -> usize {
    let text = String::from_utf8_lossy(seen);
    let mut last = 0;
    let mut said = false;
    for line in text.lines() {
        said |= line.contains(SKIPPED);
        // A line cut off by a gap is not a whole line; only whole ones count.
        let Some(n) = line
            .split_once("line ")
            .filter(|(_, rest)| rest.contains("abcdefghijklmnop\u{1b}[0m"))
            .and_then(|(_, rest)| rest.get(..7)?.parse::<usize>().ok())
        else {
            continue;
        };
        assert!(n > last, "line {n} was shown again after {last}");
        assert!(n == last + 1 || said, "lines {last} to {n} went missing without a word");
        last = n;
        said = false;
    }
    last
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_slow_viewer_is_told_about_a_gap_and_ends_on_the_right_screen() {
    let seen = stalled_then_compared("slow-text", &flood(100_000)).await;
    assert_eq!(assert_no_silent_gap(&seen), 100_000);
    // Recent history, not just a screenful.
    let lines = String::from_utf8_lossy(&seen).matches("abcdefghijklmnop").count();
    assert!(lines > 2_000, "only {lines} lines of history");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_program_that_went_fullscreen_during_the_gap_is_shown_fullscreen() {
    let script = format!("{}; printf '\\033[?1049h\\033[?1002h\\033[?25l'; {}", flood(50_000), redraws(100_000));
    let seen = stalled_then_compared("slow-alt", &script).await;
    let (_, _, mode) = screen(&seen);
    assert!(mode.contains(TermMode::ALT_SCREEN | TermMode::MOUSE_DRAG));
    assert!(!mode.contains(TermMode::SHOW_CURSOR));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_program_that_left_fullscreen_during_the_gap_is_not_left_there() {
    let script = format!(
        "printf '\\033[?1049h\\033[?1002h\\033[3;9r'; {}; printf '\\033[r\\033[?1002l\\033[?1049l'; {}",
        redraws(50_000),
        flood(100_000)
    );
    let seen = stalled_then_compared("slow-primary", &script).await;
    let (_, _, mode) = screen(&seen);
    assert!(!mode.intersects(TermMode::ALT_SCREEN | TermMode::MOUSE_DRAG));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_stalled_viewer_holds_up_neither_the_shell_nor_another_viewer() {
    let sessions = Arc::new(Mutex::new(Sessions::default()));
    let script = format!("stty -echo; printf READY; read go; {}; printf {DONE}; exec cat >/dev/null", flood(100_000));
    let mut stalled = Viewer::attach(&sessions, "two", &script).await;
    stalled.read_until("READY").await;
    let mut live = Viewer::attach(&sessions, "two", "unused").await;
    live.read_until("READY").await;
    live.send(b"go\n").await;

    // `stalled` has not read a byte since, and both of these still finish.
    live.read_until(DONE).await;
    shell_finished(&sessions, "two").await;
    assert_eq!(assert_no_silent_gap(&live.seen), 100_000);

    stalled.read_until(DONE).await;
    assert_eq!(assert_no_silent_gap(&stalled.seen), 100_000);
    assert_eq!(screen(&stalled.seen), screen(&live.seen));

    let _ = sessions.lock().by_name.remove("two").unwrap().terminal().kill();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_viewer_that_keeps_up_gets_exactly_the_shells_bytes() {
    let sessions = Arc::new(Mutex::new(Sessions::default()));
    // ~1 MB in small bursts, four times the scrollback.
    let script = "stty -echo; printf READY; read go; i=0; while [ $i -lt 100 ]; do \
         awk -v b=$i 'BEGIN{for(j=0;j<250;j++) printf \"\\033[32mburst %04d row %04d \\303\\251\\033[0m some text\\n\", b, j}'; \
         sleep 0.005; i=$((i+1)); done; printf THE-END; exec cat >/dev/null";
    let mut viewer = Viewer::attach(&sessions, "steady", script).await;
    viewer.read_until("READY").await;
    viewer.send(b"go\n").await;
    viewer.read_until(DONE).await;

    let mut want = b"READY".to_vec();
    for b in 0..100 {
        for j in 0..250 {
            want.extend(format!("\x1b[32mburst {b:04} row {j:04} \u{e9}\x1b[0m some text\r\n").bytes());
        }
    }
    want.extend(DONE.bytes());
    assert!(viewer.seen == want, "{} bytes, expected {}", viewer.seen.len(), want.len());

    let _ = sessions.lock().by_name.remove("steady").unwrap().terminal().kill();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_slow_viewer_still_learns_that_the_shell_exited() {
    let sessions = Arc::new(Mutex::new(Sessions::default()));
    let script = format!("stty -echo; printf READY; read go; {}; printf {DONE}; exit 3", flood(100_000));
    let mut slow = Viewer::attach(&sessions, "bye", &script).await;
    slow.read_until("READY").await;
    let terminal = sessions.lock().by_name.get("bye").unwrap().terminal();
    slow.send(b"go\n").await;
    shell_finished(&sessions, "bye").await;
    // Long enough that the exit is announced well before this viewer catches up.
    while terminal.exit_code().is_none() {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    tokio::time::sleep(Duration::from_millis(200)).await;

    slow.read_for(Duration::from_secs(2)).await;
    assert!(tail_has(&slow.seen, DONE), "the last output was lost");
    assert!(slow.exited.is_some(), "the viewer was never told the shell ended");
}
