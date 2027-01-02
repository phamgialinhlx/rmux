//! `rmux-agent` — persistent terminal sessions.
//!
//! ```text
//! rmux-agent attach --session api --cwd /srv/api   # create or reattach
//! rmux-agent daemon                                 # the host (started on demand)
//! rmux-agent version
//! ```
//!
//! `attach` is what rmux runs, locally or through `ssh`. It holds no state, so
//! losing the connection leaves the shell running.

use std::process::ExitCode;

use rmux_agent::{Hello, alias, attach, daemon, status};
use rmux_agent::status::StatusWrite;

fn main() -> ExitCode {
    let command = std::env::args().nth(1).unwrap_or_default();
    let runtime = match runtime_for(&command) {
        Ok(runtime) => runtime,
        Err(e) => {
            eprintln!("rmux-agent: could not start: {e}");
            return ExitCode::FAILURE;
        }
    };
    runtime.block_on(run())
}

/// One thread for everything that is a client; a pool only for the two
/// subcommands that serve many sessions at once.
///
/// A multi-threaded runtime starts one worker **per core**, and a host runs one
/// `attach` per open terminal. Measured on a 20-core server: 23 threads per
/// attached terminal, all to relay one keyboard and one screen — and every
/// keystroke paid for waking some of them.
fn runtime_for(command: &str) -> std::io::Result<tokio::runtime::Runtime> {
    let mut builder = match command {
        "daemon" | "bridge" => tokio::runtime::Builder::new_multi_thread(),
        _ => tokio::runtime::Builder::new_current_thread(),
    };
    builder.enable_all().build()
}

