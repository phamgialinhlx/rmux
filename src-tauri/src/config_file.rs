//! The files in `~/.rmux` that people edit by hand: `settings.json`, `rmux.css`,
//! and one file per theme in `themes/`.
//!
//! The file is the source of truth. Settings edits it, any editor may too, and
//! every window hears about either. This module only moves text: what the text
//! means, and creating a missing file, is the UI's (`ui/src/lib/settings-file.ts`,
//! `user-css.ts`, `theme-runtime.ts`). What it guarantees is that rmux **never
//! writes over an edit it has not seen** — see [`write_at`] — and that what a file
//! held before a change can be brought back: see [`keep`].

use std::collections::{BTreeSet, HashMap};
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use parking_lot::Mutex;
use rmux_transport::NoConsoleWindow;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

/// Emitted to every window with a [`ConfigFile`] when a file changes.
pub const CONFIG_CHANGED: &str = "config-changed";

const FILES: [&str; 2] = ["settings.json", "rmux.css"];
const THEMES: &str = "themes";

/// Far beyond anything hand-written; a bigger file is a mistake, and every window
/// would parse it.
const MAX_BYTES: u64 = 1024 * 1024;
/// Every window holds them all.
const MAX_THEMES: usize = 300;

/// Earlier versions kept of each file.
const VERSIONS: usize = 30;
/// A change after this much quiet starts a new version; typing and dragging are
/// one change, not hundreds.
const QUIET: Duration = Duration::from_secs(20);
/// And one is kept this often through a long stretch without a pause.
const AT_MOST: Duration = Duration::from_secs(300);

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct ConfigFile {
    /// Relative to `~/.rmux`, with `/`: `themes/nord.css`.
    pub name: String,
    /// `None` when there is no file.
    pub text: Option<String>,
    pub path: String,
    /// Edited outside rmux. Windows share localStorage, so for a save made in the
    /// app they already have the values, and re-applying an older one would undo
    /// whatever was changed since.
    pub external: bool,
}

/// An earlier version of a file. `id` is when it was replaced, in milliseconds.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Version {
    pub id: String,
}

#[derive(Default)]
struct Seen {
    text: Option<String>,
    changed: Option<Instant>,
    kept: Option<Instant>,
}

/// The contents every window was last told about, by file. Held across a write
/// and across the watcher's read, so the watcher can neither see half of our own
/// write nor report it back as somebody else's edit.
#[derive(Default)]
pub struct ConfigStore {
    seen: Mutex<HashMap<String, Seen>>,
}

/// `themes/<something>.css`, and nothing that could be another path.
fn is_theme(name: &str) -> bool {
    name.strip_prefix("themes/").and_then(|n| n.strip_suffix(".css")).is_some_and(|stem| {
        !stem.is_empty()
            && stem.len() <= 100
            && !stem.starts_with('.')
            && !stem.contains(|c: char| c.is_control() || r#"/\:*?"<>|"#.contains(c))
    })
}

/// The only names the webview may ask for; anything else would be a file API.
fn check(name: &str) -> Result<(), String> {
    if FILES.contains(&name) || is_theme(name) {
        Ok(())
    } else {
        Err(format!("{name} is not a config file"))
    }
}

fn root() -> Result<PathBuf, String> {
    Ok(dirs::home_dir().ok_or_else(|| "no home directory".to_string())?.join(".rmux"))
}

fn read_at(path: &Path) -> Result<Option<String>, String> {
    let fail = |e: std::io::Error| format!("could not read {}: {e}", path.display());
    match std::fs::metadata(path) {
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(fail(e)),
        Ok(meta) if meta.len() > MAX_BYTES => {
            return Err(format!("{} is larger than 1 MB", path.display()));
        }
        Ok(_) => {}
    }
    match std::fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
        Err(e) => Err(fail(e)),
    }
}

const MOVED_ON: &str = "The file was changed outside rmux, so this edit was not saved.";

