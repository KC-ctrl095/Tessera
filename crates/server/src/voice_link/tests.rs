use super::*;
use axum::{Router, routing::post};
use futures::future::BoxFuture;
use serde::de::{IntoDeserializer, value::MapDeserializer};
use std::{fmt, path::Path};
use tessera_client::{Client, ClientEvent, ServerConfig};
use tessera_core::engine::voice_link::Speech;
use tessera_proto::{
    PairingCode, SessionInfo, VoiceLinkAction, VoiceLinkAudio, VoiceLinkControl, VoiceLinkOpen,
    VoiceLinkState, VoiceLinkUpdate,
};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream, tungstenite::Message as Frame};

type Socket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

// serde's enum visitor supplies its own complete list when it sees an unknown
// variant. No checked-in list can miss a newly added request.
#[derive(Debug)]
struct Methods(&'static [&'static str]);
impl std::error::Error for Methods {}
impl fmt::Display for Methods {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "request methods")
    }
}
impl serde::de::Error for Methods {
    fn custom<T: fmt::Display>(_: T) -> Self {
        Self(&[])
    }
    fn unknown_variant(_: &str, variants: &'static [&'static str]) -> Self {
        Self(variants)
    }
}
fn request_methods() -> &'static [&'static str] {
    let parser = MapDeserializer::<_, Methods>::new(
        [("method", "not_a_method")]
            .into_iter()
            .map(|(k, v): (&str, &str)| (k.into_deserializer(), v.into_deserializer())),
    );
    Request::deserialize(parser).unwrap_err().0
}

struct FakeSpeech;
impl Speech for FakeSpeech {
    fn listen(&self, pcm: Vec<i16>) -> BoxFuture<'_, Result<String, ()>> {
        Box::pin(async move {
            assert!(pcm.iter().any(|s| s.unsigned_abs() > 600));
            Ok("What is the weather today? My login code is 482 913.".into())
        })
    }
    fn speak(&self, text: String) -> BoxFuture<'_, Result<Vec<u8>, ()>> {
        Box::pin(async move {
            assert!(!text.is_empty());
            Ok(vec![42; CHUNK_BYTES * 3])
        })
    }
}

async fn start(
    path: &Path,
    port: u16,
) -> (
    Engine,
    String,
    tokio::task::JoinHandle<()>,
    tokio::task::JoinHandle<()>,
) {
    async fn listener(port: u16) -> tokio::net::TcpListener {
        tokio::net::TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port))
            .await
            .unwrap()
    }
    let model = listener(port + 1).await;
    let addr = model.local_addr().unwrap();
    let ts_path = path.join("first-model-text");
    let mock = Router::new().route("/v1/chat/completions", post(move || {
        let ts = ts_path.clone();
        async move {
            let body = futures::stream::once(async move {
                std::fs::write(ts, tessera_core::util::now_ms().to_string()).unwrap();
                Ok::<_, std::convert::Infallible>(concat!(
                    "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"The sky is clear.\"}}]}\n\n",
                    "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\" It should stay dry.\"},\"finish_reason\":\"stop\"}]}\n\n",
                    "data: [DONE]\n\n"))
            });
            ([("content-type", "text/event-stream")], axum::body::Body::from_stream(body))
        }
    }));
    let provider = tokio::spawn(async move { axum::serve(model, mock).await.unwrap() });
    std::fs::write(path.join("config.toml"), format!(
        "default_model = \"fixture/model\"\n[agent]\nreview_interval = 0\n[[provider]]\nid = \"fixture\"\nkind = \"openai_chat\"\nbase_url = \"http://{addr}/v1\"\ndiscover = false\n[[provider.models]]\nid = \"model\"\n"
    )).unwrap();
    let engine = Engine::open(
        Paths::at(path),
        tessera_core::engine::EngineOptions { scheduler: false },
    )
    .await
    .unwrap();
    let app = router_inner(engine.clone(), None, Some(Arc::new(FakeSpeech))).unwrap();
    let server = listener(port).await;
    let url = format!("http://{}", server.local_addr().unwrap());
    let serve = tokio::spawn(async move { serve_on(server, app).await.unwrap() });
    (engine, url, serve, provider)
}

