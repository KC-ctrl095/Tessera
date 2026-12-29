use super::*;
use crate::config::VoiceSettings;
use crate::voice::download;
use sha2::{Digest, Sha256};
use std::sync::{
    Arc, Mutex,
    atomic::{AtomicBool, Ordering},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

struct Source {
    url: String,
    hits: Arc<Mutex<Vec<String>>>,
    online: Arc<AtomicBool>,
    task: tokio::task::JoinHandle<()>,
}
impl Drop for Source {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl Source {
    async fn new() -> Self {
        let incoming = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", incoming.local_addr().unwrap());
        let hits = Arc::new(Mutex::new(Vec::new()));
        let online = Arc::new(AtomicBool::new(true));
        let (log, state) = (hits.clone(), online.clone());
        let task = tokio::spawn(async move {
            while let Ok((mut stream, _)) = incoming.accept().await {
                let mut request = Vec::new();
                while !request.ends_with(b"\r\n\r\n") {
                    let Ok(byte) = stream.read_u8().await else {
                        break;
                    };
                    request.push(byte);
                }
                let request = String::from_utf8(request).unwrap();
                let path = request.split_whitespace().nth(1).unwrap_or("");
                log.lock().unwrap().push(path.into());
                let response = if !state.load(Ordering::Relaxed) {
                    "HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_owned()
                } else if path == "/resume"
                    && request.to_ascii_lowercase().contains("range: bytes=3-")
                {
                    "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes 3-6/7\r\nContent-Length: 4\r\nConnection: close\r\n\nsume".to_owned()
                } else if path == "/resume" {
                    "HTTP/1.1 200 OK\r\nContent-Length: 7\r\nConnection: close\r\n\n/re".to_owned()
                } else {
                    format!(
                        "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{path}",
                        path.len()
                    )
                };
                stream.write_all(response.as_bytes()).await.unwrap();
            }
        });
        Self {
            url,
            hits,
            online,
            task,
        }
    }
    fn pin(&self, path: &str, expected: &str) -> catalog::Download {
        catalog::Download {
            url: format!("{}{path}", self.url).leak(),
            size: expected.len() as u64,
            sha256: format!("{:x}", Sha256::digest(expected)).leak(),
        }
    }
    fn hits(&self) -> Vec<String> {
        self.hits.lock().unwrap().clone()
    }
}

async fn until(v: &Voice, wanted: &str) {
    for _ in 0..8000 {
        if v.install.lock().state == wanted {
            return;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    let status = v.install.lock();
    panic!(
        "expected {wanted}, got {}: {:?}",
        status.state, status.error
    );
}

#[tokio::test(start_paused = true)]
async fn first_start_waits_then_gets_each_pin_and_an_update_only_gets_the_changed_one() {
    let home = tempfile::tempdir().unwrap();
    let voice = Arc::new(Voice::new(home.path()));
    let source = Source::new().await;
    let disk = Arc::new(AtomicBool::new(false));
    let (tx, rx) = watch::channel(None);
    *voice.preparation.lock() = Some(tx);
    let mut settings = VoiceSettings {
        prepare_in_background: false,
        ..Default::default()
    };
    voice.set_preparation(&settings, false, false);
    let free = disk.clone();
    let (whisper, piper, live, update, bad) = (
        source.pin("/whisper", "/whisper"),
        source.pin("/piper", "/piper"),
        source.pin("/live", "/live"),
        source.pin("/new-live", "/new-live"),
        source.pin("/bad", "/err"),
    );
    let weak = Arc::downgrade(&voice);
    let job = tokio::spawn(async move {
        run(
            weak,
            rx,
            &download_client(),
            |_, t, _| {
                let live = match t.language.as_str() {
                    "nl" => update,
                    "de" => bad,
                    _ => live,
                };
                vec![
                    Part::File("recognizer".into(), whisper),
                    Part::File("voice".into(), piper),
                    Part::File("live".into(), live),
                ]
            },
            &move |_| {
                Ok(if free.load(Ordering::Relaxed) {
                    space::RESERVE + 1000
                } else {
                    space::RESERVE
                })
            },
        )
        .await;
    });
    // Drive retry delays with virtual time, but let the socket and the small
    // system metered probe have real time to finish their work.
    let clock = tokio::spawn(async {
        loop {
            tokio::time::advance(Duration::from_millis(10)).await;
            std::thread::sleep(Duration::from_micros(200));
        }
    });
    tokio::time::sleep(Duration::from_secs(4)).await;
    assert_eq!(voice.install.lock().state, "off");
    assert!(source.hits().is_empty());
    settings.prepare_in_background = true;
    for engine in ["device", "openai", "openrouter", "off"] {
        settings.engine = engine.into();
        voice.set_preparation(&settings, false, false);
        tokio::time::sleep(Duration::from_secs(4)).await;
        assert_eq!(voice.install.lock().state, "off", "{engine}");
        assert!(source.hits().is_empty());
    }
    for engine in ["service", "server", "auto"] {
        settings.engine = engine.into();
        voice.set_preparation(&settings, false, false);
        assert!(voice.install.lock().target.as_ref().unwrap().automatic);
    }
    until(&voice, "low_disk").await;
    assert!(!voice.dir.exists());
    assert!(source.hits().is_empty());
    source.online.store(false, Ordering::Relaxed);
    disk.store(true, Ordering::Relaxed);
    until(&voice, "offline").await;
    assert_eq!(source.hits(), ["/whisper"]);
    source.online.store(true, Ordering::Relaxed);
    until(&voice, "ready").await;
    assert_eq!(source.hits(), ["/whisper", "/whisper", "/piper", "/live"]);
    assert_eq!(std::fs::read(voice.dir.join("live")).unwrap(), b"/live");
    assert_eq!(
        voice.install.lock().done,
        whisper.size + piper.size + live.size
    );
    settings.language = "nl".into();
    voice.set_preparation(&settings, false, false);
    until(&voice, "ready").await;
    assert_eq!(
        source.hits(),
        ["/whisper", "/whisper", "/piper", "/live", "/new-live"]
    );
    assert_eq!(std::fs::read(voice.dir.join("live")).unwrap(), b"/new-live");
    settings.language = "de".into();
    voice.set_preparation(&settings, false, false);
    until(&voice, "failed").await;
    assert!(
        voice
            .install
            .lock()
            .error
            .as_ref()
            .unwrap()
            .contains("fingerprint")
    );
    assert_eq!(std::fs::read(voice.dir.join("live")).unwrap(), b"/new-live");
    assert!(!download::partial(&voice.dir.join("live"), &bad).exists());
    clock.abort();
    voice.stop_preparation();
    job.await.unwrap();
}

#[tokio::test]
async fn broken_download_resumes_after_restart_without_trusting_the_partial() {
    let source = Source::new().await;
    let dir = tempfile::tempdir().unwrap();
    let dest = dir.path().join("asset");
    let pin = source.pin("/resume", "/resume");
    let http = download_client();
    let result = download::fetch(&http, &pin, &dest, |_| {}, |_| Ok(()), true).await;
    assert!(matches!(result, Err(Blocked::Offline)));
    assert!(!dest.exists());
    assert_eq!(
        std::fs::read(download::partial(&dest, &pin)).unwrap(),
        b"/re"
    );
    // Fresh HTTP client, same on-disk partial from the first run.
    download::fetch(&download_client(), &pin, &dest, |_| {}, |_| Ok(()), true)
        .await
        .unwrap();
    assert_eq!(std::fs::read(dest).unwrap(), b"/resume");
    assert_eq!(source.hits(), ["/resume", "/resume"]);
}

/// On Windows 10 a later part couldn't be unpacked, and the words while
/// somebody speaks, which were there, never came.
#[cfg(target_os = "linux")]
#[test]
fn a_part_that_fails_takes_no_words_from_who_is_speaking() {
    use std::os::unix::fs::PermissionsExt as _;
    const FIXTURE: &str = "TESSERA_VOICE_PART_FAILS";
    // The decoder's program is set once for the whole process.
    if std::env::var_os(FIXTURE).is_none() {
        let again = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "voice::prepare::tests::a_part_that_fails_takes_no_words_from_who_is_speaking",
                "--nocapture",
            ])
            .env(FIXTURE, "1")
            .output()
            .unwrap();
        let said = String::from_utf8_lossy(&again.stdout);
        assert!(
            again.status.success() && said.contains("1 passed"),
            "{said}{}",
            String::from_utf8_lossy(&again.stderr)
        );
        return;
    }
    let home = tempfile::tempdir().unwrap();
    let voice = Voice::new(home.path());
    let stream = catalog::stream_model("en").unwrap();
    let runtime = catalog::stream_runtime().unwrap();
    let lib = voice.dir.join(runtime.dir).join(runtime.bin);
    let model = voice.dir.join(stream.program.dir).join(stream.name);
    let decoder = home.path().join("decoder");
    std::fs::create_dir_all(lib.parent().unwrap()).unwrap();
    std::fs::create_dir_all(model.join("am")).unwrap();
    std::fs::write(lib, "").unwrap();
    std::fs::write(model.join("am/final.mdl"), "").unwrap();
    std::fs::write(&decoder, "#!/bin/sh\nprintf '\\001'\nexec sleep 60\n").unwrap();
    std::fs::set_permissions(&decoder, std::fs::Permissions::from_mode(0o755)).unwrap();
    crate::voice::LISTEN_EXE.set(decoder).unwrap();
    let target = Target {
        model: "tiny.en",
        voice: "en_US-joe-medium".into(),
        language: "en".into(),
        automatic: true,
        manual: false,
    };
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    runtime.block_on(async {
        let source = Source::new().await;
        let no_archive = Part::Program(catalog::Program {
            dir: "hears-again",
            bin: "engine",
            archive: source.pin("/engine", "/engine"),
        });
        let http = download_client();
        let free = |_: &Path| Ok(u64::MAX);
        assert!(!voice.live_ready(stream));
        let done = voice
            .prepare_once(&http, &[no_archive], Some(stream), &target, &free)
            .await;
        assert!(
            matches!(&done, Err(Blocked::Failed(e)) if e.contains("can't unpack hears-again")),
            "{done:?}"
        );
        assert!(voice.live_ready(stream));
    });
}

#[cfg(target_os = "linux")]
#[test]
fn preparation_uses_idle_cpu_and_io_without_lowering_the_calling_thread() {
    let nice = || unsafe { libc::getpriority(libc::PRIO_PROCESS, 0) };
    let caller = nice();
    let (cpu, io) = std::thread::spawn(move || {
        idle_priority();
        (nice(), unsafe { libc::syscall(libc::SYS_ioprio_get, 1, 0) })
    })
    .join()
    .unwrap();
    assert_eq!(cpu, 19);
    assert_eq!(io >> 13, 3);
    assert_eq!(nice(), caller);
}

#[test]
fn backoff_has_a_limit() {
    let mut retry = Backoff::default();
    assert_eq!(
        (0..8).map(|_| retry.next().as_secs()).collect::<Vec<_>>(),
        [15, 30, 60, 120, 240, 300, 300, 300]
    );
}

#[cfg(target_os = "linux")]
#[test]
fn voices_are_set_up_with_the_systems_own_programs() {
    let test = "voice::prepare::tests::voices_are_set_up_with_the_systems_own_programs";
    crate::programs::tests::nothing_from_the_path(test, || {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(metered());
        for name in ["tar", "unzip", "python3", "ffmpeg"] {
            if let Some(program) = crate::voice::which(name) {
                let _ = std::process::Command::new(program).arg("--help").output();
            }
        }
    });
}
