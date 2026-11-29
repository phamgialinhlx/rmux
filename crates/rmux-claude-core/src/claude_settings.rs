//! Reconcile the operator's Claude Code settings on a host, idempotently, each
//! time an rmux client spawns a Claude session — the "Puppet on connect" model.
//!
//! rmux enforces a small, fixed set of keys so that Claude-under-rmux behaves the
//! way the operator asked for once, on every host, without their editing
//! `settings.json` on each machine:
//!
//!  - **the `rmux` orchestration CLI is auto-approved** (`permissions.allow`), so
//!    a session talking to another session does not stop on a permission prompt —
//!    the whole point of orchestration is that it does not need a human per step;
//!  - **Claude's commit/PR attribution is removed** (`attribution.commit` /
//!    `.pr` emptied, `.sessionUrl` off);
//!  - **non-essential traffic is off** (`env`): the umbrella
//!    `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, plus telemetry, error reporting
//!    and the feedback/survey commands, so nothing is sent to Claude Code's
//!    telemetry endpoints.
//!
//! ## The folder-trust dialog, and why it is a *different* file
//!
//! There is a second reconcile, [`reconcile_trust`], and it writes a *different*
//! file for a reason worth stating. When Claude Code starts in a directory it has
//! not seen, it draws a blocking "Do you trust the files in this folder?" dialog
//! (the "Quick safety check" prompt). An orchestrator that spawns a child Claude
//! in a fresh folder cannot answer it — the child sits blocked, and rmux's whole
//! orchestration story is a parent driving a child without a human per step.
//!
//! Trust is **not** a `settings.json` key and there is no global switch for it
//! (confirmed against code.claude.com/docs: the only lever is a *per-folder* flag
//! `projects["<path>"].hasTrustDialogAccepted` in `~/.claude.json`, keyed by the
//! git repo root inside a repo or the folder itself outside one). rmux cannot
//! switch the child to headless `claude -p` — which would skip the dialog — because
//! it deliberately runs the real interactive TUI for slash-command parity. So the
//! only path is to pre-write that per-folder flag for the session's own directory
//! **before** the child launches, which [`reconcile_trust`] does, resolving the
//! directory to its repo root first (the daemon does that resolution; the merge
//! here is pure). One limitation is Claude's own: a session started in the user's
//! *home* directory is a special case Claude refuses to persist trust for, so the
//! dialog can still appear there — spawn children in a project directory, not `$HOME`.
//!
//! ## What it will not touch
//!
//! Only the managed keys above. Everything else in the file is the operator's and
//! survives a `serde_json` round trip untouched, and the file is rewritten **only
//! when a managed key is actually missing or wrong** — so a watcher on `~/.claude`
//! sees no churn on every spawn (the same rule `skill` follows). `permissions.allow`
//! is *merged* (our two entries added if absent, nothing removed); the operator's
//! other allow rules, env vars and settings are left in place.
//!
//! A file that is present but not valid JSON, or whose root is not an object, is
//! **left alone** — rmux does not rewrite a config it cannot safely parse, and
//! Claude Code would reject such a file anyway. A missing file is created.
//!
//! ## Why data retention is not here
//!
//! The operator asked for "lowest data retention", and that is deliberately *not*
//! enforced, because no client setting controls it. Server-side retention is an
//! account/organisation policy (consumer 30 days with training off / 5 years on;
//! commercial 30 days; zero-data-retention is Enterprise-only and enabled by
//! Anthropic, not by any flag a client can write). The one *local* lever,
//! `cleanupPeriodDays`, deletes exactly the `~/.claude/projects/*.jsonl`
//! transcripts rmux reads for its transcript view and fallback detection — so
//! forcing it low would break rmux's own features. Turning the feedback/survey
//! commands off (above) is what actually stops transcripts being uploaded, which
//! is the real privacy lever a client has.
//!
//! Best-effort, like [`crate::skill`] and [`crate::pi`]: a host where the file
//! cannot be read or written still runs Claude, only without these defaults.

use serde_json::{Map, Value};
use std::path::PathBuf;

