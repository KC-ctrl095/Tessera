//! Stop speech over an open encrypted connection, not a disconnected transport.
#![cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
use base64::Engine as _;
use std::{collections::BTreeMap, os::unix::fs::PermissionsExt, time::Duration};
use tessera_client::{Client, ClientEvent, ServerConfig};
use tessera_core::{
    Engine,
    config::Paths,
    voice::{catalog, wav},
};
use tessera_proto::{Event, Request, ServerInfo, VoiceConfig};

async fn wait_for(mut predicate: impl FnMut() -> bool) {
    tokio::time::timeout(Duration::from_secs(5), async {
        while !predicate() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
}

#[tokio::test]
async fn voice_route_changes_reach_a_second_paired_device() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(Paths::at(dir.path()), Default::default())
        .await
        .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = tessera_server::router(engine.clone(), None).unwrap();
    let server =
        tokio::spawn(async move { tessera_server::serve_on(listener, app).await.unwrap() });
    let pair = |name: &'static str| async {
        let (code, _) = engine.store().create_pairing_code(60_000).unwrap();
        let (_, grant) =
            tessera_client::pair(std::slice::from_ref(&url), &BTreeMap::new(), &code, name)
                .await
                .unwrap();
        let client = Client::connect(ServerConfig {
            endpoints: vec![url.clone()],
            headers: BTreeMap::new(),
            token: grant.token,
            server_key: grant.server_key,
        });
        client.wait_connected(Duration::from_secs(5)).await.unwrap();
        client
    };
    let caller = pair("Voice settings fixture").await;
    let listener = pair("Voice microphone fixture").await;
    let mut events = listener.subscribe();
    listener.call(Request::GetVoice).await.unwrap();
    let mut config: VoiceConfig =
        serde_json::from_value(caller.call(Request::GetVoice).await.unwrap()).unwrap();
    for target in ["server", "off"] {
        config.engine = target.into();
        caller
            .call(Request::SaveVoice {
                config: config.clone(),
                api_key: None,
            })
            .await
            .unwrap();
        let (engine, voice, changed) = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let ClientEvent::Event(Event::VoiceChanged {
                    engine,
                    voice,
                    route_changed,
                    talk,
                }) = events.recv().await.unwrap()
                {
                    assert!(talk.is_some());
                    if engine == "off" {
                        assert_eq!(talk, Some(false));
                    }
                    break (engine, voice, route_changed);
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(engine, target);
        assert!(changed);
        if target == "off" {
            assert!(!voice);
        }
    }
    server.abort();
}

#[tokio::test]
async fn stop_voice_removes_engine_tree_and_scratch_with_connection_kept_open() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(Paths::at(dir.path()), Default::default())
        .await
        .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = tessera_server::router(engine.clone(), None).unwrap();
    let server =
        tokio::spawn(async move { tessera_server::serve_on(listener, app).await.unwrap() });
    let (code, _) = engine.store().create_pairing_code(60_000).unwrap();
    let (_, grant) = tessera_client::pair(
        std::slice::from_ref(&url),
        &BTreeMap::new(),
        &code,
        "voice fixture",
    )
    .await
    .unwrap();
    let config = ServerConfig {
        endpoints: vec![url],
        headers: BTreeMap::new(),
        token: grant.token,
        server_key: grant.server_key,
    };
    let client = Client::connect(config.clone());
    let other = Client::connect(config);
    client.wait_connected(Duration::from_secs(5)).await.unwrap();
    other.wait_connected(Duration::from_secs(5)).await.unwrap();
    let root = dir.path().join("voice");
    for program in [catalog::whisper().unwrap(), catalog::piper().unwrap()] {
        let folder = root.join(program.dir);
        std::fs::create_dir_all(&folder).unwrap();
        // Engine and descendant pid files are outside scratch so cleanup can be checked afterwards.
        let body = format!(
            "#!/bin/sh\necho $$ > {}/engine.pid\n/bin/sleep 60 & echo $! > {}/child.pid\nwait\n",
            root.display(),
            root.display()
        );
        std::fs::write(folder.join(program.bin), body).unwrap();
        std::fs::set_permissions(
            folder.join(program.bin),
            std::fs::Permissions::from_mode(0o755),
        )
        .unwrap();
    }
    std::fs::create_dir_all(root.join("models")).unwrap();
    for model in ["tiny", "base"] {
        std::fs::write(
            root.join("models").join(catalog::model(model).unwrap().0),
            b"model",
        )
        .unwrap();
    }
    std::fs::create_dir_all(root.join("voices")).unwrap();
    std::fs::write(root.join("voices/en_US-joe-medium.onnx"), b"voice").unwrap();
    std::fs::write(root.join("voices/en_US-joe-medium.onnx.json"), b"{}").unwrap();
    let audio =
        base64::engine::general_purpose::STANDARD.encode(wav::encode_pcm16(16_000, &[100; 16_000]));
    for (index, request) in [
        Request::Transcribe {
            audio: audio.clone(),
            mime: "audio/wav".into(),
            engine: Some("server".into()),
            language: None,
            partial: true,
            session: None,
            operation: Some("fixture".into()),
        },
        Request::Transcribe {
            audio,
            mime: "audio/wav".into(),
            engine: Some("server".into()),
            language: None,
            partial: false,
            session: None,
            operation: Some("fixture".into()),
        },
        Request::Speak {
            text: "test".into(),
            engine: Some("server".into()),
            operation: Some("fixture".into()),
            stream: false,
            reply: None,
        },
        // A streamed sentence is stopped the same way: the voice's work ends.
        Request::Speak {
            text: "test".into(),
            engine: Some("server".into()),
            operation: Some("fixture".into()),
            stream: true,
            reply: None,
        },
    ]
    .into_iter()
    .enumerate()
    {
        let caller = client.clone();
        let work = tokio::spawn(async move { caller.call(request).await });
        wait_for(|| root.join("child.pid").exists()).await;
        if index == 0 {
            // Same id on a different live connection has no authority over this operation.
            other
                .call(Request::CancelVoice {
                    operation: "fixture".into(),
                })
                .await
                .unwrap();
            tokio::time::sleep(Duration::from_millis(100)).await;
            assert!(!work.is_finished());
        }
        let pids: Vec<u32> = ["engine.pid", "child.pid"]
            .into_iter()
            .map(|f| {
                std::fs::read_to_string(root.join(f))
                    .unwrap()
                    .trim()
                    .parse()
                    .unwrap()
            })
            .collect();
        client
            .call(Request::CancelVoice {
                operation: "fixture".into(),
            })
            .await
            .unwrap();
        let error = tokio::time::timeout(Duration::from_secs(5), work)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        assert!(error.message.contains("canceled"));
        wait_for(|| std::fs::read_dir(root.join("tmp")).unwrap().count() == 0).await;
        wait_for(|| {
            pids.iter().all(|pid| {
                let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
                stat.is_empty() || stat.split(") ").nth(1).is_some_and(|s| s.starts_with('Z'))
            })
        })
        .await;
        let _: ServerInfo = client
            .call_as(Request::Hello {
                client: "still connected".into(),
                version: "test".into(),
            })
            .await
            .unwrap();
        for f in ["engine.pid", "child.pid"] {
            std::fs::remove_file(root.join(f)).unwrap();
        }
    }
    client.close();
    other.close();
    server.abort();
}

