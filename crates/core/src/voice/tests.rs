use super::*;
use sha2::{Digest, Sha256};
use tokio::io::AsyncWriteExt;

#[tokio::test]
async fn playlist_shaped_input_is_rejected_before_any_decoder_io() {
    let dir = tempfile::tempdir().unwrap();
    let tmp = Scratch::new(dir.path()).unwrap();
    // An inert reference, not a real location. Rejection must happen before
    // creating the decoder input or starting a process, regardless of label.
    let playlist = b"#EXTM3U\nfixture-not-an-audio-file\n";
    for mime in [
        "application/vnd.apple.mpegurl",
        "audio/webm;codecs=opus",
        "audio/ogg",
        "audio/mp4",
        "audio/wav",
    ] {
        assert!(matches!(
            convert(&tmp, playlist, mime).await,
            Err(Failure::Bad(_))
        ));
        assert_eq!(std::fs::read_dir(&tmp.dir).unwrap().count(), 0);
    }
}

#[test]
fn supported_legacy_formats_use_matching_demuxers() {
    for (mime, prefix, format) in [
        (
            "audio/webm;codecs=opus",
            &b"\x1a\x45\xdf\xa3"[..],
            "matroska",
        ),
        ("audio/ogg", &b"OggS"[..], "ogg"),
        ("audio/mp4", &b"\0\0\0\x18ftyp"[..], "mov"),
    ] {
        assert_eq!(compressed_format(prefix, mime).unwrap(), format);
        assert!(compressed_format(prefix, "application/octet-stream").is_err());
    }
}

/// A tiny HTTP server answering every request with `body` (once per
/// connection), for download checks without the network.
async fn serve(body: Vec<u8>) -> String {
    use tokio::io::AsyncReadExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = listener.accept().await {
            let body = body.clone();
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let _ = s.read(&mut buf).await;
                let head = format!(
                    "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                    body.len()
                );
                let _ = s.write_all(head.as_bytes()).await;
                let _ = s.write_all(&body).await;
            });
        }
    });
    format!("http://{addr}/file.bin")
}

/// A tiny HTTP server like GitHub's and Hugging Face's: `/file.bin` is the
/// file, `/hop/N` redirects to `/hop/N-1` and `/hop/0` to the file,
/// `/loop` redirects to itself and `/bare` is a 302 without a Location.
/// Returns its address and how many requests it answered.
async fn serve_redirects(body: Vec<u8>) -> (String, Arc<std::sync::atomic::AtomicUsize>) {
    use tokio::io::AsyncReadExt;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let hits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let counted = hits.clone();
    tokio::spawn(async move {
        while let Ok((mut s, _)) = listener.accept().await {
            let body = body.clone();
            counted.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            tokio::spawn(async move {
                let mut buf = [0u8; 2048];
                let n = s.read(&mut buf).await.unwrap_or(0);
                let request = String::from_utf8_lossy(&buf[..n]);
                let path = request.split_whitespace().nth(1).unwrap_or("/").to_string();
                let moved = |to: &str| {
                    format!(
                        "HTTP/1.1 302 Found\r\nlocation: {to}\r\ncontent-length: 10\r\nconnection: close\r\n\r\nredirected"
                    )
                };
                let head = match path.as_str() {
                    "/file.bin" => format!(
                        "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        body.len()
                    ),
                    "/hop/0" => moved("/file.bin"),
                    "/loop" => moved("/loop"),
                    "/private" => moved("https://192.168.1.1/file.bin"),
                    "/local" => moved(&format!("http://{addr}/file.bin")),
                    "/bare" => {
                        "HTTP/1.1 302 Found\r\ncontent-length: 4\r\nconnection: close\r\n\r\nmove"
                            .to_string()
                    }
                    p => match p.strip_prefix("/hop/").and_then(|n| n.parse::<u32>().ok()) {
                        Some(n) => moved(&format!("/hop/{}", n - 1)),
                        None => "HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n"
                            .to_string(),
                    },
                };
                let _ = s.write_all(head.as_bytes()).await;
                if path == "/file.bin" {
                    let _ = s.write_all(&body).await;
                }
            });
        }
    });
    (format!("http://{addr}"), hits)
}

fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn leak(s: String) -> &'static str {
    Box::leak(s.into_boxed_str())
}

#[tokio::test]
async fn downloads_are_used_only_when_size_and_fingerprint_match() {
    let dir = tempfile::tempdir().unwrap();
    let body = b"pretend this is a speech model".to_vec();
    let url = leak(serve(body.clone()).await);
    let http = reqwest::Client::new();
    let dest = dir.path().join("model.bin");
    let seen = std::sync::atomic::AtomicU64::new(0);

    let good = catalog::Download {
        url,
        sha256: leak(sha(&body)),
        size: body.len() as u64,
    };
    fetch(&http, &good, &dest, |n| {
        seen.store(n, std::sync::atomic::Ordering::Relaxed)
    })
    .await
    .unwrap();
    assert_eq!(std::fs::read(&dest).unwrap(), body);
    assert_eq!(
        seen.load(std::sync::atomic::Ordering::Relaxed),
        body.len() as u64
    );

    // Another file under the same name: refused, nothing left behind.
    std::fs::remove_file(&dest).unwrap();
    let other = catalog::Download {
        url,
        sha256: leak(sha(b"something else")),
        size: body.len() as u64,
    };
    let e = fetch(&http, &other, &dest, |_| {}).await.unwrap_err();
    assert!(e.contains("fingerprint"), "{e}");
    assert!(!dest.exists() && !suffixed(&dest, ".part").exists());

    // Larger than it should be: cut off.
    let small = catalog::Download {
        url,
        sha256: leak(sha(&body)),
        size: 4,
    };
    let e = fetch(&http, &small, &dest, |_| {}).await.unwrap_err();
    assert!(e.contains("larger"), "{e}");
    assert!(!dest.exists() && !suffixed(&dest, ".part").exists());
}

/// A download comes in packets of a few kilobytes. The disk is looked at,
/// written to and waited for by the megabyte.
#[tokio::test]
async fn a_download_is_put_away_in_large_pieces() {
    use std::sync::atomic::{AtomicU64, Ordering::Relaxed};
    use tokio::io::AsyncReadExt;
    let body: Vec<u8> = (0..5_000_000u32).map(|n| (n % 251) as u8).collect();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let pin = catalog::Download {
        url: leak(format!("http://{}/model", listener.local_addr().unwrap())),
        sha256: leak(sha(&body)),
        size: body.len() as u64,
    };
    let sent = body.clone();
    tokio::spawn(async move {
        let (mut line, _) = listener.accept().await.unwrap();
        let _ = line.read(&mut [0; 4096]).await;
        let head = format!("HTTP/1.1 200 OK\r\ncontent-length: {}\r\n\r\n", sent.len());
        line.write_all(head.as_bytes()).await.unwrap();
        for packet in sent.chunks(8 * 1024) {
            line.write_all(packet).await.unwrap();
            tokio::task::yield_now().await;
        }
    });
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("model.bin");
    let (looks, told) = (AtomicU64::new(0), AtomicU64::new(0));
    fetch_checked(
        &reqwest::Client::new(),
        &pin,
        &dest,
        |n| told.store(n, Relaxed),
        |_| {
            looks.fetch_add(1, Relaxed);
            Ok(())
        },
    )
    .await
    .unwrap();
    assert!(std::fs::read(&dest).unwrap() == body);
    assert_eq!(told.load(Relaxed), pin.size);
    assert!(looks.load(Relaxed) <= 13, "{} looks", looks.load(Relaxed));
}