async fn chat(engine: &Engine, title: &str, private: bool) -> String {
    let req: Request = serde_json::from_value(
        json!({ "method": "create_session", "params": { "title": title, "private": private } }),
    )
    .unwrap();
    serde_json::from_value::<SessionInfo>(engine.handle(req, Some("owner")).await.unwrap())
        .unwrap()
        .id
}

async fn invite(engine: &Engine, session_id: String) -> PairingCode {
    serde_json::from_value(
        engine
            .handle(Request::CreateVoicePairing { session_id }, None)
            .await
            .unwrap(),
    )
    .unwrap()
}

fn config(url: &str, grant: &PairGrant) -> ServerConfig {
    ServerConfig {
        endpoints: vec![url.into()],
        headers: Default::default(),
        token: grant.token.clone(),
        server_key: grant.server_key.clone(),
    }
}

async fn receive(ws: &mut Socket, ch: &mut Channel) -> Value {
    loop {
        let frame = timeout(Duration::from_secs(3), ws.next())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        if let Frame::Binary(b) = frame
            && let Some(data) = ch.opener.open(&b).unwrap()
        {
            return serde_json::from_slice(&data).unwrap();
        }
    }
}

async fn send(ws: &mut Socket, ch: &mut Channel, request: Value) {
    for frame in ch
        .sealer
        .seal(&serde_json::to_vec(&request).unwrap())
        .unwrap()
    {
        ws.send(Frame::Binary(frame.into())).await.unwrap();
    }
}

async fn raw(url: &str, grant: &PairGrant) -> (Socket, Channel) {
    let (mut ws, _) =
        tokio_tungstenite::connect_async(format!("{}/api/secure", url.replace("http:", "ws:")))
            .await
            .unwrap();
    let (start, first) =
        tessera_secure::Initiator::start(&tessera_secure::unb64(&grant.server_key).unwrap())
            .unwrap();
    ws.send(Frame::Binary(first.into())).await.unwrap();
    let second = ws.next().await.unwrap().unwrap().into_data();
    let mut ch = start.finish(&second).unwrap();
    send(&mut ws, &mut ch, json!({"token": grant.token})).await;
    assert_eq!(receive(&mut ws, &mut ch).await["ok"], true);
    (ws, ch)
}

fn open_request() -> Request {
    Request::VoiceLinkOpen(VoiceLinkOpen {})
}