async fn run() -> ExitCode {
    // **Say which subcommand died.** The agent has crashed on its main thread
    // more than once with nothing but a stripped macOS crash report to show for
    // it, and `daemon`, `attach`, `watch-status` and `list` are completely
    // different code paths that produce an identical report. stderr on the far
    // side of `ssh -tt` is interleaved into a pty nobody is reading, so this
    // prints somewhere the operator can actually reach.
    let args: Vec<String> = std::env::args().skip(1).collect();
    let command = args.first().map(String::as_str).unwrap_or("help");
    install_panic_reporter(command);

    // The tmux-style CLI (`rmux ls`, `rmux attach -t …`, bare `rmux`) — see
    // `cli`. Checked before everything else, but it claims `attach` only
    // without `--session`, so the primitive the desktop app runs is untouched.
    let first = args.first().map(String::as_str);
    let rest = args.get(1..).unwrap_or_default();
    if rmux_agent::cli::owns(first, rest) {
        return rmux_agent::cli::run(first, rest).await;
    }

    // The orchestration CLI (`rmux spawn`, `rmux prompt`, …) — see
    // `orchestrate`. Checked first so `list --json` reaches it while plain
    // `list` keeps the tab-separated format the desktop app parses.
    if rmux_agent::orchestrate::handles(command, &args[1..]) {
        return rmux_agent::orchestrate::run(command, &args[1..]).await;
    }

    match command {
        "daemon" => {
            tracing_subscriber::fmt()
                .with_env_filter(
                    tracing_subscriber::EnvFilter::try_from_default_env()
                        .unwrap_or_else(|_| "rmux_agent=info".into()),
                )
                .init();

            match daemon::serve().await {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => {
                    eprintln!("rmux-agent: {e}");
                    ExitCode::FAILURE
                }
            }
        }

        "attach" => {
            let (mut hello, detach, binding) = match parse_attach(&args[1..]) {
                Ok(parsed) => parsed,
                Err(e) => {
                    eprintln!("rmux-agent: {e}");
                    return ExitCode::FAILURE;
                }
            };
            // **Resolved here, before `Hello`.** That is what keeps aliases out
            // of the wire protocol entirely: the daemon only ever sees session
            // keys, so an older daemon needs no changes to serve a renamed
            // session. A name that is not an alias passes through unchanged.
            let label = (hello.session != alias::resolve(&hello.session)).then(|| hello.session.clone());
            hello.session = alias::resolve(&hello.session);
            // The detach key exists only when `--detach-key` was passed — the
            // CLI passes it; the desktop app never does (see `detach`).
            let label = label.or_else(|| alias::load().get(&hello.session).cloned());
            let binding = match binding.resolve(&hello.session) {
                Ok(binding) => binding,
                Err(e) => {
                    eprintln!("rmux-agent: {e}");
                    return ExitCode::FAILURE;
                }
            };
            let options = attach::AttachOptions { detach, label, binding };
            match attach::attach_with(hello, true, options).await {
                Ok(code) => code,
                Err(e) => {
                    eprintln!("rmux-agent: {e}");
                    ExitCode::FAILURE
                }
            }
        }

        "kill" => {
            let name = args.get(1).map(|n| alias::resolve(n)).unwrap_or_default();
            if name.is_empty() {
                eprintln!("rmux-agent: kill needs a session name");
                return ExitCode::FAILURE;
            }
            match attach::kill(&name).await {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => {
                    eprintln!("rmux-agent: {e}");
                    ExitCode::FAILURE
                }
            }
        }

        // Reads `KEY=VALUE` lines from stdin. Never takes them as arguments —
        // see `attach::set_env`.
        "setenv" => {
            use std::io::Read;
            let mut input = String::new();
            if let Err(e) = std::io::stdin().read_to_string(&mut input) {
                eprintln!("rmux-agent: {e}");
                return ExitCode::FAILURE;
            }

            let pairs: std::collections::BTreeMap<String, String> = input
                .lines()
                .filter_map(|line| line.split_once('='))
                .map(|(k, v)| (k.trim().to_owned(), v.to_owned()))
                .filter(|(k, _)| !k.is_empty())
                .collect();

            // `--kind claude|deepseek|openai` scopes the variables to sessions
            // of that agent (`Frame::SetKindEnv`); `--set NAME` (with `--kind`)
            // stores a named per-session set (`Frame::SetNamedEnv`) that a
            // session is bound to by `attach --env-set NAME`. Without either the
            // variables reach every session, which is what the Claude account
            // still uses.
            let delivered = match attach::SetenvTarget::parse(&args[1..]) {
                Ok(target) => target.deliver(pairs).await,
                Err(e) => Err(e),
            };
            match delivered {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => {
                    eprintln!("rmux-agent: {e}");
                    ExitCode::FAILURE
                }
            }
        }

        // The Redstone bridge: an outbound WebSocket that lets Redstone drive
        // this host's Claude sessions. Enrolled by rmux, which writes
        // `~/.rmux/redstone.json`; refuses with a reason when it is not there.
        //
        // Logs like the daemon rather than printing a protocol on stdout, because
        // there is nobody reading its stdout — it is started detached and lives
        // for weeks.
        "bridge" => {
            tracing_subscriber::fmt()
                .with_env_filter(
                    tracing_subscriber::EnvFilter::try_from_default_env()
                        .unwrap_or_else(|_| "rmux_agent=info".into()),
                )
                .init();

            match rmux_agent::bridge::run().await {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => {
                    eprintln!("rmux-agent: {e}");
                    ExitCode::FAILURE
                }
            }
        }

        // Used to decide whether an uploaded binary needs replacing.
        // What is this daemon running? Printed as one NUL-free line per
        // session so a caller can split on newlines and tabs — the same
        // reasoning as `rmux-fs`, except a session name is ours and cannot
        // contain either.
        "list" => {
            match attach::list().await {
                Ok(sessions) => {
                    // Joined from the file rather than carried on the wire, so
                    // sessions held by an older daemon still show their names.
                    let aliases = alias::load();
                    for s in sessions {
                        println!(
                            "{}\t{}\t{}\t{}\t{}\t{}",
                            s.name,
                            aliases.get(&s.name).cloned().unwrap_or_else(|| "-".into()),
                            s.pid.map(|p| p.to_string()).unwrap_or_else(|| "-".into()),
                            s.age_seconds,
                            if s.attached { "attached" } else { "detached" },
                            s.command.unwrap_or_default(),
                        );
                    }
                    std::process::ExitCode::SUCCESS
                }
                Err(e) => {
                    eprintln!("rmux-agent: {e}");
                    std::process::ExitCode::FAILURE
                }
            }
        }
        // Stream Claude session status changes as NDJSON on stdout. Replaces the
        // client's per-pane screen-scrape poll with an event stream — see
        // `status.rs`. An older agent lacks this arm and exits via the usage
        // branch below, which is exactly how the client detects the fallback.
        "watch-status" => match status::watch_status().await {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("rmux-agent: {e}");
                ExitCode::FAILURE
            }
        },

        // Rename a running session. Writes the host-side alias file; no daemon
        // is contacted, which is why this works across agent builds.
        "alias" => {
            let (Some(key), Some(name)) = (args.get(1), args.get(2)) else {
                eprintln!("rmux-agent: alias needs a session name and a new name");
                return ExitCode::FAILURE;
            };
            // The live set decides both whether the target exists and whether
            // the new name would shadow something. Listing unions every daemon,
            // so a session held by another build still counts.
            let live: Vec<String> = match attach::list().await {
                Ok(sessions) => sessions.into_iter().map(|s| s.name).collect(),
                Err(e) => {
                    eprintln!("rmux-agent: {e}");
                    return ExitCode::FAILURE;
                }
            };
            // Resolved so renaming twice works: the second rename names the
            // session by the alias the first one gave it.
            match alias::set(&alias::resolve(key), name, &live) {
                Ok(()) => ExitCode::SUCCESS,
                Err(e) => {
                    eprintln!("rmux-agent: {e}");
                    ExitCode::FAILURE
                }
            }
        }

        // Every account switch a fallback chain made on this host, plus which
        // set every agent session runs on now. `--json` for the app.
        "fallback-log" => match rmux_agent::fallback::run_log(&args[1..]).await {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("rmux-agent: {e}");
                ExitCode::FAILURE
            }
        },
        // Move a chained session to a member and relaunch it — "switch back".
        "fallback-switch" => match rmux_agent::fallback::run_switch(&args[1..]).await {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("rmux-agent: {e}");
                ExitCode::FAILURE
            }
        },

        // Publish one agent-agnostic status fact into `~/.rmux/status`. This is
        // the writer every non-Claude agent's hook calls — pi's status extension
        // shells out to it on each lifecycle event, a Codex `Stop` hook could
        // too. Claude needs none of this: it publishes its own session files,
        // which `watch-status` already reads. Keeping the write in one Rust
        // place means the file's mode, name and schema have a single owner
        // rather than a copy per hook language.
        "hook" => match run_hook(&args[1..]) {
            Ok(()) => ExitCode::SUCCESS,
            Err(e) => {
                eprintln!("rmux-agent: {e}");
                ExitCode::FAILURE
            }
        },

        // The filesystem server (`rmux_fs::serve`): a framed protocol on
        // stdin/stdout, run by rmux over `ssh -T`. A worktree snapshot plus a
        // watcher stream, so the file tree is local and live. stdout *is* the
        // protocol here — nothing else may print to it — and the process exits
        // the moment stdin closes, so a dropped connection leaves nothing behind.
        "fs-serve" => {
            let code = match rmux_fs::serve::serve_stdio().await {
                Ok(()) => 0,
                Err(e) => {
                    eprintln!("rmux-agent: {e}");
                    1
                }
            };
            // Exit outright: watcher threads must not keep a process alive that
            // nobody can reach any more.
            std::process::exit(code);
        }

        "version" => {
            println!("{}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }

        _ => {
            eprint!("rmux: unknown command {command:?}\n\n{}", rmux_agent::cli::HELP);
            ExitCode::FAILURE
        }
    }
}