#[tokio::test]
async fn a_streamed_sentence_reaches_only_its_connection_in_order_and_other_requests_stay_whole() {
    let dir = tempfile::tempdir().unwrap();
    let engine = Engine::open(Paths::at(dir.path()), Default::default())
        .await
        .unwrap();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = tessera_server::router(engine.clone(), None).unwrap();
    let server =
        tokio::spawn(async move { tessera_server::serve_on(listener, app).await.unwrap() });
    let (code, _) = engine.store().create_pairing_code(60_000).unwrap();
    let (_, grant) = tessera_client::pair(
        std::slice::from_ref(&url),
        &BTreeMap::new(),
        &code,
        "voice fixture",
    )
    .await
    .unwrap();
    let config = ServerConfig {
        endpoints: vec![url],
        headers: BTreeMap::new(),
        token: grant.token,
        server_key: grant.server_key,
    };
    let client = Client::connect(config.clone());
    let other = Client::connect(config);
    client.wait_connected(Duration::from_secs(5)).await.unwrap();
    other.wait_connected(Duration::from_secs(5)).await.unwrap();

    // Piper's stand-in: 0.9 s of sound, a 0.3 s pause, 0.3 s of sound.
    let root = dir.path().join("voice");
    let piper = catalog::piper().unwrap();
    let folder = root.join(piper.dir);
    std::fs::create_dir_all(&folder).unwrap();
    let mut said: Vec<i16> = (0..19_845)
        .map(|i| if i % 2 == 0 { 5_000 } else { -5_000 })
        .collect();
    said.extend(std::iter::repeat_n(0, 6_615));
    said.extend((0..6_615).map(|i| if i % 2 == 0 { 5_000 } else { -5_000 }));
    std::fs::write(folder.join("sample.wav"), wav::encode_pcm16(22_050, &said)).unwrap();
    std::fs::write(
        folder.join(piper.bin),
        "#!/bin/sh\nread line\nout=''\nwhile [ $# -gt 0 ]; do [ \"$1\" = --output_file ] && out=\"$2\"; shift; done\n[ -n \"$out\" ] || exit 1\ncp \"$(dirname \"$0\")/sample.wav\" \"$out\"\n",
    )
    .unwrap();
    std::fs::set_permissions(
        folder.join(piper.bin),
        std::fs::Permissions::from_mode(0o755),
    )
    .unwrap();
    std::fs::create_dir_all(root.join("voices")).unwrap();
    std::fs::write(root.join("voices/en_US-joe-medium.onnx"), b"voice").unwrap();
    std::fs::write(root.join("voices/en_US-joe-medium.onnx.json"), b"{}").unwrap();
    let mut settings: VoiceConfig =
        serde_json::from_value(client.call(Request::GetVoice).await.unwrap()).unwrap();
    settings.engine = "server".into();
    settings.server_voice = "en_US-joe-medium".into();
    settings.prepare_in_background = Some(false);
    client
        .call(Request::SaveVoice {
            config: settings,
            api_key: None,
        })
        .await
        .unwrap();

    let mut mine = client.subscribe();
    let mut theirs = other.subscribe();
    let reply = client
        .call(Request::Speak {
            text: "A sentence in pieces.".into(),
            engine: Some("server".into()),
            operation: Some("line".into()),
            stream: true,
            reply: None,
        })
        .await
        .unwrap();
    // The reply ends the pieces and carries no audio itself.
    assert_eq!(reply["audio"], "");
    assert_eq!(reply["mime"], "audio/pcm");
    assert_eq!(reply["ms"], 1_500);
    let count = reply["pieces"].as_u64().unwrap() as usize;
    let mut pieces = Vec::new();
    while let Ok(event) = mine.try_recv() {
        if let ClientEvent::Event(Event::SpeechPiece {
            operation,
            seq,
            sample_rate,
            format,
            audio,
            pause,
        }) = event
        {
            assert_eq!(
                (
                    operation.as_str(),
                    seq as usize,
                    sample_rate,
                    format.as_str()
                ),
                ("line", pieces.len(), 22_050, "pcm16")
            );
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(audio)
                .unwrap();
            assert!(bytes.len() <= 22_050, "at most half a second a piece");
            pieces.push((bytes, pause));
        }
    }
    // Every piece arrived before the reply, in order, and together they are
    // the sentence: nothing lost, nothing twice.
    assert_eq!(pieces.len(), count);
    let all: Vec<i16> = pieces
        .iter()
        .flat_map(|(bytes, _)| {
            bytes
                .as_chunks::<2>()
                .0
                .iter()
                .map(|b| i16::from_le_bytes(*b))
        })
        .collect();
    assert_eq!(all, said);
    // The pause between its phrases is marked, once, 120 ms into it.
    let marked: Vec<usize> = pieces
        .iter()
        .enumerate()
        .filter_map(|(i, (_, pause))| pause.then_some(i))
        .collect();
    assert_eq!(marked.len(), 1);
    let before: usize = pieces[..=marked[0]].iter().map(|(b, _)| b.len() / 2).sum();
    assert_eq!(before, 19_845 + 2_646);
    // The other connection of the same device heard nothing of it.
    tokio::time::sleep(Duration::from_millis(150)).await;
    while let Ok(event) = theirs.try_recv() {
        assert!(!matches!(
            event,
            ClientEvent::Event(Event::SpeechPiece { .. })
        ));
    }

    // An app that doesn't ask for pieces (an older one sends no `stream` at
    // all) gets the whole sentence as one file, as before, and no pieces.
    let old: Request =
        serde_json::from_value(serde_json::json!({"method": "speak", "params": {"text": "Whole.", "engine": "server", "operation": "old"}}))
            .unwrap();
    assert!(matches!(old, Request::Speak { stream: false, .. }));
    for request in [
        old,
        // Pieces need an operation to belong to.
        Request::Speak {
            text: "Whole.".into(),
            engine: Some("server".into()),
            operation: None,
            stream: true,
            reply: None,
        },
    ] {
        let whole = client.call(request).await.unwrap();
        assert!(whole.get("pieces").is_none(), "{whole}");
        assert_eq!(whole["mime"], "audio/wav");
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(whole["audio"].as_str().unwrap())
            .unwrap();
        assert_eq!(wav::pcm16(&bytes).unwrap().1.len(), said.len() * 2);
    }
    tokio::time::sleep(Duration::from_millis(100)).await;
    while let Ok(event) = mine.try_recv() {
        assert!(!matches!(
            event,
            ClientEvent::Event(Event::SpeechPiece { .. })
        ));
    }
    client.close();
    other.close();
    server.abort();
}
