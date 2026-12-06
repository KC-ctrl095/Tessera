//! Picture broadcasts must not fill a sleeping device's chat event queue.
use std::time::Duration;

use base64::Engine as _;
use futures::{SinkExt, StreamExt};
use tessera_core::{Engine, config::Paths, engine::MemoryReport};
use tessera_proto::*;
use tokio_tungstenite::tungstenite::Message;

async fn report(engine: &Engine) -> MemoryReport {
    serde_json::from_value(engine.handle(Request::MemoryReport, None).await.unwrap()).unwrap()
}

#[tokio::test]
async fn pictures_are_references_for_new_readers_and_old_readers_still_resync() {
    let dir = tempfile::tempdir().unwrap();
    // A chat needs a model to be created with; nothing here ever asks it anything.
    std::fs::write(
        dir.path().join("config.toml"),
        r#"
default_model = "mock/m"
[[provider]]
id = "mock"
name = "Local test model"
kind = "openai_chat"
base_url = "http://127.0.0.1:9/v1"
discover = false
[[provider.models]]
id = "m"
context_window = 100000
max_output = 2000
"#,
    )
    .unwrap();
    let engine = Engine::open(Paths::at(dir.path()), Default::default())
        .await
        .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:18331")
        .await
        .unwrap();
    let addr = listener.local_addr().unwrap();
    let app = tessera_server::router(engine.clone(), None).unwrap();
    let server =
        tokio::spawn(async move { tessera_server::serve_on(listener, app).await.unwrap() });
    let session: SessionInfo = serde_json::from_value(
        engine
            .handle(
                Request::CreateSession {
                    cwd: Some(dir.path().to_string_lossy().into()),
                    model: None,
                    title: Some("Picture updates".into()),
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
    let image = base64::engine::general_purpose::STANDARD.encode(vec![0x55; 1 << 20]);
    for references in [false, true] {
        let name = if references {
            "reference reader"
        } else {
            "legacy reader"
        };
        let (_, token) = engine.store().add_device(name).unwrap();
        let socket = tokio::net::TcpSocket::new_v4().unwrap();
        socket.set_recv_buffer_size(16 << 10).unwrap();
        let tcp = socket.connect(addr).await.unwrap();
        let (mut ws, _) =
            tokio_tungstenite::client_async(format!("ws://{addr}/api/ws?token={token}"), tcp)
                .await
                .unwrap();
        if references {
            ws.send(Message::Text(
                r#"{"id":1,"method":"negotiate_events"}"#.into(),
            ))
            .await
            .unwrap();
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let answer = ws.next().await.unwrap().unwrap();
                    let Message::Text(text) = answer else {
                        continue;
                    };
                    let value: serde_json::Value = serde_json::from_str(&text).unwrap();
                    if value["id"] != 1 {
                        continue;
                    }
                    assert_eq!(value["result"], true, "light events are accepted: {value}");
                    break;
                }
            })
            .await
            .unwrap();
        }
        // The socket is deliberately unread while full-size picture cards arrive.
        let mut last = None;
        let mut job = Job {
            name: "Scheduled check".into(),
            schedule: "@every 5m".into(),
            prompt: "Check and report".into(),
            cwd: dir.path().to_string_lossy().into(),
            enabled: false,
            ..Default::default()
        };
        for n in 0..12 {
            let board: Whiteboard = serde_json::from_value(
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
                    .unwrap(),
            )
            .unwrap();
            last = Some(board.id);
            for j in 0..8 {
                job.name = format!("Scheduled check {n} {j}");
                job = serde_json::from_value(
                    engine.handle(Request::SaveJob { job }, None).await.unwrap(),
                )
                .unwrap();
            }
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
        let before = report(&engine).await;
        let c = before
            .connections
            .iter()
            .find(|c| c.device == name)
            .unwrap();
        let resyncs = c.resyncs;
        let queued = c.queued_bytes;
        let mut largest = 0;
        let mut largest_job = 0;
        let mut pictures = 0;
        let mut saw_resync = false;
        tokio::time::timeout(Duration::from_secs(30), async {
            while let Some(frame) = ws.next().await {
                let frame = frame.unwrap();
                let Message::Text(text) = frame else { continue };
                let msg: serde_json::Value = serde_json::from_str(&text).unwrap();
                if msg["event"]["type"] == "job_updated" {
                    largest_job = largest_job.max(text.len());
                }
                if msg["event"]["type"] == "board_updated" {
                    largest = largest.max(text.len());
                    pictures += 1;
                    if references {
                        assert_eq!(msg["event"]["board"]["content_ref"], true);
                        assert_eq!(msg["event"]["board"]["content"]["data"], "");
                    }
                }
                if msg["event"]["type"] == "resync" {
                    saw_resync = true;
                }
                if references && pictures == 12 || !references && saw_resync {
                    break;
                }
            }
        })
        .await
        .expect("the sleeping reader catches up without another event");
        println!(
            "references={references} image_bytes={} largest_event={largest} largest_job_event={largest_job} pictures={pictures} slow_reader_episodes={resyncs} queued_bytes={queued}",
            1 << 20
        );
        if references {
            assert_eq!(resyncs, 0, "pictures alone never discard chat events");
            assert!(
                largest < 1024,
                "a picture broadcast carries its reference, not its bytes"
            );
            // Existing get_board is the on-demand, authenticated payload endpoint.
            let payload = engine
                .handle(Request::GetBoard { id: last.unwrap() }, None)
                .await
                .unwrap();
            assert_eq!(
                payload["content"]["data"].as_str().unwrap().len(),
                image.len()
            );
        } else {
            assert!(resyncs > 0, "the legacy payload recreates event loss");
            assert!(largest > 1 << 20);
            assert!(saw_resync);
        }
        ws.close(None).await.unwrap();
    }
    server.abort();
}
