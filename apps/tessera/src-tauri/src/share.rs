//! What another app shared through Android's Share menu, on its way to the
//! page. Kotlin decides what is allowed and reads the files (ShareEntry.kt,
//! ShareTarget.kt); the page gets names and bytes, never an address.
#![cfg_attr(not(mobile), allow(dead_code))] // Desktops only build the tests.
use base64::Engine;
use serde::{Deserialize, Serialize};
use tauri::ipc::Response;

/// A share that waits for the user to pick a chat.
#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Shared {
    id: u32,
    text: String,
    /// More text, or more files, than the app takes was left out.
    text_cut: bool,
    files_cut: bool,
    files: Vec<SharedFile>,
    /// Names of files that were turned down.
    refused: Vec<String>,
}

/// What the other app says about a file. Its size is only for the list.
#[derive(Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(default)]
pub struct SharedFile {
    name: String,
    r#type: String,
    size: u64,
}

/// The next part of a file, empty at its end.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Piece {
    data: String,
    too_large: bool,
}

impl Piece {
    /// Bytes, not JSON: the page puts files of up to 25 MB together from these.
    fn reply(self) -> Result<Response, String> {
        if self.too_large {
            return Err("too large".into());
        }
        base64::engine::general_purpose::STANDARD
            .decode(self.data)
            .map(Response::new)
            .map_err(|_| "unreadable".into())
    }
}

/// Only Android has this menu.
async fn android<T: serde::de::DeserializeOwned>(
    app: &tauri::AppHandle,
    command: &str,
    args: serde_json::Value,
) -> Result<T, String> {
    #[cfg(target_os = "android")]
    {
        use tessera_background::BackgroundExt;
        app.background().voice_call(command, args).await
    }
    #[cfg(not(target_os = "android"))]
    {
        let _ = (app, command, args);
        Err("not on this device".into())
    }
}

/// Tells the page that something may wait, without saying what.
#[tauri::command]
pub async fn share_watch(
    app: tauri::AppHandle,
    events: tauri::ipc::Channel<serde_json::Value>,
) -> Result<(), String> {
    let args = serde_json::json!({ "event": "share", "handler": events });
    android(&app, "registerListener", args).await
}

/// What waits, handed out once; nothing while the phone is locked.
#[tauri::command]
pub async fn share_take(app: tauri::AppHandle) -> Result<Option<Shared>, String> {
    android(&app, "shareTake", serde_json::json!({})).await
}

/// The next part of one file; each file can be read once.
#[tauri::command]
pub async fn share_read(app: tauri::AppHandle, share: u32, file: u32) -> Result<Response, String> {
    let args = serde_json::json!({ "share": share, "file": file });
    android::<Piece>(&app, "shareRead", args).await?.reply()
}

/// The page is done with it, or the user closed it.
#[tauri::command]
pub async fn share_drop(app: tauri::AppHandle, share: u32) -> Result<(), String> {
    android(&app, "shareDrop", serde_json::json!({ "share": share })).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tauri::ipc::{InvokeResponseBody, IpcResponse};

    #[test]
    fn the_page_gets_what_android_says() {
        // As ShareTarget.take writes it.
        let from_android = json!({
            "id": 3, "text": "Look at this", "textCut": false, "filesCut": true,
            "files": [
                { "name": "Screenshot.png", "type": "image/png", "size": 48213 },
                { "name": "Shared file", "type": "application/octet-stream", "size": 0 },
            ],
            "refused": ["keys.json"],
        });
        let shared: Option<Shared> = serde_json::from_value(from_android.clone()).unwrap();
        assert_eq!(serde_json::to_value(shared.unwrap()).unwrap(), from_android);
    }

    #[test]
    fn nothing_waiting_is_nothing() {
        assert_eq!(
            serde_json::from_str::<Option<Shared>>("null").unwrap(),
            None
        );
        // Text alone needs no list of files.
        let text: Option<Shared> =
            serde_json::from_value(json!({ "id": 1, "text": "hi" })).unwrap();
        assert_eq!(
            text,
            Some(Shared {
                id: 1,
                text: "hi".into(),
                ..Shared::default()
            })
        );
    }

    fn reply(from_android: serde_json::Value) -> Result<Vec<u8>, String> {
        let piece: Piece = serde_json::from_value(from_android).unwrap();
        match piece.reply()?.body().unwrap() {
            InvokeResponseBody::Raw(bytes) => Ok(bytes),
            InvokeResponseBody::Json(json) => panic!("not bytes: {json}"),
        }
    }

    #[test]
    fn a_file_arrives_as_bytes_until_an_empty_part() {
        assert_eq!(
            reply(json!({ "data": "AAH/aGk=" })).unwrap(),
            b"\0\x01\xffhi"
        );
        assert_eq!(reply(json!({ "data": "" })).unwrap(), b"");
    }

    #[test]
    fn a_file_that_fails_says_only_why() {
        assert_eq!(reply(json!({ "tooLarge": true })).unwrap_err(), "too large");
        assert_eq!(
            reply(json!({ "data": "not base64!" })).unwrap_err(),
            "unreadable"
        );
    }
}