/// Write `text`, refusing unless the file still holds `expected` (`None`: no file).
/// Writes through a symlink, so a file kept in a dotfiles repo stays there.
fn write_at(path: &Path, text: &str, expected: Option<&str>) -> Result<(), String> {
    if read_at(path)?.as_deref() != expected {
        return Err(MOVED_ON.to_owned());
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(path, text).map_err(|e| format!("could not write {}: {e}", path.display()))
}

/// The theme files there are, by name. An unreadable folder has none.
fn theme_names(root: &Path) -> Vec<String> {
    let Ok(entries) = std::fs::read_dir(root.join(THEMES)) else { return Vec::new() };
    let mut names: Vec<String> = entries
        .flatten()
        .filter_map(|e| Some(format!("{THEMES}/{}", e.file_name().to_str()?)))
        .filter(|name| is_theme(name))
        .collect();
    names.sort();
    names.truncate(MAX_THEMES);
    names
}

/* --------------------------------------------------------- earlier versions */

fn history_dir(root: &Path, name: &str) -> PathBuf {
    root.join("history").join(name)
}

/// Newest first.
fn versions(root: &Path, name: &str) -> Vec<u128> {
    let Ok(entries) = std::fs::read_dir(history_dir(root, name)) else { return Vec::new() };
    let mut ids: Vec<u128> = entries.flatten().filter_map(|e| e.file_name().to_str()?.parse().ok()).collect();
    ids.sort_unstable_by(|a, b| b.cmp(a));
    ids
}

/// Keep `text`, which is about to be (or has just been) replaced.
fn keep(root: &Path, name: &str, text: &str) -> std::io::Result<()> {
    let dir = history_dir(root, name);
    let ids = versions(root, name);
    if let Some(last) = ids.first()
        && std::fs::read_to_string(dir.join(last.to_string())).is_ok_and(|t| t == text)
    {
        return Ok(());
    }
    std::fs::create_dir_all(&dir)?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis());
    // Never the same id twice, whatever the clock does.
    let id = ids.first().map_or(now, |last| now.max(last + 1));
    std::fs::write(dir.join(id.to_string()), text)?;
    for old in ids.iter().skip(VERSIONS - 1) {
        let _ = std::fs::remove_file(dir.join(old.to_string()));
    }
    Ok(())
}

/// Record that `name` now holds `text`, keeping what it held if this change starts
/// a new version. Losing a version must not lose the edit, so failing only warns.
fn replace(seen: &mut Seen, root: &Path, name: &str, text: Option<String>, always: bool) {
    let recent = |at: Option<Instant>, within: Duration| at.is_some_and(|at| at.elapsed() < within);
    let same_change = recent(seen.changed, QUIET) && recent(seen.kept, AT_MOST);
    if let Some(old) = seen.text.as_deref()
        && !old.trim().is_empty()
        && (always || text.is_none() || !same_change)
    {
        if let Err(e) = keep(root, name, old) {
            tracing::warn!(error = %e, name, "the earlier version could not be kept");
        }
        seen.kept = Some(Instant::now());
    }
    seen.changed = Some(Instant::now());
    seen.text = text;
}

/* ---------------------------------------------------------------- commands */

fn describe(root: &Path, name: &str, text: Option<String>, external: bool) -> ConfigFile {
    ConfigFile { name: name.to_owned(), text, path: root.join(name).display().to_string(), external }
}

#[tauri::command]
pub fn config_read(name: String) -> Result<ConfigFile, String> {
    check(&name)?;
    let root = root()?;
    let text = read_at(&root.join(&name))?;
    Ok(describe(&root, &name, text, false))
}

/// Every theme file. One that cannot be read is left out, with the reason logged:
/// it must not take the others with it.
#[tauri::command]
pub fn config_themes() -> Result<Vec<ConfigFile>, String> {
    let root = root()?;
    let mut files = Vec::new();
    for name in theme_names(&root) {
        match read_at(&root.join(&name)) {
            Ok(Some(text)) => files.push(describe(&root, &name, Some(text), false)),
            Ok(None) => {}
            Err(e) => tracing::warn!(error = %e, "a theme was left out"),
        }
    }
    Ok(files)
}

