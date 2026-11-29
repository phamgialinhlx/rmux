//! Roles: domain-specific agents, defined in Markdown, started with
//! `rmux spawn --role NAME`.
//!
//! Every agent session opened in a folder loads the same project set-up — its
//! `CLAUDE.md`, `.claude/skills`, settings. A role layers a *specific* job on
//! top of that, per session, so a full-stack developer, a DevOps engineer and a
//! QA reviewer can work in one folder and still each be good at one thing.
//!
//! ## Where roles live
//!
//! **Per project, and only there**: `<project>/.rmux/roles/<name>.md` or
//! `<project>/.rmux/roles/<name>/ROLE.md`, where the project is the nearest
//! folder at or above the session's with a `.git` (else the folder itself).
//! Committed with the project, so a team shares its roles, and two projects
//! can each have their own `qa`. There are no personal or machine-wide roles.
//!
//! Roles are written and started by **coding agents** through the CLI
//! (`rmux roles new|set|show|rm`, `rmux spawn --role`); the desktop app has no
//! role screen. Its only part is restarting a role's session (to apply a
//! changed model profile), which re-reads the file with `rmux roles args`.
//!
//! The folder shape (`<name>/ROLE.md`) can carry the role's own Claude Code
//! skills in `<name>/skills/<skill>/SKILL.md`; they are loaded for that role
//! only (as a plugin directory), never for its neighbours.
//!
//! ## The file
//!
//! ```markdown
//! ---
//! description: UI work — React, CSS, accessibility, visual polish
//! agent: claude            # claude (default), codex or pi
//! profile: Gemini UI       # a model profile, by name or id (optional)
//! model: sonnet            # passed as --model / -m (optional)
//! tools: Read, Edit, Write, Glob, Grep, Bash
//! disallowed-tools: WebFetch
//! mcp: mcp.json            # relative to the role file; only these servers load
//! ---
//! You are the UI engineer on this project. …
//! ```
//!
//! The body is the role's instructions. For Claude it becomes an appended
//! system prompt (`--append-system-prompt-file`), on top of the project's own
//! `CLAUDE.md`, which every session still reads — keep project-wide facts there
//! and role-specific ones here. Codex and pi have no per-session system prompt
//! switch rmux can rely on, so for them the instructions open the first
//! message instead.
//!
//! Pure parsing and planning here; the spawn itself is `orchestrate::spawn`.

use std::path::{Path, PathBuf};

/// The harness a role runs on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Harness {
    Claude,
    Codex,
    Pi,
}