/// `permissions.allow` entries that auto-approve the `rmux` orchestration CLI.
///
/// Two forms, because a Bash allow rule matches the *command text* Claude writes,
/// not the resolved program (the docs' own `Bash(curl *)` ≠ `/usr/bin/curl`
/// example). rmux puts `~/.rmux/bin/rmux` first on a session's PATH, so Claude
/// almost always writes the bare word — but if it ever writes the shim's path,
/// that form is covered too. `rmux *` (the space form the permission dialog
/// itself writes) also matches a bare `rmux` with no arguments.
const ALLOW: &[&str] = &["Bash(rmux *)", "Bash(~/.rmux/bin/rmux *)"];

/// `env` entries that turn Claude Code's non-essential traffic off. Values are
/// presence-based: `"1"` is on; the way to turn one *off* is to remove the key,
/// never to write `"0"` (which Claude Code still reads as set). We only ever add.
const ENV: &[(&str, &str)] = &[
    // The umbrella: auto-update checks, telemetry, error reporting, `/feedback`,
    // release-note fetches and PR status checks. Does not touch model API traffic.
    ("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC", "1"),
    // Belt-and-suspenders, so an operator reading the file sees intent plainly and
    // a future Claude that unbundles the umbrella still has each one off.
    ("DISABLE_TELEMETRY", "1"),
    ("DISABLE_ERROR_REPORTING", "1"),
    ("DISABLE_FEEDBACK_COMMAND", "1"),
    ("CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY", "1"),
];

/// Where Claude Code reads user settings: `$CLAUDE_CONFIG_DIR/settings.json` when
/// that is set, else `~/.claude/settings.json`.
pub fn settings_path(home: &str) -> PathBuf {
    if let Ok(dir) = std::env::var("CLAUDE_CONFIG_DIR") {
        let dir = dir.trim();
        if !dir.is_empty() {
            return PathBuf::from(dir).join("settings.json");
        }
    }
    PathBuf::from(home.trim_end_matches('/')).join(".claude/settings.json")
}

/// What [`reconcile`] did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Reconcile {
    /// The file was missing and was created with the managed keys.
    Written,
    /// A managed key was missing or wrong; the file was updated in place.
    Updated,
    /// Every managed key already had its value; nothing was touched.
    Current,
    /// The file is present but not valid JSON object; left alone.
    KeptUnparseable,
}

/// Ensure the managed keys are present and correct in `root`, preserving
/// everything else. Returns whether anything changed. Pure (no I/O) so the merge
/// is tested directly.
fn apply(root: &mut Map<String, Value>) -> bool {
    let mut changed = false;

    // permissions.allow — merge, never replace. Add each managed rule that is not
    // already present verbatim; leave the operator's other rules untouched.
    let permissions = root
        .entry("permissions")
        .or_insert_with(|| Value::Object(Map::new()));
    if !permissions.is_object() {
        *permissions = Value::Object(Map::new());
        changed = true;
    }
    let permissions = permissions.as_object_mut().expect("just ensured object");
    let allow = permissions
        .entry("allow")
        .or_insert_with(|| Value::Array(Vec::new()));
    if !allow.is_array() {
        *allow = Value::Array(Vec::new());
        changed = true;
    }
    let allow = allow.as_array_mut().expect("just ensured array");
    for &rule in ALLOW {
        let present = allow.iter().any(|v| v.as_str() == Some(rule));
        if !present {
            allow.push(Value::String(rule.to_owned()));
            changed = true;
        }
    }

    // attribution — enforce removal. Empty commit/pr strings hide the trailer and
    // the PR body; sessionUrl off drops the claude.ai link. We set these to our
    // values whenever they differ, which is the "Puppet enforces desired state"
    // behaviour the operator asked for.
    let attribution = root
        .entry("attribution")
        .or_insert_with(|| Value::Object(Map::new()));
    if !attribution.is_object() {
        *attribution = Value::Object(Map::new());
        changed = true;
    }
    let attribution = attribution.as_object_mut().expect("just ensured object");
    changed |= set_if_diff(attribution, "commit", Value::String(String::new()));
    changed |= set_if_diff(attribution, "pr", Value::String(String::new()));
    changed |= set_if_diff(attribution, "sessionUrl", Value::Bool(false));

    // env — add each managed variable if absent or different; keep the rest.
    let env = root.entry("env").or_insert_with(|| Value::Object(Map::new()));
    if !env.is_object() {
        *env = Value::Object(Map::new());
        changed = true;
    }
    let env = env.as_object_mut().expect("just ensured object");
    for &(k, v) in ENV {
        changed |= set_if_diff(env, k, Value::String(v.to_owned()));
    }

    changed
}