/// `separate`: a change of its own (a reset, a restored version), never folded
/// into the typing just before it.
#[tauri::command]
pub fn config_write<R: Runtime>(
    app: AppHandle<R>,
    store: State<'_, ConfigStore>,
    name: String,
    text: String,
    expected: Option<String>,
    separate: Option<bool>,
) -> Result<ConfigFile, String> {
    check(&name)?;
    let root = root()?;
    let mut all = store.seen.lock();
    write_at(&root.join(&name), &text, expected.as_deref())?;
    let seen = all.entry(name.clone()).or_default();
    seen.text = expected;
    replace(seen, &root, &name, Some(text.clone()), separate.unwrap_or(false));
    let file = describe(&root, &name, Some(text), false);
    let _ = app.emit(CONFIG_CHANGED, file.clone());
    Ok(file)
}

/// Delete a theme file, unless it was edited since `expected` was read. The other
/// files always exist, so they cannot be named here.
#[tauri::command]
pub fn config_remove<R: Runtime>(
    app: AppHandle<R>,
    store: State<'_, ConfigStore>,
    name: String,
    expected: String,
) -> Result<(), String> {
    if !is_theme(&name) {
        return Err(format!("{name} is not a theme"));
    }
    let root = root()?;
    let path = root.join(&name);
    let mut all = store.seen.lock();
    if read_at(&path)?.as_deref() != Some(expected.as_str()) {
        return Err(MOVED_ON.to_owned());
    }
    // Kept first: deleting is the one change with nothing left to go back to.
    keep(&root, &name, &expected).map_err(|e| format!("could not keep a copy of {name}: {e}"))?;
    std::fs::remove_file(&path).map_err(|e| format!("could not delete {}: {e}", path.display()))?;
    all.insert(name.clone(), Seen::default());
    let _ = app.emit(CONFIG_CHANGED, describe(&root, &name, None, false));
    Ok(())
}

/// Earlier versions of a file, newest first.
#[tauri::command]
pub fn config_versions(name: String) -> Result<Vec<Version>, String> {
    check(&name)?;
    Ok(versions(&root()?, &name).into_iter().map(|id| Version { id: id.to_string() }).collect())
}

#[tauri::command]
pub fn config_version(name: String, id: String) -> Result<String, String> {
    check(&name)?;
    let id: u128 = id.parse().map_err(|_| "not a version".to_owned())?;
    read_at(&history_dir(&root()?, &name).join(id.to_string()))?
        .ok_or_else(|| "That version is no longer kept.".to_owned())
}

/// Open a config file in the operator's own text editor.
#[tauri::command]
pub async fn config_open(name: String) -> Result<(), String> {
    check(&name)?;
    let path = root()?.join(&name);
    let (program, args): (_, &[&str]) = if cfg!(target_os = "macos") {
        // `-t`: the default *text editor*. Plain `open` hands a .css file to
        // whatever claimed the extension, which is often a browser.
        ("open", &["-t"])
    } else if cfg!(target_os = "windows") {
        ("explorer", &[])
    } else {
        ("xdg-open", &[])
    };
    tokio::process::Command::new(program)
        .no_console_window()
        .args(args)
        .arg(&path)
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("could not open {}: {e}", path.display()))
}

/* ----------------------------------------------------------------- watcher */

/// Tell every window about the files that no longer hold what it was last told.
fn compare<R: Runtime>(app: &AppHandle<R>, root: &Path, names: impl IntoIterator<Item = String>) {
    let store = app.state::<ConfigStore>();
    let mut all = store.seen.lock();
    for name in names {
        let text = match read_at(&root.join(&name)) {
            Ok(text) => text,
            Err(e) => {
                tracing::warn!(error = %e, "config file could not be read — keeping the last version");
                continue;
            }
        };
        let seen = all.entry(name.clone()).or_default();
        if seen.text == text {
            continue;
        }
        replace(seen, root, &name, text.clone(), false);
        let _ = app.emit(CONFIG_CHANGED, describe(root, &name, text, true));
    }
}

