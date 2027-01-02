//! The operator's own stylesheet: `~/.rmux/rmux.css`.
//!
//! The file is the source of truth. Settings edits it, any editor may too, and
//! every window hears about either. rmux only writes it when the operator types
//! in Settings, and **never over an edit it has not seen** — see [`write_at`].

use std::io::ErrorKind;
use std::path::{Path, PathBuf};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, Runtime, State};

/// Emitted to every window with the whole [`UserCss`] when the file changes.
pub const USER_CSS_CHANGED: &str = "user-css-changed";

/// Far beyond a hand-written stylesheet; a bigger file is a mistake, and every
/// window would parse it.
const MAX_BYTES: u64 = 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct UserCss {
    /// `None` when there is no file.
    pub css: Option<String>,
    pub path: String,
}

/// The contents every window was last told about. Held across a write and across
/// the watcher's read, so the watcher can neither see half of our own write nor
/// report it back as somebody else's edit.
#[derive(Default)]
pub struct UserCssStore {
    seen: Mutex<Option<String>>,
}

fn file_path() -> Result<PathBuf, String> {
    let home = dirs::home_dir().ok_or_else(|| "no home directory".to_string())?;
    Ok(home.join(".rmux").join("rmux.css"))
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

/// Write `css`, refusing unless the file still holds `expected` (`None`: no file).
/// Writes through a symlink, so a file kept in a dotfiles repo stays there.
fn write_at(path: &Path, css: &str, expected: Option<&str>) -> Result<(), String> {
    if read_at(path)?.as_deref() != expected {
        return Err("The file was changed outside rmux, so this edit was not saved.".to_owned());
    }
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    std::fs::write(path, css).map_err(|e| format!("could not write {}: {e}", path.display()))
}

#[tauri::command]
pub fn user_css_read() -> Result<UserCss, String> {
    let path = file_path()?;
    Ok(UserCss { css: read_at(&path)?, path: path.display().to_string() })
}

#[tauri::command]
pub fn user_css_write<R: Runtime>(
    app: AppHandle<R>,
    store: State<'_, UserCssStore>,
    css: String,
    expected: Option<String>,
) -> Result<UserCss, String> {
    let path = file_path()?;
    let mut seen = store.seen.lock();
    write_at(&path, &css, expected.as_deref())?;
    *seen = Some(css.clone());
    let state = UserCss { css: Some(css), path: path.display().to_string() };
    let _ = app.emit(USER_CSS_CHANGED, state.clone());
    Ok(state)
}

pub fn start_watcher<R: Runtime>(app: AppHandle<R>) {
    let Ok(path) = file_path() else { return };
    *app.state::<UserCssStore>().seen.lock() = read_at(&path).ok().flatten();
    crate::config_watch::watch(path.clone(), move || {
        let store = app.state::<UserCssStore>();
        let mut seen = store.seen.lock();
        let css = match read_at(&path) {
            Ok(css) => css,
            Err(e) => {
                tracing::warn!(error = %e, "rmux.css could not be read — keeping the last version");
                return;
            }
        };
        if *seen == css {
            return;
        }
        seen.clone_from(&css);
        let _ = app.emit(USER_CSS_CHANGED, UserCss { css, path: path.display().to_string() });
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A directory of this test's own, removed when it ends.
    struct Dir(PathBuf);
    impl Dir {
        fn new(name: &str) -> Self {
            let dir = std::env::temp_dir().join(format!("rmux-css-{}-{name}", std::process::id()));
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
        crate::config_watch::watch(dir.file(), move || {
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
