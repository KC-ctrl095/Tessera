//! Local, opt-in timing of the apps' encrypted Speak request.
#![cfg(all(target_os = "linux", target_arch = "x86_64"))]

use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::{
    collections::BTreeMap,
    path::PathBuf,
    time::{Duration, Instant},
};
use tessera_client::{Client, ClientEvent, ServerConfig};
use tessera_core::{
    Engine,
    config::Paths,
    voice::{catalog, wav},
};
use tessera_proto::{Event, Request, SpeechAudio, Transcript, VoiceConfig};

#[tokio::test]
#[ignore = "requires pinned private speech engines, a spoken fixture and an unused loopback port"]
async fn voice_clip_preload_first_audio() {
    let home = tempfile::tempdir().unwrap();
    let engine = Engine::open(Paths::at(home.path()), Default::default())
        .await
        .unwrap();
    let root = home.path().join("voice");
    let source = PathBuf::from(std::env::var_os("SPEAK_TEST_ENGINES").unwrap());
    std::fs::create_dir_all(&root).unwrap();
    for (kind, program) in [
        ("whisper", catalog::whisper().unwrap()),
        ("piper", catalog::piper().unwrap()),
    ] {
        std::os::unix::fs::symlink(source.join(kind), root.join(program.dir)).unwrap();
    }
    for (dir, files) in [
        ("models", &["ggml-tiny-q5_1.bin"][..]),
        (
            "voices",
            &["en_US-joe-medium.onnx", "en_US-joe-medium.onnx.json"][..],
        ),
    ] {
        std::fs::create_dir_all(root.join(dir)).unwrap();
        for file in files {
            std::os::unix::fs::symlink(source.join(file), root.join(dir).join(file)).unwrap();
        }
    }
    let port = std::env::var("SPEAK_TEST_PORT")
        .unwrap()
        .parse::<u16>()
        .unwrap();
    assert_ne!(port, 0);
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = tessera_server::router(engine.clone(), None).unwrap();
    let server =
        tokio::spawn(async move { tessera_server::serve_on(listener, app).await.unwrap() });
    let (code, _) = engine.store().create_pairing_code(60_000).unwrap();
    let (_, grant) = tessera_client::pair(
        std::slice::from_ref(&url),
        &BTreeMap::new(),
        &code,
        "Speech timing",
    )
    .await
    .unwrap();
    assert!(!grant.server_key.is_empty());
    let client = Client::connect(ServerConfig {
        endpoints: vec![url],
        headers: BTreeMap::new(),
        token: grant.token,
        server_key: grant.server_key,
    });
    client.wait_connected(Duration::from_secs(5)).await.unwrap();
    let mut settings: VoiceConfig = client.call_as(Request::GetVoice).await.unwrap();
    settings.server_model = "tiny".into();
    settings.keep_audio = false;
    let sample =
        STANDARD.encode(std::fs::read(std::env::var_os("SPEAK_TEST_WAV").unwrap()).unwrap());
    for cold in [true, false, false, true, true, false] {
        // Start from an empty Piper worker without restarting the connection.
        for route in ["off", "server"] {
            settings.engine = route.into();
            client
                .call(Request::SaveVoice {
                    config: settings.clone(),
                    api_key: None,
                })
                .await
                .unwrap();
        }
        tokio::time::timeout(Duration::from_secs(5), async {
            while std::fs::read_dir(root.join("tmp"))
                .is_ok_and(|mut entries| entries.next().is_some())
            {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .unwrap();
        let clip: Transcript = client
            .call_as(Request::Transcribe {
                audio: sample.clone(),
                mime: "audio/wav".into(),
                engine: Some("server".into()),
                language: Some("en-US".into()),
                partial: cold,
                session: None,
                operation: None,
            })
            .await
            .unwrap();
        assert!(!clip.text.is_empty());
        // Fixed answer preparation time with no live model. The same 12 words
        // arrive together, then the client sends them through Speak.
        tokio::time::sleep(Duration::from_millis(900)).await;
        let sent = Instant::now();
        let speech: SpeechAudio = client
            .call_as(Request::Speak {
                text: "The weather tomorrow looks clear, but bring a jacket for the evening."
                    .into(),
                engine: Some("server".into()),
                operation: Some("answer".into()),
                stream: false,
                reply: None,
            })
            .await
            .unwrap();
        let bytes = STANDARD.decode(speech.audio).unwrap();
        let (_, samples) = wav::pcm16(&bytes).unwrap();
        assert!(!samples.is_empty());
        println!(
            "voice_clip_preload cold={cold} first_audio_ms={}",
            sent.elapsed().as_millis()
        );
    }
    client.close();
    server.abort();
}

/// The natural voice (Pocket TTS) against Piper, through the apps' Speak
/// request, after the server's own speed check. Run alone, in a debug build:
/// `TESSERA_TEST_POCKET_PROGRAM=1` (the program below stands in for the
/// release in `voice/pocket-test/`), `POCKET_TEST_PROGRAM` (a `pocket-tts`
/// program), `POCKET_TEST_FILES` (`model.safetensors`, `tokenizer.json`,
/// `voices/alba.safetensors` from the pinned release), `SPEAK_TEST_ENGINES`
/// (as above), `SPEAK_TEST_PORT`, and `SPEAK_TEST_OUT` for the two WAVs of
/// the same text. `POCKET_TEST_FORCE=1` lets Pocket speak even when the
/// computer measured too slow at that moment (the verdict is printed).
#[tokio::test]
#[ignore = "requires the Pocket TTS program and weights, Piper, and an unused loopback port"]
async fn natural_voice_against_piper_through_speak() {
    assert!(std::env::var_os("TESSERA_TEST_POCKET_PROGRAM").is_some());
    let env = |k: &str| PathBuf::from(std::env::var_os(k).unwrap());
    let home = tempfile::tempdir().unwrap();
    let engine = Engine::open(Paths::at(home.path()), Default::default())
        .await
        .unwrap();
    let root = home.path().join("voice");
    let piper = catalog::piper().unwrap();
    std::fs::create_dir_all(root.join(piper.dir)).unwrap();
    let copied = std::process::Command::new("cp")
        .arg("-a")
        .arg(env("SPEAK_TEST_ENGINES").join("piper"))
        .arg(root.join(piper.dir))
        .status()
        .unwrap();
    assert!(copied.success());
    std::fs::write(
        root.join(piper.dir).join(".pin"),
        format!("{} {}", piper.archive.size, piper.archive.sha256),
    )
    .unwrap();
    std::fs::create_dir_all(root.join("voices")).unwrap();
    for file in ["en_US-joe-medium.onnx", "en_US-joe-medium.onnx.json"] {
        std::os::unix::fs::symlink(
            env("SPEAK_TEST_ENGINES").join(file),
            root.join("voices").join(file),
        )
        .unwrap();
    }
    let files = env("POCKET_TEST_FILES");
    std::fs::create_dir_all(root.join("pocket/voices")).unwrap();
    std::fs::create_dir_all(root.join("pocket-test")).unwrap();
    for (from, to) in [
        (files.join("model.safetensors"), "pocket/model.safetensors"),
        (files.join("tokenizer.json"), "pocket/tokenizer.json"),
        (
            files.join("voices/alba.safetensors"),
            "pocket/voices/alba.safetensors",
        ),
        (env("POCKET_TEST_PROGRAM"), "pocket-test/pocket-tts"),
    ] {
        std::os::unix::fs::symlink(from, root.join(to)).unwrap();
    }

    let port = std::env::var("SPEAK_TEST_PORT")
        .unwrap()
        .parse::<u16>()
        .unwrap();
    assert_ne!(port, 0);
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = tessera_server::router(engine.clone(), None).unwrap();
    let server =
        tokio::spawn(async move { tessera_server::serve_on(listener, app).await.unwrap() });
    let (code, _) = engine.store().create_pairing_code(60_000).unwrap();
    let (_, grant) = tessera_client::pair(
        std::slice::from_ref(&url),
        &BTreeMap::new(),
        &code,
        "Speech timing",
    )
    .await
    .unwrap();
    let client = Client::connect(ServerConfig {
        endpoints: vec![url],
        headers: BTreeMap::new(),
        token: grant.token,
        server_key: grant.server_key,
    });
    client.wait_connected(Duration::from_secs(5)).await.unwrap();
    let mut settings: VoiceConfig = client.call_as(Request::GetVoice).await.unwrap();
    settings.engine = "server".into();
    settings.prepare_in_background = Some(false);
    settings.keep_audio = false;
    settings.language = "en".into();
    settings.server_voice = String::new();
    let save = |settings: VoiceConfig| {
        let client = &client;
        async move {
            let saved: VoiceConfig = client
                .call_as(Request::SaveVoice {
                    config: settings,
                    api_key: None,
                })
                .await
                .unwrap();
            saved
        }
    };
    save(settings.clone()).await;

    // Asking for the settings starts the speed check (Piper speaks until then).
    let status: VoiceConfig = client.call_as(Request::GetVoice).await.unwrap();
    assert_eq!(status.server.unwrap().voice, "en_US-joe-medium");
    let verdict = root.join("pocket/fitness.json");
    tokio::time::timeout(Duration::from_secs(180), async {
        while !verdict.is_file() {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("the speed check did not finish");
    let measured: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&verdict).unwrap()).unwrap();
    println!("speed check (idle priority): {measured}");
    if measured["pace"].as_f64().unwrap() > 0.75 && std::env::var_os("POCKET_TEST_FORCE").is_some()
    {
        let mut forced = measured.clone();
        forced["pace"] = 0.7.into();
        std::fs::write(&verdict, serde_json::to_vec(&forced).unwrap()).unwrap();
        println!("forced: measured too slow at this moment, Pocket speaks anyway for the timing");
    }
    // The verdict takes effect on the next look at the settings.
    let mut server_status = None;
    for _ in 0..600 {
        let status: VoiceConfig = client.call_as(Request::GetVoice).await.unwrap();
        let s = status.server.unwrap();
        if s.voice == "pocket-alba" {
            server_status = Some(s);
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let server_status = server_status.expect("the natural voice never became the server's voice");
    println!(
        "verdict in use: {}",
        String::from_utf8_lossy(&std::fs::read(&verdict).unwrap())
    );
    assert!(server_status.speak);
    assert!(
        server_status
            .voices
            .iter()
            .any(|v| v.id == "pocket-alba" && v.installed)
    );

    const SHORT: &str = "Sure, I can do that.";
    const WORDS20: &str = "The weather tomorrow looks clear and mild, so the walk after lunch should be pleasant if you bring a light jacket.";
    const LONG: &str = "I looked through the garden plan for next week. Tuesday is dry all day, so that is probably the best day for the seedlings. The delivery comes at 6:45 on March 3rd.";
    let out = env("SPEAK_TEST_OUT");
    std::fs::create_dir_all(&out).unwrap();
    let rss = || {
        let mut found = Vec::new();
        for entry in std::fs::read_dir("/proc").unwrap().flatten() {
            let comm = std::fs::read_to_string(entry.path().join("comm")).unwrap_or_default();
            if comm.trim() == "pocket-tts"
                && let Ok(status) = std::fs::read_to_string(entry.path().join("status"))
            {
                found.extend(
                    status
                        .lines()
                        .filter(|l| l.starts_with("VmRSS") || l.starts_with("VmHWM"))
                        .map(|l| l.split_whitespace().collect::<Vec<_>>().join(" ")),
                );
            }
        }
        found.join(", ")
    };
    for (name, voice) in [("pocket", ""), ("piper", "en_US-joe-medium")] {
        settings.server_voice = voice.into();
        save(settings.clone()).await;
        for (label, text) in [("short", SHORT), ("20 words", WORDS20), ("long", LONG)] {
            let mut times = Vec::new();
            let mut seconds = 0.0;
            // One warm-up, then five timed requests.
            for run in 0..6 {
                let sent = Instant::now();
                let speech: SpeechAudio = client
                    .call_as(Request::Speak {
                        text: text.into(),
                        engine: Some("server".into()),
                        operation: None,
                        stream: false,
                        reply: None,
                    })
                    .await
                    .unwrap();
                let took = sent.elapsed().as_secs_f64();
                let bytes = STANDARD.decode(speech.audio).unwrap();
                let (info, samples) = wav::pcm16(&bytes).unwrap();
                assert!(!samples.is_empty());
                assert_eq!(info.rate, if name == "pocket" { 24_000 } else { 22_050 });
                seconds = info.seconds();
                if label == "long" && run == 1 {
                    std::fs::write(out.join(format!("{name}.wav")), &bytes).unwrap();
                }
                if run > 0 {
                    times.push(took);
                }
            }
            times.sort_by(f64::total_cmp);
            println!(
                "{name} {label}: reply {:.2} s median of 5 (min {:.2}, max {:.2}) for {seconds:.2} s of speech",
                times[2], times[0], times[4]
            );
        }
        if name == "pocket" {
            println!("pocket worker memory while warm: {}", rss());
        }
    }
    client.close();
    server.abort();
}

/// One streamed `speak` as an app sees it: when each piece arrived and how
/// much speech it carried, and when the reply ended them.
struct Streamed {
    /// Seconds after the request, seconds of speech, sample rate.
    pieces: Vec<(f64, f64, u32)>,
    end: f64,
    seconds: f64,
}

impl Streamed {
    fn first(&self) -> f64 {
        self.pieces.first().map_or(self.end, |p| p.0)
    }

    /// The longest a listener who starts playing at the first piece would
    /// be left without audio, in seconds (0: never).
    fn shortfall(&self) -> f64 {
        let start = self.first();
        let mut before = 0.0;
        let mut worst: f64 = 0.0;
        for &(at, seconds, _) in &self.pieces {
            worst = worst.max(at - (start + before));
            before += seconds;
        }
        worst
    }

    fn natural(&self) -> bool {
        self.pieces.iter().all(|p| p.2 == 24_000)
    }
}

async fn streamed(
    client: &Client,
    events: &mut tokio::sync::broadcast::Receiver<ClientEvent>,
    text: &str,
    run: usize,
) -> Streamed {
    let operation = format!("speech-{run}-{}", text.len());
    let sent = Instant::now();
    let call = client.call(Request::Speak {
        text: text.into(),
        engine: Some("server".into()),
        operation: Some(operation.clone()),
        stream: true,
        reply: None,
    });
    tokio::pin!(call);
    let mut pieces = Vec::new();
    let mut take = |event: ClientEvent, at: f64| {
        if let ClientEvent::Event(Event::SpeechPiece {
            operation: op,
            seq,
            sample_rate,
            format,
            audio,
            ..
        }) = event
            && op == operation
        {
            assert_eq!(seq as usize, pieces.len(), "pieces arrive in order");
            assert_eq!(format, "pcm16");
            let bytes = STANDARD.decode(audio).unwrap();
            assert!(bytes.len() <= 48_000, "a piece is at most half a second");
            pieces.push((
                at,
                bytes.len() as f64 / 2.0 / sample_rate as f64,
                sample_rate,
            ));
        }
    };
    let reply = loop {
        tokio::select! {
            biased;
            event = events.recv() => take(event.unwrap(), sent.elapsed().as_secs_f64()),
            reply = &mut call => break reply.unwrap(),
        }
    };
    let end = sent.elapsed().as_secs_f64();
    while let Ok(event) = events.try_recv() {
        take(event, end);
    }
    let reply: SpeechAudio = serde_json::from_value(reply).unwrap();
    assert!(
        reply.audio.is_empty(),
        "a streamed reply carries no audio itself"
    );
    assert_eq!(reply.pieces as usize, pieces.len());
    let seconds = pieces.iter().map(|p| p.1).sum();
    Streamed {
        pieces,
        end,
        seconds,
    }
}

fn median(mut values: Vec<f64>) -> f64 {
    values.sort_by(f64::total_cmp);
    values[values.len() / 2]
}

/// Streamed speech against whole sentences, through the apps' encrypted
/// Speak request: the time to the first piece at the app and to the end,
/// for the natural voice (a local build named in the server's settings,
/// as a person would) and for Piper. Run alone. `POCKET_TEST_PROGRAM`,
/// `POCKET_TEST_FILES`, `SPEAK_TEST_ENGINES`, `SPEAK_TEST_PORT` as above;
/// `SPEAK_TEST_LABEL` names the run (idle, busy). `POCKET_TEST_FORCE=1`
/// lets the natural voice speak though the speed check found it too slow
/// or too late to start here (the verdict is printed), to time what it
/// would do.
#[tokio::test]
#[ignore = "requires the Pocket TTS program and weights, Piper, and an unused loopback port"]
async fn streamed_speech_first_piece_against_whole_sentences() {
    assert!(
        std::env::var_os("TESSERA_TEST_POCKET_PROGRAM").is_none(),
        "this run names the program in the settings, not through the test switch"
    );
    let env = |k: &str| PathBuf::from(std::env::var_os(k).unwrap());
    let label = std::env::var("SPEAK_TEST_LABEL").unwrap_or_else(|_| "run".into());
    let home = tempfile::tempdir().unwrap();
    let paths = Paths::at(home.path());
    // A local build, named with its fingerprint.
    let program = env("POCKET_TEST_PROGRAM");
    let sha = {
        use sha2::{Digest, Sha256};
        format!("{:x}", Sha256::digest(std::fs::read(&program).unwrap()))
    };
    std::fs::create_dir_all(paths.config_file().parent().unwrap()).unwrap();
    std::fs::write(
        paths.config_file(),
        format!(
            "[voice.natural_program]\npath = {:?}\nsha256 = {sha:?}\n",
            program.to_string_lossy()
        ),
    )
    .unwrap();
    let engine = Engine::open(paths, Default::default()).await.unwrap();
    let root = home.path().join("voice");
    assert!(
        root.join("pocket-local/pocket-tts").is_file(),
        "the named program was checked and copied"
    );
    let piper = catalog::piper().unwrap();
    std::fs::create_dir_all(root.join(piper.dir)).unwrap();
    let copied = std::process::Command::new("cp")
        .arg("-a")
        .arg(env("SPEAK_TEST_ENGINES").join("piper"))
        .arg(root.join(piper.dir))
        .status()
        .unwrap();
    assert!(copied.success());
    std::fs::write(
        root.join(piper.dir).join(".pin"),
        format!("{} {}", piper.archive.size, piper.archive.sha256),
    )
    .unwrap();
    std::fs::create_dir_all(root.join("voices")).unwrap();
    for file in ["en_US-joe-medium.onnx", "en_US-joe-medium.onnx.json"] {
        std::os::unix::fs::symlink(
            env("SPEAK_TEST_ENGINES").join(file),
            root.join("voices").join(file),
        )
        .unwrap();
    }
    let files = env("POCKET_TEST_FILES");
    std::fs::create_dir_all(root.join("pocket/voices")).unwrap();
    for (from, to) in [
        (files.join("model.safetensors"), "pocket/model.safetensors"),
        (files.join("tokenizer.json"), "pocket/tokenizer.json"),
        (
            files.join("voices/alba.safetensors"),
            "pocket/voices/alba.safetensors",
        ),
    ] {
        std::os::unix::fs::symlink(from, root.join(to)).unwrap();
    }

    let port = std::env::var("SPEAK_TEST_PORT")
        .unwrap()
        .parse::<u16>()
        .unwrap();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", port))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app = tessera_server::router(engine.clone(), None).unwrap();
    let server =
        tokio::spawn(async move { tessera_server::serve_on(listener, app).await.unwrap() });
    let (code, _) = engine.store().create_pairing_code(60_000).unwrap();
    let (_, grant) = tessera_client::pair(
        std::slice::from_ref(&url),
        &BTreeMap::new(),
        &code,
        "Speech timing",
    )
    .await
    .unwrap();
    let client = Client::connect(ServerConfig {
        endpoints: vec![url],
        headers: BTreeMap::new(),
        token: grant.token,
        server_key: grant.server_key,
    });
    client.wait_connected(Duration::from_secs(5)).await.unwrap();
    let mut events = client.subscribe();
    let mut settings: VoiceConfig = client.call_as(Request::GetVoice).await.unwrap();
    settings.engine = "server".into();
    settings.prepare_in_background = Some(false);
    settings.keep_audio = false;
    settings.language = "en".into();
    settings.server_voice = String::new();
    let save = |settings: VoiceConfig| {
        let client = &client;
        async move {
            let _: VoiceConfig = client
                .call_as(Request::SaveVoice {
                    config: settings,
                    api_key: None,
                })
                .await
                .unwrap();
        }
    };
    save(settings.clone()).await;

    // Asking for the settings starts the speed check.
    let _: VoiceConfig = client.call_as(Request::GetVoice).await.unwrap();
    let verdict = root.join("pocket/fitness.json");
    tokio::time::timeout(Duration::from_secs(180), async {
        while !verdict.is_file() {
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("the speed check did not finish");
    let measured: serde_json::Value =
        serde_json::from_slice(&std::fs::read(&verdict).unwrap()).unwrap();
    println!("[{label}] speed check (idle priority): {measured}");
    let able = measured["pace"].as_f64().unwrap() <= 0.75
        && measured["start"].as_f64().is_none_or(|s| s <= 0.40);
    println!(
        "[{label}] by this check the natural voice {} here",
        if able {
            "speaks"
        } else {
            "does not speak (Piper does)"
        }
    );
    if !able && std::env::var_os("POCKET_TEST_FORCE").is_some() {
        let mut forced = measured.clone();
        forced["pace"] = 0.7.into();
        forced.as_object_mut().unwrap().remove("start");
        std::fs::write(&verdict, serde_json::to_vec(&forced).unwrap()).unwrap();
        println!("[{label}] forced: the natural voice speaks anyway, to time what it would do");
    }
    let mut speaks = false;
    for _ in 0..100 {
        let status: VoiceConfig = client.call_as(Request::GetVoice).await.unwrap();
        if status.server.is_some_and(|s| s.voice == "pocket-alba") {
            speaks = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    println!("[{label}] the natural voice is the server's voice: {speaks}");

    const SHORT: &str = "Sure, I can do that.";
    const WORDS20: &str = "The weather tomorrow looks clear and mild, so the walk after lunch should be pleasant if you bring a light jacket.";
    for (name, voice) in [("natural", ""), ("piper", "en_US-joe-medium")] {
        settings.server_voice = voice.into();
        save(settings.clone()).await;
        for (kind, text) in [("short", SHORT), ("20 words", WORDS20)] {
            let (mut firsts, mut ends, mut wholes) = (Vec::new(), Vec::new(), Vec::new());
            let (mut seconds, mut shortfall, mut by_natural) = (0.0, 0.0f64, 0);
            // One warm-up, then five timed requests of each kind.
            for run in 0..6 {
                let s = streamed(&client, &mut events, text, run).await;
                println!(
                    "[{label}] {name} {kind} streamed run {run}: first piece {:.2} s, end {:.2} s, {:.2} s of speech in {} pieces, {} voice, listener short of audio for {:.2} s",
                    s.first(),
                    s.end,
                    s.seconds,
                    s.pieces.len(),
                    if s.natural() { "natural" } else { "standard" },
                    s.shortfall()
                );
                if run > 0 {
                    firsts.push(s.first());
                    ends.push(s.end);
                    shortfall = shortfall.max(s.shortfall());
                    by_natural += s.natural() as usize;
                    seconds = s.seconds;
                }
            }
            // The same sentence as an app that doesn't stream asks for it.
            for run in 0..6 {
                let sent = Instant::now();
                let speech: SpeechAudio = client
                    .call_as(Request::Speak {
                        text: text.into(),
                        engine: Some("server".into()),
                        operation: None,
                        stream: false,
                        reply: None,
                    })
                    .await
                    .unwrap();
                let took = sent.elapsed().as_secs_f64();
                let bytes = STANDARD.decode(speech.audio).unwrap();
                let (info, _) = wav::pcm16(&bytes).unwrap();
                if run > 0 {
                    wholes.push(took);
                }
                if run == 5 {
                    println!(
                        "[{label}] {name} {kind} whole request: {} Hz ({} voice)",
                        info.rate,
                        if info.rate == 24_000 {
                            "natural"
                        } else {
                            "standard"
                        }
                    );
                }
            }
            println!(
                "[{label}] {name} {kind}: streamed first piece {:.2} s, end {:.2} s (median of 5, {seconds:.2} s of speech, natural voice in {by_natural} of 5, worst shortfall {shortfall:.2} s); whole request {:.2} s",
                median(firsts),
                median(ends),
                median(wholes)
            );
        }
    }
    client.close();
    server.abort();
}