/// Set `map[key] = value` unless it is already exactly that. Returns whether it
/// changed.
fn set_if_diff(map: &mut Map<String, Value>, key: &str, value: Value) -> bool {
    if map.get(key) == Some(&value) {
        return false;
    }
    map.insert(key.to_owned(), value);
    true
}

/// Reconcile the Claude Code settings at the user's config path. Best-effort;
/// see the module note.
pub fn reconcile(home: &str) -> std::io::Result<Reconcile> {
    reconcile_at(&settings_path(home))
}

/// [`reconcile`] at an explicit path — same rules.
pub fn reconcile_at(path: &std::path::Path) -> std::io::Result<Reconcile> {
    let (mut root, missing) = match std::fs::read_to_string(path) {
        Ok(text) if text.trim().is_empty() => (Map::new(), false),
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(map)) => (map, false),
            // Valid JSON but not an object, or not JSON at all: not ours to
            // rewrite. Claude Code would reject it; leave it for the operator.
            _ => return Ok(Reconcile::KeptUnparseable),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (Map::new(), true),
        Err(e) => return Err(e),
    };

    let changed = apply(&mut root);
    if !changed {
        return Ok(Reconcile::Current);
    }

    // Pretty, strict JSON (Claude Code rejects comments and trailing commas), with
    // a trailing newline like an edited file. Temp-then-rename so Claude reading
    // the file mid-write never loads half a document.
    let mut text = serde_json::to_string_pretty(&Value::Object(root))
        .map_err(std::io::Error::other)?;
    text.push('\n');
    let dir = path
        .parent()
        .ok_or_else(|| std::io::Error::other("no parent directory"))?;
    std::fs::create_dir_all(dir)?;
    let temp = dir.join(format!(".settings.json.{}.tmp", std::process::id()));
    std::fs::write(&temp, text.as_bytes())?;
    std::fs::rename(&temp, path)?;
    Ok(if missing { Reconcile::Written } else { Reconcile::Updated })
}

/// Where Claude Code records per-folder trust: `$CLAUDE_CONFIG_DIR/.claude.json`
/// when that is set, else `~/.claude.json`. This is a *different* file from
/// [`settings_path`] — trust is not a settings key (see the module note).
pub fn trust_path(home: &str) -> PathBuf {
    if let Ok(dir) = std::env::var("CLAUDE_CONFIG_DIR") {
        let dir = dir.trim();
        if !dir.is_empty() {
            return PathBuf::from(dir).join(".claude.json");
        }
    }
    PathBuf::from(home.trim_end_matches('/')).join(".claude.json")
}

/// Mark `project` as trusted in `root`, preserving everything else. Returns
/// whether anything changed. Pure (no I/O) so the merge is tested directly.
///
/// `project` is the absolute path Claude keys trust by — the git repo root inside
/// a repository, or the folder itself outside one. The caller resolves that; this
/// only sets `projects[project].hasTrustDialogAccepted = true`.
fn apply_trust(root: &mut Map<String, Value>, project: &str) -> bool {
    let mut changed = false;

    let projects = root
        .entry("projects")
        .or_insert_with(|| Value::Object(Map::new()));
    if !projects.is_object() {
        *projects = Value::Object(Map::new());
        changed = true;
    }
    let projects = projects.as_object_mut().expect("just ensured object");

    let entry = projects
        .entry(project.to_owned())
        .or_insert_with(|| Value::Object(Map::new()));
    if !entry.is_object() {
        *entry = Value::Object(Map::new());
        changed = true;
    }
    let entry = entry.as_object_mut().expect("just ensured object");
    changed |= set_if_diff(entry, "hasTrustDialogAccepted", Value::Bool(true));

    changed
}

/// Pre-accept the folder-trust dialog for `project` in `~/.claude.json`, so a
/// spawned Claude session there is not blocked on the "trust this folder" prompt.
/// Best-effort; see the module note. `project` must already be resolved to the
/// path Claude keys by (the repo root, or the folder outside a repo).
pub fn reconcile_trust(home: &str, project: &str) -> std::io::Result<Reconcile> {
    reconcile_trust_at(&trust_path(home), project)
}

