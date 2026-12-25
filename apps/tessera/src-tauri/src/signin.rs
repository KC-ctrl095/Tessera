//! Signing in to ChatGPT from this app: OpenAI's page opens in the person's
//! own browser and leads back to a port of this device (`tessera-signin`).
//! What came back is a code that only the server can use, and it is handed on
//! there. The page (UI) asks the server how it stands; nothing of the answer
//! goes through it.
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use serde::Serialize;
use tauri::async_runtime::JoinHandle;
use tauri::{AppHandle, Manager, State};
use tessera_client::Client;
use tessera_proto::{ApiError, Request, SignIn};
use tessera_signin::{Said, WayBack, may_open, same_state, state_in};

use crate::AppState;

/// As long as the server waits for it.
const PATIENCE: Duration = Duration::from_secs(15 * 60);
/// So long the browser waits to say how it went, when the server is away.
const PAGE_WAITS: Duration = Duration::from_secs(20);
/// Where a browser finds the way back to the Android app (its manifest).
#[cfg(target_os = "android")]
const BACK: Option<&str> = Some("dev.tessera.app://back");
#[cfg(not(target_os = "android"))]
const BACK: Option<&str> = None;

/// The one sign-in whose page is open.
#[derive(Default)]
pub(crate) struct Going(Mutex<Option<One>>);

struct One {
    id: String,
    url: String,
    /// The browser is back: the rest ends by itself.
    back: Arc<AtomicBool>,
    waiting: JoinHandle<()>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Opened {
    sign_in: SignIn,
    /// A browser took it.
    opened: bool,
}

fn client(app: &AppHandle, server_id: &str) -> Option<Client> {
    let state = app.state::<AppState>();
    let conn = state.conn.lock();
    conn.as_ref()
        .filter(|(id, _)| id == server_id)
        .map(|(_, c)| c.clone())
}

/// Begin it and open the page. `null`: nothing can come back to this device
/// (both ports are taken, or the system lets no app wait), so a code it is.
#[tauri::command]
pub(crate) async fn sign_in_open(
    app: AppHandle,
    server_id: String,
    provider: String,
) -> Result<Option<Opened>, ApiError> {
    if cfg!(target_os = "ios") {
        return Ok(None);
    }
    let Some(server) = client(&app, &server_id) else {
        return Err(tessera_client::unanswered(
            "not connected to the selected server",
        ));
    };
    stop(&app, None);
    let way = match WayBack::listen().await {
        Ok(way) => way,
        Err(e) => {
            tracing::info!("no port for the way back of a sign-in: {e}");
            return Ok(None);
        }
    };
    let begin = Request::StartSignIn {
        provider,
        way: "browser".into(),
        port: Some(way.port()),
        here: false,
        id: None,
    };
    let sign_in: SignIn = serde_json::from_value(server.call(begin).await?)
        .map_err(|e| ApiError::new(tessera_proto::ErrorCode::Internal, e.to_string()))?;
    let Some(url) = sign_in.url.clone().filter(|url| may_open(url)) else {
        return Ok(None);
    };
    let back = Arc::new(AtomicBool::new(false));
    let waiting = tauri::async_runtime::spawn(wait(
        app.clone(),
        server_id,
        sign_in.id.clone(),
        state_in(&url),
        way,
        back.clone(),
    ));
    *app.state::<Going>().0.lock() = Some(One {
        id: sign_in.id.clone(),
        url: url.clone(),
        back,
        waiting,
    });
    signing_in(&app, true);
    let opened = open(&app, &url).await;
    Ok(Some(Opened { sign_in, opened }))
}

/// Open the page of the sign-in `id` again. False: this app doesn't wait for
/// it (the system ended the app in the meantime), so nothing would come back.
#[tauri::command]
pub(crate) async fn sign_in_page(app: AppHandle, id: String) -> bool {
    let url = {
        let going = app.state::<Going>();
        let one = going.0.lock();
        one.as_ref().filter(|o| o.id == id).map(|o| o.url.clone())
    };
    match url {
        Some(url) => open(&app, &url).await,
        None => false,
    }
}

/// Open the page a code is typed in on. False: it isn't OpenAI's.
#[tauri::command]
pub(crate) fn sign_in_code_page(app: AppHandle, url: String) -> bool {
    use tauri_plugin_opener::OpenerExt;
    may_open(&url) && app.opener().open_url(url, None::<&str>).is_ok()
}

/// Whether this app still waits for the way back of the sign-in `id`.
#[tauri::command]
pub(crate) fn sign_in_waits(going: State<'_, Going>, id: String) -> bool {
    going
        .0
        .lock()
        .as_ref()
        .is_some_and(|o| o.id == id && !o.waiting.inner().is_finished())
}

/// It ended: the port is free again.
#[tauri::command]
pub(crate) fn sign_in_stop(app: AppHandle, id: String) {
    stop(&app, Some(&id));
}

fn stop(app: &AppHandle, id: Option<&str>) {
    let going = app.state::<Going>();
    let one = going.0.lock().take_if(|o| id.is_none_or(|id| o.id == id));
    let Some(one) = one else { return };
    // The browser's page is just being written: let it be read to its end.
    if !one.back.load(Ordering::Acquire) {
        one.waiting.abort();
        signing_in(app, false);
    }
}

async fn wait(
    app: AppHandle,
    server_id: String,
    id: String,
    state: String,
    way: WayBack,
    back: Arc<AtomicBool>,
) {
    let begun = Instant::now();
    let told = |query: String| {
        let (app, server_id, id) = (app.clone(), server_id.clone(), id.clone());
        // Another page or program on this device: it ends nothing here.
        let mine = same_state(&state_in(&query), &state);
        if mine {
            back.store(true, Ordering::Release);
        }
        async move {
            if !mine {
                return Said::NotThis;
            }
            let work = tauri::async_runtime::spawn(hand_on(app.clone(), server_id, id, query));
            let said = match tokio::time::timeout(PAGE_WAITS, work).await {
                Ok(Ok(said)) => said,
                // It goes on with that by itself.
                _ => Said::GoesOn,
            };
            // The page is behind the app by the time it is written.
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(400)).await;
                front(&app).await;
            });
            said
        }
    };
    let _ = tokio::time::timeout(
        PATIENCE.saturating_sub(begun.elapsed()),
        way.serve(BACK, told),
    )
    .await;
    // Not for one that was begun meanwhile.
    let mine = app
        .state::<Going>()
        .0
        .lock()
        .as_ref()
        .is_none_or(|o| o.id == id);
    if mine {
        signing_in(&app, false);
    }
}