#[tokio::test]
async fn pinned_downloads_follow_the_hosts_redirects_to_the_file() {
    let body = b"pretend this is the speech engine".to_vec();
    let (source, hits) = serve_redirects(body.clone()).await;
    let base = source.replace("127.0.0.1", "files.example.org");
    let dir = tempfile::tempdir().unwrap();
    let pin = |path: &str| catalog::Download {
        url: leak(format!("{base}{path}")),
        sha256: leak(sha(&body)),
        size: body.len() as u64,
    };
    // Resolve the fixture name ourselves. A literal loopback redirect is refused.
    let addr = source.strip_prefix("http://").unwrap().parse().unwrap();
    let http = download_builder()
        .resolve("files.example.org", addr)
        .build()
        .unwrap();
    // GitHub: one redirect; up to five are followed.
    for (path, requests) in [("/hop/0", 2), ("/hop/4", 6)] {
        let dest = dir.path().join(format!("{}.bin", requests));
        hits.store(0, std::sync::atomic::Ordering::SeqCst);
        fetch(&http, &pin(path), &dest, |_| {}).await.unwrap();
        assert_eq!(std::fs::read(&dest).unwrap(), body, "{path}");
        assert_eq!(
            hits.load(std::sync::atomic::Ordering::SeqCst),
            requests,
            "{path}"
        );
    }
    // Never send another request for a redirect to a private address.
    for path in ["/private", "/local"] {
        hits.store(0, std::sync::atomic::Ordering::SeqCst);
        let err = http.get(format!("{base}{path}")).send().await.unwrap_err();
        assert!(err.is_redirect(), "{err:?}");
        assert_eq!(hits.load(std::sync::atomic::Ordering::SeqCst), 1);
    }
    // More than five, or a loop: given up, nothing left behind.
    for path in ["/hop/5", "/loop"] {
        let dest = dir.path().join("gone.bin");
        let e = fetch(&http, &pin(path), &dest, |_| {}).await.unwrap_err();
        assert!(
            e.contains("couldn't download") && e.contains("redirect"),
            "{e}"
        );
        assert!(!dest.exists() && !suffixed(&dest, ".part").exists());
    }
}

#[tokio::test]
async fn a_redirect_that_is_not_followed_is_an_http_error_not_a_fingerprint() {
    let body = b"pretend this is the speech engine".to_vec();
    let (base, _) = serve_redirects(body.clone()).await;
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("engine.bin");
    let pin = |path: &str| catalog::Download {
        url: leak(format!("{base}{path}")),
        sha256: leak(sha(&body)),
        size: body.len() as u64,
    };
    // A client that never follows redirects (the providers' kind), as the
    // server used before: the error now says what happened.
    let none = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .unwrap();
    let e = fetch(&none, &pin("/hop/0"), &dest, |_| {})
        .await
        .unwrap_err();
    assert_eq!(e, "couldn't download 0 (HTTP 302)");
    assert!(!dest.exists() && !suffixed(&dest, ".part").exists());
    // A redirect with nowhere to go, even for the download client.
    let e = fetch(&download_client(), &pin("/bare"), &dest, |_| {})
        .await
        .unwrap_err();
    assert_eq!(e, "couldn't download bare (HTTP 302)");
    assert!(!dest.exists() && !suffixed(&dest, ".part").exists());
}

#[test]
fn downloads_never_leave_https() {
    let u = |s: &str| reqwest::Url::parse(s).unwrap();
    let github = u("https://github.com/x/releases/download/v/f.tar.gz");
    let storage = u("https://objects.githubusercontent.com/f");
    assert!(redirect_allowed(&storage, std::slice::from_ref(&github)));
    assert!(redirect_allowed(
        &storage,
        &[github.clone(), storage.clone()]
    ));
    assert!(!redirect_allowed(
        &u("http://objects.githubusercontent.com/f"),
        std::slice::from_ref(&github)
    ));
    assert!(!redirect_allowed(&u("http://x/f"), &[github, storage]));
    // Plain http only for a download that never was on https (tests here).
    assert!(redirect_allowed(
        &u("http://127.0.0.1:1/f"),
        &[u("http://127.0.0.1:1/a")]
    ));
    assert!(redirect_allowed(
        &u("https://h/f"),
        &[u("http://127.0.0.1:1/a")]
    ));
}

#[test]
fn silence_and_stock_transcripts_are_not_treated_as_speech() {
    let mut noise = vec![0; 16_000];
    noise[400] = -15;
    assert!(wav::silent(&wav::encode_pcm16(16_000, &noise)));
    noise[400] = 300;
    assert!(!wav::silent(&wav::encode_pcm16(16_000, &noise)));
    assert!(!wav::silent(b"not audio"));
    for rejected in ["Thanks for watching.", "Yes. Yes. Yes. Yes. Yes. Yes.", "…"] {
        assert!(filter_transcript(rejected.into(), Some(1.0)).is_empty());
    }
    for valid in ["Thank you.", "No, no, no.", "Fine."] {
        assert_eq!(filter_transcript(valid.into(), Some(1.0)), valid);
    }
}

#[test]
fn whisper_stuck_on_a_phrase_is_noticed() {
    for stuck in [
        "Yes. Yes. Yes. Yes. Yes. Yes.",
        "Counting the red boats, 1, 2, 3. Counting the red boats, 1, 2, 3. Counting the red boats, 1, 2, 3. Counting the red",
        "Remind me to call. Call Ada. Call Ada. Call Ada.",
        // Spoken that way: a second pass, nothing worse.
        "No, no, no.",
    ] {
        assert!(looped(stuck, 3), "{stuck}");
    }
    for fine in [
        "",
        "Yes.",
        "Yes. Yes.",
        "Counting the red boats, 1, 2, 3.",
        "remind me to bring rope and paint to the old pier and tell Ada that the last boat leaves around 730 tonight.",
        "Read me the last message, then read me the one before.",
    ] {
        assert!(!looped(fine, 3), "{fine}");
    }
}

#[cfg(all(
    unix,
    any(target_arch = "x86_64", target_arch = "aarch64"),
    target_os = "linux"
))]
#[tokio::test]
async fn a_short_clip_stuck_on_a_phrase_is_heard_again_with_the_whole_window() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let v = fake_engines(dir.path());
    let w = catalog::whisper().unwrap();
    let bin = v.dir.join(w.dir).join("bin").join(w.bin);
    let calls = v.dir.join(w.dir).join("bin").join("calls");
    // Like the tiny model on a short clip: stuck with a part of the window.
    let fake = |said: &str| {
        std::fs::write(
            &bin,
            format!(
                "#!/bin/sh\necho \"$*\" >> \"$(dirname \"$0\")/calls\"\ncase \" $* \" in *' -ac '*[0-9]*) echo ' {said} {said} {said} {said} {said}' ;; *) echo ' {said}' ;; esac\n"
            ),
        )
        .unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let _ = std::fs::remove_file(&calls);
    };
    let ran = || {
        std::fs::read_to_string(&calls)
            .unwrap()
            .lines()
            .map(str::to_string)
            .collect::<Vec<_>>()
    };
    let short = wav::encode_pcm16(16_000, &vec![300; 32_000]);
    fake("Yes.");
    let text = v
        .transcribe(&short, "audio/wav", "tiny", "en", false)
        .await
        .unwrap();
    assert_eq!(text, "Yes.");
    let runs = ran();
    assert_eq!(runs.len(), 2, "{runs:?}");
    assert!(
        runs[0].contains(" -ac 640") && !runs[1].contains(" -ac "),
        "{runs:?}"
    );
    assert_eq!(std::fs::read_dir(v.dir.join("tmp")).unwrap().count(), 0);
    // Live words while speaking get the same care.
    fake("Call Ada.");
    let text = v
        .transcribe(&short, "audio/wav", "tiny", "en", true)
        .await
        .unwrap();
    assert_eq!((text.as_str(), ran().len()), ("Call Ada.", 2));
    // Heard right the first time: asked once.
    std::fs::write(
        &bin,
        "#!/bin/sh\necho x >> \"$(dirname \"$0\")/calls\"\necho ' Call Ada.'\n",
    )
    .unwrap();
    let _ = std::fs::remove_file(&calls);
    let text = v
        .transcribe(&short, "audio/wav", "tiny", "en", false)
        .await
        .unwrap();
    assert_eq!((text.as_str(), ran().len()), ("Call Ada.", 1));
    // A long clip already had the whole window: nothing more to try.
    fake("Yes.");
    let long = wav::encode_pcm16(16_000, &vec![300; 16_000 * 40]);
    let text = v
        .transcribe(&long, "audio/wav", "tiny", "en", false)
        .await
        .unwrap();
    assert_eq!(ran().len(), 1);
    assert!(text.starts_with("Yes. Yes. Yes."), "{text}");
}

#[test]
fn no_speech_markers_are_dropped() {
    let out = " [BLANK_AUDIO]\n Hello there.\n (wind blowing)\n How are you?\n *music*\n";
    assert_eq!(clean_transcript(out), "Hello there. How are you?");
    assert_eq!(clean_transcript(" [Music]\n"), "");
    // A real sentence in brackets is kept when long.
    let long = " (and this part of the sentence was said in brackets on purpose)\n";
    assert_eq!(clean_transcript(long), long.trim());
}