/// [`reconcile_trust`] at an explicit path — same rules.
///
/// `~/.claude.json` holds credentials, so a newly created file is written `0600`
/// and an existing file keeps the mode it had; everything already in it survives
/// the round trip untouched and the file is rewritten only when the trust flag is
/// actually missing. An unparseable or non-object file is left alone.
pub fn reconcile_trust_at(path: &std::path::Path, project: &str) -> std::io::Result<Reconcile> {
    let (mut root, missing) = match std::fs::read_to_string(path) {
        Ok(text) if text.trim().is_empty() => (Map::new(), false),
        Ok(text) => match serde_json::from_str::<Value>(&text) {
            Ok(Value::Object(map)) => (map, false),
            _ => return Ok(Reconcile::KeptUnparseable),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => (Map::new(), true),
        Err(e) => return Err(e),
    };

    if !apply_trust(&mut root, project) {
        return Ok(Reconcile::Current);
    }

    let mut text = serde_json::to_string_pretty(&Value::Object(root))
        .map_err(std::io::Error::other)?;
    text.push('\n');
    let dir = path
        .parent()
        .ok_or_else(|| std::io::Error::other("no parent directory"))?;
    std::fs::create_dir_all(dir)?;
    let temp = dir.join(format!(".claude.json.{}.tmp", std::process::id()));
    std::fs::write(&temp, text.as_bytes())?;
    // The file carries credentials: a new one is `0600`; an existing one keeps the
    // mode the operator (or Claude) set. Set it on the temp before the rename so
    // the file is never briefly world-readable under its real name.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(path)
            .map(|m| m.permissions().mode() & 0o777)
            .unwrap_or(0o600);
        let _ = std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(mode));
    }
    std::fs::rename(&temp, path)?;
    Ok(if missing { Reconcile::Written } else { Reconcile::Updated })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("rmux-settings-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("settings.json")
    }

    fn read(path: &std::path::Path) -> Value {
        serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
    }

    #[test]
    fn a_missing_file_is_written_with_every_managed_key() {
        let path = scratch("fresh");
        assert_eq!(reconcile_at(&path).unwrap(), Reconcile::Written);
        let v = read(&path);
        let allow = v["permissions"]["allow"].as_array().unwrap();
        assert!(allow.iter().any(|x| x == "Bash(rmux *)"));
        assert!(allow.iter().any(|x| x == "Bash(~/.rmux/bin/rmux *)"));
        assert_eq!(v["attribution"]["commit"], "");
        assert_eq!(v["attribution"]["pr"], "");
        assert_eq!(v["attribution"]["sessionUrl"], false);
        assert_eq!(v["env"]["CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC"], "1");
        assert_eq!(v["env"]["DISABLE_TELEMETRY"], "1");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_second_run_changes_nothing() {
        let path = scratch("idem");
        assert_eq!(reconcile_at(&path).unwrap(), Reconcile::Written);
        let before = std::fs::metadata(&path).unwrap().modified().unwrap();
        assert_eq!(reconcile_at(&path).unwrap(), Reconcile::Current);
        let after = std::fs::metadata(&path).unwrap().modified().unwrap();
        assert_eq!(before, after, "an already-current file is not rewritten");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn the_operators_own_keys_and_allow_rules_survive() {
        let path = scratch("preserve");
        std::fs::write(
            &path,
            r#"{
  "theme": "dark",
  "permissions": { "allow": ["Bash(git *)"], "deny": ["Bash(rm *)"] },
  "env": { "MY_VAR": "keep" }
}"#,
        )
        .unwrap();
        assert_eq!(reconcile_at(&path).unwrap(), Reconcile::Updated);
        let v = read(&path);
        // Untouched operator settings.
        assert_eq!(v["theme"], "dark");
        assert_eq!(v["permissions"]["deny"][0], "Bash(rm *)");
        assert_eq!(v["env"]["MY_VAR"], "keep");
        // Their allow rule is kept and ours is added.
        let allow = v["permissions"]["allow"].as_array().unwrap();
        assert!(allow.iter().any(|x| x == "Bash(git *)"));
        assert!(allow.iter().any(|x| x == "Bash(rmux *)"));
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn an_allow_rule_is_not_duplicated() {
        let path = scratch("dedupe");
        std::fs::write(&path, r#"{"permissions":{"allow":["Bash(rmux *)"]}}"#).unwrap();
        reconcile_at(&path).unwrap();
        let v = read(&path);
        let n = v["permissions"]["allow"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|x| *x == "Bash(rmux *)")
            .count();
        assert_eq!(n, 1, "the rule must not be added twice");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn an_operator_who_re_enabled_attribution_is_corrected() {
        // Puppet semantics: a managed key that drifted is set back.
        let path = scratch("enforce");
        std::fs::write(&path, r#"{"attribution":{"commit":"Co-Authored-By: x"}}"#).unwrap();
        assert_eq!(reconcile_at(&path).unwrap(), Reconcile::Updated);
        assert_eq!(read(&path)["attribution"]["commit"], "");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn an_unparseable_file_is_left_alone() {
        let path = scratch("broken");
        std::fs::write(&path, "{ this is not json").unwrap();
        assert_eq!(reconcile_at(&path).unwrap(), Reconcile::KeptUnparseable);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ this is not json");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_non_object_root_is_left_alone() {
        let path = scratch("array");
        std::fs::write(&path, "[1,2,3]").unwrap();
        assert_eq!(reconcile_at(&path).unwrap(), Reconcile::KeptUnparseable);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    // ---- folder trust (`~/.claude.json`) ----

    fn trust_scratch(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("rmux-trust-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join(".claude.json")
    }

    #[test]
    fn a_missing_claude_json_is_created_with_the_folder_trusted() {
        let path = trust_scratch("fresh");
        assert_eq!(
            reconcile_trust_at(&path, "/home/yitec/project").unwrap(),
            Reconcile::Written
        );
        let v = read(&path);
        assert_eq!(v["projects"]["/home/yitec/project"]["hasTrustDialogAccepted"], true);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_new_claude_json_is_0600() {
        let path = trust_scratch("mode");
        reconcile_trust_at(&path, "/x").unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600, "a credential-bearing file must not be world-readable");
        }
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn trusting_a_second_folder_keeps_the_first_and_all_other_state() {
        let path = trust_scratch("preserve");
        std::fs::write(
            &path,
            r#"{
  "numStartups": 7,
  "oauthAccount": { "accountUuid": "keep-me" },
  "projects": {
    "/home/yitec/a": { "hasTrustDialogAccepted": true, "history": [1,2,3] }
  }
}"#,
        )
        .unwrap();
        assert_eq!(
            reconcile_trust_at(&path, "/home/yitec/b").unwrap(),
            Reconcile::Updated
        );
        let v = read(&path);
        // Unrelated state survives.
        assert_eq!(v["numStartups"], 7);
        assert_eq!(v["oauthAccount"]["accountUuid"], "keep-me");
        // The first project's trust and its own state survive.
        assert_eq!(v["projects"]["/home/yitec/a"]["hasTrustDialogAccepted"], true);
        assert_eq!(v["projects"]["/home/yitec/a"]["history"][0], 1);
        // The new folder is trusted.
        assert_eq!(v["projects"]["/home/yitec/b"]["hasTrustDialogAccepted"], true);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn an_already_trusted_folder_is_not_rewritten() {
        let path = trust_scratch("idem");
        assert_eq!(reconcile_trust_at(&path, "/p").unwrap(), Reconcile::Written);
        let before = std::fs::metadata(&path).unwrap().modified().unwrap();
        assert_eq!(reconcile_trust_at(&path, "/p").unwrap(), Reconcile::Current);
        let after = std::fs::metadata(&path).unwrap().modified().unwrap();
        assert_eq!(before, after, "an already-trusted folder must not touch the file");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn an_unparseable_claude_json_is_left_alone() {
        let path = trust_scratch("broken");
        std::fs::write(&path, "{ not json").unwrap();
        assert_eq!(
            reconcile_trust_at(&path, "/p").unwrap(),
            Reconcile::KeptUnparseable
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), "{ not json");
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }

    #[test]
    fn a_project_entry_that_was_not_an_object_is_replaced() {
        let path = trust_scratch("badentry");
        std::fs::write(&path, r#"{"projects":{"/p": "oops"}}"#).unwrap();
        assert_eq!(reconcile_trust_at(&path, "/p").unwrap(), Reconcile::Updated);
        assert_eq!(read(&path)["projects"]["/p"]["hasTrustDialogAccepted"], true);
        let _ = std::fs::remove_dir_all(path.parent().unwrap());
    }
}
