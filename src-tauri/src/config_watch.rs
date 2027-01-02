//! Watch one file in `~/.rmux` for edits made outside rmux.

use std::path::PathBuf;
use std::time::Duration;

/// Call `on_change` after `path` is written, replaced or removed.
///
/// Best-effort: a machine where the watch cannot be set up still runs, and picks
/// the edit up on the next launch. `on_change` also hears rmux's own writes, so
/// it compares contents rather than assuming a hand-edit.
pub fn watch(path: PathBuf, mut on_change: impl FnMut() + Send + 'static) {
    use notify::{EventKind, RecursiveMode, Watcher};

    let Some(dir) = path.parent().map(PathBuf::from) else { return };
    if std::fs::create_dir_all(&dir).is_err() {
        return;
    }

    let (tx, rx) = std::sync::mpsc::channel();
    let wanted = path.clone();
    let mut watcher = match notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
        let Ok(event) = res else { return };
        // Not `Access`: reading the file back would then report itself for ever.
        let relevant = !matches!(event.kind, EventKind::Access(_) | EventKind::Other);
        if relevant && event.paths.contains(&wanted) {
            let _ = tx.send(());
        }
    }) {
        Ok(w) => w,
        Err(e) => {
            tracing::warn!(error = %e, path = %path.display(), "file watcher unavailable — hand-edits need a relaunch");
            return;
        }
    };
    // The directory, not the file: editors that save by writing a temp file and
    // renaming over the original change the inode, and a watch on the file itself
    // would go deaf after the first such save.
    if let Err(e) = watcher.watch(&dir, RecursiveMode::NonRecursive) {
        tracing::warn!(error = %e, path = %path.display(), "could not watch the config dir");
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
