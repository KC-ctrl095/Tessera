//! Installing Claude Code and signing it in from a device, end to end against
//! a real server: with nothing there a phone starts the installer, then the
//! sign-in, sees that program's own screen and types into it, loses its
//! connection and finds it again, and hands it over to another device. The
//! programs are made up (tests/fixtures): nothing is downloaded and nobody
//! signs in anywhere.
//!
//! What must hold: two fixed programs and no third, for paired devices only
//! (terminals stay off), one at a time, gone with the panel and the device,
//! and nothing shown or typed ends up in a log, an event, a record or a file.
#![cfg(unix)]

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use base64::Engine as _;
use parking_lot::Mutex;
use tessera_client::{Client, ClientEvent, ServerConfig};
use tessera_core::config::Paths;
use tessera_core::{Engine, EngineOptions};
use tessera_proto::*;

const INSTALL: &str = "curl -fsSL https://claude.ai/install.sh | bash";
const CODE: &str = "made-up#code";

/// Everything logged while the test runs, at every level we write.
#[derive(Clone, Default)]
struct Logs(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Logs {
    fn write(&mut self, b: &[u8]) -> std::io::Result<usize> {
        self.0.lock().extend_from_slice(b);
        Ok(b.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl<'a> tracing_subscriber::fmt::MakeWriter<'a> for Logs {
    type Writer = Logs;
    fn make_writer(&'a self) -> Logs {
        self.clone()
    }
}

async fn wait_for(what: &str, mut f: impl AsyncFnMut() -> bool) {
    for _ in 0..300 {
        if f().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("timed out waiting for {what}");
}

/// A terminal's id, the code it ended with and why.
type End = (String, Option<i32>, String);

/// A paired device: its connection, what its terminals showed and how they ended.
struct Device {
    client: Client,
    text: Arc<Mutex<String>>,
    ended: Arc<Mutex<Vec<End>>>,
}

impl Device {
    async fn connect(login: ServerConfig) -> Self {
        let client = Client::connect(login);
        let (text, ended) = (
            Arc::<Mutex<String>>::default(),
            Arc::<Mutex<Vec<_>>>::default(),
        );
        let mut rx = client.subscribe();
        let (t, e, c) = (text.clone(), ended.clone(), client.clone());
        tokio::spawn(async move {
            while let Ok(ev) = rx.recv().await {
                match ev {
                    ClientEvent::Event(Event::TerminalOutput { id, seq, data }) => {
                        let bytes = base64::engine::general_purpose::STANDARD
                            .decode(&data)
                            .unwrap();
                        t.lock().push_str(&String::from_utf8_lossy(&bytes));
                        let upto = seq + bytes.len() as u64;
                        let c = c.clone();
                        tokio::spawn(async move {
                            let _ = c.call(Request::TerminalAck { id, upto }).await;
                        });
                    }
                    ClientEvent::Event(Event::TerminalExit { id, code, reason }) => {
                        e.lock().push((id, code, reason));
                    }
                    _ => {}
                }
            }
        });
        client
            .wait_connected(Duration::from_secs(10))
            .await
            .unwrap();
        Self {
            client,
            text,
            ended,
        }
    }

    async fn status(&self, provider: Option<&str>) -> ClaudeCodeInfo {
        let v = self
            .client
            .call(Request::ClaudeCodeStatus {
                refresh: true,
                provider: provider.map(str::to_string),
            })
            .await
            .unwrap();
        serde_json::from_value(v).unwrap()
    }

    async fn start(&self, step: ClaudeStep, provider: Option<&str>) -> Result<String, ApiError> {
        let v = self.client.call(setup(step, provider)).await?;
        let t: TerminalInfo = serde_json::from_value(v).unwrap();
        assert!(!t.sandboxed && t.machine.is_none());
        Ok(t.id)
    }

    async fn types(&self, id: &str, text: &str) {
        self.client
            .call(Request::TerminalInput {
                id: id.into(),
                data: text.into(),
            })
            .await
            .unwrap();
    }

    async fn shows(&self, want: &str) {
        for _ in 0..300 {
            if self.text.lock().contains(want) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        panic!("{want:?} never came: {}", self.text.lock());
    }

    async fn ended(&self, id: &str) -> (Option<i32>, String) {
        wait_for(&format!("{id} to end"), async || {
            self.ended.lock().iter().any(|e| e.0 == id)
        })
        .await;
        let ended = self.ended.lock();
        let e = ended.iter().find(|e| e.0 == id).unwrap();
        (e.1, e.2.clone())
    }
}

fn setup(step: ClaudeStep, provider: Option<&str>) -> Request {
    Request::ClaudeSetup {
        step,
        provider: provider.map(str::to_string),
        cols: 60,
        rows: 14,
    }
}

/// The stand-ins' own folder (tests/fixtures/claude-stand-in.sh).
struct StandIn(PathBuf);

impl StandIn {
    fn set(&self, name: &str, value: &str) {
        std::fs::create_dir_all(&self.0).unwrap();
        std::fs::write(self.0.join(name), value).unwrap();
    }
    fn unset(&self, name: &str) {
        let _ = std::fs::remove_file(self.0.join(name));
    }
    fn read(&self, name: &str) -> String {
        std::fs::read_to_string(self.0.join(name)).unwrap_or_default()
    }
    fn sign_ins(&self) -> usize {
        self.read("ran")
            .lines()
            .filter(|l| l.starts_with("auth login|"))
            .count()
    }
}

#[test]
fn claude_code_is_installed_and_signed_in_from_a_device() {
    let root = tempfile::tempdir().unwrap();
    let root_path = root.path().canonicalize().unwrap();
    let (home, bin) = (root_path.join("home"), root_path.join("bin"));
    std::fs::create_dir_all(&home).unwrap();
    std::fs::create_dir_all(&bin).unwrap();
    // Only what the stand-ins need is on the PATH: never a real `claude` or
    // `curl` of the computer that runs this.
    let real = std::env::var_os("PATH").unwrap();
    for name in [
        "bash", "sh", "env", "cat", "cp", "chmod", "mkdir", "rm", "sleep", "sort", "dirname",
        "readlink",
    ] {
        let found = std::env::split_paths(&real)
            .map(|d| d.join(name))
            .find(|p| p.is_file())
            .unwrap_or_else(|| panic!("{name} isn't on the PATH"));
        std::os::unix::fs::symlink(found, bin.join(name)).unwrap();
    }
    let fixtures = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures");
    let ours = root_path.join("fixtures");
    std::fs::create_dir_all(&ours).unwrap();
    for name in ["claude-stand-in.sh", "curl-stand-in.sh"] {
        use std::os::unix::fs::PermissionsExt;
        std::fs::copy(fixtures.join(name), ours.join(name)).unwrap();
        std::fs::set_permissions(ours.join(name), PermissionsExt::from_mode(0o755)).unwrap();
    }
    std::os::unix::fs::symlink(ours.join("curl-stand-in.sh"), bin.join("curl")).unwrap();
    // SAFETY: set before any other thread of this test binary starts.
    unsafe {
        std::env::set_var("HOME", &home);
        std::env::set_var("PATH", &bin);
        std::env::set_var("OPENAI_API_KEY", "made-up-server-key");
        std::env::set_var("HTTPS_PROXY", "http://proxy.example:3128");
        std::env::remove_var("CLAUDE_CONFIG_DIR");
    }
    let logs = Logs::default();
    tracing_subscriber::fmt()
        .with_writer(logs.clone())
        .with_max_level(tracing::Level::DEBUG)
        .with_ansi(false)
        .init();
    // A hang must never hold a computer's build lock.
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_secs(240));
        eprintln!("the scenario still runs after 4 minutes; stopping it");
        std::process::exit(101);
    });
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(4)
        .enable_all()
        .build()
        .unwrap();
    rt.block_on(scenario(root_path, StandIn(home.join("stand-in")), logs));
}

async fn scenario(root: PathBuf, stand_in: StandIn, logs: Logs) {
    let server_dir = root.join("server");
    std::fs::create_dir_all(&server_dir).unwrap();
    std::fs::write(
        server_dir.join("config.toml"),
        "[server]\nname = \"Home server\"\n",
    )
    .unwrap();
    let engine = Engine::open(Paths::at(&server_dir), EngineOptions::default())
        .await
        .unwrap();
    let app = tessera_server::router(engine.clone(), None).unwrap();
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move {
        let _ = tessera_server::serve_on(listener, app).await;
    });
    let key = tessera_secure::b64(
        tessera_server::load_identity(engine.paths())
            .unwrap()
            .public(),
    );
    let login = |token: String| ServerConfig {
        endpoints: vec![url.clone()],
        headers: Default::default(),
        token,
        server_key: key.clone(),
    };
    let store = engine.store();
    let (phone_id, phone_token) = store.add_device("Phone").unwrap();
    let (_, laptop_token) = store.add_device("Laptop").unwrap();
    let (_, machine_token) = store.add_device_as("Desktop", true).unwrap();
    let (browser_id, _) = store.add_browser("Browser", b"key").unwrap();
    let bus_seen: Arc<Mutex<Vec<String>>> = Default::default();
    {
        let (mut bus, seen) = (engine.subscribe(), bus_seen.clone());
        tokio::spawn(async move {
            while let Ok(ev) = bus.recv().await {
                seen.lock().push(serde_json::to_string(&ev).unwrap());
            }
        });
    }
    let phone = Device::connect(login(phone_token.clone())).await;
    let laptop = Device::connect(login(laptop_token)).await;

    // ── nothing there yet: what is missing, and how to do it by hand ─────
    let info = phone.status(None).await;
    assert!(!info.installed && !info.signed_in);
    assert_eq!(info.next, Some(ClaudeStep::Install));
    assert_eq!(info.by_hand.as_deref(), Some(INSTALL));
    assert_eq!((info.blocked, info.running), (None, None));
    // Signing in to nothing is no way to run something else.
    let e = phone.start(ClaudeStep::SignIn, None).await.unwrap_err();
    assert!(e.message.contains("isn't installed"), "{e:?}");

    // ── who may: a paired device's own connection, terminals off or not ──
    let v = phone.client.call(Request::TerminalStatus).await.unwrap();
    let st: TerminalStatus = serde_json::from_value(v).unwrap();
    assert_eq!(st.settings.access, TerminalAccess::Off);
    for device in [None, Some(phone_id.as_str())] {
        // Chats, tools and jobs reach the engine this way.
        let e = engine
            .handle(setup(ClaudeStep::Install, None), device)
            .await
            .unwrap_err();
        assert_eq!(e.code, ErrorCode::Unauthorized, "{e:?}");
    }
    let machine = Client::connect(login(machine_token));
    machine
        .wait_connected(Duration::from_secs(10))
        .await
        .unwrap();
    let e = machine
        .call(setup(ClaudeStep::Install, None))
        .await
        .unwrap_err();
    assert_eq!(e.code, ErrorCode::Unauthorized, "{e:?}");
    assert_eq!(stand_in.read("downloads"), "", "nobody has started it");

    // ── the installer: Anthropic's own line, and a failure is one ────────
    stand_in.set("download", "fails");
    let id = phone.start(ClaudeStep::Install, None).await.unwrap();
    phone.shows("Could not resolve host").await;
    assert!(phone.ended(&id).await.0.is_some_and(|c| c != 0));
    assert_eq!(phone.status(None).await.next, Some(ClaudeStep::Install));
    stand_in.unset("download");
    let id = phone.start(ClaudeStep::Install, None).await.unwrap();
    phone.shows("successfully installed").await;
    assert_eq!(phone.ended(&id).await.0, Some(0));
    assert_eq!(
        stand_in.read("downloads"),
        "-fsSL https://claude.ai/install.sh\n".repeat(2)
    );
    // Found where the installer put it, without a restart.
    let info = phone.status(None).await;
    assert!(info.installed && !info.signed_in, "{info:?}");
    assert_eq!(info.next, Some(ClaudeStep::SignIn));
    assert_eq!(info.by_hand.as_deref(), Some("claude auth login"));

    // ── the sign-in: that program's own screen, typed into by its device ─
    let id = phone.start(ClaudeStep::SignIn, None).await.unwrap();
    phone.shows("Paste code here if prompted > ").await;
    phone
        .shows("\u{1b}]8;;https://claude.ai/oauth/authorize?")
        .await;
    let running = phone.status(None).await.running.unwrap();
    assert_eq!(
        (running.step, running.terminal.as_str()),
        (ClaudeStep::SignIn, id.as_str())
    );
    // Its environment: how to reach the internet, none of the server's keys.
    let env = stand_in.read("env");
    let has = |name: &str| env.lines().any(|l| l == name);
    assert!(has("HTTPS_PROXY") && has("TERM") && has("HOME"), "{env}");
    assert!(!has("OPENAI_API_KEY"), "{env}");
    assert!(!env.lines().any(|l| l.starts_with("TESSERA")), "{env}");
    // Another device sees nothing of it and can't touch it.
    assert_eq!(laptop.status(None).await.running, None);
    for req in [
        Request::TerminalAttach {
            id: id.clone(),
            cols: 60,
            rows: 14,
        },
        Request::TerminalInput {
            id: id.clone(),
            data: "x\r".into(),
        },
        Request::TerminalClose { id: id.clone() },
    ] {
        laptop.client.call(req).await.unwrap_err();
    }
    // Half a code: the program says so itself, and asks again.
    phone.types(&id, "made-up\r").await;
    phone.shows("Copy all of it, including the #").await;

    // The phone goes to its browser and comes back: the same sign-in, its
    // screen as it was.
    phone.client.close();
    drop(phone);
    let phone = Device::connect(login(phone_token)).await;
    let running = phone.status(None).await.running.unwrap();
    assert_eq!(running.terminal, id);
    phone
        .client
        .call(Request::TerminalAttach {
            id: id.clone(),
            cols: 44,
            rows: 12,
        })
        .await
        .unwrap();
    phone.shows("Copy all of it, including the #").await;

    // ── one at a time: the newest counts, and closing its panel ends it ──
    let other = laptop.start(ClaudeStep::SignIn, None).await.unwrap();
    let (code, why) = phone.ended(&id).await;
    assert_eq!((code, why.as_str()), (None, "continued on another device"));
    laptop.shows("Paste code here if prompted > ").await;
    assert_eq!(phone.status(None).await.running, None);
    laptop
        .client
        .call(Request::TerminalClose { id: other.clone() })
        .await
        .unwrap();
    assert_eq!(laptop.ended(&other).await.0, None);
    assert_eq!(laptop.status(None).await.running, None);

    // ── it asks more than one thing, each answered by the person ─────────
    stand_in.set("mode", "asks");
    let id = phone.start(ClaudeStep::SignIn, None).await.unwrap();
    phone.shows("Which organization").await;
    phone.types(&id, "2\r").await;
    phone.shows("Using organization 2.").await;
    phone.types(&id, &format!("{CODE}\r")).await;
    assert_eq!(phone.ended(&id).await.0, Some(0));
    stand_in.set("ends-at", "\"2027-03-01T10:00:00.000Z\"");
    let info = phone.status(None).await;
    assert!(info.signed_in, "{info:?}");
    assert_eq!((info.next, info.running), (None, None));
    assert_eq!(info.plan.as_deref(), Some("max"));
    assert_eq!(info.ends_at, Some(1_803_895_200_000));

    // ── it ends without a sign-in: its last words stay, and again ────────
    stand_in.unset("signed-in");
    stand_in.set("mode", "offline");
    let id = phone.start(ClaudeStep::SignIn, None).await.unwrap();
    phone.shows("Check your internet connection.").await;
    assert_eq!(phone.ended(&id).await.0, Some(1));
    assert_eq!(phone.status(None).await.next, Some(ClaudeStep::SignIn));

    // ── a web browser may too; and nobody has to be there at the end ─────
    stand_in.unset("mode");
    let (conn, rx) = engine.terminal_conn(&browser_id, false);
    let v = engine
        .terminal_request(setup(ClaudeStep::SignIn, None), &conn)
        .await
        .unwrap();
    let t: TerminalInfo = serde_json::from_value(v).unwrap();
    engine
        .terminal_request(
            Request::TerminalInput {
                id: t.id.clone(),
                data: format!("{CODE}\r"),
            },
            &conn,
        )
        .await
        .unwrap();
    drop((conn, rx));
    let known = || async {
        let v = engine
            .handle(
                Request::ClaudeCodeStatus {
                    refresh: false,
                    provider: None,
                },
                None,
            )
            .await
            .unwrap();
        serde_json::from_value::<ClaudeCodeInfo>(v).unwrap()
    };
    wait_for("the server to notice the sign-in itself", async || {
        known().await.signed_in
    })
    .await;

    // ── another account signs in on its own, into its own folder ─────────
    let v = phone
        .client
        .call(Request::AddAccount {
            kind: ProviderKind::ClaudeCode,
            name: "Work".into(),
        })
        .await
        .unwrap();
    let work: ProviderInfo = serde_json::from_value(v).unwrap();
    let info = phone.status(Some(&work.id)).await;
    assert_eq!(info.next, Some(ClaudeStep::SignIn));
    let by_hand = info.by_hand.unwrap();
    assert!(
        by_hand.contains("CLAUDE_CONFIG_DIR") && by_hand.ends_with("claude auth login"),
        "{by_hand}"
    );
    let id = phone
        .start(ClaudeStep::SignIn, Some(&work.id))
        .await
        .unwrap();
    assert_eq!(phone.status(None).await.running, None);
    phone.types(&id, &format!("{CODE}\r")).await;
    assert_eq!(phone.ended(&id).await.0, Some(0));
    assert!(phone.status(Some(&work.id)).await.signed_in);
    let last = stand_in.read("ran");
    let last = last
        .lines()
        .rfind(|l| l.starts_with("auth login|"))
        .unwrap();
    assert!(last.ends_with(&work.id), "its own folder: {last}");
    assert!(
        phone
            .start(ClaudeStep::SignIn, Some("nobody"))
            .await
            .is_err()
    );

    // ── too old to sign in from here: the same installer brings it up ────
    stand_in.unset("signed-in");
    stand_in.set("version", "2.1.100");
    assert_eq!(phone.status(None).await.next, Some(ClaudeStep::Update));
    let id = phone.start(ClaudeStep::Update, None).await.unwrap();
    assert_eq!(phone.ended(&id).await.0, Some(0));
    assert_eq!(phone.status(None).await.next, Some(ClaudeStep::SignIn));

    // ── what this computer can't do is said, and not tried ───────────────
    let claude = root.join("home/.local/bin/claude");
    std::fs::rename(&claude, root.join("aside")).unwrap();
    std::fs::remove_file(root.join("bin/curl")).unwrap();
    let info = phone.status(None).await;
    assert_eq!(info.next, Some(ClaudeStep::Install));
    let why = info.blocked.unwrap();
    assert!(why.contains("curl"), "{why}");
    let e = phone.start(ClaudeStep::Install, None).await.unwrap_err();
    assert_eq!(e.message, why);
    std::fs::rename(root.join("aside"), &claude).unwrap();

    // ── signed out, the device's sign-in ends with it ────────────────────
    assert_eq!(phone.status(None).await.next, Some(ClaudeStep::SignIn));
    let before = stand_in.sign_ins();
    stand_in.set("mode", "hangs");
    phone.start(ClaudeStep::SignIn, None).await.unwrap();
    wait_for("the stand-in to run", async || {
        stand_in.sign_ins() == before + 1
    })
    .await;
    laptop
        .client
        .call(Request::RevokeDevice {
            id: phone_id.clone(),
        })
        .await
        .unwrap();
    let (conn, _rx) = engine.terminal_conn(&phone_id, true);
    let e = engine
        .terminal_request(
            Request::TerminalInput {
                id: t.id,
                data: "x".into(),
            },
            &conn,
        )
        .await
        .unwrap_err();
    assert!(e.message.contains("isn't open"), "{e:?}");

    // ── only these, ever; and nothing of it anywhere ─────────────────────
    for line in stand_in.read("ran").lines() {
        let args = line.split('|').next().unwrap();
        assert!(
            ["--version", "auth status", "auth login"].contains(&args),
            "{line}"
        );
    }
    let mut everywhere = vec![
        (
            "the logs".to_string(),
            String::from_utf8_lossy(&logs.0.lock()).into_owned(),
        ),
        ("the events".to_string(), bus_seen.lock().join("\n")),
    ];
    let mut folders = vec![server_dir];
    while let Some(dir) = folders.pop() {
        for entry in std::fs::read_dir(&dir).unwrap().flatten() {
            let path = entry.path();
            if entry.file_type().unwrap().is_dir() {
                folders.push(path);
            } else if let Ok(bytes) = std::fs::read(&path) {
                everywhere.push((
                    path.display().to_string(),
                    String::from_utf8_lossy(&bytes).into_owned(),
                ));
            }
        }
    }
    assert!(everywhere.len() > 4, "the server's files were read");
    for (place, text) in &everywhere {
        for word in [
            CODE,
            "not-a-real-state",
            "oauth/authorize",
            "Paste code here",
            "Using organization",
            "terminal_output",
        ] {
            assert!(!text.contains(word), "{place} has {word:?}");
        }
    }
}
