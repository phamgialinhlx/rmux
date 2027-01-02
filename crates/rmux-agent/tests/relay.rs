//! What the attach client has to get right once it is attached, driven through
//! the real binary: the window follows, typing survives a stuck screen, and
//! leaving — either way — leaves the right things running.
#![cfg(unix)]

use std::io::{Read as _, Write as _};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use rmux_term::{TermSize, Terminal};
use rmux_transport::ResolvedCommand;

const PATIENCE: Duration = Duration::from_secs(15);

/// A private HOME and a private copy of the binary, so its daemon can be ended
/// by a path nothing else on this machine shares.
struct Sandbox {
    /// Short, not `temp_dir()`: the socket path has to fit `sun_path`.
    home: PathBuf,
    exe: PathBuf,
}

impl Sandbox {
    fn new(name: &str) -> Self {
        let home = PathBuf::from(format!("/tmp/rmux-r{}{name}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        let exe = home.join("rmux-agent");
        std::fs::copy(env!("CARGO_BIN_EXE_rmux-agent"), &exe).unwrap();
        Self { home, exe }
    }

    fn command(&self, args: &[&str]) -> Command {
        let mut cmd = Command::new(&self.exe);
        cmd.args(args)
            .env("HOME", &self.home)
            .env("SHELL", "/bin/sh")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        cmd
    }

    /// Wait for the shell to have created `name` in the sandbox.
    fn wait_for(&self, name: &str) -> bool {
        until(|| self.home.join(name).exists())
    }

    fn list(&self) -> String {
        String::from_utf8_lossy(&self.command(&["list"]).output().unwrap().stdout).into_owned()
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        let _ = Command::new("pkill").arg("-f").arg(&self.exe).status();
        // After the shells have gone: one still exiting writes its history file
        // and puts the directory back.
        std::thread::sleep(Duration::from_millis(500));
        let _ = std::fs::remove_dir_all(&self.home);
    }
}

fn until(mut done: impl FnMut() -> bool) -> bool {
    let deadline = Instant::now() + PATIENCE;
    while Instant::now() < deadline {
        if done() {
            return true;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    false
}

fn type_into(child: &mut Child, text: &str) {
    let stdin = child.stdin.as_mut().unwrap();
    stdin.write_all(text.as_bytes()).unwrap();
    stdin.flush().unwrap();
}

#[test]
fn a_resized_window_reaches_the_shell() {
    let sandbox = Sandbox::new("size");
    let command = ResolvedCommand {
        program: sandbox.exe.clone().into(),
        args: ["attach", "--session", "s"].map(Into::into).to_vec(),
        env: [("HOME", sandbox.home.to_str().unwrap()), ("SHELL", "/bin/sh")]
            .map(|(k, v)| (k.to_owned(), v.to_owned()))
            .into_iter()
            .collect(),
    };
    let size = TermSize { cols: 80, rows: 24 };
    let terminal = Terminal::spawn(&command, None, size).unwrap();
    let seen = || String::from_utf8_lossy(&terminal.replay()).into_owned();

    terminal.write(b"stty size\n").unwrap();
    assert!(until(|| seen().contains("24 80")), "{}", seen());

    // Nothing is typed between the resize and the check on the far side, so a
    // client that only notices a new size on the next keystroke fails here.
    //
    // In its own script, because the signal goes to the foreground job and an
    // interactive shell is not in it.
    std::fs::write(
        sandbox.home.join("watch.sh"),
        "trap 'stty size > resized' WINCH\ntouch watching\nwhile :; do sleep 0.1; done\n",
    )
    .unwrap();
    terminal.write(b"cd; sh watch.sh\n").unwrap();
    assert!(sandbox.wait_for("watching"));
    terminal.resize(TermSize { cols: 133, rows: 41 }).unwrap();
    let resized = sandbox.home.join("resized");
    assert!(
        until(|| std::fs::read_to_string(&resized).is_ok_and(|s| s.trim() == "41 133")),
        "the shell still has {:?}",
        std::fs::read_to_string(&resized)
    );
    let _ = terminal.kill();
}

/// The reason input and output are independent: the screen being backed up must
/// not stop the `Ctrl-C` that would clear it.
#[test]
fn ctrl_c_gets_through_while_the_screen_is_stuck() {
    let sandbox = Sandbox::new("stuck");
    let mut client = sandbox.command(&["attach", "--session", "s"]).spawn().unwrap();

    // Its stdout is a pipe nobody reads, so it is soon blocked writing to it.
    type_into(&mut client, "cd; touch started; yes flooding-the-screen\n");
    assert!(sandbox.wait_for("started"));
    std::thread::sleep(Duration::from_secs(1));
    type_into(&mut client, "\u{3}");
    std::thread::sleep(Duration::from_millis(300));
    type_into(&mut client, "touch interrupted\n");

    let through = sandbox.wait_for("interrupted");
    let _ = client.kill();
    let _ = client.wait();
    assert!(through, "input was held up behind blocked output");
}

#[test]
fn detaching_ends_the_client_and_not_the_session() {
    let sandbox = Sandbox::new("detach");
    let attach = ["attach", "--session", "s", "--detach-key", "C-b d"];

    for by_signal in [false, true] {
        let ready = format!("ready-{by_signal}");
        let mut client = sandbox.command(&attach).spawn().unwrap();
        type_into(&mut client, &format!("cd; touch {ready}\n"));
        assert!(sandbox.wait_for(&ready));
        if by_signal {
            // What `rmux detach`, typed inside the session, sends.
            let pid = client.id().to_string();
            assert!(Command::new("kill").args(["-USR1", &pid]).status().unwrap().success());
        } else {
            type_into(&mut client, "\u{2}d");
        }
        let left = until(|| client.try_wait().unwrap().is_some());
        let _ = client.kill();
        let _ = client.wait();
        assert!(left, "the client did not detach (by signal: {by_signal})");

        let mut said = String::new();
        client.stdout.take().unwrap().read_to_string(&mut said).unwrap();
        assert!(said.contains("[detached (from session s)]"), "{said}");
        assert!(sandbox.list().starts_with("s\t"), "the session is gone: {}", sandbox.list());
    }
}

#[test]
fn the_client_leaves_when_the_shell_does() {
    let sandbox = Sandbox::new("exit");
    let mut client = sandbox.command(&["attach", "--session", "s"]).spawn().unwrap();
    type_into(&mut client, "cd; touch ready\n");
    assert!(sandbox.wait_for("ready"));
    // stdin stays open and silent: waiting for one more keystroke before
    // leaving is a hang, as far as the person watching can tell.
    type_into(&mut client, "exit\n");
    let left = until(|| client.try_wait().unwrap().is_some());
    let _ = client.kill();
    let _ = client.wait();
    assert!(left, "the client outlived its shell");
}