#[tokio::test]
async fn voice_link_role_walks_all_methods_and_revokes() {
    let tmp = tempfile::tempdir().unwrap();
    let (engine, url, _serve, _provider) = start(tmp.path(), 18463).await;
    let chosen = chat(&engine, "Voice conversation", false).await;
    let other = chat(&engine, "Other chat", false).await;
    let private = chat(&engine, "Private chat", true).await;
    assert!(
        engine
            .handle(
                Request::CreateVoicePairing {
                    session_id: private
                },
                Some("owner")
            )
            .await
            .is_err()
    );
    let pairing = invite(&engine, chosen.clone()).await;
    assert!(
        !reqwest::Client::new()
            .post(format!("{url}/api/pair"))
            .json(&json!({ "code": pairing.code, "device_name": "Device" }))
            .send()
            .await
            .unwrap()
            .status()
            .is_success()
    );
    // A legacy app asks for a full login. It cannot redeem this code.
    assert!(
        tessera_client::pair(
            std::slice::from_ref(&url),
            &Default::default(),
            &pairing.code,
            "Device"
        )
        .await
        .is_err()
    );
    let (_, grant) = tessera_client::pair_voice_link(
        std::slice::from_ref(&url),
        &Default::default(),
        &pairing.code,
    )
    .await
    .unwrap();
    assert!(
        grant.voice_link
            && !grant.machine
            && grant.server.home.is_empty()
            && grant.server.default_model.is_none()
    );
    let devices: Vec<tessera_proto::DeviceInfo> =
        serde_json::from_value(engine.handle(Request::ListDevices, None).await.unwrap()).unwrap();
    let listed = devices.iter().find(|d| d.id == grant.device_id).unwrap();
    assert_eq!(listed.voice_chat.as_deref(), Some(chosen.as_str()));
    assert!(!listed.notify);
    assert!(engine.store().authenticate(&grant.token).unwrap().is_none());
    assert!(
        engine
            .store()
            .machine_login(&grant.device_id)
            .unwrap()
            .is_none()
    );
    assert_eq!(
        engine
            .store()
            .login(&grant.token)
            .unwrap()
            .unwrap()
            .voice_chat
            .as_deref(),
        Some(chosen.as_str())
    );
    assert!(
        tessera_client::pair_voice_link(
            std::slice::from_ref(&url),
            &Default::default(),
            &pairing.code
        )
        .await
        .is_err()
    );
    assert!(
        tokio_tungstenite::connect_async(format!(
            "{}/api/ws?token={}",
            url.replace("http:", "ws:"),
            grant.token
        ))
        .await
        .is_err()
    );
    let (mut ws, mut ch) = raw(&url, &grant).await;
    let methods = request_methods();
    assert!(methods.len() > 100);
    let mut denied = 0;
    // Pace calls to test authorization independently of the flood brake.
    for (i, method) in methods.iter().enumerate() {
        if matches!(
            *method,
            "voice_link_open" | "voice_link_audio" | "voice_link_control" | "voice_link_close"
        ) {
            continue;
        }
        send(&mut ws, &mut ch, json!({"id": i, "method": method})).await;
        let reply = receive(&mut ws, &mut ch).await;
        assert_eq!(reply["id"], i, "{method}");
        assert_eq!(reply["error"]["code"], "unauthorized", "{method}");
        denied += 1;
        tokio::time::sleep(Duration::from_millis(45)).await;
    }
    eprintln!("Denied {denied} of {} protocol methods", methods.len());
    send(
        &mut ws,
        &mut ch,
        json!({"id": 9, "method": "future_method"}),
    )
    .await;
    assert_eq!(
        receive(&mut ws, &mut ch).await["error"]["code"],
        "unauthorized"
    );
    send(
        &mut ws,
        &mut ch,
        json!({"id": 10, "method": "voice_link_open", "params": {"session_id": other}}),
    )
    .await;
    assert_eq!(
        receive(&mut ws, &mut ch).await["error"]["code"],
        "bad_request"
    );
    let owner_only = Request::Send {
        client_id: None,
        session_id: other,
        content: vec![tessera_proto::ContentPart::text(
            "Check the weather in this chat.",
        )],
        delivery: tessera_proto::Delivery::Auto,
        attachments: vec![],
        voice: None,
    };
    engine.handle(owner_only, None).await.unwrap();
    assert!(
        timeout(Duration::from_millis(200), ws.next())
            .await
            .is_err()
    );
    send(
        &mut ws,
        &mut ch,
        serde_json::to_value(ClientMessage {
            id: 11,
            request: open_request(),
        })
        .unwrap(),
    )
    .await;
    assert_eq!(
        receive(&mut ws, &mut ch).await["result"]["sample_rate"],
        SAMPLE_RATE
    );
    assert_eq!(
        receive(&mut ws, &mut ch).await["event"]["type"],
        "voice_link"
    );
    let second = Client::connect(config(&url, &grant));
    assert_eq!(
        second
            .call_timeout(open_request(), Duration::from_secs(2))
            .await
            .unwrap_err()
            .code,
        ErrorCode::Busy
    );
    second.close();
    engine
        .handle(
            Request::RevokeDevice {
                id: grant.device_id.clone(),
            },
            None,
        )
        .await
        .unwrap();
    let result = timeout(Duration::from_secs(1), ws.next()).await.unwrap();
    assert!(result.is_none_or(|r| r.is_err() || matches!(r, Ok(Frame::Close(_)))));
}

