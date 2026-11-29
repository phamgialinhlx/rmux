//! Hibernation: end an agent session's process to give its memory back, and
//! bring the same conversation back when the session is opened again.
//!
//! A coding agent holds hundreds of megabytes to a few gigabytes for as long as
//! its session lives, and a dev box collects sessions for projects nobody is
//! touching this week. Hibernating one **ends the process** and records what is
//! needed to resume it in `~/.rmux/hibernated.json` (`0600`): the session name,
//! its kind and folder, the line it was launched with, the **conversation** it
//! was on, and the credential set it was bound to (names only — never a value).
//!
//! **Waking is creating the session again under the same name.** Whatever
//! creates it — the app opening the pane, the phone, `rmux attach`, `rmux wake`
//! — reaches a daemon's `open_slot` with a name no daemon holds, and the daemon
//! finds the record and starts the agent *resumed* (`claude --resume <id>`,
//! `codex resume <id>`, `pi --session-id <id>`) rather than fresh. So nothing
//! that attaches needs to know hibernation exists, and the session comes back on
//! whichever agent build is newest on the host.
//!
//! - **Agents only.** A shell's state (its cwd, its environment, a running
//!   program) cannot be resumed, so a terminal is refused rather than silently
//!   replaced with a new shell.
//! - **No conversation, no hibernation.** A session whose conversation cannot
//!   be found is refused — ending it would lose work that could not come back.
//! - **The record is written before the kill.** If the kill fails the session
//!   is still running and the record is ignored (a live name always wins); if
//!   the record failed, nothing is killed.
//! - **Restart is hibernate-then-wake.** The app's RESTART hibernates and then
//!   starts the pane with its own launch line, so the session comes back with
//!   the app's current settings (rendering, permissions, profile, role) on the
//!   conversation the record names.
//! - **Auto-hibernate runs in the daemon** (`auto_tick`), so it works with the
//!   app closed. Only Claude and pi (they publish an authoritative status) that
//!   are idle, unattached, idle for the configured hours, and not on the
//!   never-hibernate list. Off until the operator sets hours.

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::protocol::Binding;

/// Which agent a session runs — the only ones that can hibernate.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Kind {
    Claude,
    Codex,
    Pi,
}

impl Kind {
    pub fn as_str(self) -> &'static str {
        match self {
            Kind::Claude => "claude",
            Kind::Codex => "codex",
            Kind::Pi => "pi",
        }
    }
}

/// One hibernated session.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Record {
    pub name: String,
    pub kind: Kind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// The line it was launched with; a wake with no line of its own resumes
    /// from this one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    pub conversation: String,
    /// Unix seconds.
    pub hibernated_at: u64,
    /// Resident memory of its process tree when it was ended, in bytes — what
    /// hibernating it gave back.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory: Option<u64>,
    /// `manual`, `auto` or `restart`.
    pub reason: String,
    /// The credential set it was bound to. Names only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub binding: Option<Binding>,
}

/// `~/.rmux/hibernate.json`: the operator's settings. Not a secret, but kept
/// `0600` like everything else in `~/.rmux`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Config {
    /// Hibernate an idle, unattached agent session after this many hours.
    /// `None` is off — the default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub after_hours: Option<u32>,
    /// Sessions never hibernated automatically (manual hibernation still works).
    #[serde(default)]
    pub never: BTreeSet<String>,
}

fn rmux_dir() -> Option<PathBuf> {
    Some(dirs::home_dir()?.join(".rmux"))
}

fn records_path() -> Option<PathBuf> {
    Some(rmux_dir()?.join("hibernated.json"))
}

fn config_path() -> Option<PathBuf> {
    Some(rmux_dir()?.join("hibernate.json"))
}

/// Write `0600` in a `0700` directory, temp-then-rename, so a reader never sees
/// half a file.
fn write_private(path: &std::path::Path, text: &str) -> std::io::Result<()> {
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        }
    }
    let temp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    std::fs::write(&temp, text)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o600))?;
    }
    std::fs::rename(&temp, path)
}

