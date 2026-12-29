//! Reproduce the missing-answer hole using a real slow socket and real engine turns.
use std::time::Duration;

use base64::Engine as _;
use futures::StreamExt;
use tessera_core::{Engine, EngineOptions, config::Paths};
use tessera_proto::*;
use tokio_tungstenite::tungstenite::Message;

async fn snapshot(engine: &Engine, id: &str, since_seq: Option<u64>) -> SessionSnapshot {
    serde_json::from_value(
        engine
            .handle(
                Request::GetSession {
                    session_id: id.into(),
                    since_seq,
                },
                None,
            )
            .await
            .unwrap(),
    )
    .unwrap()
}

async fn turn(engine: &Engine, id: &str, text: &str) -> SessionSnapshot {
    let before = snapshot(engine, id, None).await.info.last_seq;
    engine
        .handle(
            Request::Send {
                client_id: None,
                voice: None,
                session_id: id.into(),
                content: vec![ContentPart::text(text)],
                delivery: Delivery::Auto,
                attachments: vec![],
            },
            None,
        )
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let snap = snapshot(engine, id, None).await;
            if snap.info.status == SessionStatus::Idle
                && snap
                    .entries
                    .iter()
                    .any(|e| e.seq > before && matches!(e.body, EntryBody::Assistant { .. }))
            {
                return snap;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn a_later_delivered_entry_does_not_prove_the_missing_answer_arrived() {
    let model_listener = tokio::net::TcpListener::bind("127.0.0.1:18335")
        .await
        .unwrap();
    let model = axum::Router::new().route("/v1/chat/completions", axum::routing::post(|| async {
        let body = concat!(
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"An answer from the local test model\"},\"finish_reason\":null}]}\n\n",
            "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
            "data: [DONE]\n\n"
        );
        ([(axum::http::header::CONTENT_TYPE, "text/event-stream")], body)
    }));
    let model_server =
        tokio::spawn(async move { axum::serve(model_listener, model).await.unwrap() });
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(
        dir.path().join("config.toml"),
        r#"
default_model = "mock/m"
[agent]
review_interval = 0
[tuning."*"]
small = "off"
check = false
[[provider]]
id = "mock"
name = "Local test model"
kind = "openai_chat"
base_url = "http://127.0.0.1:18335/v1"
discover = false
[[provider.models]]
id = "m"
context_window = 100000
max_output = 2000
"#,
    )
    .unwrap();
    let engine = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
        .await
        .unwrap();
    // Accepted sockets inherit this small send buffer. The picture cannot be
    // accepted into the kernel in full while the device leaves it unread.
    let listener_socket = tokio::net::TcpSocket::new_v4().unwrap();
    listener_socket.set_send_buffer_size(16 << 10).unwrap();
    listener_socket
        .bind("127.0.0.1:18334".parse().unwrap())
        .unwrap();
    let listener = listener_socket.listen(128).unwrap();
    let app = tessera_server::router(engine.clone(), None).unwrap();
    let server =
        tokio::spawn(async move { tessera_server::serve_on(listener, app).await.unwrap() });
    let session: SessionInfo = serde_json::from_value(
        engine
            .handle(
                Request::CreateSession {
                    cwd: Some(dir.path().to_string_lossy().into()),
                    model: None,
                    title: Some("Slow chat".into()),
                    bot_id: None,
                    private: false,
                    lean: false,
                },
                None,
            )
            .await
            .unwrap(),
    )
    .unwrap();
    let baseline = snapshot(&engine, &session.id, None).await;
    let (_, token) = engine.store().add_device("Sleeping chat reader").unwrap();
    let socket = tokio::net::TcpSocket::new_v4().unwrap();
    socket.set_recv_buffer_size(16 << 10).unwrap();
    let tcp = socket
        .connect("127.0.0.1:18334".parse().unwrap())
        .await
        .unwrap();
    let (mut ws, _) =
        tokio_tungstenite::client_async(format!("ws://127.0.0.1:18334/api/ws?token={token}"), tcp)
            .await
            .unwrap();
    let image = base64::engine::general_purpose::STANDARD.encode(vec![0x55; 1 << 20]);
    for n in 0..12 {
        engine
            .handle(
                Request::CreateBoard {
                    session_id: session.id.clone(),
                    title: format!("Picture {n}"),
                    content: BoardContent::Image {
                        mime: "image/jpeg".into(),
                        data: image.clone(),
                    },
                    placed: true,
                },
                None,
            )
            .await
            .unwrap();
    }
    let first = turn(&engine, &session.id, "First question").await;
    let first_answer = first
        .entries
        .iter()
        .find(|e| matches!(e.body, EntryBody::Assistant { .. }))
        .unwrap()
        .seq;
    let mut held = Vec::new();
    tokio::time::timeout(Duration::from_secs(30), async {
        while let Some(frame) = ws.next().await {
            let Message::Text(text) = frame.unwrap() else {
                continue;
            };
            let Ok(ServerMessage::Event { event }) = serde_json::from_str(&text) else {
                continue;
            };
            match event {
                Event::EntryAdded { entry, .. } => held.push(entry.seq),
                Event::Resync => break,
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert!(
        !held.contains(&first_answer),
        "the actual first answer was lost under picture backpressure"
    );
    // Defer the resync fetch until the reader has also received a later live turn,
    // like a busy UI with an in-flight/deduplicated snapshot.
    let later = turn(&engine, &session.id, "A later question").await;
    let last = later.info.last_seq;
    tokio::time::timeout(Duration::from_secs(10), async {
        while let Some(frame) = ws.next().await {
            let Message::Text(text) = frame.unwrap() else {
                continue;
            };
            let Ok(ServerMessage::Event {
                event: Event::EntryAdded { entry, .. },
            }) = serde_json::from_str(&text)
            else {
                continue;
            };
            let seq = entry.seq;
            held.push(seq);
            if seq == last {
                break;
            }
        }
    })
    .await
    .unwrap();
    assert!(
        !held.contains(&first_answer),
        "the first answer was dropped, not merely waiting behind the resync marker"
    );
    let newest_live = *held.iter().max().unwrap();
    let old = snapshot(&engine, &session.id, Some(newest_live)).await;
    assert!(
        !old.entries.iter().any(|e| e.seq == first_answer),
        "repeated old-style resync cannot repair the missing answer"
    );
    let repaired = snapshot(&engine, &session.id, Some(baseline.info.last_seq)).await;
    assert!(
        repaired.entries.iter().any(|e| e.seq == first_answer),
        "the snapshot-proven cursor repairs it without reopening"
    );
    println!(
        "missed_answer_seq={first_answer} newest_live_seq={newest_live} old_recovery_entries={} snapshot_cursor={} repaired_entries={}",
        old.entries.len(),
        baseline.info.last_seq,
        repaired.entries.len()
    );
    server.abort();
    model_server.abort();
}