#[test]
fn the_model_follows_the_choice_and_the_processor() {
    assert_eq!(Voice::model_for("tiny"), "tiny");
    assert_eq!(Voice::model_for("base"), "base");
    assert_eq!(
        Voice::model_for("auto"),
        if fast_cpu() { "base" } else { "tiny" }
    );
    assert_eq!(
        Voice::voice_for("de_DE-thorsten-medium", "en"),
        "de_DE-thorsten-medium"
    );
    assert_eq!(Voice::voice_for("", "nl"), "nl_NL-mls-medium");
    // English by language: the natural voice where this computer has a build.
    let english = if pocket::program().is_some() {
        pocket::DEFAULT_VOICE
    } else {
        "en_US-joe-medium"
    };
    assert_eq!(Voice::voice_for("bogus", ""), english);
    assert_eq!(Voice::voice_for("en_US-joe-medium", ""), "en_US-joe-medium");
}

#[test]
fn recordings_are_kept_privately_and_deleted_on_request() {
    let dir = tempfile::tempdir().unwrap();
    let v = Voice::new(dir.path());
    assert_eq!(v.kept(), (0, 0));
    let audio = wav::encode_pcm16(16_000, &[0; 160]);
    let p = v.keep(&audio, "audio/wav").unwrap();
    assert!(p.starts_with(dir.path().join("voice/recordings")));
    assert_eq!(p.extension().unwrap(), "wav");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(&p).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    v.keep(b"webm", "audio/webm;codecs=opus").unwrap();
    assert_eq!(v.kept(), (2, audio.len() as u64 + 4));
    v.delete_kept().unwrap();
    assert_eq!(v.kept(), (0, 0));
    v.delete_kept().unwrap();
}

/// Fake engines in the places downloads go: whisper prints its arguments
/// (and what of the server's environment it sees); piper copies a sample.
#[cfg(unix)]
fn fake_engines(data: &Path) -> Arc<Voice> {
    use std::os::unix::fs::PermissionsExt;
    let v = Arc::new(Voice::new(data));
    let w = catalog::whisper().expect("a whisper build for this computer");
    let p = catalog::piper().expect("a piper build for this computer");
    let wdir = v.dir.join(w.dir).join("bin");
    let pdir = v.dir.join(p.dir).join("piper");
    std::fs::create_dir_all(&wdir).unwrap();
    std::fs::create_dir_all(&pdir).unwrap();
    let script = |path: PathBuf, body: &str| {
        std::fs::write(&path, body).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    };
    script(
        wdir.join(w.bin),
        "#!/bin/sh\necho ' [BLANK_AUDIO]'\necho \" heard: $* home=${HOME:-none}\"\n[ -f \"$4\" ] && echo ' file there'\nsleep \"${SLOW:-0}\"\n",
    );
    script(
        pdir.join(p.bin),
        "#!/bin/sh\nread line\nout=''\nwhile [ $# -gt 0 ]; do [ \"$1\" = --output_file ] && out=\"$2\"; shift; done\ncp \"$(dirname \"$0\")/sample.wav\" \"$out\"\necho \"$line\" > \"$(dirname \"$0\")/said.txt\"\n",
    );
    std::fs::write(
        pdir.join("sample.wav"),
        wav::encode_pcm16(22_050, &[100; 22_050]),
    )
    .unwrap();
    std::fs::create_dir_all(v.dir.join("models")).unwrap();
    std::fs::write(v.dir.join("models/ggml-tiny-q5_1.bin"), b"model").unwrap();
    // An English server uses the English-only file.
    std::fs::write(v.dir.join("models/ggml-tiny.en-q5_1.bin"), b"model").unwrap();
    std::fs::create_dir_all(v.dir.join("voices")).unwrap();
    std::fs::write(v.dir.join("voices/en_US-joe-medium.onnx"), b"voice").unwrap();
    std::fs::write(v.dir.join("voices/en_US-joe-medium.onnx.json"), b"{}").unwrap();
    v
}

#[cfg(all(
    unix,
    any(target_arch = "x86_64", target_arch = "aarch64"),
    target_os = "linux"
))]
#[tokio::test]
async fn the_server_engines_run_without_the_servers_environment_and_leave_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let v = Voice::new(dir.path());
    let s = v.status("tiny", "en_US-joe-medium");
    assert_eq!(s.state, "missing");
    assert!(!s.listen && !s.speak);
    let whisper = catalog::whisper().unwrap().archive.size;
    let piper = catalog::piper().unwrap().archive.size;
    // The size for the server's language: English gets the English-only file.
    let id = Voice::model_id("tiny", &server_language(""));
    let model = catalog::model(id).unwrap().1.size;
    let voice = catalog::voice("en_US-joe-medium").unwrap();
    assert_eq!(
        s.download_bytes,
        whisper + piper + model + voice.onnx.size + voice.json.size
    );
    let e = v
        .transcribe(b"x", "audio/wav", "tiny", "", false)
        .await
        .unwrap_err();
    assert!(matches!(e, Failure::NotReady(_)), "{e:?}");

    let v = fake_engines(dir.path());
    let s = v.status("tiny", "en_US-joe-medium");
    assert_eq!(
        (s.state.as_str(), s.listen, s.speak, s.download_bytes),
        ("ready", true, true, 0)
    );
    assert_eq!(s.model, "tiny");
    assert!(
        s.voices
            .iter()
            .any(|c| c.id == "en_US-joe-medium" && c.installed)
    );
    assert!(
        s.voices
            .iter()
            .any(|c| c.id == "nl_NL-mls-medium" && !c.installed)
    );
    // Another voice still needs its download.
    assert_eq!(v.status("tiny", "nl_NL-mls-medium").state, "missing");

    // 2 s of 16 kHz speech: a part of the model's window (2 × 50 + 128 → 640 at least).
    let audio = wav::encode_pcm16(16_000, &vec![300; 32_000]);
    let text = v
        .transcribe(&audio, "audio/wav", "auto", "nl-NL", false)
        .await
        .unwrap();
    assert!(!text.contains("BLANK_AUDIO"), "{text}");
    assert!(
        text.contains("-l nl ") && text.contains(" -ac 640") && text.contains("-nf"),
        "{text}"
    );
    assert!(
        text.contains("home=none"),
        "the engine saw the server's environment: {text}"
    );
    assert!(text.contains("file there"), "{text}");
    let seen = text
        .split_whitespace()
        .skip_while(|w| *w != "-f")
        .nth(1)
        .unwrap();
    assert!(
        !Path::new(seen).exists(),
        "the recording was left behind: {seen}"
    );
    assert_eq!(std::fs::read_dir(v.dir.join("tmp")).unwrap().count(), 0);
    // A long one uses the whole window; no language hint detects it.
    let long = wav::encode_pcm16(16_000, &vec![300; 16_000 * 40]);
    let text = v
        .transcribe(&long, "audio/wav", "tiny", "", false)
        .await
        .unwrap();
    assert!(
        text.contains("-ac 1500") && text.contains("-l auto"),
        "{text}"
    );
    // Too short to hold a word.
    let blip = wav::encode_pcm16(16_000, &[0; 800]);
    assert_eq!(
        v.transcribe(&blip, "audio/wav", "tiny", "", false)
            .await
            .unwrap(),
        ""
    );

    let speech = v
        .speak("Hello\nthere.\u{7}  How are you?", "en_US-joe-medium")
        .await
        .unwrap();
    assert!(wav::info(&speech).is_some());
    let said = std::fs::read_to_string(
        v.dir
            .join(catalog::piper().unwrap().dir)
            .join("piper/said.txt"),
    )
    .unwrap();
    assert_eq!(
        said.trim(),
        "Hello there. How are you?",
        "one line for piper"
    );
    assert_eq!(std::fs::read_dir(v.dir.join("tmp")).unwrap().count(), 0);
    assert!(matches!(
        v.speak(" \n ", "en_US-joe-medium").await,
        Err(Failure::Bad(_))
    ));
    assert!(matches!(
        v.speak("Hoi", "nl_NL-mls-medium").await,
        Err(Failure::NotReady(_))
    ));

    // Empty valid WAVs are not speech, even if the engine is busy.
    let busy = v.listen.acquire().await.unwrap();
    assert_eq!(
        v.transcribe(
            &wav::encode_pcm16(16_000, &[]),
            "audio/wav",
            "tiny",
            "en",
            true
        )
        .await
        .unwrap(),
        ""
    );
    drop(busy);

    // The check after a download speaks and listens once.
    v.check("tiny", "en_US-joe-medium").await.unwrap();
}

