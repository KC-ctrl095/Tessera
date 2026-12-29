//! A device that shows one chat gets the words of that one (`follow_chats`), counted in bytes over a real socket.
use std::time::Duration;

use futures::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tessera_core::{Engine, EngineOptions, config::Paths};
use tokio_tungstenite::tungstenite::Message;

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// One device: what it asks, and every event that came meanwhile.
struct Device {
    ws: Socket,
    id: u64,
    events: Vec<(usize, Value)>,
}

impl Device {
    async fn new(engine: &Engine, addr: std::net::SocketAddr) -> Self {
        let (_, token) = engine.store().add_device("Reader").unwrap();
        let (ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/api/ws?token={token}"))
            .await
            .unwrap();
        Self {
            ws,
            id: 0,
            events: Vec::new(),
        }
    }

    async fn next(&mut self) -> Value {
        loop {
            let message = tokio::time::timeout(Duration::from_secs(20), self.ws.next()).await;
            let Ok(message) = message else {
                let last = self.events.iter().rev().take(4).map(|(_, e)| e.to_string());
                let last: Vec<String> = last.map(|e| e.chars().take(900).collect()).collect();
                panic!("nothing more after {last:#?}");
            };
            if let Message::Text(text) = message.unwrap().unwrap() {
                let value: Value = serde_json::from_str(&text).unwrap();
                if value["event"].is_object() {
                    self.events.push((text.len(), value["event"].clone()));
                }
                return value;
            }
        }
    }

    async fn ask(&mut self, method: &str, params: Value) -> Value {
        self.id += 1;
        let id = self.id;
        let text = json!({ "id": id, "method": method, "params": params }).to_string();
        self.ws.send(Message::Text(text.into())).await.unwrap();
        loop {
            let answer = self.next().await;
            if answer["id"] == id {
                assert!(answer["error"].is_null(), "{method}: {answer}");
                return answer["result"].clone();
            }
        }
    }

    /// A whole turn in `chat`: its events until the chat rests again.
    async fn turn(&mut self, chat: &str, text: &str) -> Vec<(usize, Value)> {
        self.events.clear();
        let content = json!([{ "type": "text", "text": text }]);
        self.ask("send", json!({ "session_id": chat, "content": content }))
            .await;
        loop {
            let mut ran = false;
            let of = |e: &Value| e["type"] == "session_updated" && e["session"]["id"] == chat;
            for (_, e) in self.events.iter().filter(|(_, e)| of(e)) {
                match e["session"]["status"].as_str() {
                    Some("running") => ran = true,
                    Some("idle") if ran => return std::mem::take(&mut self.events),
                    Some("error") if ran => panic!("the turn failed: {e}"),
                    _ => {}
                }
            }
            self.next().await;
        }
    }
}

fn kinds<'a>(events: &'a [(usize, Value)], chat: &str) -> Vec<&'a str> {
    let mut kinds: Vec<_> = events
        .iter()
        .filter(|(_, e)| e["session_id"] == chat)
        .map(|(_, e)| e["type"].as_str().unwrap())
        .collect();
    kinds.dedup();
    kinds
}

fn bytes(events: &[(usize, Value)]) -> usize {
    events.iter().map(|(n, _)| n).sum()
}

#[tokio::test]
async fn a_device_gets_the_words_of_the_chats_it_holds_and_of_the_others_what_its_list_shows() {
    // An answer of 200 KB, in pieces.
    let model_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let model_addr = model_listener.local_addr().unwrap();
    // (No two sentences alike: a model that repeats itself is cut short.)
    let piece = |n: usize| -> String {
        (0..300)
            .map(|m| {
                format!(
                    "Sentence {m} of part {n}, about {}. ",
                    n * 7919 + m * 104_729
                )
            })
            .collect()
    };
    let words: Vec<String> = (0..20).map(piece).collect();
    let said: usize = words.iter().map(String::len).sum();
    let data = |delta: Value, finish: Option<&str>| {
        let part = json!({ "choices": [{ "index": 0, "delta": delta, "finish_reason": finish }] });
        format!("data: {part}\n\n")
    };
    let mut body: String = words
        .iter()
        .map(|w| data(json!({ "content": w }), None))
        .collect();
    body += &data(json!({}), Some("stop"));
    body += "data: [DONE]\n\n";
    let model = axum::Router::new().route(
        "/v1/chat/completions",
        // (Read to its end: a question left unread resets the connection.)
        axum::routing::post(move |_question: axum::body::Bytes| {
            let body = body.clone();
            async move {
                (
                    [(axum::http::header::CONTENT_TYPE, "text/event-stream")],
                    body,
                )
            }
        }),
    );
    tokio::spawn(async move { axum::serve(model_listener, model).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("config.toml"),
        format!(
            "default_model = \"mock/m\"\n[agent]\nreview_interval = 0\n[tuning.\"*\"]\nsmall = \"off\"\ncheck = false\n[[provider]]\nid = \"mock\"\nkind = \"openai_chat\"\nbase_url = \"http://{model_addr}/v1\"\ndiscover = false\n[[provider.models]]\nid = \"m\"\ncontext_window = 1000000\nmax_output = 200000\n"
        ),
    )
    .unwrap();
    let engine = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
        .await
        .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = tessera_server::router(engine.clone(), None).unwrap();
    tokio::spawn(async move { tessera_server::serve_on(listener, app).await.unwrap() });

    let chat = json!({ "cwd": dir.path(), "title": "Elsewhere" });
    // An app from before this gets everything, as ever.
    let mut old = Device::new(&engine, addr).await;
    let made = old.ask("create_session", chat.clone()).await;
    let elsewhere = made["id"].as_str().unwrap();
    let whole = bytes(&old.turn(elsewhere, "First").await);
    assert!(whole > 2 * said, "streamed and then as an item: {whole}");
    old.ws.close(None).await.unwrap();

    let mut new = Device::new(&engine, addr).await;
    new.ask("follow_chats", json!({ "session_ids": [] })).await;
    let events = new.turn(elsewhere, "Second").await;
    let little = bytes(&events);
    println!("said={said} everything={whole} of_a_chat_it_does_not_hold={little}");
    assert!(little < 12_000, "{little} bytes: {events:?}");
    let kinds = kinds(&events, elsewhere);
    for kind in [
        "entry_noted",
        "stream_started",
        "stream_delta",
        "stream_ended",
    ] {
        assert!(kinds.contains(&kind), "{kind} in {kinds:?}");
    }
    let words = |e: &Value| e["type"] == "entry_added" && e["entry"]["kind"] != "notice";
    assert!(!events.iter().any(|(_, e)| words(e)), "{events:?}");

    // Opened, it is all there, and from then on every word comes.
    let page = new
        .ask("get_session_page", json!({ "session_id": elsewhere }))
        .await;
    // (A page ends after so many bytes: the newest answer is whole in it.)
    let sizes: Vec<usize> = page["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|e| e.to_string().len())
        .collect();
    assert!(sizes.iter().any(|n| *n > said), "{sizes:?}");
    let events = new.turn(elsewhere, "Third").await;
    assert!(bytes(&events) > 2 * said);
    // A chat made here is held here, without asking for it.
    let here = new.ask("create_session", chat).await;
    let events = new.turn(here["id"].as_str().unwrap(), "Fourth").await;
    assert!(bytes(&events) > 2 * said);
}
