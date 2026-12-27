//! A device that asks for a chat's big pictures itself (`negotiate_pictures`)
//! is told of them: messages reach it without the bytes, over the same
//! encrypted connection an app has. One that doesn't gets them as always.

use std::time::Duration;

use base64::Engine as _;
use serde_json::{Value, json};
use tessera_client::{Client, ClientEvent, ServerConfig};
use tessera_core::config::Paths;
use tessera_proto::*;

async fn start() -> (tessera_core::Engine, String, tempfile::TempDir) {
    let dir = tempfile::tempdir().unwrap();
    // A provider on a closed port: model requests fail fast, which is fine here.
    std::fs::write(
        dir.path().join("config.toml"),
        "default_model = \"x/m\"\n[[provider]]\nid = \"x\"\nkind = \"openai_chat\"\nbase_url = \"http://127.0.0.1:9/v1\"\n[[provider.models]]\nid = \"m\"\n",
    )
    .unwrap();
    let engine = tessera_core::Engine::open(Paths::at(dir.path()), Default::default())
        .await
        .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let app = tessera_server::router(engine.clone(), None).unwrap();
    tokio::spawn(async move { tessera_server::serve_on(listener, app).await.unwrap() });
    (engine, format!("http://{addr}"), dir)
}

async fn device(engine: &tessera_core::Engine, url: &str, name: &str) -> Client {
    let (_, token) = engine.store().add_device(name).unwrap();
    let key = tessera_server::load_identity(engine.paths()).unwrap();
    let mut config = ServerConfig {
        endpoints: vec![url.to_string()],
        server_key: tessera_secure::b64(key.public()),
        ..Default::default()
    };
    config.token = token;
    let client = Client::connect(config);
    client
        .wait_connected(Duration::from_secs(10))
        .await
        .unwrap();
    client
}

/// A PNG of this size as far as its first bytes go, `length` bytes long.
fn png(width: u32, height: u32, length: usize) -> Vec<u8> {
    let mut bytes = b"\x89PNG\r\n\x1a\n\0\0\0\rIHDR".to_vec();
    bytes.extend(width.to_be_bytes());
    bytes.extend(height.to_be_bytes());
    bytes.extend([8, 2, 0, 0, 0]);
    bytes.extend((bytes.len()..length).map(|n| (n * 31 % 251) as u8));
    bytes
}

/// The message with pictures, as this device hears of it.
async fn hears(rx: &mut tokio::sync::broadcast::Receiver<ClientEvent>) -> Value {
    let heard = async {
        loop {
            let Ok(ClientEvent::Event(event)) = rx.recv().await else {
                continue;
            };
            let event = serde_json::to_value(&event).unwrap();
            if event["type"] == "entry_added" && event["entry"]["kind"] == "user" {
                return event["entry"].clone();
            }
        }
    };
    tokio::time::timeout(Duration::from_secs(10), heard)
        .await
        .expect("nobody told this device of the message")
}

#[tokio::test]
async fn a_device_that_asks_for_its_pictures_is_only_told_of_them() {
    let (engine, url, _dir) = start().await;
    let (phone, desk) = (
        device(&engine, &url, "Pixel").await,
        device(&engine, &url, "Desktop").await,
    );
    let info: ServerInfo = phone
        .call_as(Request::Hello {
            client: "test".into(),
            version: "0".into(),
        })
        .await
        .unwrap();
    assert!(info.pictures_apart);
    assert_eq!(phone.call(Request::NegotiatePictures).await.unwrap(), true);

    let photo = png(3000, 4000, 900_001);
    let sign = png(16, 16, 500);
    let base64 = base64::engine::general_purpose::STANDARD;
    let image = |bytes: &[u8]| ContentPart::Image {
        mime: "image/png".into(),
        data: base64.encode(bytes).into(),
    };
    for private in [false, true] {
        let chat: SessionInfo = phone
            .call_as(Request::CreateSession {
                cwd: None,
                model: None,
                title: None,
                bot_id: None,
                private,
                lean: false,
            })
            .await
            .unwrap();
        let (mut on_phone, mut on_desk) = (phone.subscribe(), desk.subscribe());
        let send = |content| Request::Send {
            session_id: chat.id.clone(),
            content,
            client_id: None,
            voice: None,
            delivery: Delivery::Steer,
            attachments: Vec::new(),
        };
        let content = vec![
            image(&photo),
            ContentPart::text("What is this?"),
            image(&sign),
        ];
        phone.call(send(content.clone())).await.unwrap();

        let told = hears(&mut on_phone).await;
        let at = &told["content"][0]["data"];
        assert_eq!((&at["width"], &at["height"]), (&json!(3000), &json!(4000)));
        assert_eq!(at["size"], photo.len());
        // What is small comes with it.
        assert_eq!(told["content"][1]["text"], "What is this?");
        assert_eq!(told["content"][2]["data"], base64.encode(&sign));
        assert!(told.to_string().len() < 1500, "{}", told.to_string().len());

        // A page of the chat says the same, and so does the whole chat.
        let page = Request::GetSessionPage {
            session_id: chat.id.clone(),
            before_seq: None,
            limit: None,
        };
        let whole = Request::GetSession {
            session_id: chat.id.clone(),
            since_seq: None,
        };
        for request in [page, whole.clone()] {
            let chat = phone.call(request).await.unwrap();
            assert_eq!(chat["entries"][0], told);
        }

        // Its bytes come in the pieces the device asks for.
        let id = at["id"].as_str().unwrap();
        let read = |id: &str, offset| Request::ReadSharedFile {
            id: id.into(),
            offset,
            len: 512 << 10,
        };
        let mut came = Vec::new();
        loop {
            let piece: FileChunk = phone.call_as(read(id, came.len() as u64)).await.unwrap();
            assert_eq!(piece.size, photo.len() as u64);
            came.extend(base64.decode(piece.data).unwrap());
            if piece.eof {
                break;
            }
        }
        assert!(came == photo, "not the picture that was sent");

        // Its number alone isn't enough: after a rewind another message has it.
        let (place, nth) = id.rsplit_once(':').unwrap();
        let (message, _) = place.rsplit_once('.').unwrap();
        for gone in [format!("{message}.17:{nth}"), format!("{place}:1")] {
            let e = phone.call(read(&gone, 0)).await.unwrap_err();
            assert_eq!(e.code, ErrorCode::NotFound, "{gone}");
        }
        // Where a picture is can't be sent as a picture.
        let back = serde_json::from_value(told["content"].clone()).unwrap();
        let e = phone.call(send(back)).await.unwrap_err();
        assert_eq!(e.code, ErrorCode::BadRequest);

        if private {
            let e = desk.call(read(id, 0)).await.unwrap_err();
            assert_eq!(e.code, ErrorCode::NotFound);
            continue;
        }
        // An app from before this has them in the message, as ever.
        let sent = serde_json::to_value(&content).unwrap();
        assert!(hears(&mut on_desk).await["content"] == sent);
        let chat = desk.call(whole).await.unwrap();
        assert!(chat["entries"][0]["content"] == sent);
    }
}