#[cfg(all(
    unix,
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
#[tokio::test]
async fn words_so_far_are_turned_away_while_the_engine_is_busy() {
    let dir = tempfile::tempdir().unwrap();
    let v = fake_engines(dir.path());
    let audio = wav::encode_pcm16(16_000, &vec![300; 16_000]);
    let held = v.listen.acquire().await.unwrap();
    assert_eq!(
        v.transcribe(&audio, "audio/wav", "tiny", "", true).await,
        Err(Failure::Busy)
    );
    // A final result waits its turn instead.
    let v2 = v.clone();
    let audio2 = audio.clone();
    let waiting =
        tokio::spawn(async move { v2.transcribe(&audio2, "audio/wav", "tiny", "", false).await });
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(!waiting.is_finished());
    drop(held);
    assert!(waiting.await.unwrap().unwrap().contains("heard:"));
}

#[cfg(all(
    unix,
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
#[tokio::test]
async fn an_engine_that_fails_says_why() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let v = fake_engines(dir.path());
    let w = catalog::whisper().unwrap();
    let bin = v.dir.join(w.dir).join("bin").join(w.bin);
    std::fs::write(
        &bin,
        "#!/bin/sh\necho 'voice fixture diagnostic' >&2\nexit 132\n",
    )
    .unwrap();
    std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
    let audio = wav::encode_pcm16(16_000, &vec![300; 16_000]);
    match v.transcribe(&audio, "audio/wav", "tiny", "", false).await {
        Err(Failure::Failed(m)) => assert!(
            m == "Dictation stopped. Try again.",
            "neither the program nor its diagnostics reach a person: {m}"
        ),
        other => panic!("{other:?}"),
    }
    assert_eq!(std::fs::read_dir(v.dir.join("tmp")).unwrap().count(), 0);
    // With no Piper installed, the synthetic signal must still reach Whisper.
    std::fs::remove_dir_all(v.dir.join(catalog::piper().unwrap().dir)).unwrap();
    let e = v.check("tiny", "en_US-joe-medium").await.unwrap_err();
    assert!(
        e.contains("speech recognition doesn't run on this computer"),
        "{e}"
    );
}

#[test]
fn programs_are_found_inside_their_release_folders() {
    let dir = tempfile::tempdir().unwrap();
    let deep = dir.path().join("Release/bin");
    std::fs::create_dir_all(&deep).unwrap();
    std::fs::write(deep.join("whisper-cli"), b"").unwrap();
    assert_eq!(
        find_bin(dir.path(), "whisper-cli", 3),
        Some(deep.join("whisper-cli"))
    );
    assert_eq!(find_bin(dir.path(), "whisper-cli", 1), None);
    assert_eq!(find_bin(dir.path(), "piper", 3), None);
    assert_eq!(
        suffixed(Path::new("/a/piper-2023.11.14-2"), ".unpacking"),
        Path::new("/a/piper-2023.11.14-2.unpacking")
    );
}

