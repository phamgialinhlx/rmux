//! Desktop → rmux-web sync: the desktop keeps a web host's view of its
//! workspace, its model profiles and its SSH reach up to date.
//!
//! A browser's session list lives in that browser's `localStorage`, so work
//! started on the laptop never appeared on the phone. The desktop therefore
//! writes what the phone needs onto the host that runs rmux-web, and rmux-web
//! serves it (`GET /api/sync`, `crates/rmux-web/src/sync.rs`).
//!
//! **Every command here is `Web::No`.** They write files and `authorized_keys`
//! lines on the operator's servers on the desktop's say-so; a browser must never
//! be able to drive that.
//!
//! The rules this keeps, from `CLAUDE.md`:
//!
//! - **Bytes and secrets go over stdin, never argv.** The sync document, the
//!   profile store and the generated `ssh_config` are all piped to a remote
//!   `cat`. Nothing the operator or the webview supplied is interpolated into a
//!   shell line — the scripts are constants, `$HOME` is expanded by the remote
//!   shell because nothing here quotes it.
//! - **No private key moves.** The web host gets a key of its own
//!   (`~/.ssh/rmux_web_ed25519`); only its public half travels, to each server's
//!   `authorized_keys`, over the connection the desktop already has.
//! - **`~/.ssh/config` is copied over, never `mv`'d onto** — it is often a
//!   symlink into a dotfiles checkout, and `mv` would replace the link.

use rmux_transport::{CommandSpec, LocalTarget, Platform, Target, TargetId, Tty};
use serde::{Deserialize, Serialize};

use crate::registry::{Call, Registry, Web};
use crate::services::resolved;
use crate::target::TargetRef;

/// The same ceiling rmux-web reads `sync.json` with.
pub const MAX_SYNC_BYTES: usize = 8 * 1024 * 1024;

/// The web host's own key, by name. ssh-keygen writes `<this>.pub`.
pub const WEB_KEY: &str = "~/.ssh/rmux_web_ed25519";

/// Where the exported host blocks live on the web host.
pub const WEB_SSH_CONFIG: &str = "~/.rmux-web/ssh_config";

/// The line that makes the web host's ssh read [`WEB_SSH_CONFIG`].
pub const INCLUDE_LINE: &str = "Include ~/.rmux-web/ssh_config";