/// Give the server what the browser came back with, also when it is away for
/// a while. It takes the same answer twice.
async fn hand_on(app: AppHandle, server_id: String, id: String, answer: String) -> Said {
    let begun = Instant::now();
    while begun.elapsed() < PATIENCE {
        if let Some(server) = client(&app, &server_id) {
            let ask = Request::AnswerSignIn {
                id: id.clone(),
                answer: answer.clone(),
            };
            match server.call(ask).await {
                Ok(v) => {
                    return serde_json::from_value(v).map_or(Said::GoesOn, |s: SignIn| went(s));
                }
                Err(e) if e.reason.as_deref() == Some("connection") => server.nudge(),
                Err(_) => return Said::NotThis,
            }
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    Said::GoesOn
}

fn went(s: SignIn) -> Said {
    match s.state.as_str() {
        "signed_in" => Said::SignedIn,
        "failed" => Said::Failed(s.message.unwrap_or_default()),
        "gone" => Said::NotThis,
        _ => Said::GoesOn,
    }
}

#[cfg(not(target_os = "android"))]
async fn open(app: &AppHandle, url: &str) -> bool {
    use tauri_plugin_opener::OpenerExt;
    match app.opener().open_url(url, None::<&str>) {
        Ok(()) => true,
        Err(e) => {
            // (Without the address: it belongs to this one sign-in.)
            tracing::warn!(
                "no browser for the sign-in page: {}",
                e.to_string().replace(url, "it")
            );
            false
        }
    }
}

#[cfg(not(target_os = "android"))]
async fn front(app: &AppHandle) {
    #[cfg(desktop)]
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    #[cfg(not(desktop))]
    let _ = app;
}

#[cfg(target_os = "android")]
async fn open(app: &AppHandle, url: &str) -> bool {
    use tessera_background::BackgroundExt;
    crate::notify::reachable(app) && app.background().open_page(url).await.is_ok()
}

#[cfg(target_os = "android")]
async fn front(app: &AppHandle) {
    use tessera_background::BackgroundExt;
    if crate::notify::reachable(app) {
        let _ = app.background().to_front().await;
    }
}

/// Android keeps the app awake for it while the person is in the browser.
fn signing_in(app: &AppHandle, some: bool) {
    app.state::<crate::notify::Notifier>().signing_in(some);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_browser_hears_how_it_went() {
        let s = |state: &str| SignIn {
            state: state.into(),
            message: Some("Why.".into()),
            ..Default::default()
        };
        assert_eq!(went(s("signed_in")), Said::SignedIn);
        assert_eq!(went(s("failed")), Said::Failed("Why.".into()));
        assert_eq!(went(s("gone")), Said::NotThis);
        assert_eq!(went(s("finishing")), Said::GoesOn);
    }
}
