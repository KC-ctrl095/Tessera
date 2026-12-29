use std::sync::atomic::{AtomicBool, Ordering::SeqCst};

use axum::Router;
use axum::extract::ws::{Message, WebSocketUpgrade};
use axum::routing::get;
use tessera_client::ServerConfig;
use tessera_proto::{ClientMessage, ServerMessage};

use super::*;
use crate::{ClientConfig, SavedServer};

const SIZE: usize = 20 * PIECE as usize + 9;

fn data() -> Vec<u8> {
    (0..SIZE).map(|i| (i / 5 % 253) as u8).collect()
}

/// A Tessera server with one file, and the pieces it was asked for.
struct Fake {
    asked: Mutex<Vec<u64>>,
    /// From the fifth piece on it takes its time.
    slow: AtomicBool,
}

async fn fake() -> (Arc<Fake>, String) {
    let fake = Arc::new(Fake {
        asked: Mutex::default(),
        slow: AtomicBool::new(true),
    });
    let f = fake.clone();
    let ws = move |up: WebSocketUpgrade| async move {
        up.max_message_size(8 << 20)
            .on_upgrade(move |mut s| async move {
                while let Some(Ok(m)) = s.recv().await {
                    let Message::Text(t) = m else { continue };
                    let m: ClientMessage = serde_json::from_str(&t).unwrap();
                    let result = match m.request {
                        Request::ReadSharedFile { offset, .. } => {
                            f.asked.lock().push(offset / PIECE);
                            while f.slow.load(SeqCst) && offset >= 5 * PIECE {
                                tokio::time::sleep(Duration::from_millis(5)).await;
                            }
                            let all = data();
                            let end = (offset + PIECE).min(SIZE as u64);
                            serde_json::to_value(FileChunk {
                                offset,
                                size: SIZE as u64,
                                data: base64::Engine::encode(
                                    &base64::engine::general_purpose::STANDARD,
                                    &all[offset as usize..end as usize],
                                ),
                                eof: end == SIZE as u64,
                            })
                            .unwrap()
                        }
                        _ => serde_json::Value::Null,
                    };
                    let reply =
                        serde_json::to_string(&ServerMessage::Response { id: m.id, result });
                    if s.send(Message::Text(reply.unwrap().into())).await.is_err() {
                        return;
                    }
                }
            })
    };
    let app = Router::new()
        .route("/api/health", get(|| async { r#"{"name":"tessera"}"# }))
        .fallback(ws);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await });
    (fake, at)
}

fn state(dir: &std::path::Path) -> Arc<AppState> {
    let server = |id: &str| SavedServer {
        id: id.into(),
        server_key: format!("key of {id}"),
        ..Default::default()
    };
    Arc::new(AppState {
        file: dir.join("servers.json"),
        config: Mutex::new(ClientConfig {
            servers: vec![server("home"), server("work")],
            active: Some("home".into()),
            ..Default::default()
        }),
        conn: Mutex::new(None),
        lifecycle: tokio::sync::Mutex::new(()),
        credentials: crate::credential_write::CredentialWrites::default(),
    })
}

fn connect(state: &AppState, at: &str) {
    let client = Client::connect(ServerConfig {
        endpoints: vec![at.into()],
        ..Default::default()
    });
    *state.conn.lock() = Some(("home".into(), client));
}

/// As `transition_connection` does it when Android's 30 seconds are over.
fn pause(state: &AppState) {
    if let Some((_, c)) = state.conn.lock().take() {
        c.close();
    }
}

fn paired(state: &Arc<AppState>) -> Arc<Paired> {
    let whose = Whose::active(state).unwrap();
    let state = state.clone();
    Arc::new(Paired {
        now: Box::new(move || whose.now(&state)),
    })
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn a_save_goes_on_when_the_app_comes_back_from_the_background() {
    let dir = tempfile::tempdir().unwrap();
    let (server, at) = fake().await;
    let state = state(dir.path());
    connect(&state, &at);
    let shelf = Shelf::new(dir.path().join("media"), 64 << 20).unwrap().0;
    let item = shelf.item("clip", SIZE as u64, paired(&state)).unwrap();
    let steps = Arc::new(Mutex::new(Vec::new()));
    let saving = {
        let (item, steps) = (item.clone(), steps.clone());
        tokio::spawn(async move { item.all(|p| steps.lock().push(p)).await })
    };
    let until = |what: &'static str, test: Box<dyn Fn() -> bool>| async move {
        for _ in 0..1000 {
            if test() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        panic!("{what}");
    };
    let s = steps.clone();
    until(
        "five pieces are here",
        Box::new(move || s.lock().last().is_some_and(|p| p.received == 5 * PIECE)),
    )
    .await;

    pause(&state);
    let s = steps.clone();
    until(
        "it says that it waits",
        Box::new(move || s.lock().last().is_some_and(|p| p.waiting)),
    )
    .await;
    // Meanwhile it is still this server's file, for the player too.
    shelf.sweep();
    let again = shelf.item("clip", SIZE as u64, paired(&state)).unwrap();
    assert!(Arc::ptr_eq(&item, &again));
    assert!(!saving.is_finished());

    // Back: another client to the same server.
    server.slow.store(false, SeqCst);
    connect(&state, &at);
    tokio::time::timeout(Duration::from_secs(20), saving)
        .await
        .expect("it goes on by itself")
        .unwrap()
        .unwrap();
    assert!(std::fs::read(&item.path).unwrap() == data());
    let asked = server.asked.lock().clone();
    for n in 0..5 {
        let times = asked.iter().filter(|a| **a == n).count();
        assert_eq!(times, 1, "piece {n} was here already");
    }
}

#[tokio::test]
async fn a_file_belongs_to_the_paired_server() {
    let dir = tempfile::tempdir().unwrap();
    let state = state(dir.path());
    let home = paired(&state);
    assert!(home.current() && home.link().is_none());
    // Paired anew under the same name: another server for all this knows.
    state.config.lock().servers[0].server_key = "other".into();
    assert!(!home.current());
    state.config.lock().servers[0].server_key = "key of home".into();
    assert!(home.current());
    state.config.lock().active = Some("work".into());
    assert!(!home.current());
    assert!(!home.back().await);
    // One from before servers had keys gets its key with the first connection.
    state.config.lock().servers[1].server_key.clear();
    let work = paired(&state);
    state.config.lock().servers[1].server_key = "new".into();
    assert!(work.current());
}
