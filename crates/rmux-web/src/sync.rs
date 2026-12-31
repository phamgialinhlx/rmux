//! `GET /api/sync` — every device's workspace, merged, for a browser or another
//! desktop on this host.
//!
//! A browser's (and now a second desktop's) session list lives in its own
//! storage, so a session started on one machine never appeared on another. Each
//! desktop writes its *own* `<data dir>/sync.<device>.json` whenever its
//! workspace changes (`rmux_app::web_sync`, `ui/src/lib/web-sync.ts`); this
//! route folds all of them together ([`crate::sync_merge`]) and hands the result
//! to the page, which merges it into its own list.
//!
//! **Per device, not one shared file** — two desktops writing one `sync.json`
//! over SSH means the last writer clobbers the other and loses a session. A
//! file each means no writer reads-modifies-writes a shared file, so there is no
//! lost update and no lock to hold across SSH; the merge happens here, on read.
//! The legacy single-writer `sync.json` is still read as one of the devices, so
//! an un-updated desktop keeps working.
//!
//! Format (owned by the desktop's `ui/src/lib/web-sync-model.ts`):
//! `{"version": 1, "pushedAt": <ms>, "from": "<name>", "laptopOnly": <n>,
//!   "servers": [...], "projects": [...], "sessions": [...]}`, plus the additive
//! per-item `updatedAt` and top-level `tombstones` the merge uses.
//!
//! Same rules as [`crate::seed`]: read per request (a push needs no restart),
//! size-capped per file, `no-store`, and authenticated like every `/api` route —
//! it names hosts, folders and sessions.

use std::path::Path;
use std::sync::Arc;

use axum::extract::State;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};

use crate::sync_merge::merge_docs;
use crate::{AppState, error};

pub const FILE_NAME: &str = "sync.json";
/// The prefix and suffix of a per-device file: `sync.<device>.json`.
const DEVICE_PREFIX: &str = "sync.";
const DEVICE_SUFFIX: &str = ".json";
/// The same ceiling the desktop refuses to push past (`rmux_app::web_sync::MAX_SYNC_BYTES`).
pub const MAX_SYNC_BYTES: u64 = rmux_app::web_sync::MAX_SYNC_BYTES as u64;
/// A device file over the cap is skipped, not fatal — one oversized file must
/// not blank every other device's workspace.
const MAX_DEVICE_FILES: usize = 64;

/// Is `name` a sync document this route reads? `sync.json` (legacy, single
/// writer) or `sync.<device>.json` (per device). Backgrounds and the like are
/// in sibling paths, never matched here.
fn is_sync_file(name: &str) -> bool {
    name == FILE_NAME || (name.starts_with(DEVICE_PREFIX) && name.ends_with(DEVICE_SUFFIX) && name.len() > DEVICE_PREFIX.len() + DEVICE_SUFFIX.len())
}

/// Read and parse every valid device file in `dir`. Skips anything unreadable,
/// oversized or not JSON — the merge tolerates a bad file, so one device cannot
/// break the others.
async fn read_device_docs(dir: &Path) -> Vec<serde_json::Value> {
    let mut docs = Vec::new();
    let Ok(mut rd) = tokio::fs::read_dir(dir).await else { return docs };
    while let Ok(Some(entry)) = rd.next_entry().await {
        if docs.len() >= MAX_DEVICE_FILES {
            break;
        }
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !is_sync_file(name) {
            continue;
        }
        match entry.metadata().await {
            Ok(m) if m.is_file() && m.len() <= MAX_SYNC_BYTES => {}
            _ => continue,
        }
        let Ok(bytes) = tokio::fs::read(entry.path()).await else { continue };
        // Only a well-formed `version: 1` object counts as a device document, so
        // a stray or wrong-version file reads as "no device here" rather than as
        // an empty-but-present workspace.
        if let Ok(v) = serde_json::from_slice::<serde_json::Value>(&bytes)
            && v.get("version").and_then(serde_json::Value::as_i64) == Some(1)
        {
            docs.push(v);
        }
    }
    docs
}

pub(crate) async fn serve(State(state): State<Arc<AppState>>) -> Response {
    // The data directory is the parent of the legacy sync path.
    let dir = match state.sync.parent() {
        Some(d) => d,
        None => return error(StatusCode::INTERNAL_SERVER_ERROR, "the sync path has no parent directory".to_string()),
    };
    let docs = read_device_docs(dir).await;
    if docs.is_empty() {
        // No device has pushed yet: a browser treats this exactly as "nothing to
        // merge", which is the same as the old 404 but without the error noise.
        return error(StatusCode::NOT_FOUND, format!("no {FILE_NAME} in the server's data directory"));
    }
    let merged = merge_docs(&docs);
    let mut res = axum::Json(merged).into_response();
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recognises_legacy_and_per_device_names_only() {
        assert!(is_sync_file("sync.json"));
        assert!(is_sync_file("sync.mac-mini.json"));
        assert!(is_sync_file("sync.A1B2.json"));
        assert!(!is_sync_file("sync..json")); // empty device id
        assert!(!is_sync_file("secrets.json"));
        assert!(!is_sync_file("sync.json.bak"));
        assert!(!is_sync_file("backgrounds"));
    }
}
