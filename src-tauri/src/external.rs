//! Opening a link in the operator's real browser.

use rmux_transport::NoConsoleWindow;
use serde::Serialize;

/// A plain error message for the UI.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalError {
    pub message: String,
}

impl ExternalError {
    fn message(text: impl Into<String>) -> Self {
        Self { message: text.into() }
    }
}

/// Open a URL in the operator's real browser.
///
/// An app command rather than a plugin, so no ACL entry is needed — and more
/// importantly it is **restricted to `https`**. A general "open anything" bridge
/// reachable from the webview would let injected content launch a local file or a
/// custom scheme handler.
#[tauri::command]
pub async fn open_external(url: String) -> Result<(), ExternalError> {
    if !url.starts_with("https://") {
        return Err(ExternalError::message("only https links can be opened"));
    }

    let program = if cfg!(target_os = "macos") {
        "open"
    } else if cfg!(target_os = "windows") {
        "explorer"
    } else {
        "xdg-open"
    };

    tokio::process::Command::new(program)
        .no_console_window()
        .arg(&url)
        .spawn()
        .map_err(|e| ExternalError::message(format!("could not open a browser: {e}")))?;

    Ok(())
}
