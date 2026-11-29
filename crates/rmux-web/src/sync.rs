//! `GET /api/sync` — the desktop's workspace, for a browser on this host.
//!
//! A browser's session list lives in its own `localStorage`, so sessions made
//! on the operator's laptop never appeared on the phone. The desktop app now
//! writes `<data dir>/sync.json` onto this host whenever its workspace changes
//! (`rmux_app::web_sync`, `ui/src/lib/web-sync.ts`); this route hands it to the
//! page, which merges it into its own list.
//!
//! Format (owned by the desktop's `ui/src/lib/web-sync-model.ts`):
//! `{"version": 1, "pushedAt": <ms>, "from": "<name>", "laptopOnly": <n>,
//!   "servers": [...], "projects": [...], "sessions": [...]}` — only the
//! envelope is checked here; the arrays are the desktop's persisted workspace
//! entities, passed through.
//!
//! Same rules as [`crate::seed`]: read per request (a push needs no restart),
//! size-capped, validated before it is served, `no-store`, and authenticated
//! like every `/api` route — it names hosts, folders and sessions.

use std::sync::Arc;

use axum::extract::State;
use axum::http::{HeaderValue, StatusCode, header};
use axum::response::{IntoResponse, Response};

use crate::{AppState, error};

pub const FILE_NAME: &str = "sync.json";
/// The same ceiling the desktop refuses to push past (`rmux_app::web_sync::MAX_SYNC_BYTES`).
pub const MAX_SYNC_BYTES: u64 = rmux_app::web_sync::MAX_SYNC_BYTES as u64;

pub(crate) async fn serve(State(state): State<Arc<AppState>>) -> Response {
    let path = &state.sync;
    let meta = match tokio::fs::metadata(path).await {
        Ok(m) if m.is_file() => m,
        _ => return error(StatusCode::NOT_FOUND, format!("no {FILE_NAME} in the server's data directory")),
    };
    if meta.len() > MAX_SYNC_BYTES {
        return error(StatusCode::INTERNAL_SERVER_ERROR, format!("{FILE_NAME} is larger than {MAX_SYNC_BYTES} bytes"));
    }
    let bytes = match tokio::fs::read(path).await {
        Ok(b) => b,
        Err(e) => return error(StatusCode::INTERNAL_SERVER_ERROR, format!("reading {FILE_NAME}: {e}")),
    };
    let doc: serde_json::Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(e) => return error(StatusCode::INTERNAL_SERVER_ERROR, format!("{FILE_NAME} is not JSON: {e}")),
    };
    let versioned = doc.as_object().and_then(|o| o.get("version")).and_then(serde_json::Value::as_u64) == Some(1);
    if !versioned {
        return error(StatusCode::INTERNAL_SERVER_ERROR, format!("{FILE_NAME} is not an object with \"version\": 1"));
    }
    let mut res = axum::Json(doc).into_response();
    res.headers_mut().insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    res
}
