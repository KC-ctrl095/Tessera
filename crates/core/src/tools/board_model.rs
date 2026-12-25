//! `whiteboard show` for 3D models: reads the files the tool named and has
//! `tessera-model3d` make the page the chat draws.

use std::path::PathBuf;

use serde_json::Value;
use tessera_proto::BoardContent;

use super::ToolCtx;

/// One call at a time: a large model takes up to about 1 GB of the server's memory
/// while it is read, and several chats may show one at once.
static READING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

/// Whether this file is a 3D model, by its ending.
pub(super) fn is_model(path: &std::path::Path) -> bool {
    path.extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| tessera_model3d::KINDS.contains(&e.to_ascii_lowercase().as_str()))
}

/// The page for these model files, and one line about them for the agent.
/// `args` are the tool call's own arguments.
pub(super) async fn content(
    paths: &[PathBuf],
    args: &Value,
    ctx: &ToolCtx,
) -> Result<(BoardContent, String), String> {
    // Checked before anything is read, so a long list can't fill memory.
    if paths.len() > tessera_model3d::MAX_FILES {
        return Err(format!(
            "At most {} model files can be shown together.",
            tessera_model3d::MAX_FILES
        ));
    }
    let reading = READING.lock().await;
    let mut left = tessera_model3d::MAX_BYTES as u64;
    let mut models = Vec::new();
    for path in paths {
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default();
        // Past the limit for all files together, the read refuses by itself.
        let bytes = super::files::authorized_bytes(path, ctx, left)
            .await
            .map_err(|e| format!("{}: {e}", path.display()))?;
        left -= bytes.len() as u64;
        models.push(tessera_model3d::Source { name, bytes });
    }
    let args = args.clone();
    let page = tokio::task::spawn_blocking(move || {
        // Held here, as this goes on when the call is stopped.
        let _reading = reading;
        tessera_model3d::page(&models, &args)
    })
    .await
    .map_err(|e| e.to_string())??;
    Ok((BoardContent::Html { html: page.html }, page.summary))
}