/// An exclusive lock over both files, so a CLI hibernate, a daemon wake and an
/// auto tick never interleave a read-modify-write.
struct Lock(#[allow(dead_code)] Option<std::fs::File>);

fn lock() -> Lock {
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        use std::os::unix::io::AsRawFd;
        let Some(dir) = rmux_dir() else { return Lock(None) };
        let _ = std::fs::create_dir_all(&dir);
        let Ok(file) = std::fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .open(dir.join("hibernate.lock"))
        else {
            return Lock(None);
        };
        // SAFETY: a valid open descriptor; released when the file closes.
        unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX) };
        Lock(Some(file))
    }
    #[cfg(not(unix))]
    Lock(None)
}

fn load_records() -> Vec<Record> {
    records_path()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn save_records(records: &[Record]) -> std::io::Result<()> {
    let Some(path) = records_path() else { return Ok(()) };
    write_private(&path, &serde_json::to_string_pretty(records).unwrap_or_else(|_| "[]".into()))
}

/// Every hibernated session.
pub fn records() -> Vec<Record> {
    let _l = lock();
    load_records()
}

/// The names of hibernated sessions — what prune and liveness checks must
/// treat as still existing.
pub fn names() -> Vec<String> {
    records().into_iter().map(|r| r.name).collect()
}

fn put(record: Record) -> std::io::Result<()> {
    let _l = lock();
    let mut all = load_records();
    all.retain(|r| r.name != record.name);
    all.push(record);
    save_records(&all)
}

/// Remove and return the record for `name` — the daemon's half of a wake.
pub fn take(name: &str) -> Option<Record> {
    let _l = lock();
    let mut all = load_records();
    let at = all.iter().position(|r| r.name == name)?;
    let record = all.remove(at);
    save_records(&all).ok()?;
    Some(record)
}

/// Put a record back after a wake failed, so the conversation is not lost.
pub fn restore(record: Record) {
    let _ = put(record);
}

/// Forget a hibernated session without waking it (`rmux hibernate forget`).
pub fn forget(name: &str) -> bool {
    take(name).is_some()
}

pub fn config() -> Config {
    config_path()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

pub fn save_config(config: &Config) -> std::io::Result<()> {
    let _l = lock();
    let Some(path) = config_path() else { return Ok(()) };
    write_private(&path, &serde_json::to_string_pretty(config).unwrap_or_else(|_| "{}".into()))
}

// ── processes ────────────────────────────────────────────────────────────────

/// One row of `ps`: parent, resident kilobytes, percent of one CPU.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Proc {
    pub ppid: u32,
    pub rss_kb: u64,
    pub cpu: f32,
}

/// Every process on the host, from `ps` — the same flags work on Linux
/// (procps) and macOS.
pub fn process_table() -> HashMap<u32, Proc> {
    let out = std::process::Command::new("ps")
        .args(["-eo", "pid=,ppid=,rss=,pcpu="])
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).into_owned())
        .unwrap_or_default();
    parse_ps(&out)
}

pub fn parse_ps(text: &str) -> HashMap<u32, Proc> {
    let mut out = HashMap::new();
    for row in text.lines() {
        let mut f = row.split_whitespace();
        if let (Some(pid), Some(ppid), Some(rss), Some(cpu)) = (f.next(), f.next(), f.next(), f.next())
            && let (Ok(pid), Ok(ppid), Ok(rss_kb)) = (pid.parse(), ppid.parse(), rss.parse())
        {
            out.insert(pid, Proc { ppid, rss_kb, cpu: cpu.parse().unwrap_or(0.0) });
        }
    }
    out
}

/// `pid` and every process below it.
pub fn tree(table: &HashMap<u32, Proc>, pid: u32) -> Vec<u32> {
    let mut children: HashMap<u32, Vec<u32>> = HashMap::new();
    for (&p, row) in table {
        children.entry(row.ppid).or_default().push(p);
    }
    let mut out = Vec::new();
    let mut stack = vec![pid];
    // Bounded by the table: a malformed cycle cannot loop for ever.
    while let Some(p) = stack.pop() {
        if out.contains(&p) || out.len() > table.len() {
            continue;
        }
        out.push(p);
        if let Some(kids) = children.get(&p) {
            stack.extend(kids.iter().copied());
        }
    }
    out
}

/// Resident bytes and CPU percent of a whole process tree. A coding agent is
/// rarely one process — Node, a native helper, MCP servers, the shells and
/// test runners it started — so the session's own pid alone undercounts badly.
pub fn tree_usage(table: &HashMap<u32, Proc>, pid: u32) -> (u64, f32) {
    tree(table, pid).iter().filter_map(|p| table.get(p)).fold((0, 0.0), |(m, c), r| (m + r.rss_kb * 1024, c + r.cpu))
}