/// rmux-web's data directory, resolved by the remote shell exactly as
/// `rmux_web::host::default_data_dir` resolves it: `$XDG_DATA_HOME/rmux-web`
/// when that is absolute, else `~/.local/share/rmux-web`. Both rmux-web
/// services (desktop UI and mobile UI) run with the same environment and no
/// `--data-dir`, so both read the files written here. Sets `d`.
const DATA_DIR: &str = r#"d="${XDG_DATA_HOME:-}"
case "$d" in /*) ;; *) d="$HOME/.local/share" ;; esac
d="$d/rmux-web""#;

/// Is rmux-web installed on `target`? Looks for its token file and never reads it.
pub async fn web_host_probe(target: TargetRef) -> Result<bool, String> {
    if matches!(target.id(), TargetId::Local) {
        // The desktop's own machine is never the web host — the web host has to
        // be reachable when the laptop is shut.
        return Ok(false);
    }
    let t = resolved(&target).await?;
    if t.platform() == Some(Platform::Windows) {
        return Ok(false);
    }
    let script = r#"if [ -f "$HOME/.rmux-web/token" ]; then echo yes; else echo no; fi"#;
    let out = t.exec(&sh(script)).await.map_err(|e| e.to_string())?;
    Ok(out.stdout_or_err().map_err(|e| e.to_string())? == "yes")
}

/// Check the document is what rmux-web will serve: an object with `"version": 1`.
pub fn validate_doc(doc: &serde_json::Value) -> Result<Vec<u8>, String> {
    let obj = doc.as_object().ok_or("the sync document must be a JSON object")?;
    if obj.get("version").and_then(serde_json::Value::as_u64) != Some(1) {
        return Err("the sync document must carry \"version\": 1".into());
    }
    let bytes = serde_json::to_vec(doc).map_err(|e| e.to_string())?;
    if bytes.len() > MAX_SYNC_BYTES {
        return Err(format!("the sync document is {} bytes; the limit is {MAX_SYNC_BYTES}", bytes.len()));
    }
    Ok(bytes)
}

/// A device id safe to splice into a file name: short, lower-case alphanumerics
/// only. Anything else is refused rather than sanitised — a device id is the
/// desktop's own stable token (`ui/src/lib/web-sync.ts`), so a bad one is a bug,
/// not input to clean up, and `write_data_file`'s own name assertion would trip
/// on a stray character anyway.
fn device_file(device: &str) -> Result<String, String> {
    let ok = (1..=40).contains(&device.len()) && device.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit());
    if ok {
        Ok(format!("sync.{device}.json"))
    } else {
        Err(format!("`{device}` is not a valid device id (1-40 lower-case alphanumerics)"))
    }
}

/// Write this device's workspace to `<rmux-web data dir>/sync.<device>.json` on
/// the web host. Each desktop writes its **own** file so two desktops never
/// clobber one shared `sync.json`; the host merges them on read
/// (`crates/rmux-web/src/sync_merge.rs`). With no device id the legacy single
/// `sync.json` is written, so an older client still works.
pub async fn web_sync_push(target: TargetRef, doc: serde_json::Value, device: Option<String>) -> Result<(), String> {
    let bytes = validate_doc(&doc)?;
    let name = match device.as_deref().filter(|d| !d.is_empty()) {
        Some(d) => device_file(d)?,
        None => "sync.json".to_string(),
    };
    let t = resolved(&target).await?;
    write_data_file(t.as_ref(), &name, &bytes).await
}

/// The rmux-web service's local bind port (`scripts/web/rmux-web.service`,
/// `rmux_web::cli::DEFAULT_LISTEN`). The desktop reaches it over the SSH
/// connection it already holds, on the host's own loopback — so the merged view
/// comes from the *running* server (one merge definition) and Cloudflare Access,
/// which fronts the public URL, is bypassed because this never leaves loopback.
const WEB_LOCAL_PORT: u16 = 47110;

/// Pull the host's **merged** workspace — every device's `sync.*.json` folded
/// together by `GET /api/sync` — so this desktop can see sessions and servers a
/// *second* Mac of the operator's started. `None` when the host is not running
/// rmux-web, or has no device files yet (a fresh hub serves 404). The body is
/// the server's own output; a non-`version: 1` reply (the 404 error JSON) reads
/// as `None` rather than an error.
pub async fn web_sync_pull(target: TargetRef) -> Result<Option<serde_json::Value>, String> {
    let t = resolved(&target).await?;
    // No `-f`: a 404 (no device files yet) must read as "nothing", not an error.
    // The token is read on the host from its `0600` file, never passed in argv.
    let script = format!(
        r#"t="$HOME/.rmux-web/token"
[ -f "$t" ] || exit 0
curl -s --max-time 20 -H "Authorization: Bearer $(cat "$t")" http://127.0.0.1:{WEB_LOCAL_PORT}/api/sync || true"#
    );
    let out = t.exec(&sh(&script)).await.map_err(|e| e.to_string())?;
    if !out.ok() {
        return Err(format!("pulling the merged workspace failed: {}", out.stderr.trim()));
    }
    let body = out.stdout.trim();
    if body.is_empty() {
        return Ok(None);
    }
    match serde_json::from_str::<serde_json::Value>(body) {
        Ok(v) if v.get("version").and_then(serde_json::Value::as_i64) == Some(1) => Ok(Some(v)),
        _ => Ok(None), // a 404 error body, or anything not a sync document
    }
}

/// Deliver the desktop's model-profile document into the web host's secret
/// store (`<data dir>/secrets.json`, see [`crate::file_secrets`]), under the same
/// slot the keychain uses — so rmux-web serves the profiles through the
/// existing commands, unchanged. `false` when the desktop has none (nothing is
/// written, nothing is removed).
///
/// The web host's store is read back first and only this one slot replaced:
/// anything else stored there is kept. A store that cannot be parsed is an
/// error, never overwritten — replacing it would lose whatever it held.
pub async fn web_sync_profiles(call: &Call, target: TargetRef) -> Result<bool, String> {
    let Some(document) = crate::model_profile::store_document(call.ctx().host()) else {
        return Ok(false);
    };
    let t = resolved(&target).await?;
    let read = format!(
        "{DATA_DIR}\nif [ -f \"$d/{f}\" ]; then cat \"$d/{f}\"; fi",
        f = crate::file_secrets::FILE_NAME
    );
    let out = t.exec(&sh(&read)).await.map_err(|e| e.to_string())?;
    if !out.ok() {
        return Err(format!("could not read the web host's secret store: {}", out.stderr.trim()));
    }
    let existing = (!out.stdout.trim().is_empty()).then_some(out.stdout.as_str());
    let merged = crate::file_secrets::merge(
        existing,
        crate::model_profile::SERVICE,
        crate::model_profile::ACCOUNT,
        Some(&document),
    )
    .map_err(|e| format!("the web host's secret store: {e}"))?;
    write_data_file(t.as_ref(), crate::file_secrets::FILE_NAME, merged.as_bytes()).await?;
    Ok(true)
}

/// `bytes` → `<data dir>/<name>`: `umask 077` before anything is created (dir
/// `0700`, file `0600` from birth), temp then rename so rmux-web never serves a
/// half-written file. These files are rmux-web's own, so a rename is right here.
pub(crate) async fn write_data_file(t: &dyn Target, name: &str, bytes: &[u8]) -> Result<(), String> {
    // `name` is one of two constants; asserted so a future caller cannot pass
    // something a shell would read differently.
    debug_assert!(name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_'));
    let script = format!(
        r#"set -e
umask 077
{DATA_DIR}
mkdir -p "$d"
chmod 700 "$d"
t="$d/.{name}.tmp.$$"
trap 'rm -f "$t"' EXIT
cat > "$t"
mv -f "$t" "$d/{name}""#
    );
    let out = t.exec_with_input(&sh(&script), bytes).await.map_err(|e| e.to_string())?;
    if out.ok() {
        Ok(())
    } else {
        Err(format!("writing {name} on the web host failed: {}", out.stderr.trim()))
    }
}

/// Read `<rmux-web data dir>/<name>` from the host, or `None` when it is absent.
/// `name` must be a bare constant (see the assertion), so the value cannot be a
/// shell fragment; `$HOME`/`$XDG_DATA_HOME` are expanded by the remote shell.
pub(crate) async fn read_data_file(t: &dyn Target, name: &str) -> Result<Option<Vec<u8>>, String> {
    debug_assert!(name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'.' || b == b'_'));
    let script = format!("{DATA_DIR}\nif [ -f \"$d/{name}\" ]; then cat \"$d/{name}\"; fi");
    let out = t.exec(&sh(&script)).await.map_err(|e| e.to_string())?;
    if !out.ok() {
        return Err(format!("reading {name} on the web host failed: {}", out.stderr.trim()));
    }
    let bytes = out.stdout.into_bytes();
    Ok((!bytes.is_empty()).then_some(bytes))
}

fn sh(script: &str) -> CommandSpec {
    CommandSpec::new("sh").arg("-c").arg(script).tty(Tty::None)
}

// ── authorize ───────────────────────────────────────────────────────────────

/// One server's outcome.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizeResult {
    /// The server's label (`user@alias`).
    pub server: String,
    pub ok: bool,
    /// Not attempted, deliberately: the web host itself, a Windows server, this
    /// machine. Reported so the caller does not retry it forever.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub skipped: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// One `Host` block for the web host's ssh.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostExport {
    /// The pattern: the target's host with any `user@` stripped — what rmux on
    /// the web host will hand its ssh for the same `TargetRef`.
    pub host: String,
    pub hostname: Option<String>,
    pub user: Option<String>,
    pub port: Option<u16>,
    pub proxy_jump: Option<String>,
}

/// `alias` or `user@alias` → `alias`.
pub fn host_part(host: &str) -> &str {
    host.rsplit_once('@').map_or(host, |(_, h)| h)
}

/// Read `ssh -G` output into an export for `host`. Keys are lower-case there.
pub fn parse_ssh_g(host: &str, output: &str) -> HostExport {
    let mut e = HostExport { host: host.to_owned(), hostname: None, user: None, port: None, proxy_jump: None };
    for line in output.lines() {
        let Some((key, value)) = line.trim().split_once(' ') else { continue };
        let value = value.trim();
        match key {
            "hostname" => e.hostname = Some(value.to_owned()),
            "user" => e.user = Some(value.to_owned()),
            "port" => e.port = value.parse().ok(),
            "proxyjump" if !value.eq_ignore_ascii_case("none") => e.proxy_jump = Some(value.to_owned()),
            _ => {}
        }
    }
    e
}

/// A value safe to put on an `ssh_config` line: one non-empty word with no
/// quotes or control characters. Anything else is refused, not escaped — an
/// injected newline would be a new directive in someone's ssh config.
fn config_word(v: &str) -> bool {
    !v.is_empty() && !v.chars().any(|c| c.is_whitespace() || c.is_control() || c == '"' || c == '\'' || c == '#')
}

/// A `Host` pattern must also not be a wildcard or a negation.
fn host_word(v: &str) -> bool {
    config_word(v) && !v.contains(['*', '?', '!', ','])
}

impl HostExport {
    fn check(&self) -> Result<(), String> {
        if !host_word(&self.host) {
            return Err(format!("`{}` cannot be written as an ssh_config Host", self.host));
        }
        for v in [&self.hostname, &self.user, &self.proxy_jump].into_iter().flatten() {
            if !config_word(v) {
                return Err(format!("`{v}` cannot be written into ssh_config"));
            }
        }
        Ok(())
    }

    fn render(&self) -> String {
        let mut s = format!("Host {}\n", self.host);
        if let Some(v) = &self.hostname {
            s += &format!("  HostName {v}\n");
        }
        if let Some(v) = &self.user {
            s += &format!("  User {v}\n");
        }
        if let Some(v) = self.port {
            s += &format!("  Port {v}\n");
        }
        if let Some(v) = &self.proxy_jump {
            s += &format!("  ProxyJump {v}\n");
        }
        s += &format!("  IdentityFile {WEB_KEY}\n");
        s += "  StrictHostKeyChecking accept-new\n";
        s
    }
}

const CONFIG_HEADER: &str = "\
# Written by rmux (desktop -> rmux-web sync); rewritten on every sync, do not edit.
# These blocks are the operator's desktop `ssh -G` for each server, exported so
# this host's own ssh can reach the same machines with its own key. They are
# read last (`Match all` + `Include` at the end of ~/.ssh/config), so anything
# this host's config already says about a server wins.
";

/// The new [`WEB_SSH_CONFIG`]: the blocks already in `existing` (written by an
/// earlier sync — only servers not yet authorised are sent each time), with
/// `updates` replacing a block of the same `Host` or appended after them.
pub fn merge_ssh_config(existing: &str, updates: &[HostExport]) -> String {
    let mut blocks: Vec<(String, String)> = Vec::new();
    let mut current: Option<(String, String)> = None;
    for line in existing.lines() {
        if let Some(name) = line.strip_prefix("Host ") {
            if let Some(b) = current.take() {
                blocks.push(b);
            }
            current = Some((name.trim().to_owned(), format!("{line}\n")));
        } else if let Some((_, body)) = current.as_mut()
            && !line.trim().is_empty()
        {
            body.push_str(line);
            body.push('\n');
        }
    }
    if let Some(b) = current.take() {
        blocks.push(b);
    }
    for u in updates {
        let rendered = u.render();
        match blocks.iter_mut().find(|(h, _)| *h == u.host) {
            Some(b) => b.1 = rendered,
            None => blocks.push((u.host.clone(), rendered)),
        }
    }
    let mut out = CONFIG_HEADER.to_owned();
    for (_, body) in blocks {
        out.push('\n');
        out.push_str(&body);
    }
    out
}

/// `config` with the include appended, or `None` when it is already there.
/// `Match all` first, so an `Include` placed after some `Host` block applies to
/// every host rather than only that one.
pub fn ensure_include(config: &str) -> Option<String> {
    if config.lines().any(|l| l.trim() == INCLUDE_LINE) {
        return None;
    }
    let mut out = config.to_owned();
    if !out.is_empty() && !out.ends_with('\n') {
        out.push('\n');
    }
    if !out.is_empty() {
        out.push('\n');
    }
    out.push_str("# rmux-web: hosts exported from the operator's desktop (rmux sync)\nMatch all\n");
    out.push_str(INCLUDE_LINE);
    out.push('\n');
    Some(out)
}

/// Make the web host's key if it has none, and return its public half.
const KEYGEN: &str = r#"set -e
umask 077
mkdir -p "$HOME/.ssh"
chmod 700 "$HOME/.ssh"
k="$HOME/.ssh/rmux_web_ed25519"
if [ ! -f "$k" ]; then
  ssh-keygen -q -t ed25519 -N "" -C "rmux-web@$(hostname)" -f "$k" >/dev/null
fi
# ssh-keygen appends `.pub` to the whole name; so does this.
if [ ! -f "$k.pub" ]; then ssh-keygen -y -f "$k" > "$k.pub"; fi
cat "$k.pub""#;

/// Ask this machine's ssh what it would use for `target`.
///
/// **This is not rmux resolving a connection target** — every connection rmux
/// makes still hands the alias to `ssh` verbatim. It is exporting the
/// operator's own configuration, as their ssh reads it, to another machine of
/// theirs so *that* machine's ssh can follow it.
async fn ssh_g(target: &TargetRef, host: &str) -> Result<HostExport, String> {
    let mut spec = CommandSpec::new("ssh").arg("-G");
    if let Some(user) = target.user.as_deref().filter(|u| !u.is_empty()) {
        spec = spec.arg("-l").arg(user);
    }
    if let Some(port) = target.port {
        spec = spec.arg("-p").arg(port.to_string());
    }
    let spec = spec.arg("--").arg(host).tty(Tty::None);
    let out = LocalTarget::new().exec(&spec).await.map_err(|e| e.to_string())?;
    let text = out.stdout_or_err().map_err(|e| format!("ssh -G {host}: {e}"))?;
    let e = parse_ssh_g(host_part(host), text);
    e.check()?;
    Ok(e)
}

/// Give the web host SSH access to `servers` with a key of its own.
pub async fn web_sync_authorize(web: TargetRef, servers: Vec<TargetRef>) -> Result<Vec<AuthorizeResult>, String> {
    let web_id = web.id();
    if matches!(web_id, TargetId::Local) {
        return Err("the web host must be a server, not this machine".into());
    }
    let w = resolved(&web).await?;
    if w.platform() == Some(Platform::Windows) {
        return Err("rmux-web does not run on Windows".into());
    }

    let out = w.exec(&sh(KEYGEN)).await.map_err(|e| e.to_string())?;
    let public = out.stdout_or_err().map_err(|e| format!("making the web host's key: {e}"))?.to_owned();
    if !public.starts_with("ssh-ed25519 ") || public.contains('\n') {
        return Err("the web host's public key did not read back as one ed25519 line".into());
    }

    let mut results = Vec::new();
    let mut exports = Vec::new();
    for server in servers {
        let id = server.id();
        let label = id.label();
        let skip = |results: &mut Vec<AuthorizeResult>, why: &str| {
            results.push(AuthorizeResult { server: label.clone(), ok: false, skipped: true, error: Some(why.into()) });
        };
        let host = match (&id, server.host.as_deref()) {
            (TargetId::Ssh(_), Some(h)) => h.to_owned(),
            _ => {
                skip(&mut results, "this machine cannot be reached from the web host");
                continue;
            }
        };
        if id == web_id {
            skip(&mut results, "this is the web host itself");
            continue;
        }
        let outcome: Result<Option<HostExport>, String> = async {
            let t = resolved(&server).await?;
            if t.platform() == Some(Platform::Windows) {
                return Ok(None);
            }
            rmux_ssh::keys::install_key(t.as_ref(), &public).await.map_err(|e| e.to_string())?;
            ssh_g(&server, &host).await.map(Some)
        }
        .await;
        match outcome {
            Ok(Some(e)) => {
                exports.push(e);
                results.push(AuthorizeResult { server: label, ok: true, skipped: false, error: None });
            }
            Ok(None) => skip(&mut results, "Windows servers are not exported to the web host"),
            Err(e) => results.push(AuthorizeResult { server: label, ok: false, skipped: false, error: Some(e) }),
        }
    }

    if !exports.is_empty() {
        write_ssh_config(w.as_ref(), &exports).await?;
    }
    ensure_ssh_include(w.as_ref()).await?;
    Ok(results)
}

async fn write_ssh_config(w: &dyn Target, exports: &[HostExport]) -> Result<(), String> {
    let read = r#"if [ -f "$HOME/.rmux-web/ssh_config" ]; then cat "$HOME/.rmux-web/ssh_config"; fi"#;
    let out = w.exec(&sh(read)).await.map_err(|e| e.to_string())?;
    let existing = out.stdout_or_err().map_err(|e| format!("reading {WEB_SSH_CONFIG}: {e}"))?;
    let text = merge_ssh_config(existing, exports);
    let write = r#"set -e
umask 077
mkdir -p "$HOME/.rmux-web"
t="$HOME/.rmux-web/.ssh_config.tmp.$$"
trap 'rm -f "$t"' EXIT
cat > "$t"
mv -f "$t" "$HOME/.rmux-web/ssh_config""#;
    let out = w.exec_with_input(&sh(write), text.as_bytes()).await.map_err(|e| e.to_string())?;
    out.stdout_or_err().map_err(|e| format!("writing {WEB_SSH_CONFIG}: {e}"))?;
    Ok(())
}

/// Append the include to the web host's `~/.ssh/config` once. The original is
/// kept as `config.rmux-bak` the first time, and the new text is *copied over*
/// the file (same inode, same mode, a symlink stays a symlink).
async fn ensure_ssh_include(w: &dyn Target) -> Result<(), String> {
    let read = r#"if [ -f "$HOME/.ssh/config" ]; then cat "$HOME/.ssh/config"; fi"#;
    let out = w.exec(&sh(read)).await.map_err(|e| e.to_string())?;
    if !out.ok() {
        return Err(format!("reading ~/.ssh/config on the web host: {}", out.stderr.trim()));
    }
    let Some(text) = ensure_include(&out.stdout) else { return Ok(()) };
    let write = r#"set -e
umask 077
mkdir -p "$HOME/.ssh"
chmod 700 "$HOME/.ssh"
c="$HOME/.ssh/config"
if [ -f "$c" ] && [ ! -e "$c.rmux-bak" ]; then cp -p "$c" "$c.rmux-bak"; fi
t="$HOME/.ssh/.config.rmux-tmp.$$"
trap 'rm -f "$t"' EXIT
cat > "$t"
cat "$t" > "$c""#;
    let out = w.exec_with_input(&sh(write), text.as_bytes()).await.map_err(|e| e.to_string())?;
    out.stdout_or_err().map_err(|e| format!("updating ~/.ssh/config on the web host: {e}"))?;
    Ok(())
}

// ── IPC ─────────────────────────────────────────────────────────────────────

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TargetArgs {
    pub target: TargetRef,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushArgs {
    pub target: TargetRef,
    pub doc: serde_json::Value,
    /// This desktop's stable id, so it writes its own `sync.<device>.json`.
    #[serde(default)]
    pub device: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthorizeArgs {
    pub web_target: TargetRef,
    pub servers: Vec<TargetRef>,
}

pub fn register(r: &mut Registry) {
    // All desktop only: these write onto the operator's servers on the
    // desktop's authority, and the profile push carries credentials.
    r.add("web_host_probe", Web::No, |_, a: TargetArgs| web_host_probe(a.target));
    r.add("web_sync_push", Web::No, |_, a: PushArgs| web_sync_push(a.target, a.doc, a.device));
    r.add("web_sync_pull", Web::No, |_, a: TargetArgs| web_sync_pull(a.target));
    r.add("web_sync_profiles", Web::No, |call: Call, a: TargetArgs| async move {
        web_sync_profiles(&call, a.target).await
    });
    r.add("web_sync_authorize", Web::No, |_, a: AuthorizeArgs| web_sync_authorize(a.web_target, a.servers));
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn device_file_names_are_validated() {
        assert_eq!(device_file("macmini").unwrap(), "sync.macmini.json");
        assert_eq!(device_file("a1b2c3").unwrap(), "sync.a1b2c3.json");
        assert!(device_file("").is_err());
        assert!(device_file("Mac-Mini").is_err()); // upper-case and hyphen
        assert!(device_file("../etc").is_err());
        assert!(device_file(&"x".repeat(41)).is_err());
    }

    #[test]
    fn host_part_strips_the_user() {
        assert_eq!(host_part("root@192.168.1.5"), "192.168.1.5");
        assert_eq!(host_part("contabo2"), "contabo2");
    }

    #[test]
    fn ssh_g_is_read_and_proxyjump_none_dropped() {
        let out = "user anh\nhostname 10.0.0.4\nport 2222\nproxyjump none\nidentityfile ~/.ssh/id_ed25519\n";
        let e = parse_ssh_g("box", out);
        assert_eq!(e.hostname.as_deref(), Some("10.0.0.4"));
        assert_eq!(e.user.as_deref(), Some("anh"));
        assert_eq!(e.port, Some(2222));
        assert_eq!(e.proxy_jump, None);
        assert_eq!(parse_ssh_g("box", "proxyjump bastion\n").proxy_jump.as_deref(), Some("bastion"));
    }

    #[test]
    fn blocks_render_for_an_alias_and_a_user_at_ip() {
        let alias = HostExport {
            host: "contabo2".into(),
            hostname: Some("203.0.113.9".into()),
            user: Some("anh".into()),
            port: Some(22),
            proxy_jump: Some("bastion".into()),
        };
        assert_eq!(
            alias.render(),
            "Host contabo2\n  HostName 203.0.113.9\n  User anh\n  Port 22\n  ProxyJump bastion\n  \
             IdentityFile ~/.ssh/rmux_web_ed25519\n  StrictHostKeyChecking accept-new\n"
        );
        let out = "hostname 192.168.1.5\nuser root\nport 22\n";
        let ip = parse_ssh_g(host_part("root@192.168.1.5"), out);
        ip.check().unwrap();
        let text = ip.render();
        assert!(text.starts_with("Host 192.168.1.5\n  HostName 192.168.1.5\n  User root\n"), "{text}");
        assert!(!text.contains('@'));
    }

    #[test]
    fn hostile_values_are_refused_not_written() {
        let bad = |host: &str, user: &str| HostExport {
            host: host.into(),
            hostname: None,
            user: Some(user.into()),
            port: None,
            proxy_jump: None,
        };
        assert!(bad("box", "me\nProxyCommand evil").check().is_err());
        assert!(bad("box", "a b").check().is_err());
        assert!(bad("*", "me").check().is_err());
        assert!(bad("!box", "me").check().is_err());
        assert!(bad("box", "me").check().is_ok());
    }

    #[test]
    fn the_config_merges_by_host_and_keeps_others() {
        let one = HostExport { host: "a".into(), hostname: Some("1.1.1.1".into()), user: None, port: None, proxy_jump: None };
        let two = HostExport { host: "b".into(), hostname: Some("2.2.2.2".into()), user: None, port: None, proxy_jump: None };
        let first = merge_ssh_config("", std::slice::from_ref(&one));
        let second = merge_ssh_config(&first, std::slice::from_ref(&two));
        assert!(second.contains("Host a\n  HostName 1.1.1.1"), "{second}");
        assert!(second.contains("Host b\n  HostName 2.2.2.2"), "{second}");
        let moved = HostExport { hostname: Some("9.9.9.9".into()), ..one };
        let third = merge_ssh_config(&second, &[moved]);
        assert_eq!(third.matches("Host a\n").count(), 1);
        assert!(third.contains("HostName 9.9.9.9") && !third.contains("1.1.1.1"), "{third}");
        // Re-merging the same thing is a fixed point.
        assert_eq!(merge_ssh_config(&third, &[]), third);
        assert_eq!(third.matches("# Written by rmux").count(), 1);
    }

    #[test]
    fn the_include_is_appended_once() {
        let fresh = ensure_include("").unwrap();
        assert_eq!(
            fresh,
            "# rmux-web: hosts exported from the operator's desktop (rmux sync)\nMatch all\nInclude ~/.rmux-web/ssh_config\n"
        );
        assert_eq!(ensure_include(&fresh), None);

        let mine = "Host work\n  User me";
        let added = ensure_include(mine).unwrap();
        assert!(added.starts_with("Host work\n  User me\n\n"), "{added}");
        assert!(added.ends_with("Match all\nInclude ~/.rmux-web/ssh_config\n"), "{added}");
        assert_eq!(ensure_include(&added), None);
        // An indented include an operator moved by hand still counts.
        assert_eq!(ensure_include("Match all\n    Include ~/.rmux-web/ssh_config\n"), None);
    }

    #[test]
    fn the_doc_must_be_a_version_1_object() {
        assert!(validate_doc(&serde_json::json!({"version": 1, "servers": []})).is_ok());
        assert!(validate_doc(&serde_json::json!({"version": 2})).is_err());
        assert!(validate_doc(&serde_json::json!([1])).is_err());
        assert!(validate_doc(&serde_json::json!({})).is_err());
    }

    #[test]
    fn every_command_here_is_desktop_only() {
        let mut r = Registry::new();
        register(&mut r);
        let names: Vec<_> = r.commands().map(|c| (c.name(), c.web())).collect();
        assert_eq!(names.len(), 5);
        assert!(names.iter().all(|(_, w)| *w == Web::No), "{names:?}");
    }
}