pub fn start_watcher<R: Runtime>(app: AppHandle<R>) {
    let Ok(root) = root() else { return };
    let themes = root.join(THEMES);
    {
        let store = app.state::<ConfigStore>();
        let mut all = store.seen.lock();
        for name in FILES.map(str::to_owned).into_iter().chain(theme_names(&root)) {
            let text = read_at(&root.join(&name)).ok().flatten();
            all.insert(name, Seen { text, ..Seen::default() });
        }
    }
    let (here, handle) = (root.clone(), app.clone());
    crate::config_watch::watch(root.clone(), |file| FILES.contains(&file), move || {
        compare(&handle, &here, FILES.map(str::to_owned));
    });
    crate::config_watch::watch(themes, |file| file.ends_with(".css"), move || {
        // Those there now, and those that were: a deleted one is news too.
        let mut names: BTreeSet<String> = theme_names(&root).into_iter().collect();
        names.extend(app.state::<ConfigStore>().seen.lock().keys().filter(|n| is_theme(n)).cloned());
        compare(&app, &root, names);
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A directory of this test's own, removed when it ends.
    struct Dir(PathBuf);
    impl Dir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("rmux-config-{}-{name}", std::process::id()));
            let _ = std::fs::remove_dir_all(&dir);
            std::fs::create_dir_all(&dir).unwrap();
            // As the OS reports it: the temp dir is a symlink on macOS.
            Self(dir.canonicalize().unwrap())
        }
        fn file(&self) -> PathBuf {
            self.0.join("rmux.css")
        }
    }
    impl Drop for Dir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn only_the_config_files_can_be_named() {
        for ok in ["settings.json", "rmux.css", "themes/nord.css", "themes/My Thème.css"] {
            assert!(check(ok).is_ok(), "{ok}");
        }
        for bad in [
            "../.ssh/id_ed25519",
            "theme.toml",
            "themes/../rmux.css",
            "themes/a/b.css",
            "themes/a\\b.css",
            "themes/c:b.css",
            "themes/.css",
            "themes/.hidden.css",
            "themes/nord.toml",
            "themes/a\0.css",
            "history/rmux.css",
        ] {
            assert!(check(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn themes_are_the_css_files_in_the_folder() {
        let dir = Dir::new("themes");
        assert!(theme_names(&dir.0).is_empty());
        std::fs::create_dir(dir.0.join("themes")).unwrap();
        for file in ["nord.css", "a b.css", ".nord.css.swp", "notes.txt"] {
            std::fs::write(dir.0.join("themes").join(file), "").unwrap();
        }
        assert_eq!(theme_names(&dir.0), ["themes/a b.css", "themes/nord.css"]);
    }

    fn kept(dir: &Dir) -> Vec<String> {
        versions(&dir.0, "rmux.css")
            .iter()
            .map(|id| std::fs::read_to_string(history_dir(&dir.0, "rmux.css").join(id.to_string())).unwrap())
            .collect()
    }

    #[test]
    fn typing_is_one_version_and_the_text_before_it_is_what_is_kept() {
        let dir = Dir::new("typing");
        let mut seen = Seen { text: Some("start".into()), ..Seen::default() };
        for text in ["start a", "start ab", "start abc"] {
            replace(&mut seen, &dir.0, "rmux.css", Some(text.into()), false);
        }
        assert_eq!(kept(&dir), ["start"]);
        // A reset straight after the typing keeps what was typed.
        replace(&mut seen, &dir.0, "rmux.css", Some("reset".into()), true);
        assert_eq!(kept(&dir), ["start abc", "start"]);
        // So does a file deleted by another program.
        replace(&mut seen, &dir.0, "rmux.css", None, false);
        assert_eq!(kept(&dir), ["reset", "start abc", "start"]);
    }

    #[test]
    fn a_pause_starts_a_new_version() {
        let dir = Dir::new("pause");
        let Some(earlier) = Instant::now().checked_sub(QUIET * 2) else { return };
        let mut seen = Seen { text: Some("one".into()), changed: Some(earlier), kept: Some(earlier) };
        replace(&mut seen, &dir.0, "rmux.css", Some("two".into()), false);
        assert_eq!(kept(&dir), ["one"]);
    }

    #[test]
    fn versions_are_bounded_and_never_repeated() {
        let dir = Dir::new("bounded");
        for i in 0..VERSIONS + 5 {
            keep(&dir.0, "rmux.css", &format!("{i}")).unwrap();
            keep(&dir.0, "rmux.css", &format!("{i}")).unwrap();
        }
        let all = kept(&dir);
        assert_eq!(all.len(), VERSIONS);
        assert_eq!(all[0], format!("{}", VERSIONS + 4));
    }

    #[test]
    fn a_missing_file_is_not_an_error_and_an_empty_one_is_a_file() {
        let dir = Dir::new("missing");
        assert_eq!(read_at(&dir.file()), Ok(None));
        std::fs::write(dir.file(), "").unwrap();
        assert_eq!(read_at(&dir.file()), Ok(Some(String::new())));
    }

    #[test]
    fn a_write_never_replaces_an_edit_it_has_not_seen() {
        let dir = Dir::new("conflict");
        write_at(&dir.file(), "a", None).unwrap();
        write_at(&dir.file(), "ab", Some("a")).unwrap();
        std::fs::write(dir.file(), "theirs").unwrap();
        assert!(write_at(&dir.file(), "abc", Some("ab")).is_err());
        assert!(write_at(&dir.file(), "abc", None).is_err());
        assert_eq!(read_at(&dir.file()), Ok(Some("theirs".to_owned())));
    }

    #[test]
    fn an_unreadable_file_is_an_error_and_is_left_alone() {
        let dir = Dir::new("binary");
        std::fs::write(dir.file(), [0xff, 0xfe, 0x00]).unwrap();
        assert!(read_at(&dir.file()).is_err());
        assert!(write_at(&dir.file(), "x", None).is_err());
        assert_eq!(std::fs::read(dir.file()).unwrap(), [0xff, 0xfe, 0x00]);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlinked_file_is_written_through() {
        let dir = Dir::new("symlink");
        let real = dir.0.join("dotfiles.css");
        std::fs::write(&real, "a").unwrap();
        std::os::unix::fs::symlink(&real, dir.file()).unwrap();
        write_at(&dir.file(), "b", Some("a")).unwrap();
        assert_eq!(std::fs::read_to_string(&real).unwrap(), "b");
        assert!(dir.file().symlink_metadata().unwrap().file_type().is_symlink());
    }

    #[test]
    fn the_watcher_hears_a_write_a_rename_over_and_a_removal() {
        use std::time::Duration;
        let dir = Dir::new("watch");
        let (tx, rx) = std::sync::mpsc::channel();
        crate::config_watch::watch(dir.0.clone(), |file| file == "rmux.css", move || {
            let _ = tx.send(());
        });
        let heard = |what: &str| {
            assert!(rx.recv_timeout(Duration::from_secs(5)).is_ok(), "not told about {what}");
            std::thread::sleep(Duration::from_millis(300));
            while rx.try_recv().is_ok() {}
        };
        std::thread::sleep(Duration::from_millis(200));
        std::fs::write(dir.file(), "a").unwrap();
        heard("a write");
        std::fs::write(dir.0.join("tmp"), "b").unwrap();
        std::fs::rename(dir.0.join("tmp"), dir.file()).unwrap();
        heard("a rename over the file");
        std::fs::remove_file(dir.file()).unwrap();
        heard("a removal");
    }
}