#[tokio::test]
async fn low_disk_install_refuses_before_network_or_partial_files() {
    let home = tempfile::tempdir().unwrap();
    let voice = Voice::new(home.path());
    let http = reqwest::Client::builder().build().unwrap();
    let checks = std::sync::atomic::AtomicUsize::new(0);
    let free = |_: &Path| {
        checks.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        Ok(space::RESERVE)
    };
    let part = Part::File("models/test".into(), catalog::model("tiny").unwrap().1);
    let err = voice
        .install_parts(&http, &[&part], &free, |_| {})
        .await
        .unwrap_err();
    assert!(
        matches!(err, Blocked::Disk(ref e) if e.contains("20 GB")),
        "{err:?}"
    );
    assert_eq!(checks.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert!(!voice.dir().exists());
}

#[test]
fn download_admission_preserves_reserve_including_unpacking() {
    assert!(space::admit(space::RESERVE + 99, 100).is_err());
    assert!(space::admit(space::RESERVE + 100, 100).is_ok());
    assert!(space::admit(10 * 1024 * 1024 * 1024, 1).is_err());
    assert!(space::admit(u64::MAX, u64::MAX).is_err());
    assert!(space::available(tempfile::tempdir().unwrap().path()).is_ok());
}

#[tokio::test]
async fn reserve_lost_mid_download_removes_partial_file() {
    let url = leak(serve(vec![1, 2, 3]).await);
    let d = catalog::Download {
        url,
        sha256: "irrelevant",
        size: 3,
    };
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("model");
    let err = fetch_checked(
        &reqwest::Client::new(),
        &d,
        &dest,
        |_| {},
        |got| {
            space::admit(
                if got == 0 {
                    space::RESERVE + 3
                } else {
                    space::RESERVE - 1
                },
                3 - got,
            )
        },
    )
    .await
    .unwrap_err();
    assert!(err.contains("20 GB"));
    assert!(!dest.exists());
    assert!(!suffixed(&dest, ".part").exists());
}

#[cfg(unix)]
#[tokio::test]
async fn blocked_stdin_obeys_one_deadline_and_kills_descendants() {
    let dir = tempfile::tempdir().unwrap();
    let pidfile = dir.path().join("descendant");
    let args = vec![
        "-c".into(),
        format!("/bin/sleep 30 & echo $! > {}; wait", pidfile.display()),
    ];
    let start = Instant::now();
    let result = process::run(
        Path::new("/bin/sh"),
        &args,
        Some("x".repeat(1024 * 1024)),
        dir.path(),
        Limits::engine(Duration::from_millis(300)),
    )
    .await;
    assert_eq!(
        result.unwrap_err().to_string(),
        "It took too long. Try again."
    );
    assert!(start.elapsed() < Duration::from_secs(3));
    let pid: u32 = std::fs::read_to_string(pidfile)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    for _ in 0..500 {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
        if stat.is_empty() || stat.split(") ").nth(1).is_some_and(|s| s.starts_with('Z')) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("owned descendant {pid} still running");
}

#[cfg(unix)]
#[tokio::test]
async fn pipes_drain_while_stdin_is_written_and_floods_are_bounded() {
    let dir = tempfile::tempdir().unwrap();
    let good = vec!["-c".into(), "printf hello; /bin/cat >/dev/null".into()];
    let out = process::run(
        Path::new("/bin/sh"),
        &good,
        Some("x".repeat(1024 * 1024)),
        dir.path(),
        Limits::engine(Duration::from_secs(5)),
    )
    .await
    .unwrap();
    assert_eq!(out, b"hello");
    for redirect in ["", " >&2"] {
        let args = vec!["-c".into(), format!("/bin/cat /dev/zero{redirect}")];
        let err = process::run(
            Path::new("/bin/sh"),
            &args,
            None,
            dir.path(),
            Limits::engine(Duration::from_secs(5)),
        )
        .await
        .unwrap_err();
        assert!(err.to_string().contains("larger than allowed"), "{err}");
    }
}

#[cfg(unix)]
#[tokio::test]
async fn fake_engine_memory_and_file_limits_fail_closed() {
    let dir = tempfile::tempdir().unwrap();
    // (macOS has no limit on a program's memory.)
    if let Some(python) = which("python3").filter(|_| !cfg!(target_os = "macos")) {
        let more = 128 * 1024 * 1024 + process::stacks();
        let args = vec!["-c".into(), format!("data = bytearray({more})")];
        let mut limits = Limits::engine(Duration::from_secs(5));
        limits.memory = 64 * 1024 * 1024;
        let err = process::run(&python, &args, None, dir.path(), limits)
            .await
            .unwrap_err();
        assert!(err.to_string().contains("stopped"));
        assert!(!err.to_string().contains("MemoryError"));
    }
    let args = vec!["-c".into(), "/bin/cat /dev/zero > oversized.wav".into()];
    let mut limits = Limits::engine(Duration::from_secs(5));
    limits.files = 64 * 1024;
    assert!(
        process::run(Path::new("/bin/sh"), &args, None, dir.path(), limits)
            .await
            .is_err()
    );
    assert!(
        std::fs::metadata(dir.path().join("oversized.wav"))
            .unwrap()
            .len()
            <= limits.files
    );
    std::fs::remove_file(dir.path().join("oversized.wav")).unwrap();
    let args = vec![
        "-c".into(),
        "for file in a b c; do /bin/dd if=/dev/zero of=$file bs=32768 count=1 2>/dev/null; done"
            .into(),
    ];
    let err = process::run(Path::new("/bin/sh"), &args, None, dir.path(), limits)
        .await
        .unwrap_err();
    assert!(err.to_string().contains("files are larger"), "{err}");
}

#[cfg(unix)]
#[tokio::test]
async fn canceled_run_kills_its_owned_process_group() {
    let dir = tempfile::tempdir().unwrap();
    let pidfile = dir.path().join("pid");
    let tmp = dir.path().to_owned();
    let args = vec![
        "-c".into(),
        format!("echo $$ > {}; /bin/sleep 30", pidfile.display()),
    ];
    let task = tokio::spawn(async move {
        process::run(
            Path::new("/bin/sh"),
            &args,
            None,
            &tmp,
            Limits::engine(Duration::from_secs(30)),
        )
        .await
    });
    for _ in 0..500 {
        if pidfile.exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let pid: u32 = std::fs::read_to_string(pidfile)
        .unwrap()
        .trim()
        .parse()
        .unwrap();
    task.abort();
    let _ = task.await;
    for _ in 0..500 {
        if !std::path::Path::new(&format!("/proc/{pid}")).exists() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("owned child {pid} still exists");
}

#[cfg(unix)]
#[tokio::test]
async fn overlong_input_is_rejected_without_running_whisper() {
    let home = tempfile::tempdir().unwrap();
    let voice = fake_engines(home.path());
    let bin = voice.whisper_bin().unwrap();
    let marker = home.path().join("invoked");
    std::fs::write(
        &bin,
        format!("#!/bin/sh\necho ran > {}\n", marker.display()),
    )
    .unwrap();
    let audio = wav::encode_pcm16(16_000, &vec![0; 16_000 * 121]);
    let err = voice
        .transcribe(&audio, "audio/wav", "tiny", "en", false)
        .await
        .unwrap_err();
    assert!(err.to_string().contains("two minutes"));
    assert!(!marker.exists());
}

#[tokio::test]
async fn output_audio_size_and_duration_are_bounded_before_read() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("out.wav");
    let file = std::fs::File::create(&path).unwrap();
    file.set_len(AUDIO_BYTES + 1).unwrap();
    assert!(
        read_audio(&path)
            .await
            .unwrap_err()
            .to_string()
            .contains("16 MB")
    );
    std::fs::write(&path, wav::encode_pcm16(1, &[0; 121])).unwrap();
    assert!(
        read_audio(&path)
            .await
            .unwrap_err()
            .to_string()
            .contains("two minutes")
    );
}

#[cfg(unix)]
#[tokio::test]
async fn engine_audio_cannot_block_reader_with_a_fifo() {
    use std::os::unix::ffi::OsStrExt;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("out.wav");
    let cpath = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
    // SAFETY: a fresh path in our throwaway directory, NUL-terminated.
    assert_eq!(unsafe { libc::mkfifo(cpath.as_ptr(), 0o600) }, 0);
    let result = tokio::time::timeout(Duration::from_millis(300), read_audio(&path))
        .await
        .unwrap();
    assert!(
        result
            .unwrap_err()
            .to_string()
            .contains("regular audio file")
    );
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn piper_output_obeys_the_audio_caps() {
    let home = tempfile::tempdir().unwrap();
    let voice = fake_engines(home.path());
    let sample = voice
        .piper_bin()
        .unwrap()
        .parent()
        .unwrap()
        .join("sample.wav");
    std::fs::write(&sample, wav::encode_pcm16(1, &[0; 121])).unwrap();
    let err = voice.speak("test", "en_US-joe-medium").await.unwrap_err();
    assert!(err.to_string().contains("two minutes"), "{err}");
    assert_eq!(std::fs::read_dir(voice.dir.join("tmp")).unwrap().count(), 0);
}

#[cfg(unix)]
#[tokio::test]
async fn reserve_lost_during_extraction_cleans_staging() {
    let home = tempfile::tempdir().unwrap();
    let source = home.path().join("source");
    std::fs::create_dir(&source).unwrap();
    std::fs::write(source.join("fake-engine"), [0; 8192]).unwrap();
    let archive = home.path().join("engine.tar");
    assert!(
        std::process::Command::new(which("tar").unwrap())
            .args(["-cf"])
            .arg(&archive)
            .arg("-C")
            .arg(&source)
            .arg("fake-engine")
            .status()
            .unwrap()
            .success()
    );
    let into = home.path().join("installed");
    let err = unpack_archive(&archive, &into, "fixture", false, &|used| {
        space::admit(
            if used == 0 {
                space::RESERVE + process::UNPACK_BYTES
            } else {
                space::RESERVE - 1
            },
            process::UNPACK_BYTES.saturating_sub(used),
        )
    })
    .await
    .unwrap_err();
    assert!(err.contains("20 GB"), "{err}");
    assert!(!into.exists());
    assert!(!suffixed(&into, ".unpacking").exists());
}

/// Windows 10's tar can't undo bzip2, and the one of a small Linux looks for
/// a program that isn't there.
#[cfg(unix)]
#[tokio::test]
async fn a_bzip2_archive_needs_no_program_for_it() {
    use std::io::Write as _;
    let home = tempfile::tempdir().unwrap();
    let engine = home.path().join("engine");
    std::fs::create_dir(&engine).unwrap();
    std::fs::write(engine.join("engine.so"), [7; 40_000]).unwrap();
    let made = std::process::Command::new(which("tar").unwrap())
        .args(["-cf", "-", "-C"])
        .arg(home.path())
        .arg("engine")
        .output()
        .unwrap();
    assert!(made.status.success());
    // In two streams, as programs that use every processor write it.
    let mut packed = Vec::new();
    for half in made.stdout.chunks(made.stdout.len().div_ceil(2)) {
        let mut out = bzip2::write::BzEncoder::new(&mut packed, bzip2::Compression::fast());
        out.write_all(half).unwrap();
        out.finish().unwrap();
    }
    let archive = home.path().join("engine.download");
    let into = home.path().join("installed");
    std::fs::write(&archive, &packed).unwrap();
    unpack_archive(&archive, &into, "fixture", false, &|_| Ok(()))
        .await
        .unwrap();
    let unpacked = std::fs::read(into.join("engine/engine.so")).unwrap();
    assert_eq!(unpacked, [7; 40_000]);
    let left = std::fs::read_dir(&into).unwrap().count();
    assert_eq!(left, 1, "the archive without its bzip2 stayed");

    // One that breaks off changes nothing, nor does one there is no room for.
    let refused = |_| Err("no room".to_string());
    std::fs::write(&archive, &packed[..packed.len() - 30]).unwrap();
    for admit in [&(|_| Ok(())) as &(dyn Fn(u64) -> _ + Sync), &refused] {
        let done = unpack_archive(&archive, &into, "fixture", false, admit).await;
        assert!(done.is_err());
        assert!(into.join("engine/engine.so").is_file());
        assert!(!suffixed(&into, ".unpacking").exists());
    }
}

/// Most speech programs can't read the name of an account called Zoë on Windows.
#[test]
fn a_speech_program_is_told_of_files_from_where_it_runs() {
    let voice = Path::new("/srv/Zoë/voice");
    let here = voice.join("tmp/run-1");
    for (file, way) in [
        ("voices/joe.onnx", "../../voices/joe.onnx"),
        ("tmp/run-1/in.wav", "in.wav"),
        ("tmp/run-12/in.wav", "../run-12/in.wav"),
        ("tmp/run-1", "."),
    ] {
        assert_eq!(
            process::way(&here, &voice.join(file)).unwrap(),
            Path::new(way)
        );
        let told = process::told(&here, &voice.join(file));
        assert_eq!(told.is_ascii(), cfg!(windows), "{told}");
    }
    // No way leads to another drive, or from a name without its folder.
    assert_eq!(process::way(Path::new(""), Path::new("m.bin")), None);
    #[cfg(windows)]
    assert_eq!(process::way(Path::new(r"C:\a"), Path::new(r"D:\b")), None);
}

#[tokio::test]
async fn low_runtime_disk_rejects_scratch_audio_and_engine_before_side_effects() {
    let parent = tempfile::tempdir().unwrap();
    let low = |work| space::admit(space::RESERVE - 1, work);
    assert!(
        Scratch::new_checked(parent.path(), &low)
            .err()
            .unwrap()
            .contains("20 GB")
    );
    assert_eq!(std::fs::read_dir(parent.path()).unwrap().count(), 0);
    let scratch = Scratch::new_checked(parent.path(), &|_| Ok(())).unwrap();
    assert!(
        scratch
            .write_checked("in.wav", &[0; 10], &low)
            .unwrap_err()
            .contains("20 GB")
    );
    assert!(!scratch.dir.join("in.wav").exists());
    let calls = std::sync::atomic::AtomicUsize::new(0);
    let bytes = vec![0; 128 * 1024];
    let error = scratch
        .write_checked("in.wav", &bytes, &|work| {
            let n = calls.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            space::admit(
                if n < 2 {
                    space::RESERVE + bytes.len() as u64
                } else {
                    space::RESERVE - 1
                },
                work,
            )
        })
        .unwrap_err();
    assert!(error.contains("20 GB"));
    assert!(!scratch.dir.join("in.wav").exists());
    // The admission callback precedes spawning, even for a nonexistent executable.
    let error = process::run_checked(
        Path::new("nonexistent-fixture"),
        &[],
        None,
        &scratch.dir,
        Limits::engine(Duration::from_secs(1)),
        &low,
    )
    .await
    .unwrap_err();
    assert!(error.to_string().contains("20 GB"), "{error}");
    let path = scratch.dir.clone();
    drop(scratch);
    assert!(!path.exists());
}

#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
mod warm_piper {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    const JOE: &str = "en_US-joe-medium";
    const DUTCH: &str = "nl_NL-mls-medium";

    struct Fake {
        voice: Arc<Voice>,
        files: PathBuf,
        _home: tempfile::TempDir,
    }

    impl Fake {
        fn new(mode: &str) -> Self {
            let home = tempfile::tempdir().unwrap();
            let voice = fake_engines(home.path());
            for name in [format!("{DUTCH}.onnx"), format!("{DUTCH}.onnx.json")] {
                std::fs::write(voice.dir.join("voices").join(name), b"fixture").unwrap();
            }
            let bin = voice.piper_bin().unwrap();
            let files = bin.parent().unwrap().to_owned();
            let python = which("python3").expect("python3 for the speech fixture");
            std::fs::write(
                &bin,
                format!("#!{}\n", python.display())
                    + r#"
import json, os, pathlib, resource, signal, struct, sys, time, wave
root = pathlib.Path(__file__).parent
mode = (root / 'mode').read_text()
warm = '--json-input' in sys.argv
with (root / 'starts').open('a') as f:
    print(os.getpid(), 'warm' if warm else 'once', file=f)
if mode == 'illegal':
    print('private fixture diagnostic', file=sys.stderr, flush=True)
    os.kill(os.getpid(), signal.SIGILL)
if mode == 'crash' and warm and len((root / 'starts').read_text().splitlines()) == 1:
    sys.exit(1)
if (mode == 'hung' and warm) or mode == 'deadline':
    time.sleep(60)
for row in sys.stdin:
    if warm:
        request = json.loads(row)
        assert set(request) == {'text', 'output_file'}
        text, out = request['text'], request['output_file']
        assert pathlib.Path(out).parent.parent == pathlib.Path('.')
        assert pathlib.Path(out).name == 'out.wav'
        assert pathlib.Path(out).parent.stat().st_mode & 0o777 == 0o700
        assert pathlib.Path('.').stat().st_mode & 0o777 == 0o700
        assert not (set(os.environ) - {'TMPDIR', 'TMP', 'TEMP', 'LC_CTYPE', 'MALLOC_ARENA_MAX'})
        assert os.getpriority(os.PRIO_PROCESS, 0) >= 10
        room = 2**31 + os.sysconf('SC_NPROCESSORS_CONF') * 16 * 2**20
        assert resource.getrlimit(resource.RLIMIT_AS) == (room, room)
        assert resource.getrlimit(resource.RLIMIT_FSIZE) == (32 * 2**20, 32 * 2**20)
        assert resource.getrlimit(resource.RLIMIT_CORE) == (0, 0)
    else:
        text, out = row.strip(), sys.argv[sys.argv.index('--output_file') + 1]
    if mode == 'caps':
        if text == 'Long.':
            with wave.open(out, 'wb') as f:
                f.setparams((1, 2, 1, 0, 'NONE', 'not compressed'))
                f.writeframes(bytes(242))
        else:
            with open(out, 'wb') as f:
                f.truncate(16 * 1024 * 1024 + 1)
    else:
        with wave.open(out, 'wb') as f:
            f.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
            f.writeframes(struct.pack('<h', len(text)))
    with (root / 'requests').open('a') as f:
        print(json.dumps([text, out]), file=f)
    if text == 'Wait here.':
        while not (root / 'release').exists():
            time.sleep(0.01)
    if warm:
        print('private fixture diagnostic', file=sys.stderr, flush=True)
        if mode == 'wrong path':
            print('private fixture result is not a path', flush=True)
        else:
            print(out, flush=True)
"#,
            )
            .unwrap();
            std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
            std::fs::write(files.join("mode"), mode).unwrap();
            Self {
                voice,
                files,
                _home: home,
            }
        }

        fn starts(&self) -> Vec<(u32, String)> {
            std::fs::read_to_string(self.files.join("starts"))
                .unwrap_or_default()
                .lines()
                .map(|line| {
                    let (pid, mode) = line.split_once(' ').unwrap();
                    (pid.parse().unwrap(), mode.into())
                })
                .collect()
        }

        fn requests(&self) -> Vec<(String, String)> {
            std::fs::read_to_string(self.files.join("requests"))
                .unwrap_or_default()
                .lines()
                .map(|line| serde_json::from_str(line).unwrap())
                .collect()
        }

        async fn ask(&self, text: &str, limit: Duration) -> Result<Vec<u8>, Failure> {
            self.voice
                .speak
                .speak(
                    &self.voice.dir.join("tmp"),
                    piper::Speech {
                        bin: self.voice.piper_bin().unwrap(),
                        model: self.voice.voice_file(JOE).unwrap(),
                        text: text.into(),
                        generation: self.voice.piper_generation(),
                        check: false,
                    },
                    limit,
                )
                .await
        }
    }

    async fn until(mut ready: impl FnMut() -> bool) {
        tokio::time::timeout(Duration::from_secs(5), async {
            while !ready() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("speech fixture did not finish");
    }

    fn dead(pid: u32) -> bool {
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
        stat.is_empty() || stat.split(") ").nth(1).is_some_and(|s| s.starts_with('Z'))
    }

    fn sample(audio: &[u8]) -> i16 {
        i16::from_le_bytes(audio[44..46].try_into().unwrap())
    }

    #[tokio::test]
    async fn a_full_speech_queue_turns_away_the_next_request() {
        let f = Fake::new("");
        let v = &f.voice;
        let mut first = Box::pin(v.speak("Wait here.", JOE));
        assert!(futures::poll!(&mut first).is_pending());
        until(|| f.requests().len() == 1).await;
        let mut waiting: Vec<_> = (0..16)
            .map(|_| Box::pin(v.speak("Next sentence.", JOE)))
            .collect();
        for request in &mut waiting {
            assert!(futures::poll!(request).is_pending());
        }
        let mut extra = Box::pin(v.speak("One more sentence.", JOE));
        assert_eq!(
            futures::poll!(&mut extra),
            std::task::Poll::Ready(Err(Failure::Busy))
        );
        assert_eq!(f.requests().len(), 1);
        drop(waiting);
        std::fs::write(f.files.join("release"), b"").unwrap();
        assert!(first.await.is_ok());
    }

    #[tokio::test]
    async fn piper_reuses_one_process_and_serves_requests_in_order() {
        let f = Fake::new("");
        let v = &f.voice;
        let mut first = Box::pin(v.speak("Wait here.", JOE));
        assert!(futures::poll!(&mut first).is_pending());
        until(|| f.requests().len() == 1).await;
        let mut canceled = Box::pin(v.speak("Never sent.", JOE));
        assert!(futures::poll!(&mut canceled).is_pending());
        drop(canceled);
        let mut expired = Box::pin(f.ask("Too late.", Duration::from_millis(100)));
        assert!(futures::poll!(&mut expired).is_pending());
        assert_eq!(
            expired.await.unwrap_err().to_string(),
            "Piper took too long to make speech."
        );
        let mut second = Box::pin(v.speak("He said, \"Hello!\"\nThen waved.", JOE));
        let mut third = Box::pin(v.speak("Goodbye.", JOE));
        assert!(futures::poll!(&mut second).is_pending());
        assert!(futures::poll!(&mut third).is_pending());
        assert_eq!(f.requests().len(), 1);
        std::fs::write(f.files.join("release"), b"").unwrap();
        let (a, b, c) = tokio::join!(first, second, third);
        let words = ["Wait here.", "He said, \"Hello!\" Then waved.", "Goodbye."];
        for (result, words) in [a, b, c].into_iter().zip(words) {
            assert_eq!(sample(&result.unwrap()), words.len() as i16);
        }
        let requests = f.requests();
        assert_eq!(
            requests
                .iter()
                .map(|(text, _)| text.as_str())
                .collect::<Vec<_>>(),
            words
        );
        assert_eq!(
            requests
                .iter()
                .map(|(_, out)| out)
                .collect::<std::collections::HashSet<_>>()
                .len(),
            3
        );
        assert_eq!(f.starts().len(), 1);
        let scratch = v.dir.join("tmp");
        let folders = std::fs::read_dir(scratch).unwrap().collect::<Vec<_>>();
        assert_eq!(folders.len(), 1);
        assert_eq!(
            std::fs::read_dir(folders.into_iter().next().unwrap().unwrap().path())
                .unwrap()
                .count(),
            0
        );
    }

    #[tokio::test]
    async fn piper_drops_partial_audio_when_the_caller_leaves() {
        let f = Fake::new("");
        let mut canceled = Box::pin(f.voice.speak("Wait here.", JOE));
        assert!(futures::poll!(&mut canceled).is_pending());
        until(|| f.requests().len() == 1).await;
        let old = f.starts()[0].0;
        drop(canceled);
        let next = f.voice.speak("Next sentence.", JOE).await.unwrap();
        assert_eq!(sample(&next), 14);
        assert!(dead(old));
        assert_eq!(f.starts().len(), 2);
    }

    #[tokio::test]
    async fn piper_retry_and_fallback_share_the_deadline() {
        for (mode, expected) in [
            ("crash", &["warm", "warm"][..]),
            ("hung", &["warm", "warm", "once"][..]),
            ("deadline", &["warm", "warm", "once"][..]),
            ("wrong path", &["warm", "warm", "once"][..]),
        ] {
            let f = Fake::new(mode);
            let start = Instant::now();
            let result = f.ask("Hello.", Duration::from_secs(3)).await;
            if mode == "deadline" {
                assert_eq!(
                    result.unwrap_err().to_string(),
                    "Piper took too long to make speech."
                );
                assert!(start.elapsed() < Duration::from_secs(4));
            } else {
                assert_eq!(sample(&result.unwrap()), 6);
            }
            let starts = f.starts();
            assert_eq!(
                starts.iter().map(|(_, m)| m.as_str()).collect::<Vec<_>>(),
                expected
            );
            until(|| dead(starts[0].0)).await;
            if mode != "crash" {
                until(|| starts.iter().all(|(pid, _)| dead(*pid))).await;
            }
            std::fs::write(f.files.join("mode"), "").unwrap();
            assert_eq!(
                sample(&f.voice.speak("Still works.", JOE).await.unwrap()),
                12
            );
        }
    }

    #[tokio::test]
    async fn piper_caps_and_illegal_instruction_have_private_errors() {
        let caps = Fake::new("caps");
        for (text, expected) in [("Long.", "two minutes"), ("Large.", "16 MB")] {
            let err = caps.voice.speak(text, JOE).await.unwrap_err().to_string();
            assert!(err.contains(expected), "{err}");
            assert!(!err.contains("private fixture") && !err.contains(text));
        }
        let failed = Fake::new("illegal");
        let error = failed
            .voice
            .speak("Private words.", JOE)
            .await
            .unwrap_err()
            .to_string();
        assert!(error.contains("Illegal instruction"), "{error}");
        assert!(!error.contains("private fixture") && !error.contains("Private words"));
    }

    #[tokio::test]
    async fn piper_settings_switch_check_and_idle_reap_the_old_model() {
        let f = Fake::new("");
        let v = &f.voice;
        v.speak("Hello.", JOE).await.unwrap();
        let first = f.starts()[0].0;
        let generation = v.piper_generation();
        v.reset_piper();
        let err = v
            .speak_at("Old choice.", JOE, generation, &Listener::default())
            .await
            .unwrap_err();
        assert!(err.to_string().contains("voice settings changed"));
        until(|| dead(first)).await;
        v.speak("Hello again.", JOE).await.unwrap();
        let second = f.starts()[1].0;
        v.speak("Hallo.", DUTCH).await.unwrap();
        let third = f.starts()[2].0;
        assert!(dead(second));
        v.check("tiny", DUTCH).await.unwrap();
        assert_eq!(f.starts()[3].1, "once");
        assert!(dead(third));
        v.speak("Hallo.", DUTCH).await.unwrap();
        let last = f.starts()[4].0;
        tokio::time::pause();
        tokio::time::advance(piper::IDLE + Duration::from_secs(1)).await;
        tokio::time::resume();
        until(|| dead(last) && std::fs::read_dir(v.dir.join("tmp")).unwrap().count() == 0).await;
    }

    #[tokio::test]
    async fn piper_lifetime_ends_when_its_parent_is_killed() {
        const FIXTURE: &str = "TESSERA_TEST_PIPER_PARENT";
        if let Some(home) = std::env::var_os(FIXTURE) {
            let v = Voice::new(Path::new(&home));
            let _ = v.speak("Wait here.", JOE).await;
            return;
        }
        let f = Fake::new("");
        let mut parent = tokio::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "voice::tests::warm_piper::piper_lifetime_ends_when_its_parent_is_killed",
            ])
            .env(FIXTURE, f._home.path())
            .kill_on_drop(true)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .unwrap();
        until(|| f.requests().len() == 1).await;
        let pid = f.starts()[0].0;
        assert!(!dead(pid));
        parent.kill().await.unwrap();
        until(|| dead(pid)).await;
    }

    #[tokio::test]
    #[ignore = "downloads the pinned Piper release and voice to a temporary directory"]
    async fn real_pinned_piper_finishes_files_without_closing_input() {
        let home = tempfile::tempdir().unwrap();
        let voice = Voice::new(home.path());
        let http = download_client();
        let piper = catalog::piper().unwrap();
        let joe = catalog::voice(JOE).unwrap();
        let archive = home.path().join("piper.download");
        let files = voice.dir.join("voices");
        std::fs::create_dir_all(&files).unwrap();
        fetch(&http, &piper.archive, &archive, |_| {})
            .await
            .unwrap();
        unpack_archive(
            &archive,
            &voice.dir.join(piper.dir),
            piper.dir,
            piper.archive.url.ends_with(".zip"),
            &|_| Ok(()),
        )
        .await
        .unwrap();
        for (pin, ext) in [(joe.onnx, "onnx"), (joe.json, "onnx.json")] {
            fetch(&http, &pin, &files.join(format!("{JOE}.{ext}")), |_| {})
                .await
                .unwrap();
        }
        let texts = [
            "The moon keeps the same face toward us.",
            "Its far side also gets plenty of sunlight.",
            "That is all for now.",
        ];
        for run in 1..=3 {
            let modes = if run % 2 == 1 {
                [true, false]
            } else {
                [false, true]
            };
            for cold in modes {
                // Retire the previous trial before starting the stopwatch.
                voice.reset_piper();
                let tmp = voice.dir.join("tmp");
                until(|| std::fs::read_dir(&tmp).map_or(true, |d| d.count() == 0)).await;
                let mut worker = None;
                let mut ms = Vec::new();
                for text in texts {
                    let start = Instant::now();
                    let audio = voice
                        .speak_piper(text, JOE, voice.piper_generation(), cold)
                        .await
                        .unwrap();
                    ms.push(start.elapsed().as_millis());
                    assert!(wav::info(&audio).unwrap().seconds() > 0.5);
                    let mut children = std::fs::read_dir(&tmp).unwrap();
                    if !cold {
                        let folder = children.next().unwrap().unwrap().path();
                        assert_eq!(std::fs::read_dir(&folder).unwrap().count(), 0);
                        assert_eq!(worker.get_or_insert(folder.clone()), &folder);
                    }
                    assert!(children.next().is_none());
                }
                println!(
                    "Piper trial {run} {}: {ms:?} ms",
                    if cold { "cold" } else { "warm" }
                );
            }
        }
        voice.reset_piper();
        until(|| std::fs::read_dir(voice.dir.join("tmp")).unwrap().count() == 0).await;
    }
}

#[cfg(all(
    unix,
    any(target_arch = "x86_64", target_arch = "aarch64"),
    target_os = "linux"
))]
#[tokio::test]
async fn a_second_hearing_uses_the_hint_and_never_runs_past_its_budget() {
    use std::os::unix::fs::PermissionsExt;
    let dir = tempfile::tempdir().unwrap();
    let v = fake_engines(dir.path());
    let w = catalog::whisper().unwrap();
    let bin = v.dir.join(w.dir).join("bin").join(w.bin);
    let calls = v.dir.join(w.dir).join("bin").join("calls");
    let fake = |body: &str| {
        std::fs::write(
            &bin,
            format!("#!/bin/sh\nprintf '%s\\n' \"$@\" >> \"$(dirname \"$0\")/calls\"\n{body}\n"),
        )
        .unwrap();
        std::fs::set_permissions(&bin, std::fs::Permissions::from_mode(0o755)).unwrap();
        let _ = std::fs::remove_file(&calls);
    };
    let runs = || std::fs::read_to_string(&calls).unwrap_or_default();
    // Five seconds of sound, as the live decoder hands it over.
    let pcm: Vec<u8> = std::iter::repeat_n([0x2c_u8, 0x01], 80_000)
        .flatten()
        .collect();
    let hint = "Atlas, Tessera, sub agents, whiteboard.";
    fake("echo ' Spawn sub agents for the review.'");
    let heard = v
        .refine(&pcm, "tiny", "en", hint, Duration::from_secs(5))
        .await;
    assert_eq!(heard.as_deref(), Some("Spawn sub agents for the review."));
    let args = runs();
    assert!(
        args.contains("--prompt\nAtlas, Tessera, sub agents, whiteboard.\n"),
        "{args}"
    );
    assert!(
        args.contains("-l\nen\n") && args.contains("-ac\n"),
        "{args}"
    );
    assert_eq!(std::fs::read_dir(v.dir.join("tmp")).unwrap().count(), 0);

    // Whisper answering with its own prompt is not speech.
    fake("echo ' Atlas, Tessera, sub agents, whiteboard.'");
    assert_eq!(
        v.refine(&pcm, "tiny", "en", hint, Duration::from_secs(5))
            .await,
        None
    );

    // Busy with another phrase: no waiting, the live words stand.
    let turn = v.listen.try_acquire().unwrap();
    fake("echo ' busy'");
    assert_eq!(
        v.refine(&pcm, "tiny", "en", hint, Duration::from_secs(5))
            .await,
        None
    );
    assert_eq!(runs(), "");
    drop(turn);

    // Silence and very short sounds are not heard again.
    assert_eq!(
        v.refine(&[0; 64_000], "tiny", "en", hint, Duration::from_secs(5))
            .await,
        None
    );
    assert_eq!(
        v.refine(&pcm[..6_400], "tiny", "en", hint, Duration::from_secs(5))
            .await,
        None
    );
    assert_eq!(runs(), "");

    // Too slow: stopped at the deadline, and the next phrase of that length
    // doesn't even start until the estimate has faded.
    fake("sleep 5; echo ' too late'");
    let started = Instant::now();
    let budget = Duration::from_millis(600);
    assert_eq!(v.refine(&pcm, "tiny", "en", hint, budget).await, None);
    assert!(
        started.elapsed() < Duration::from_millis(1_500),
        "{:?}",
        started.elapsed()
    );
    let _ = std::fs::remove_file(&calls);
    assert_eq!(v.refine(&pcm, "tiny", "en", hint, budget).await, None);
    assert_eq!(runs(), "");
    let tmp = v.dir.join("tmp");
    for _ in 0..250 {
        if std::fs::read_dir(&tmp).unwrap().count() == 0 {
            break;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert_eq!(std::fs::read_dir(&tmp).unwrap().count(), 0);
}

#[test]
fn the_second_hearing_budget_and_its_hint_echo_check() {
    // About a second for five seconds of speech, bounded for long dictation.
    assert!((refine_budget(5.0).as_secs_f64() - 1.1).abs() < 1e-9);
    assert_eq!(refine_budget(0.5), Duration::from_millis(800));
    assert_eq!(refine_budget(120.0), Duration::from_secs(6));
    let hint = "Opus, Astra, HDMI, Dahlia.";
    assert!(echoes_hint("opus, astra, hdmi", hint));
    assert!(!echoes_hint(
        "Ask Opus and Astra about the HDMI on Dahlia.",
        hint
    ));
    assert!(!echoes_hint("Opus, Astra", "Opus, Astra."));
    let (args, whole, _) = whisper_args(
        Path::new("m.bin"),
        Path::new("in.wav"),
        "en-US",
        Some(2.0),
        "  ",
    );
    assert!(!args.iter().any(|a| a == "--prompt") && !whole.iter().any(|a| a == "--prompt"));
    let (args, whole, _) = whisper_args(Path::new("m.bin"), Path::new("in.wav"), "en", None, hint);
    assert!(args.windows(2).any(|w| w == ["--prompt", hint]));
    assert!(whole.windows(2).any(|w| w == ["--prompt", hint]));
}

/// The pinned final hearing end to end through `Voice::refine`: the worker
/// opens in the background, runs sandboxed and is reused for the next
/// phrase. Needs both downloads unpacked in `TESSERA_FINAL_ASSETS` (as
/// sherpa-onnx publishes them) and a `tessera` binary of this tree in
/// `TESSERA_FINAL_EXE`.
#[cfg(all(target_os = "linux", target_arch = "x86_64"))]
#[tokio::test]
#[ignore = "needs the pinned sherpa-onnx and Parakeet downloads and a tessera binary"]
async fn parakeet_hears_the_final_words_of_a_phrase() {
    let assets = PathBuf::from(std::env::var_os("TESSERA_FINAL_ASSETS").unwrap());
    let _ = LISTEN_EXE.set(PathBuf::from(
        std::env::var_os("TESSERA_FINAL_EXE").unwrap(),
    ));
    let dir = tempfile::tempdir().unwrap();
    let v = Arc::new(Voice::new(dir.path()));
    let model = "sherpa-onnx-nemo-parakeet_tdt_transducer_110m-en-36000-int8";
    for (program, name) in [
        (
            catalog::final_runtime().unwrap(),
            "sherpa-onnx-v1.12.34-linux-x64-shared-no-tts-lib",
        ),
        (catalog::FINAL_MODEL, model),
    ] {
        let d = v.dir.join(program.dir);
        std::fs::create_dir_all(&d).unwrap();
        let copied = std::process::Command::new("cp")
            .arg("-r")
            .arg(assets.join(name))
            .arg(&d)
            .status()
            .unwrap();
        assert!(copied.success());
        std::fs::write(d.join(".pin"), Part::Program(program).fingerprint()).unwrap();
    }
    assert!(v.final_files().is_some());
    // Not open yet: the worker starts opening. Whisper isn't installed
    // here, so the phrase waits for it with what its budget has left (the
    // model may open in time, or the live words stay).
    let wav = std::fs::read(assets.join(model).join("test_wavs/0.wav")).unwrap();
    let (info, pcm) = wav::pcm16(&wav).unwrap();
    assert_eq!((info.rate, info.channels, info.bits), (16_000, 1, 16));
    let secs = info.seconds();
    let budget = refine_budget(secs);
    let first = v.refine(pcm, "auto", "en", "", budget).await;
    eprintln!("the phrase that opened the worker: {first:?}");
    tokio::time::sleep(Duration::from_millis(100)).await;
    let opened = Instant::now();
    assert!(v.final_worker.lock().await.is_some());
    eprintln!("opened in {:?}", opened.elapsed());
    for round in 0..2 {
        let started = Instant::now();
        let text = v.refine(pcm, "auto", "en", "", budget).await.unwrap();
        eprintln!(
            "round {round}: {secs:.1} s of speech in {:?}: {text}",
            started.elapsed()
        );
        assert!(
            text.starts_with("Well, I don't wish to see it any more"),
            "{text}"
        );
        assert!(text.contains("Phoebe"), "{text}");
    }
    // Another language goes to Whisper (not installed here): no words.
    assert_eq!(v.refine(pcm, "auto", "de", "", budget).await, None);
}

/// A Mac hears with the recognizer its owner installed; `say`, which every
/// Mac has, speaks the sentence.
#[cfg(target_os = "macos")]
#[tokio::test]
#[ignore = "needs Homebrew's whisper-cpp, and downloads the speech model"]
async fn a_mac_hears_with_homebrews_whisper() {
    let home = tempfile::tempdir().unwrap();
    let voice = Voice::new(home.path());
    let parts = voice.parts("tiny.en", "en_US-joe-medium", None);
    let parts: Vec<_> = parts.iter().collect();
    assert_eq!(parts.len(), 1, "the model and nothing else");
    voice
        .install_parts(&download_client(), &parts, &|_| Ok(u64::MAX), |_| {})
        .await
        .unwrap();
    let status = voice.status("tiny", "en_US-joe-medium");
    assert_eq!(
        (status.state.as_str(), status.listen, status.speak),
        ("ready", true, false)
    );
    let said = home.path().join("said.wav");
    let made = std::process::Command::new("/usr/bin/say")
        .args(["--file-format=WAVE", "--data-format=LEI16@16000", "-o"])
        .arg(&said)
        .arg("The moon is bright tonight.")
        .status()
        .unwrap();
    assert!(made.success());
    let audio = std::fs::read(&said).unwrap();
    let text = voice
        .transcribe(&audio, "audio/wav", "tiny", "en", false)
        .await
        .unwrap();
    println!("heard: {text}");
    assert!(text.to_lowercase().contains("moon"), "{text}");
}