fn parse_attach(
    args: &[String],
) -> anyhow::Result<(Hello, Option<rmux_agent::detach::DetachKey>, rmux_agent::attach::BindingFlags)> {
    let mut hello = Hello {
        session: String::new(),
        cwd: None,
        program: None,
        args: Vec::new(),
        login_command: None,
        env: std::collections::BTreeMap::new(),
        cols: 80,
        rows: 24,
    };

    let mut detach = None;
    let mut binding = rmux_agent::attach::BindingFlags::default();
    let mut i = 0;
    while i < args.len() {
        let flag = args[i].as_str();
        let mut value = || -> anyhow::Result<String> {
            i += 1;
            args.get(i).cloned().ok_or_else(|| anyhow::anyhow!("{flag} needs a value"))
        };

        match flag {
            "--session" => hello.session = value()?,
            "--detach-key" => {
                detach = rmux_agent::detach::DetachKey::parse(&value()?).map_err(anyhow::Error::msg)?;
            }
            "--cwd" => hello.cwd = Some(value()?),
            "--program" => hello.program = Some(value()?),
            "--login-command" => hello.login_command = Some(value()?),
            "--cols" => hello.cols = value()?.parse()?,
            "--rows" => hello.rows = value()?.parse()?,
            "--env-set" => binding.set = Some(value()?),
            "--env-chain" => binding.chain = Some(value()?),
            "--env-members" => binding.members = Some(value()?),
            "--env-overloaded" => binding.overloaded = true,
            other => anyhow::bail!("unknown option {other}"),
        }
        i += 1;
    }

    anyhow::ensure!(!hello.session.is_empty(), "--session is required");
    Ok((hello, detach, binding))
}


