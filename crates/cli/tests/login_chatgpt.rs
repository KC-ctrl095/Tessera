//! `tessera login chatgpt` in a terminal, with stand-ins for OpenAI and for
//! this computer's browser and an empty private home: the browser when there
//! is one, else a code, and nothing secret on the screen either way.
#![cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::Duration;

use base64::Engine;
use serde_json::{Value, json};
use tessera_core::pty::{Spawned, Start, spawn};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

mod at_a_terminal;
use at_a_terminal::{ended_well, until};

/// What the made-up OpenAI was asked.
#[derive(Default)]
struct Asked {
    /// The person typed the code in.
    typed: AtomicBool,
    codes: AtomicUsize,
    tokens: AtomicUsize,
}

fn answer(asked: &Asked, path: &str) -> (u16, Value) {
    match path {
        "/api/accounts/deviceauth/usercode" => {
            asked.codes.fetch_add(1, Ordering::SeqCst);
            (
                200,
                json!({"user_code": "ABCD-1234", "device_auth_id": "SECRETMARK-1", "interval": "1"}),
            )
        }
        "/api/accounts/deviceauth/token" if asked.typed.load(Ordering::SeqCst) => (
            200,
            json!({"authorization_code": "SECRETMARK-2", "code_challenge": "c", "code_verifier": "SECRETMARK-3"}),
        ),
        "/api/accounts/deviceauth/token" => (
            403,
            json!({"error": {"code": "deviceauth_authorization_pending"}}),
        ),
        "/oauth/token" => {
            asked.tokens.fetch_add(1, Ordering::SeqCst);
            let claims = json!({
                "exp": 4_000_000_000_u64,
                "email": "person@example.test",
                "https://api.openai.com/auth": {
                    "chatgpt_account_id": "account-1", "chatgpt_plan_type": "plus",
                },
            });
            let middle =
                base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(claims.to_string());
            let token = format!("made-up.{middle}.SECRETMARK");
            (
                200,
                json!({"access_token": token, "id_token": token, "refresh_token": "SECRETMARK-4"}),
            )
        }
        "/backend-api/codex/models" => (
            200,
            json!({"models": [{"slug": "gpt-made-up", "display_name": "GPT Made Up", "context_window": 100_000, "visibility": "list", "supported_in_api": true, "priority": 1}]}),
        ),
        _ => (404, json!({})),
    }
}

/// One request: its first line and everything it brought.
async fn read_request(from: &mut TcpStream) -> Option<String> {
    let mut all = Vec::new();
    let mut buf = [0; 4096];
    loop {
        let n = from.read(&mut buf).await.ok().filter(|n| *n > 0)?;
        all.extend_from_slice(&buf[..n]);
        let text = String::from_utf8_lossy(&all);
        if let Some((head, body)) = text.split_once("\r\n\r\n") {
            let length = head
                .lines()
                .find_map(|l| {
                    l.to_ascii_lowercase()
                        .strip_prefix("content-length:")?
                        .trim()
                        .parse()
                        .ok()
                })
                .unwrap_or(0);
            if body.len() >= length {
                return Some(text.into_owned());
            }
        }
    }
}

async fn openai() -> (String, Arc<Asked>) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = format!("http://{}", listener.local_addr().unwrap());
    let asked = Arc::<Asked>::default();
    let made = asked.clone();
    tokio::spawn(async move {
        while let Ok((mut from, _)) = listener.accept().await {
            let made = made.clone();
            tokio::spawn(async move {
                let Some(request) = read_request(&mut from).await else {
                    return;
                };
                let path = request.split_whitespace().nth(1).unwrap_or_default();
                let (status, body) = answer(&made, path.split('?').next().unwrap_or_default());
                let body = body.to_string();
                let _ = from
                    .write_all(
                        format!("HTTP/1.1 {status} Made\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}", body.len()).as_bytes(),
                    )
                    .await;
            });
        }
    });
    (at, asked)
}

struct Place {
    root: tempfile::TempDir,
}