impl Harness {
    pub fn as_str(self) -> &'static str {
        match self {
            Harness::Claude => "claude",
            Harness::Codex => "codex",
            Harness::Pi => "pi",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Role {
    pub name: String,
    pub description: Option<String>,
    pub harness: Harness,
    /// A model profile, by display name or id.
    pub profile: Option<String>,
    pub model: Option<String>,
    pub tools: Vec<String>,
    pub disallowed_tools: Vec<String>,
    /// Absolute path of an MCP config, resolved against the role file.
    pub mcp: Option<PathBuf>,
    /// The instructions.
    pub body: String,
    /// The file it came from.
    pub source: PathBuf,
    /// `<role>/skills` when the role is a folder with skills in it.
    pub skills_dir: Option<PathBuf>,
}

/// Names a role may have: they are file names and travel in argv.
pub fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 64
        && !name.starts_with('.')
        && name.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// Split `---` front matter from the body. A file without it is all body.
fn split_front_matter(text: &str) -> (Vec<(String, String)>, String) {
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut lines = text.lines();
    if lines.next().map(str::trim_end) != Some("---") {
        return (Vec::new(), text.trim().to_owned());
    }
    let mut fields: Vec<(String, String)> = Vec::new();
    let mut body_start = None;
    let mut consumed = text.find('\n').map(|i| i + 1).unwrap_or(text.len());
    for line in lines {
        let len = line.len() + 1;
        if line.trim_end() == "---" {
            body_start = Some(consumed + len);
            break;
        }
        consumed += len;
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        // A YAML block-list item continues the previous key.
        if let Some(item) = trimmed.strip_prefix("- ") {
            if let Some((_, v)) = fields.last_mut() {
                if !v.is_empty() {
                    v.push(',');
                }
                v.push_str(item.trim());
            }
            continue;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            fields.push((k.trim().to_ascii_lowercase(), strip_comment(v).to_owned()));
        }
    }
    match body_start {
        Some(at) => (fields, text.get(at..).unwrap_or("").trim().to_owned()),
        // An unterminated block is not front matter after all.
        None => (Vec::new(), text.trim().to_owned()),
    }
}

/// `value  # comment` → `value`, unless the `#` is inside quotes.
fn strip_comment(v: &str) -> &str {
    let mut quote = None;
    for (i, c) in v.char_indices() {
        match (quote, c) {
            (None, '"' | '\'') => quote = Some(c),
            (Some(q), c) if c == q => quote = None,
            (None, '#') if i == 0 || v[..i].ends_with(char::is_whitespace) => return v[..i].trim(),
            _ => {}
        }
    }
    v.trim()
}

fn unquote(v: &str) -> String {
    let v = v.trim();
    for q in ['"', '\''] {
        if let Some(inner) = v.strip_prefix(q).and_then(|s| s.strip_suffix(q)) {
            return inner.to_owned();
        }
    }
    v.to_owned()
}

/// `a, b`, `[a, b]` or a block list (already comma-joined) → items.
fn list(v: &str) -> Vec<String> {
    let v = v.trim();
    let v = v.strip_prefix('[').and_then(|s| s.strip_suffix(']')).unwrap_or(v);
    v.split(',').map(unquote).filter(|s| !s.is_empty()).collect()
}

/// Parse a role file's text. `source` is where it came from; relative paths in
/// it (`mcp`) resolve against that file's directory.
pub fn parse(name: &str, text: &str, source: &Path) -> Result<Role, String> {
    let (fields, body) = split_front_matter(text);
    let dir = source.parent().unwrap_or(Path::new("."));
    let mut role = Role {
        name: name.to_owned(),
        description: None,
        harness: Harness::Claude,
        profile: None,
        model: None,
        tools: Vec::new(),
        disallowed_tools: Vec::new(),
        mcp: None,
        body,
        source: source.to_path_buf(),
        skills_dir: None,
    };
    for (key, value) in fields {
        let one = || Some(unquote(&value)).filter(|s| !s.is_empty());
        match key.as_str() {
            "description" => role.description = one(),
            "agent" | "harness" => {
                role.harness = match unquote(&value).as_str() {
                    "" | "claude" => Harness::Claude,
                    "codex" => Harness::Codex,
                    "pi" => Harness::Pi,
                    other => return Err(format!("{}: agent must be claude, codex or pi, not {other:?}", source.display())),
                }
            }
            "profile" => role.profile = one(),
            "model" => role.model = one(),
            "tools" | "allowed-tools" | "allowed_tools" => role.tools = list(&value),
            "disallowed-tools" | "disallowed_tools" => role.disallowed_tools = list(&value),
            "mcp" | "mcp-config" => role.mcp = one().map(|p| dir.join(p)),
            // `name` is the file's; anything else is ignored so a role file can
            // carry notes for people without breaking older agents.
            _ => {}
        }
    }
    let skills = dir.join("skills");
    if source.file_name().and_then(|n| n.to_str()) == Some("ROLE.md") && skills.is_dir() {
        role.skills_dir = Some(skills);
    }
    if role.harness != Harness::Claude
        && (!role.tools.is_empty() || !role.disallowed_tools.is_empty() || role.mcp.is_some() || role.skills_dir.is_some())
    {
        return Err(format!(
            "{}: tools, disallowed-tools, mcp and skills apply to Claude roles only",
            source.display()
        ));
    }
    Ok(role)
}

/// The project a folder belongs to: the nearest folder at or above `cwd` with
/// a `.git`, else `cwd` itself. Roles are **per project** — there is no
/// personal or machine-wide role, so two projects can each have their own `qa`.
pub fn project_root(cwd: &Path) -> PathBuf {
    let mut at = Some(cwd);
    while let Some(dir) = at {
        if dir.join(".git").exists() {
            return dir.to_path_buf();
        }
        at = dir.parent();
    }
    cwd.to_path_buf()
}

/// The one folder a project's roles live in: `<project>/.rmux/roles`.
pub fn roles_dir(cwd: &Path) -> PathBuf {
    project_root(cwd).join(".rmux").join("roles")
}

/// Kept as a list so lookup reads the same if a second location is ever added.
pub fn search_dirs(cwd: &Path) -> Vec<PathBuf> {
    vec![roles_dir(cwd)]
}

/// The file a role named `name` is defined in, if any.
pub fn locate(name: &str, dirs: &[PathBuf]) -> Option<PathBuf> {
    dirs.iter()
        .flat_map(|d| [d.join(format!("{name}.md")), d.join(name).join("ROLE.md")])
        .find(|p| p.is_file())
}

/// Load a role by name from `cwd`'s point of view.
pub fn load(name: &str, cwd: &Path) -> Result<Role, String> {
    if !valid_name(name) {
        return Err(format!("{name:?} is not a role name (letters, digits, - _ .)"));
    }
    let dirs = search_dirs(cwd);
    let path = locate(name, &dirs).ok_or_else(|| {
        format!(
            "no role called {name} in this project: looked for {name}.md and {name}/ROLE.md in {}. \
             Create it with `rmux roles new {name} --description … --instructions -`",
            dirs.iter().map(|d| d.display().to_string()).collect::<Vec<_>>().join(", ")
        )
    })?;
    let text = std::fs::read_to_string(&path).map_err(|e| format!("{}: {e}", path.display()))?;
    parse(name, &text, &path)
}

/// Every role visible from `cwd`, nearest definition of each name winning.
pub fn list_all(cwd: &Path) -> Vec<Result<Role, String>> {
    let mut seen = std::collections::BTreeSet::new();
    let mut out = Vec::new();
    for dir in search_dirs(cwd) {
        let Ok(entries) = std::fs::read_dir(&dir) else { continue };
        let mut names: Vec<(String, PathBuf)> = entries
            .flatten()
            .filter_map(|e| {
                let path = e.path();
                let file = e.file_name().to_string_lossy().into_owned();
                if path.is_dir() && path.join("ROLE.md").is_file() {
                    Some((file, path.join("ROLE.md")))
                } else {
                    file.strip_suffix(".md").map(|n| (n.to_owned(), path.clone()))
                }
            })
            .filter(|(n, _)| valid_name(n))
            .collect();
        names.sort();
        for (name, path) in names {
            if !seen.insert(name.clone()) {
                continue;
            }
            out.push(
                std::fs::read_to_string(&path)
                    .map_err(|e| format!("{}: {e}", path.display()))
                    .and_then(|t| parse(&name, &t, &path)),
            );
        }
    }
    out
}

/// The Claude Code arguments a role adds, given where its instructions were
/// written (`prompt_file`).
///
/// Order matters: `--tools`, `--disallowedTools` and `--mcp-config` are
/// *variadic* in Claude's parser and would swallow a following positional
/// prompt, so they come first and a single-value option
/// (`--append-system-prompt-file`) always comes last.
pub fn claude_args(role: &Role, prompt_file: &Path) -> Vec<String> {
    let mut args = Vec::new();
    if !role.tools.is_empty() {
        args.push("--tools".into());
        args.push(role.tools.join(","));
    }
    if !role.disallowed_tools.is_empty() {
        args.push("--disallowedTools".into());
        args.push(role.disallowed_tools.join(","));
    }
    if let Some(mcp) = &role.mcp {
        args.push("--mcp-config".into());
        args.push(mcp.to_string_lossy().into_owned());
        args.push("--strict-mcp-config".into());
    }
    if let Some(dir) = role.skills_dir.as_ref().and_then(|s| s.parent()) {
        args.push("--plugin-dir".into());
        args.push(dir.to_string_lossy().into_owned());
    }
    if let Some(model) = &role.model {
        args.push("--model".into());
        args.push(model.clone());
    }
    args.push("--append-system-prompt-file".into());
    args.push(prompt_file.to_string_lossy().into_owned());
    args
}

/// The text written to the role's prompt file: who it is, then its body.
pub fn system_prompt(role: &Role) -> String {
    let mut out = format!("# Your role in this rmux session: {}\n\n", role.name);
    if let Some(d) = &role.description {
        out.push_str(&format!("{d}\n\n"));
    }
    out.push_str(&role.body);
    out.push_str(
        "\n\nStay within this role. When a task belongs to another role, say so — or, \
         if you orchestrate, hand it to that role with `rmux spawn --role <name>`.\n",
    );
    out
}

/// For harnesses without a system-prompt switch: the instructions open the
/// first message. With no task yet, the agent is asked to acknowledge and wait.
pub fn first_message(role: &Role, task: Option<&str>) -> String {
    let mut out = system_prompt(role);
    match task.map(str::trim).filter(|t| !t.is_empty()) {
        Some(t) => out.push_str(&format!("\n---\n\nYour first task:\n\n{t}\n")),
        None => out.push_str("\n---\n\nAcknowledge this role in one line, then wait for a task.\n"),
    }
    out
}

/// Where a role's prompt file is written: `~/.rmux/roles/.prompts/<name>-<hash>.md`.
/// Content-addressed so two different definitions of one name never share a
/// file, and a running session's file is never rewritten under it.
pub fn prompt_path(home: &Path, role: &Role, text: &str) -> PathBuf {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    text.hash(&mut h);
    role.source.hash(&mut h);
    home.join(".rmux").join("roles").join(".prompts").join(format!("{}-{:016x}.md", role.name, h.finish()))
}

/// Write the prompt file (0600 — instructions can describe internal systems).
pub fn write_prompt(home: &Path, role: &Role) -> std::io::Result<PathBuf> {
    let text = system_prompt(role);
    let path = prompt_path(home, role, &text);
    if path.is_file() {
        return Ok(path);
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let temp = path.with_extension(format!("{}.tmp", std::process::id()));
    std::fs::write(&temp, text)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&temp, &path)?;
    Ok(path)
}

/// What `rmux roles new` / `rmux roles set` write. Every field is optional
/// except the harness; empty means "leave it out".
#[derive(Clone, Debug, Default)]
pub struct RoleSpec {
    pub description: Option<String>,
    pub harness: Option<Harness>,
    pub profile: Option<String>,
    pub model: Option<String>,
    pub tools: Vec<String>,
    pub disallowed_tools: Vec<String>,
    /// As written in the file: relative to the role file's folder.
    pub mcp: Option<String>,
    pub instructions: Option<String>,
}

impl RoleSpec {
    /// The spec a loaded role was written from, so `set` can change one field
    /// and keep the rest.
    pub fn of(role: &Role) -> Self {
        let dir = role.source.parent().unwrap_or(Path::new("."));
        RoleSpec {
            description: role.description.clone(),
            harness: Some(role.harness),
            profile: role.profile.clone(),
            model: role.model.clone(),
            tools: role.tools.clone(),
            disallowed_tools: role.disallowed_tools.clone(),
            mcp: role
                .mcp
                .as_ref()
                .map(|p| p.strip_prefix(dir).unwrap_or(p).display().to_string()),
            instructions: Some(role.body.clone()),
        }
    }
}

/// One front-matter value, quoted so the parser reads it back exactly.
fn scalar(key: &str, v: &str) -> Result<String, String> {
    if v.contains(['\n', '\r']) {
        return Err(format!("{key} must be one line"));
    }
    if !v.contains('"') {
        Ok(format!("\"{v}\""))
    } else if !v.contains('\'') {
        Ok(format!("'{v}'"))
    } else {
        Err(format!("{key} cannot contain both kinds of quote"))
    }
}

fn list_value(key: &str, items: &[String]) -> Result<String, String> {
    let mut out = Vec::new();
    for item in items {
        if item.contains(',') {
            return Err(format!("{key}: {item:?} contains a comma; give one item per comma"));
        }
        out.push(scalar(key, item.trim())?);
    }
    Ok(format!("[{}]", out.join(", ")))
}

/// The text of a role file. Checked by parsing it back, so a file this writes
/// is always one `load` accepts.
pub fn render(name: &str, spec: &RoleSpec) -> Result<String, String> {
    let harness = spec.harness.unwrap_or(Harness::Claude);
    let mut fm = String::from("---\n");
    let some = |v: &Option<String>| v.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
    if let Some(d) = some(&spec.description) {
        fm.push_str(&format!("description: {}\n", scalar("description", &d)?));
    }
    fm.push_str(&format!("agent: {}\n", harness.as_str()));
    if let Some(p) = some(&spec.profile) {
        fm.push_str(&format!("profile: {}\n", scalar("profile", &p)?));
    }
    if let Some(m) = some(&spec.model) {
        fm.push_str(&format!("model: {}\n", scalar("model", &m)?));
    }
    if !spec.tools.is_empty() {
        fm.push_str(&format!("tools: {}\n", list_value("tools", &spec.tools)?));
    }
    if !spec.disallowed_tools.is_empty() {
        fm.push_str(&format!("disallowed-tools: {}\n", list_value("disallowed-tools", &spec.disallowed_tools)?));
    }
    if let Some(m) = some(&spec.mcp) {
        fm.push_str(&format!("mcp: {}\n", scalar("mcp", &m)?));
    }
    fm.push_str("---\n");
    let body = match spec.instructions.as_deref().map(str::trim) {
        Some(b) if !b.is_empty() => b.to_owned(),
        _ => default_body(name),
    };
    let text = format!("{fm}{body}\n");
    parse(name, &text, &PathBuf::from(format!("{name}.md")))?;
    Ok(text)
}

fn default_body(name: &str) -> String {
    format!(
        "You are the {name} on this project.\n\n\
         ## What you own\n\n- …\n\n\
         ## How you work\n\n- …\n\n\
         ## What you hand off\n\n- …"
    )
}

// ---------------------------------------------------------------------------
// profile names

/// `~/.rmux/profile-names.json`: `{ "<kind>": { "<set id>": "<display name>" } }`.
/// Written when the app delivers a named set (`setenv --set ID --label NAME`), so
/// a role can name a profile the way the operator does. Names only, no values.
fn names_path(home: &Path) -> PathBuf {
    home.join(".rmux").join("profile-names.json")
}

pub type Names = std::collections::BTreeMap<String, std::collections::BTreeMap<String, String>>;

pub fn record_profile_name(home: &Path, kind: &str, set: &str, label: &str) -> std::io::Result<()> {
    let path = names_path(home);
    let mut names: Names = std::fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    if names.get(kind).and_then(|m| m.get(set)).map(String::as_str) == Some(label) {
        return Ok(());
    }
    names.entry(kind.to_owned()).or_default().insert(set.to_owned(), label.to_owned());
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let temp = path.with_extension(format!("json.{}.tmp", std::process::id()));
    std::fs::write(&temp, serde_json::to_string_pretty(&names).unwrap_or_default())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(0o600));
    }
    std::fs::rename(&temp, &path)
}