/// The folder a process is working in (procfs; `None` elsewhere).
pub fn cwd_of(pid: u32) -> Option<String> {
    std::fs::read_link(format!("/proc/{pid}/cwd")).ok().map(|p| p.to_string_lossy().into_owned())
}

// ── which agent, which conversation ─────────────────────────────────────────

/// The agent a session runs, from its name (rmux's own prefixes) or else the
/// program its launch line runs.
pub fn kind_of(name: &str, command: Option<&str>) -> Option<Kind> {
    if name.starts_with("claude-") {
        return Some(Kind::Claude);
    }
    if name.starts_with("codex-") {
        return Some(Kind::Codex);
    }
    if name.starts_with("pi-") {
        return Some(Kind::Pi);
    }
    let program = command?
        .split_whitespace()
        .find(|w| !w.contains('=') && *w != "exec")?
        .rsplit('/')
        .next()?;
    match program {
        "claude" => Some(Kind::Claude),
        "codex" => Some(Kind::Codex),
        "pi" => Some(Kind::Pi),
        _ => None,
    }
}

/// The conversation a session is on, from the agent's own records.
pub fn conversation(kind: Kind, pids: &[u32], command: Option<&str>, cwd: Option<&str>, age_secs: u64) -> Option<String> {
    let home = dirs::home_dir()?;
    match kind {
        Kind::Claude => pids
            .iter()
            .find_map(|&p| crate::fallback::conversation_of_pid(&home, p))
            .or_else(|| command.and_then(crate::fallback::conversation_of_line)),
        Kind::Pi => {
            let statuses = crate::status::snapshot();
            pids.iter().find_map(|&p| {
                statuses.iter().find(|s| s.pid == Some(p) && s.status != "gone").map(|s| s.session_id.clone())
            })
        }
        Kind::Codex => pids
            .iter()
            .find_map(|&p| codex_rollout_of_pid(p))
            .or_else(|| codex_rollout_since(&home, cwd?, age_secs)),
    }
}