impl Place {
    /// Its only program is a browser that writes down which page it got.
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        for dir in ["home", "bin", "data"] {
            std::fs::create_dir(root.path().join(dir)).unwrap();
        }
        let opener = if cfg!(target_os = "macos") {
            "bin/open"
        } else {
            "bin/xdg-open"
        };
        let browser = root.path().join(opener);
        std::fs::write(&browser, "#!/bin/sh\nprintf %s \"$1\" > \"$HOME/opened\"\n").unwrap();
        std::fs::set_permissions(&browser, PermissionsExt::from_mode(0o755)).unwrap();
        Self { root }
    }

    fn path(&self, name: &str) -> PathBuf {
        self.root.path().join(name)
    }

    fn start(&self, openai: &str, here: (&str, &str)) -> Spawned {
        let env = [
            ("HOME", self.path("home")),
            ("PATH", self.path("bin")),
            ("TERM", "xterm-256color".into()),
            ("XDG_CONFIG_HOME", self.path("home/config")),
            ("XDG_DATA_HOME", self.path("home/data")),
            ("XDG_CACHE_HOME", self.path("home/cache")),
            ("TESSERA_TEST_OPENAI", openai.into()),
            (here.0, here.1.into()),
        ];
        let mut args = vec!["--local".into(), "--home".into(), self.path("data").into()];
        args.extend(["login", "chatgpt"].map(Into::into));
        spawn(Start {
            program: env!("CARGO_BIN_EXE_tessera").into(),
            args,
            cwd: self.path("home"),
            env: env.into_iter().map(|(k, v)| (k.into(), v.into())).collect(),
            // Wide: an address stays in one line.
            cols: 900,
            rows: 40,
            sandbox: None,
        })
        .unwrap()
    }
}

fn part<'a>(address: &'a str, name: &str) -> &'a str {
    let (_, query) = address.split_once('?').unwrap();
    query
        .split('&')
        .find_map(|p| p.strip_prefix(name)?.strip_prefix('='))
        .unwrap_or_else(|| panic!("no {name} in the address"))
}

/// The browser follows OpenAI's page back to this computer.
async fn back(port: u16, query: &str) -> String {
    let mut to = TcpStream::connect(("127.0.0.1", port)).await.unwrap();
    let ask = format!(
        "GET /auth/callback?{query} HTTP/1.1\r\nhost: 127.0.0.1:{port}\r\nconnection: close\r\n\r\n"
    );
    to.write_all(ask.as_bytes()).await.unwrap();
    let mut page = String::new();
    to.read_to_string(&mut page).await.unwrap();
    page
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn the_browser_here_leads_back_to_the_terminal() {
    let (openai, asked) = openai().await;
    let place = Place::new();
    // (Another test may be holding both ports for a moment.)
    for _ in 0..60 {
        if tessera_signin::WayBack::listen().await.is_ok() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    let (mut run, mut screen) = (place.start(&openai, ("DISPLAY", ":none")), String::new());
    until(&mut run, &mut screen, "Waiting for you").await;
    let page = std::fs::read_to_string(place.path("home/opened")).unwrap();
    assert!(
        page.starts_with(&format!("{openai}/oauth/authorize?")),
        "{page}"
    );
    assert_eq!(part(&page, "originator"), "tessera");
    assert_eq!(part(&page, "code_challenge_method"), "S256");
    let to = part(&page, "redirect_uri");
    let port = tessera_signin::PORTS
        .into_iter()
        .find(|p| to.contains(&p.to_string()))
        .unwrap();

    // Another page of this browser: refused, and it ends nothing.
    let other = back(port, "code=SECRETMARK-5&state=not-this-one").await;
    assert!(!other.starts_with("HTTP/1.1 200"), "{other}");
    assert_eq!(asked.tokens.load(Ordering::SeqCst), 0);

    let query = format!("code=SECRETMARK-6&state={}", part(&page, "state"));
    let done = back(port, &query).await;
    assert!(done.contains("go back to Tessera"), "{done}");
    until(&mut run, &mut screen, "gpt-made-up").await;
    assert!(ended_well(run, &mut screen).await, "{screen}");
    assert!(
        screen.contains("Signed in as person@example.test · Plus"),
        "{screen}"
    );
    assert_eq!(asked.tokens.load(Ordering::SeqCst), 1);
    assert_eq!(asked.codes.load(Ordering::SeqCst), 0, "no code was needed");
    assert!(!screen.contains("SECRETMARK"), "{screen}");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn over_ssh_a_code_does_it() {
    let (openai, asked) = openai().await;
    let place = Place::new();
    let over_ssh = ("SSH_CONNECTION", "192.0.2.1 50000 192.0.2.2 22");
    let (mut run, mut screen) = (place.start(&openai, over_ssh), String::new());
    until(&mut run, &mut screen, "ABCD-1234").await;
    until(&mut run, &mut screen, "Waiting for you").await;
    assert!(!place.path("home/opened").exists());
    assert_eq!(asked.tokens.load(Ordering::SeqCst), 0);
    asked.typed.store(true, Ordering::SeqCst);
    until(&mut run, &mut screen, "gpt-made-up").await;
    assert!(ended_well(run, &mut screen).await, "{screen}");
    assert!(
        screen.contains("Signed in as person@example.test · Plus"),
        "{screen}"
    );
    assert_eq!(asked.tokens.load(Ordering::SeqCst), 1);
    assert!(!screen.contains("SECRETMARK"), "{screen}");
}