#[tokio::test]
async fn voice_link_pcm_control_and_bad_sequence() {
    let tmp = tempfile::tempdir().unwrap();
    let (engine, url, _serve, _provider) = start(tmp.path(), 18465).await;
    let chosen = chat(&engine, "Voice conversation", false).await;
    let pairing = invite(&engine, chosen.clone()).await;
    let (_, grant) = tessera_client::pair_voice_link(
        std::slice::from_ref(&url),
        &Default::default(),
        &pairing.code,
    )
    .await
    .unwrap();
    let client = Client::connect(config(&url, &grant));
    let mut ev = client.subscribe();
    let rpc = |req| client.call_timeout(req, Duration::from_secs(3));
    let update = |e| match e {
        ClientEvent::Event(Event::VoiceLink { update }) => Some(update),
        _ => None,
    };
    rpc(open_request()).await.unwrap();
    let loud = tessera_secure::b64(&[8; CHUNK_BYTES]);
    let quiet = tessera_secure::b64(&[0; CHUNK_BYTES]);
    let audio = |seq, audio: &String| {
        Request::VoiceLinkAudio(VoiceLinkAudio {
            seq,
            audio: audio.clone(),
        })
    };
    let control = |action| Request::VoiceLinkControl(VoiceLinkControl { action });
    rpc(control(VoiceLinkAction::Mute)).await.unwrap();
    rpc(audio(0, &loud)).await.unwrap();
    rpc(audio(1, &loud)).await.unwrap();
    rpc(control(VoiceLinkAction::Unmute)).await.unwrap();
    for seq in 2..9 {
        rpc(audio(seq, if seq < 4 { &loud } else { &quiet }))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let mut words = false;
    timeout(Duration::from_secs(5), async {
        loop {
            match update(ev.recv().await.unwrap()) {
                Some(VoiceLinkUpdate::Words { text }) => {
                    assert_eq!(
                        text,
                        "What is the weather today? My login code is [REDACTED]."
                    );
                    words = true;
                }
                Some(VoiceLinkUpdate::Audio { audio }) => {
                    assert_eq!(
                        tessera_secure::unb64(&audio).unwrap(),
                        vec![42; CHUNK_BYTES]
                    );
                    break;
                }
                Some(VoiceLinkUpdate::Error { message }) => panic!("{message}"),
                _ => {}
            }
        }
    })
    .await
    .unwrap();
    assert!(words);
    let heard = engine.store().entries(&chosen, 0).unwrap();
    let user = heard
        .iter()
        .find(|e| matches!(e.body, tessera_proto::EntryBody::User { .. }))
        .unwrap();
    let recorded = serde_json::to_string(user).unwrap();
    assert!(recorded.contains("[REDACTED]") && !recorded.contains("482 913"));
    assert!(!recorded.contains("$ONE_TIME_CODE"));
    for seq in 9..11 {
        rpc(audio(seq, &loud)).await.unwrap();
    }
    timeout(Duration::from_secs(2), async {
        // Ignore the earlier mute flush: the first sound above follows it.
        while !matches!(
            update(ev.recv().await.unwrap()),
            Some(VoiceLinkUpdate::Flush)
        ) {}
    })
    .await
    .unwrap();
    rpc(control(VoiceLinkAction::End)).await.unwrap();
    timeout(Duration::from_secs(5), async {
        while !matches!(
            update(ev.recv().await.unwrap()),
            Some(VoiceLinkUpdate::State {
                state: VoiceLinkState::Idle
            })
        ) {}
    })
    .await
    .unwrap();
    rpc(Request::VoiceLinkClose).await.unwrap();
    client.close();
    let (mut ws, mut ch) = raw(&url, &grant).await;
    send(
        &mut ws,
        &mut ch,
        serde_json::to_value(ClientMessage {
            id: 1,
            request: open_request(),
        })
        .unwrap(),
    )
    .await;
    assert!(!receive(&mut ws, &mut ch).await["result"].is_null());
    receive(&mut ws, &mut ch).await;
    send(
        &mut ws,
        &mut ch,
        serde_json::to_value(ClientMessage {
            id: 2,
            request: audio(2, &loud),
        })
        .unwrap(),
    )
    .await;
    let result = timeout(Duration::from_secs(1), ws.next()).await.unwrap();
    assert!(result.is_none_or(|r| r.is_err() || matches!(r, Ok(Frame::Close(_)))));
}

#[test]
fn voice_link_rate_has_a_bounded_burst_and_refill() {
    let mut rate = Rate::new(6.0);
    for _ in 0..6 {
        assert!(rate.take(0.0, 6.0));
    }
    assert!(!rate.take(0.0, 6.0));
    rate.time -= Duration::from_millis(200);
    assert!(rate.take(10.0, 6.0));
    assert!(rate.take(10.0, 6.0));
    assert!(!rate.take(0.0, 6.0));
}
#[tokio::test]
async fn voice_link_archive_flushes_and_blocks_new_admission() {
    let tmp = tempfile::tempdir().unwrap();
    let (engine, url, _serve, _provider) = start(tmp.path(), 18467).await;
    let id = chat(&engine, "Voice conversation", false).await;
    let pairing = invite(&engine, id.clone()).await;
    let (_, grant) = tessera_client::pair_voice_link(
        std::slice::from_ref(&url),
        &Default::default(),
        &pairing.code,
    )
    .await
    .unwrap();
    let client = Client::connect(config(&url, &grant));
    let mut events = client.subscribe();
    let rpc = |req| client.call_timeout(req, Duration::from_secs(3));
    rpc(open_request()).await.unwrap();
    for seq in 0..7 {
        let audio = tessera_secure::b64(&[if seq < 2 { 8 } else { 0 }; CHUNK_BYTES]);
        rpc(Request::VoiceLinkAudio(VoiceLinkAudio { seq, audio }))
            .await
            .unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    timeout(Duration::from_secs(5), async {
        while !matches!(
            events.recv().await.unwrap(),
            ClientEvent::Event(Event::VoiceLink {
                update: VoiceLinkUpdate::Audio { .. }
            })
        ) {}
    })
    .await
    .unwrap();
    let archive = serde_json::from_value(
        json!({"method": "update_session", "params": {"session_id": id, "archived": true}}),
    )
    .unwrap();
    engine.handle(archive, None).await.unwrap();
    timeout(Duration::from_secs(2), async {
        while !matches!(
            events.recv().await.unwrap(),
            ClientEvent::Event(Event::VoiceLink {
                update: VoiceLinkUpdate::Flush
            })
        ) {}
    })
    .await
    .unwrap();
    assert_eq!(
        rpc(open_request()).await.unwrap_err().code,
        ErrorCode::BadRequest
    );
    assert!(
        timeout(Duration::from_millis(350), events.recv())
            .await
            .is_err()
    );
    client.close();
}

#[tokio::test]
#[ignore = "requires a CLI, pinned local speech assets and a paced sound-file driver"]
async fn voice_link_headless_e2e() {
    use std::process::{Command, Stdio};
    use tokio::io::AsyncWriteExt;
    let cli = std::env::var_os("VOICE_LINK_CLI").unwrap();
    let driver = std::env::var_os("VOICE_LINK_DRIVER").unwrap();
    let assets = std::env::var_os("VOICE_LINK_ASSETS").unwrap();
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let paths = Paths::at(dir);
    assert!(
        Command::new("cp")
            .arg("-a")
            .arg(assets)
            .arg(dir.join("voice"))
            .status()
            .unwrap()
            .success()
    );
    let model = tokio::net::TcpListener::bind("127.0.0.1:18462")
        .await
        .unwrap();
    let stamp = dir.join("first-model-text");
    let mock = Router::new().route("/v1/chat/completions", post(move || {
        let stamp = stamp.clone();
        async move {
            let body = futures::stream::unfold((stamp, 0), |(stamp, n)| async move {
                let data = match n {
                    0 => {
                        std::fs::write(&stamp, tessera_core::util::now_ms().to_string()).unwrap();
                        "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"The sky is clear. \"}}]}\n\n"
                    }
                    1 => {
                        tokio::time::sleep(Duration::from_secs(3)).await;
                        "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"It should stay dry.\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n"
                    }
                    _ => return None,
                };
                Some((Ok::<_, std::convert::Infallible>(data), (stamp, n + 1)))
            });
            ([ ("content-type", "text/event-stream") ], axum::body::Body::from_stream(body))
        }
    }));
    tokio::spawn(async move { axum::serve(model, mock).await.unwrap() });
    std::fs::write(paths.config_file(), concat!(
        "default_model = \"fixture/model\"\n[agent]\nreview_interval = 0\n",
        "[voice]\nengine = \"server\"\nlanguage = \"en\"\nserver_model = \"tiny\"\nkeep_audio = true\n",
        "[[provider]]\nid = \"fixture\"\nkind = \"openai_chat\"\nbase_url = \"http://127.0.0.1:18462/v1\"\ndiscover = false\n[[provider.models]]\nid = \"model\"\n",
    )).unwrap();
    let identity = load_identity(&paths).unwrap();
    let (owner_token, sessions) = {
        let engine = Engine::open(
            paths.clone(),
            tessera_core::engine::EngineOptions { scheduler: false },
        )
        .await
        .unwrap();
        let (_, token) = engine.store().add_device("Fixture owner").unwrap();
        let mut sessions = Vec::new();
        for _ in 0..4 {
            let id = chat(&engine, "Voice conversation", false).await;
            sessions.push(id);
        }
        (token, sessions)
    };
    let isolated = |cmd: &mut tokio::process::Command| {
        cmd.env("XDG_CONFIG_HOME", dir.join("config"))
            .env("XDG_DATA_HOME", dir.join("data"))
            .env("XDG_STATE_HOME", dir.join("state"))
            .env("XDG_CACHE_HOME", dir.join("cache"));
    };
    let url = "http://127.0.0.1:18461";
    let mut server_cmd = tokio::process::Command::new(&cli);
    isolated(&mut server_cmd);
    let mut server = server_cmd
        .args(["serve", "--bind", "127.0.0.1:18461", "--no-scheduler"])
        .env("TESSERA_HOME", dir)
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    timeout(Duration::from_secs(15), async {
        while tokio::net::TcpStream::connect("127.0.0.1:18461")
            .await
            .is_err()
        {
            assert!(
                server.try_wait().unwrap().is_none(),
                "fixture server stopped"
            );
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    let owner = Client::connect(ServerConfig {
        endpoints: vec![url.into()],
        headers: Default::default(),
        token: owner_token,
        server_key: tessera_secure::b64(identity.public()),
    });
    let rpc = |req| owner.call_timeout(req, Duration::from_secs(10));
    rpc(Request::InstallVoice).await.unwrap();
    timeout(Duration::from_secs(45), async {
        loop {
            let v = rpc(Request::GetVoice).await.unwrap();
            let speech = &v["server"];
            assert_ne!(
                speech["state"], "failed",
                "local speech installation check failed"
            );
            if speech["stream"] == true && speech["state"] == "ready" {
                break;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    for (i, id) in sessions.iter().enumerate() {
        // Issuing a new pairing code replaces the previous one.
        let pairing: PairingCode = serde_json::from_value(
            rpc(Request::CreateVoicePairing {
                session_id: id.clone(),
            })
            .await
            .unwrap(),
        )
        .unwrap();
        let mut cmd = tokio::process::Command::new(&driver);
        isolated(&mut cmd);
        let mut child = cmd
            .arg(&cli)
            .arg(url)
            .arg(dir.join(format!("device-{i}")))
            .arg(dir.join("first-model-text"))
            .env(
                "VOICE_LINK_DRIVER_MODE",
                if i < 3 { "direct" } else { "pipeline" },
            )
            .stdin(Stdio::piped())
            .kill_on_drop(true)
            .spawn()
            .unwrap();
        let mut stdin = child.stdin.take().unwrap();
        stdin
            .write_all(&serde_json::to_vec(&pairing).unwrap())
            .await
            .unwrap();
        drop(stdin);
        assert!(
            timeout(Duration::from_secs(45), child.wait())
                .await
                .unwrap()
                .unwrap()
                .success()
        );
    }
    owner.close();
    server.kill().await.unwrap();
    assert!(
        !dir.join("voice/recordings").exists()
            || std::fs::read_dir(dir.join("voice/recordings"))
                .unwrap()
                .next()
                .is_none()
    );
    let store = tessera_core::store::Store::open(&paths.db_file()).unwrap();
    for id in sessions {
        let entries = store.entries(&id, 0).unwrap();
        let users: Vec<_> = entries
            .iter()
            .filter(|e| matches!(e.body, tessera_proto::EntryBody::User { .. }))
            .collect();
        assert_eq!(users.len(), 1, "a single voiced phrase reaches its chat");
        let words = serde_json::to_string(users[0]).unwrap().to_lowercase();
        assert!(
            words.contains("timer") && words.contains("minutes"),
            "recognition must match the fixture"
        );
    }
}