/// A role's `profile` → the set id: an id as given, else the one display name
/// (case-insensitive) recorded for that kind. Ambiguous names are refused.
pub fn resolve_profile(home: &Path, kind: &str, wanted: &str) -> Result<String, String> {
    resolve_profile_in(&profile_names(home), kind, wanted)
}

/// Every model profile the desktop app has delivered to this host, by kind:
/// `{ kind: { id: name } }`. Names only — the values never leave the daemon.
pub fn profile_names(home: &Path) -> Names {
    std::fs::read_to_string(names_path(home))
        .ok()
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn resolve_profile_in(names: &Names, kind: &str, wanted: &str) -> Result<String, String> {
    let of_kind = names.get(kind);
    if of_kind.is_some_and(|m| m.contains_key(wanted)) || matches!(wanted, "default" | "none") {
        return Ok(wanted.to_owned());
    }
    let hits: Vec<&String> = of_kind
        .map(|m| m.iter().filter(|(_, n)| n.eq_ignore_ascii_case(wanted)).map(|(id, _)| id).collect())
        .unwrap_or_default();
    match hits.as_slice() {
        [id] => Ok((*id).clone()),
        [] if rmux_claude_core::env_kind::valid_set_name(wanted) && of_kind.is_none() => Ok(wanted.to_owned()),
        [] => Err(format!(
            "no {kind} model profile called {wanted:?} on this host — open rmux on your desktop \
             (it sends every profile to your servers when it starts) or use the profile's id"
        )),
        _ => Err(format!("more than one {kind} model profile is called {wanted:?}; use its id in the role")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const UI: &str = "---\n\
        description: UI work # trailing comment\n\
        agent: claude\n\
        profile: \"Gemini UI\"\n\
        model: sonnet\n\
        tools: [Read, Edit, \"Bash\"]\n\
        disallowed-tools:\n  - WebFetch\n  - WebSearch\n\
        mcp: mcp.json\n\
        ---\n\
        You build the UI.\n";

    #[test]
    fn front_matter_and_body_parse() {
        let r = parse("ui", UI, Path::new("/p/.rmux/roles/ui.md")).unwrap();
        assert_eq!(r.description.as_deref(), Some("UI work"));
        assert_eq!(r.harness, Harness::Claude);
        assert_eq!(r.profile.as_deref(), Some("Gemini UI"));
        assert_eq!(r.model.as_deref(), Some("sonnet"));
        assert_eq!(r.tools, ["Read", "Edit", "Bash"]);
        assert_eq!(r.disallowed_tools, ["WebFetch", "WebSearch"]);
        assert_eq!(r.mcp.as_deref(), Some(Path::new("/p/.rmux/roles/mcp.json")));
        assert_eq!(r.body, "You build the UI.");
    }

    #[test]
    fn a_file_without_front_matter_is_all_instructions() {
        let r = parse("qa", "Test everything.\n", Path::new("/r/qa.md")).unwrap();
        assert_eq!(r.body, "Test everything.");
        assert_eq!(r.harness, Harness::Claude);
        let unterminated = parse("x", "---\nagent: codex\nno end", Path::new("/r/x.md")).unwrap();
        assert_eq!(unterminated.harness, Harness::Claude, "an unterminated block is body");
    }

    #[test]
    fn claude_only_settings_are_refused_on_other_harnesses() {
        let e = parse("o", "---\nagent: codex\ntools: Read\n---\nx", Path::new("/r/o.md")).unwrap_err();
        assert!(e.contains("Claude roles only"), "{e}");
        let e = parse("o", "---\nagent: gpt\n---\nx", Path::new("/r/o.md")).unwrap_err();
        assert!(e.contains("claude, codex or pi"), "{e}");
    }

    #[test]
    fn variadic_flags_never_end_the_argument_list() {
        let r = parse("ui", UI, Path::new("/p/.rmux/roles/ui.md")).unwrap();
        let args = claude_args(&r, Path::new("/h/.rmux/roles/.prompts/ui-1.md"));
        assert_eq!(args[args.len() - 2], "--append-system-prompt-file");
        assert!(args.windows(2).any(|w| w == ["--tools", "Read,Edit,Bash"]));
        assert!(args.windows(2).any(|w| w == ["--disallowedTools", "WebFetch,WebSearch"]));
        assert!(args.contains(&"--strict-mcp-config".to_owned()));
        assert!(args.windows(2).any(|w| w == ["--model", "sonnet"]));
    }

    #[test]
    fn role_names_are_file_names() {
        assert!(valid_name("full-stack") && valid_name("qa_2") && valid_name("devops.v2"));
        for bad in ["", "../x", "a b", ".hidden", "a/b"] {
            assert!(!valid_name(bad), "{bad:?}");
        }
    }

    #[test]
    fn a_written_role_reads_back_as_written() {
        let spec = RoleSpec {
            description: Some("UI work, \"pixel\" perfect".into()),
            harness: Some(Harness::Claude),
            profile: Some("Gemini UI".into()),
            model: Some("sonnet".into()),
            tools: vec!["Read".into(), "Edit".into(), "Bash(pnpm *)".into()],
            disallowed_tools: vec!["WebFetch".into()],
            mcp: Some("mcp.json".into()),
            instructions: Some("You build the UI.\n\n# Rules\n- tokens only".into()),
        };
        let text = render("ui", &spec).unwrap();
        let r = parse("ui", &text, Path::new("/p/.rmux/roles/ui.md")).unwrap();
        assert_eq!(r.description.as_deref(), Some("UI work, \"pixel\" perfect"));
        assert_eq!(r.profile.as_deref(), Some("Gemini UI"));
        assert_eq!(r.tools, ["Read", "Edit", "Bash(pnpm *)"]);
        assert_eq!(r.disallowed_tools, ["WebFetch"]);
        assert_eq!(r.mcp, Some(PathBuf::from("/p/.rmux/roles/mcp.json")));
        assert_eq!(r.body, "You build the UI.\n\n# Rules\n- tokens only");
        // And `set` keeps what it was not asked to change.
        let again = render("ui", &RoleSpec::of(&r)).unwrap();
        assert_eq!(again, text);

        assert!(render("x", &RoleSpec { description: Some("a\nb".into()), ..Default::default() }).is_err());
        assert!(render("x", &RoleSpec { tools: vec!["a,b".into()], ..Default::default() }).is_err());
        let codex = RoleSpec { harness: Some(Harness::Codex), tools: vec!["Read".into()], ..Default::default() };
        assert!(render("x", &codex).is_err(), "tools are Claude-only");
        assert!(render("x", &RoleSpec::default()).unwrap().contains("You are the x on this project."));
    }

    #[test]
    fn roles_belong_to_the_project() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        let other = tmp.path().join("other");
        let sub = repo.join("web").join("src");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::create_dir_all(&other).unwrap();
        std::fs::create_dir_all(repo.join(".git")).unwrap();
        std::fs::create_dir_all(repo.join(".rmux/roles/qa/skills/e2e")).unwrap();
        std::fs::write(repo.join(".rmux/roles/qa/ROLE.md"), "repo qa").unwrap();
        // A role file in a sub-folder is not the project's.
        std::fs::create_dir_all(sub.join(".rmux/roles")).unwrap();
        std::fs::write(sub.join(".rmux/roles/stray.md"), "stray").unwrap();

        assert_eq!(project_root(&sub), repo);
        let dirs = search_dirs(&sub);
        assert_eq!(dirs, [repo.join(".rmux/roles")]);
        let qa = locate("qa", &dirs).unwrap();
        assert_eq!(qa, repo.join(".rmux/roles/qa/ROLE.md"));
        assert_eq!(parse("qa", "repo qa", &qa).unwrap().skills_dir, Some(repo.join(".rmux/roles/qa/skills")));
        assert!(locate("stray", &dirs).is_none());
        // Another project sees none of them.
        assert!(locate("qa", &search_dirs(&other)).is_none());
        assert_eq!(roles_dir(&other), other.join(".rmux/roles"));
    }

    #[test]
    fn profiles_resolve_by_name_or_id() {
        let mut names = Names::new();
        names.entry("claude".into()).or_default().insert("p1".into(), "Gemini UI".into());
        names.entry("claude".into()).or_default().insert("p2".into(), "Opus".into());
        names.entry("claude".into()).or_default().insert("p3".into(), "opus".into());
        assert_eq!(resolve_profile_in(&names, "claude", "gemini ui").unwrap(), "p1");
        assert_eq!(resolve_profile_in(&names, "claude", "p2").unwrap(), "p2");
        assert_eq!(resolve_profile_in(&names, "claude", "default").unwrap(), "default");
        assert!(resolve_profile_in(&names, "claude", "OPUS").unwrap_err().contains("more than one"));
        assert!(resolve_profile_in(&names, "claude", "Nope").unwrap_err().contains("no claude model profile"));
        // Nothing recorded yet for the kind: an id-shaped value passes through.
        assert_eq!(resolve_profile_in(&names, "openai", "abc-1").unwrap(), "abc-1");
    }

    #[test]
    fn the_prompt_says_who_and_hands_off() {
        let r = parse("qa", "---\ndescription: Tests\n---\nBreak things.", Path::new("/r/qa.md")).unwrap();
        let p = system_prompt(&r);
        assert!(p.starts_with("# Your role in this rmux session: qa"));
        assert!(p.contains("Tests") && p.contains("Break things.") && p.contains("rmux spawn --role"));
        assert!(first_message(&r, Some("check login")).ends_with("check login\n"));
        assert!(first_message(&r, None).contains("wait for a task"));
    }
}