/// `rollout-<date>-<uuid>.jsonl` → `<uuid>`.
pub fn rollout_id(file_name: &str) -> Option<String> {
    let stem = file_name.strip_prefix("rollout-")?.strip_suffix(".jsonl")?;
    let id = stem.get(stem.len().checked_sub(36)?..)?;
    (id.len() == 36 && id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')).then(|| id.to_owned())
}

/// Codex keeps its rollout file open while it runs; procfs names it.
fn codex_rollout_of_pid(pid: u32) -> Option<String> {
    std::fs::read_dir(format!("/proc/{pid}/fd")).ok()?.flatten().find_map(|fd| {
        let target = std::fs::read_link(fd.path()).ok()?;
        rollout_id(target.file_name()?.to_str()?)
    })
}

/// Fallback: the newest rollout recorded in `cwd` since the session started.
fn codex_rollout_since(home: &std::path::Path, cwd: &str, age_secs: u64) -> Option<String> {
    let root = std::env::var_os("CODEX_HOME").map(PathBuf::from).unwrap_or_else(|| home.join(".codex")).join("sessions");
    let since = std::time::SystemTime::now().checked_sub(std::time::Duration::from_secs(age_secs + 60))?;
    let mut best: Option<(std::time::SystemTime, String)> = None;
    let mut stack = vec![(root, 0u8)];
    while let Some((dir, depth)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        for e in entries.flatten() {
            let path = e.path();
            if path.is_dir() {
                if depth < 4 {
                    stack.push((path, depth + 1));
                }
                continue;
            }
            let Some(id) = path.file_name().and_then(|n| n.to_str()).and_then(rollout_id) else { continue };
            let Ok(modified) = e.metadata().and_then(|m| m.modified()) else { continue };
            if modified < since || best.as_ref().is_some_and(|(t, _)| *t >= modified) {
                continue;
            }
            // Only the first line: `session_meta` carries the folder.
            let Ok(file) = std::fs::File::open(&path) else { continue };
            let mut first = String::new();
            let _ = std::io::BufRead::read_line(&mut std::io::BufReader::new(file), &mut first);
            let in_cwd = serde_json::from_str::<serde_json::Value>(&first).ok().is_some_and(|v| {
                v.pointer("/payload/cwd").and_then(|c| c.as_str()) == Some(cwd)
            });
            if in_cwd {
                best = Some((modified, id));
            }
        }
    }
    best.map(|(_, id)| id)
}

// ── hibernate ────────────────────────────────────────────────────────────────

/// What `hibernate` refused, in words for the operator.
#[derive(Debug)]
pub struct Refused(pub String);

impl std::fmt::Display for Refused {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}

/// Hibernate the running session `name`.
///
/// `force` hibernates it even with a client attached (the app does this for its
/// own pane, which it has already let go of; a phone still looking at it gets
/// the session's end).
pub async fn hibernate(name: &str, force: bool, reason: &str) -> Result<Record, Refused> {
    let all = crate::attach::list().await.map_err(|e| Refused(e.to_string()))?;
    let Some(s) = all.iter().find(|s| s.name == name) else {
        return Err(Refused(if names().iter().any(|n| n == name) {
            format!("{name} is already hibernated")
        } else {
            format!("no running session named {name}")
        }));
    };
    if s.attached && !force {
        return Err(Refused(format!(
            "{name} is open in a window; close its pane first, or hibernate it from rmux"
        )));
    }
    let kind = kind_of(name, s.command.as_deref()).ok_or_else(|| {
        Refused(format!(
            "{name} is not a Claude, Codex or pi session; a shell cannot be resumed, so it is not hibernated"
        ))
    })?;
    let pid = s.pid.ok_or_else(|| Refused(format!("{name} has no process to end")))?;
    let table = process_table();
    let pids = tree(&table, pid);
    let cwd = pids.iter().find_map(|&p| cwd_of(p));
    let conversation = conversation(kind, &pids, s.command.as_deref(), cwd.as_deref(), s.age_seconds).ok_or_else(|| {
        Refused(format!(
            "could not find which conversation {name} is on, so it could not be resumed; it was left running"
        ))
    })?;
    let binding = crate::attach::binding_anywhere(name).await.and_then(|r| r.binding);
    let record = Record {
        name: name.to_owned(),
        kind,
        cwd,
        command: s.command.clone(),
        conversation,
        hibernated_at: crate::fallback::now(),
        memory: Some(tree_usage(&table, pid).0),
        reason: reason.to_owned(),
        binding,
    };
    put(record.clone()).map_err(|e| Refused(format!("could not record {name} for waking: {e}; it was left running")))?;
    if let Err(e) = crate::attach::kill(name).await {
        // Still running: the record is harmless (a live name wins) but stale.
        forget(name);
        return Err(Refused(format!("could not end {name}: {e}")));
    }
    // Wait for it to leave the list, so a wake right after (RESTART) creates
    // rather than reattaching to the process on its way out.
    for _ in 0..50 {
        let still = crate::attach::list().await.map(|l| l.iter().any(|x| x.name == name)).unwrap_or(false);
        if !still {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    }
    reap(&pids).await;
    Ok(record)
}

/// Make sure every process the session had is gone.
///
/// Ending a session signals its own process (and the terminal's hangup reaches
/// its foreground group), but what an agent started in the background — an MCP
/// server, a dev server, a test runner — can outlive it and keep the very
/// memory hibernation exists to free. Measured on a Linux host: the session
/// left the list while a child holding 60 MB kept running.
///
/// Only the pids measured as this session's tree before it was ended, never
/// pid 0/1 or this process: a grace period for a clean exit, then TERM, then
/// KILL for what still refuses.
#[cfg(not(unix))]
async fn reap(_pids: &[u32]) {}

/// Running, and not a zombie: a process that has exited but not been reaped
/// yet holds no memory, and signalling it again does nothing.
#[cfg(unix)]
fn running(pid: u32) -> bool {
    if !crate::status::pid_alive(pid) {
        return false;
    }
    // `/proc/<pid>/stat`: "pid (comm) S …" — the state follows the last ')'.
    match std::fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => stat.rsplit_once(')').and_then(|(_, rest)| rest.split_whitespace().next()) != Some("Z"),
        Err(_) => true,
    }
}

#[cfg(unix)]
async fn reap(pids: &[u32]) {
    let me = std::process::id();
    let pids: Vec<u32> = pids.iter().copied().filter(|&p| p > 1 && p != me).collect();
    let alive = || pids.iter().copied().filter(|&p| running(p)).collect::<Vec<u32>>();
    let settle = |tries: u32| async move {
        for _ in 0..tries {
            if alive().is_empty() {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        }
        false
    };
    if settle(20).await {
        return;
    }
    for sig in [libc::SIGTERM, libc::SIGKILL] {
        for p in alive() {
            // SAFETY: plain kill(2) on a pid we measured as this session's.
            unsafe { libc::kill(p as libc::pid_t, sig) };
        }
        if settle(30).await {
            return;
        }
    }
}

/// The line a woken session starts with.
///
/// The client's own line when it brought one of the session's kind (the app:
/// its current rendering, permissions and role flags), else the line it was
/// hibernated with — either way resumed on the recorded conversation.
pub fn wake_line(record: &Record, client: Option<&str>) -> Option<String> {
    let client = client.filter(|l| kind_of("", Some(l)) == Some(record.kind));
    let base = client.or(record.command.as_deref())?;
    rmux_claude_core::fallback::resume_for(record.kind.as_str(), base, &record.conversation)
}

// ── auto-hibernate ──────────────────────────────────────────────────────────

/// Milliseconds or seconds → seconds. Claude writes milliseconds.
fn to_secs(t: u64) -> u64 {
    if t > 100_000_000_000 { t / 1000 } else { t }
}

/// Which sessions are due, given everything already read. Pure, so the rule is
/// testable without a host.
pub fn due(
    config: &Config,
    sessions: &[crate::protocol::SessionSummary],
    statuses: &[crate::status::Snapshot],
    table: &HashMap<u32, Proc>,
    now: u64,
) -> Vec<String> {
    let Some(hours) = config.after_hours.filter(|h| *h > 0) else { return Vec::new() };
    let limit = u64::from(hours) * 3600;
    sessions
        .iter()
        .filter(|s| !s.attached && !config.never.contains(&s.name))
        .filter(|s| matches!(kind_of(&s.name, s.command.as_deref()), Some(Kind::Claude | Kind::Pi)))
        .filter(|s| s.age_seconds >= limit)
        .filter(|s| {
            let Some(pid) = s.pid else { return false };
            let pids = tree(table, pid);
            // Its own status, reported by the agent: idle, and idle for long
            // enough. No status means no judgement — never guessed.
            statuses.iter().any(|st| {
                st.pid.is_some_and(|p| pids.contains(&p))
                    && st.status == "idle"
                    && st.updated_at.is_some_and(|t| now.saturating_sub(to_secs(t)) >= limit)
            })
        })
        .map(|s| s.name.clone())
        .collect()
}

/// One pass of auto-hibernation. Called from the daemon's monitor.
pub async fn auto_tick() {
    let config = config();
    if config.after_hours.is_none() {
        return;
    }
    let Ok(sessions) = crate::attach::list().await else { return };
    let statuses = crate::status::snapshot();
    let table = process_table();
    for name in due(&config, &sessions, &statuses, &table, crate::fallback::now()) {
        match hibernate(&name, false, "auto").await {
            Ok(r) => eprintln!("rmux-agent: hibernated {name} after {}h idle ({} MB)", config.after_hours.unwrap_or(0), r.memory.unwrap_or(0) >> 20),
            Err(e) => eprintln!("rmux-agent: did not hibernate {name}: {e}"),
        }
    }
}

/// Sessions to report for an overview: name → (memory, cpu, cwd).
pub fn usage_by_session(
    sessions: &[crate::protocol::SessionSummary],
    table: &HashMap<u32, Proc>,
) -> BTreeMap<String, (u64, f32, Option<String>)> {
    sessions
        .iter()
        .filter_map(|s| {
            let pid = s.pid?;
            let (m, c) = tree_usage(table, pid);
            let cwd = tree(table, pid).into_iter().find_map(cwd_of);
            Some((s.name.clone(), (m, c, cwd)))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::SessionSummary;

    fn summary(name: &str, pid: u32, attached: bool, age: u64, command: &str) -> SessionSummary {
        SessionSummary { name: name.into(), pid: Some(pid), age_seconds: age, attached, command: Some(command.into()) }
    }

    fn status(pid: u32, st: &str, at: u64) -> crate::status::Snapshot {
        crate::status::Snapshot {
            session_id: format!("conv-{pid}"),
            cwd: None,
            pid: Some(pid),
            status: st.into(),
            updated_at: Some(at),
            agent: None,
        }
    }

    #[test]
    fn a_tree_counts_every_descendant() {
        let t = parse_ps("10 1 100 1.0\n11 10 200 2.5\n12 11 300 0\n20 1 999 9\n");
        let (mem, cpu) = tree_usage(&t, 10);
        assert_eq!(mem, 600 * 1024);
        assert!((cpu - 3.5).abs() < 0.01);
        let mut pids = tree(&t, 10);
        pids.sort();
        assert_eq!(pids, [10, 11, 12]);
    }

    #[test]
    fn only_agents_are_hibernatable() {
        assert_eq!(kind_of("claude-x", None), Some(Kind::Claude));
        assert_eq!(kind_of("codex-x", None), Some(Kind::Codex));
        assert_eq!(kind_of("pi-x", None), Some(Kind::Pi));
        assert_eq!(kind_of("qa", Some("CLAUDE_CODE_NO_FLICKER=1 claude --model sonnet")), Some(Kind::Claude));
        assert_eq!(kind_of("term-1", None), None);
        assert_eq!(kind_of("term-1", Some("vim notes")), None);
    }

    #[test]
    fn rollout_names_give_their_id() {
        assert_eq!(
            rollout_id("rollout-2026-11-15T10-00-00-0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b.jsonl").as_deref(),
            Some("0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b")
        );
        assert_eq!(rollout_id("notes.jsonl"), None);
    }

    #[test]
    fn auto_hibernates_only_what_is_idle_unattached_and_old() {
        let now = 1_800_000_000u64;
        let day = 86_400;
        let table = parse_ps("100 1 1 0\n101 100 1 0\n200 1 1 0\n300 1 1 0\n400 1 1 0\n500 1 1 0\n600 1 1 0\n");
        let sessions = vec![
            summary("claude-idle", 100, false, 2 * day, "claude"),
            summary("claude-open", 200, true, 2 * day, "claude"),
            summary("claude-busy", 300, false, 2 * day, "claude"),
            summary("claude-recent", 400, false, 2 * day, "claude"),
            summary("term-old", 500, false, 9 * day, "bash"),
            summary("claude-kept", 600, false, 2 * day, "claude"),
        ];
        let statuses = vec![
            // Reported by the agent's child, in milliseconds.
            status(101, "idle", (now - 30 * 3600) * 1000),
            status(200, "idle", now - 30 * 3600),
            status(300, "busy", now - 30 * 3600),
            status(400, "idle", now - 3600),
            status(600, "idle", now - 30 * 3600),
        ];
        let mut config = Config { after_hours: Some(24), never: BTreeSet::new() };
        config.never.insert("claude-kept".into());
        assert_eq!(due(&config, &sessions, &statuses, &table, now), ["claude-idle"]);
        // Off means nothing, however idle.
        assert!(due(&Config::default(), &sessions, &statuses, &table, now).is_empty());
    }

    #[test]
    fn a_wake_resumes_with_the_client_s_line_when_it_brought_one() {
        let r = Record {
            name: "claude-a".into(),
            kind: Kind::Claude,
            cwd: None,
            command: Some("CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 claude 'first prompt'".into()),
            conversation: "abc-123".into(),
            hibernated_at: 0,
            memory: None,
            reason: "manual".into(),
            binding: None,
        };
        // The app's current line wins (fullscreen now), on the recorded conversation.
        let line = wake_line(&r, Some("CLAUDE_CODE_NO_FLICKER=1 claude --resume old-id --dangerously-skip-permissions")).unwrap();
        assert_eq!(line, "CLAUDE_CODE_NO_FLICKER=1 claude --resume abc-123 --dangerously-skip-permissions");
        // No line from the client (`rmux attach`): the recorded one, without its prompt.
        assert_eq!(wake_line(&r, None).unwrap(), "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 claude --resume abc-123");
        // A shell line from a client is not the session's own.
        assert_eq!(wake_line(&r, Some("bash")).unwrap(), "CLAUDE_CODE_DISABLE_ALTERNATE_SCREEN=1 claude --resume abc-123");
    }
}
