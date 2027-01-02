//! Watch the files of one folder in `~/.rmux` for edits made outside rmux.

use std::path::PathBuf;
use std::time::Duration;

/// Call `on_change` after a file in `dir` that `wanted` names is written, replaced
/// or removed.
///
/// Best-effort: a machine where the watch cannot be set up still runs, and picks
/// the edit up on the next launch. `on_change` also hears rmux's own writes, so
/// it compares contents rather than assuming a hand-edit.
pub fn watch(
    dir: PathBuf,
    wanted: impl Fn(&str) -> bool + Send + 'static,
    mut on_change: impl FnMut() + Send + 'static,
) {
    use notify::{EventKind, RecursiveMode, Watcher};

    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }

    let (tx, rx) = std::sync::mpsc::channel();
    let mut watcher = match notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(event) = res else { return };
        // Not `Access`: reading the file back would then report itself for ever.
        let relevant = !matches!(event.kind, EventKind::Access(_) | EventKind::Other);
        if relevant && event.paths.iter().any(|p| p.file_name().and_then(|n| n.to_str()).is_some_and(&wanted)) {
            let _ = tx.send(());
        }
    }) {
        Ok(w) => w,
        Err(e) => {
            tracing::warn!(error = %e, dir = %dir.display(), "file watcher unavailable — hand-edits need a relaunch");
            return;
        }
    };
    // The folder, not its files: editors that save by writing a temp file and
    // renaming over the original change the inode, and a watch on the file itself
    // would go deaf after the first such save.
    if let Err(e) = watcher.watch(&dir, RecursiveMode::NonRecursive) {
        tracing::warn!(error = %e, dir = %dir.display(), "could not watch the config dir");
        return;
    }

    std::thread::spawn(move || {
        // Held for the life of the thread; dropping it stops the watch.
        let _watcher = watcher;
        while rx.recv().is_ok() {
            // One save is several events, and mid-rename the file is briefly
            // absent. Let it settle, then report once.
            std::thread::sleep(Duration::from_millis(60));
            while rx.try_recv().is_ok() {}
            on_change();
        }
    });
}
