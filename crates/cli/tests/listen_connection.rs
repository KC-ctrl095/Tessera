//! Private words and worker lifetime over the same encrypted connection as the apps.
#![cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]

use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::{collections::BTreeMap, path::Path, process::Stdio, time::Duration};
use tessera_client::{Client, ClientEvent, ServerConfig};
use tessera_core::{
    Engine,
    config::Paths,
    voice::{catalog, wav},
};
use tessera_proto::{ErrorCode, Event, ListenFormat, Request, VoiceConfig};

const WAIT: Duration = Duration::from_secs(5);
const OP: &str = "phrase";

async fn wait_for(mut condition: impl FnMut() -> bool) {
    tokio::time::timeout(WAIT, async {
        while !condition() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
}

async fn next_words(events: &mut tokio::sync::broadcast::Receiver<ClientEvent>) -> String {
    loop {
        if let ClientEvent::Event(Event::ListenWords {
            operation, text, ..
        }) = events.recv().await.unwrap()
        {
            assert_eq!(operation, OP);
            if !text.is_empty() {
                return text;
            }
        }
    }
}

async fn start(client: &Client) {
    // The saved language wins over the device's hint.
    let format: ListenFormat = client
        .call_as(Request::ListenStart {
            operation: OP.into(),
            language: Some("de-DE".into()),
            prewarm: false,
            refine: false,
        })
        .await
        .unwrap();
    assert_eq!((format.sample_rate, format.chunk_ms), (16_000, 100));
}

fn assets(root: &Path) {
    let runtime = catalog::stream_runtime().unwrap();
    let library_dir = root.join(runtime.dir);
    std::fs::create_dir_all(&library_dir).unwrap();
    std::fs::copy(
        std::env::var_os("VOSK_TEST_LIBRARY").unwrap(),
        library_dir.join(runtime.bin),
    )
    .unwrap();
    let model_dir = root.join(catalog::STREAM_MODELS);
    std::fs::create_dir_all(&model_dir).unwrap();
    std::os::unix::fs::symlink(
        std::env::var_os("VOSK_TEST_MODEL").unwrap(),
        model_dir.join(catalog::STREAM_MODEL_NAME),
    )
    .unwrap();
    std::fs::write(model_dir.join("checked-v2"), b"ok").unwrap();
}

#[tokio::test]
#[ignore = "requires the pinned Vosk files, spoken fixture, and an unused loopback port"]
async fn live_voice_is_private_and_releases_its_worker() {
    let home = tempfile::tempdir().unwrap();
    let root = home.path().join("voice");
    assets(&root);
    let codes = {
        let engine = Engine::open(Paths::at(home.path()), Default::default())
            .await
            .unwrap();
        let (first, _) = engine.store().create_pairing_code(60_000).unwrap();
        // Pairing codes are issued one at a time, so keep the engine only for issuing them.
        (first, engine)
    };
    let port = std::env::var("LISTEN_TEST_PORT")
        .unwrap()
        .parse::<u16>()
        .unwrap();
    assert_ne!(port, 0);
    let bind = format!("127.0.0.1:{port}");
    let url = format!("http://{bind}");
    let mut server = tokio::process::Command::new(env!("CARGO_BIN_EXE_tessera"))
        .args(["serve", "--no-scheduler", "--bind", &bind])
        .arg("--home")
        .arg(home.path())
        .env_clear()
        .env("HOME", home.path())
        .env("XDG_CONFIG_HOME", home.path())
        .env("XDG_DATA_HOME", home.path())
        .env("XDG_CACHE_HOME", home.path())
        .env("PATH", "/usr/bin:/bin")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .unwrap();
    wait_for(|| {
        assert!(
            server.try_wait().unwrap().is_none(),
            "fixture server exited"
        );
        std::net::TcpStream::connect(&bind).is_ok()
    })
    .await;
    let pair = |code: String, name: &'static str| {
        let url = url.clone();
        async move {
            let (_, grant) =
                tessera_client::pair(std::slice::from_ref(&url), &BTreeMap::new(), &code, name)
                    .await
                    .unwrap();
            assert!(!grant.server_key.is_empty());
            let config = ServerConfig {
                endpoints: vec![url],
                headers: BTreeMap::new(),
                token: grant.token,
                server_key: grant.server_key,
            };
            let client = Client::connect(config.clone());
            client.wait_connected(WAIT).await.unwrap();
            (client, grant.device_id, config)
        }
    };
    let (speaker, speaker_id, same_login) = pair(codes.0, "Speaking device").await;
    let (code, _) = codes.1.store().create_pairing_code(60_000).unwrap();
    let (other, _, _) = pair(code, "Second device").await;
    let second_socket = Client::connect(same_login);
    second_socket.wait_connected(WAIT).await.unwrap();
    drop(codes.1);
    let mut speech = speaker.subscribe();
    let mut ambient = other.subscribe();
    let mut settings: VoiceConfig = speaker.call_as(Request::GetVoice).await.unwrap();
    let installed = settings.server.as_ref().unwrap();
    assert!(installed.stream);
    assert_eq!(installed.stream_languages, ["en"]);
    settings.language = "fr-FR".into();
    let missing: VoiceConfig = speaker
        .call_as(Request::SaveVoice {
            config: settings.clone(),
            api_key: None,
        })
        .await
        .unwrap();
    assert!(!missing.server.unwrap().stream);
    assert_eq!(
        speaker
            .call(Request::ListenStart {
                operation: OP.into(),
                language: Some("en-US".into()),
                prewarm: false,
                refine: false,
            })
            .await
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
    settings.language = "en-GB".into();
    settings.keep_audio = true;
    speaker
        .call(Request::SaveVoice {
            config: settings,
            api_key: None,
        })
        .await
        .unwrap();
    let sample = std::fs::read(std::env::var_os("VOSK_TEST_WAV").unwrap()).unwrap();
    let (info, pcm) = wav::pcm16(&sample).unwrap();
    assert_eq!((info.rate, info.channels), (16_000, 1));

    start(&speaker).await;
    let collision = speaker
        .call(Request::Speak {
            operation: Some(OP.into()),
            text: "Good morning.".into(),
            engine: Some("server".into()),
            stream: false,
            reply: None,
        })
        .await
        .unwrap_err();
    assert_eq!(collision.code, ErrorCode::Busy);
    let missing = other
        .call(Request::ListenEnd {
            operation: OP.into(),
            refine: false,
            session: None,
        })
        .await
        .unwrap_err();
    assert_eq!(missing.code, ErrorCode::NotFound);
    other
        .call(Request::CancelVoice {
            operation: OP.into(),
        })
        .await
        .unwrap();
    let feed = async {
        let began = tokio::time::Instant::now();
        for (seq, audio) in pcm.chunks(3200).take(22).enumerate() {
            tokio::time::sleep_until(began + Duration::from_millis((seq as u64 + 1) * 100)).await;
            speaker
                .call(Request::ListenAudio {
                    operation: OP.into(),
                    seq: seq as u32,
                    audio: STANDARD.encode(audio),
                })
                .await
                .unwrap();
        }
    };
    let ((), words) = tokio::join!(feed, tokio::time::timeout(WAIT, next_words(&mut speech)));
    assert!(!words.unwrap().is_empty());
    assert!(
        tokio::time::timeout(Duration::from_millis(250), next_words(&mut ambient))
            .await
            .is_err()
    );

    let no_worker = || std::fs::read_dir(root.join("tmp")).is_ok_and(|mut d| d.next().is_none());
    assert!(!no_worker());
    speaker
        .call(Request::CancelVoice {
            operation: OP.into(),
        })
        .await
        .unwrap();
    wait_for(no_worker).await;
    assert_eq!(
        speaker
            .call(Request::ListenEnd {
                operation: OP.into(),
                refine: false,
                session: None,
            })
            .await
            .unwrap_err()
            .code,
        ErrorCode::NotFound
    );
    // The first device can keep speaking but cannot reserve another worker.
    start(&speaker).await;
    let duplicate = second_socket
        .call(Request::ListenStart {
            operation: "second phrase".into(),
            language: None,
            prewarm: false,
            refine: false,
        })
        .await;
    assert!(matches!(duplicate, Err(error) if error.code == ErrorCode::Busy));
    start(&other).await;
    other
        .call(Request::CancelVoice {
            operation: OP.into(),
        })
        .await
        .unwrap();
    speaker
        .call(Request::CancelVoice {
            operation: OP.into(),
        })
        .await
        .unwrap();
    wait_for(no_worker).await;

    start(&speaker).await;
    other
        .call(Request::RevokeDevice { id: speaker_id })
        .await
        .unwrap();
    wait_for(|| speaker.connected_epoch().is_none() && no_worker()).await;
    second_socket.close();
    speaker.close();

    start(&other).await;
    assert!(!no_worker());
    other.close();
    wait_for(no_worker).await;
    assert!(!root.join("recordings").exists());
    server.kill().await.unwrap();
}