/// Parse a `hook` invocation and publish it into `~/.rmux/status`.
///
/// ```text
/// rmux-agent hook --agent pi --session <id> --status busy [--cwd DIR] [--pid N]
/// ```
///
/// `--session`, `--agent` and `--cwd` fall back to the `RMUX_STATUS_KEY`,
/// `RMUX_STATUS_AGENT` and `RMUX_STATUS_CWD` environment variables, so a hook can
/// be wired with a fixed command line and let the spawn environment carry the
/// per-session identity — which is exactly how the pi extension is installed.
/// Only `--status` is ever truly required.
fn run_hook(args: &[String]) -> anyhow::Result<()> {
    let mut agent = std::env::var("RMUX_STATUS_AGENT").ok();
    let mut session = std::env::var("RMUX_STATUS_KEY").ok();
    let mut cwd = std::env::var("RMUX_STATUS_CWD").ok();
    let mut status: Option<String> = None;
    let mut pid: Option<u32> = None;

    let mut i = 0;
    while i < args.len() {
        let flag = args[i].as_str();
        let mut value = || -> anyhow::Result<String> {
            i += 1;
            args.get(i).cloned().ok_or_else(|| anyhow::anyhow!("{flag} needs a value"))
        };
        match flag {
            "--agent" => agent = Some(value()?),
            "--session" => session = Some(value()?),
            "--cwd" => cwd = Some(value()?),
            "--status" => status = Some(value()?),
            "--pid" => pid = Some(value()?.parse()?),
            other => anyhow::bail!("unknown option {other}"),
        }
        i += 1;
    }

    let status = status.ok_or_else(|| anyhow::anyhow!("hook needs --status"))?;
    let session = session.filter(|s| !s.is_empty()).ok_or_else(|| {
        anyhow::anyhow!("hook needs --session or RMUX_STATUS_KEY")
    })?;
    let agent = agent.filter(|a| !a.is_empty()).unwrap_or_else(|| "agent".to_owned());
    let cwd = cwd.filter(|c| !c.is_empty());

    status::write_status(&StatusWrite { agent, session_id: session, cwd, pid, status })
}

/// Name the panic on the way down.
///
/// The agent aborts on panic (`panic = "abort"` is inherited from the release
/// profile), so a panic is a SIGABRT and macOS writes a crash report against a
/// stripped binary — which symbolicates to nothing. Two such reports arrived
/// with byte-identical stacks and neither could be attributed to a line.
///
/// This costs one line of stderr and turns that into an answer.
fn install_panic_reporter(command: &str) {
    let command = command.to_owned();
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        let message = info
            .payload()
            .downcast_ref::<&str>()
            .copied()
            .or_else(|| info.payload().downcast_ref::<String>().map(String::as_str))
            .unwrap_or("<non-string panic payload>");
        let location = info
            .location()
            .map(|l| format!("{}:{}:{}", l.file(), l.line(), l.column()))
            .unwrap_or_else(|| "<unknown>".to_owned());
        let thread = std::thread::current();
        let who = thread.name().unwrap_or("<unnamed>").to_owned();

        // `eprintln!` and not `println!`: stdout is the protocol on some of
        // these subcommands, and injecting a panic line into a frame stream
        // would corrupt the very thing being debugged.
        eprintln!(
            "rmux-agent panic: {message}\n  subcommand: {command}\n  at: {location}\n  thread: {who}"
        );
        previous(info);
    }));
}
