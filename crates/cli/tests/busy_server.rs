//! A server that runs but doesn't answer, because it has its hands full or
//! is still starting. No command may open its data beside it: a second
//! engine takes every chat at work for one a crash cut off, marks it
//! interrupted and clears away what its helpers work in. Here the "server"
//! is this test: it holds the data lock, and its address takes connections
//! and says nothing.
#![cfg(unix)]

use std::net::TcpListener;
use std::os::fd::AsRawFd;
use std::path::Path;
use std::process::{Child, Command, Output, Stdio};
use std::time::{Duration, Instant};

use tessera_core::config::Paths;
use tessera_core::store::{SessionInternal, Store};
use tessera_proto::{SessionInfo, SessionStatus, Usage};

const CHAT: &str = "chat-at-work";

/// A data folder with one chat at work, and an AI nobody is asked for.
fn home() -> tempfile::TempDir {
    let home = tempfile::tempdir().unwrap();
    std::fs::write(
        home.path().join("config.toml"),
        "default_model = \"mock/m\"\n[agent]\nreview_interval = 0\n[[provider]]\nid = \"mock\"\nkind = \"openai_chat\"\nbase_url = \"http://127.0.0.1:9/v1\"\ndiscover = false\n[[provider.models]]\nid = \"m\"\ncontext_window = 32768\n",
    )
    .unwrap();
    let info: SessionInfo = serde_json::from_value(serde_json::json!({
        "id": CHAT,
        "title": "Plan the garden",
        "kind": "chat",
        "cwd": home.path(),
        "model": { "provider": "mock", "model": "m" },
        "thinking": "medium",
        "permission": "default",
        "status": "running",
        "created_at": 1,
        "updated_at": 1,
        "last_seq": 0,
        "usage": Usage::default(),
        "context": { "tokens": 0, "window": 32768, "compactions": 0 },
        "pinned": false,
        "archived": false,
        "preview": "",
    }))
    .unwrap();
    store(home.path())
        .put_session(&info, &SessionInternal::default())
        .unwrap();
    home
}

fn store(home: &Path) -> Store {
    Store::open(&Paths::at(home).db_file()).unwrap()
}

fn status(home: &Path) -> SessionStatus {
    store(home).get_session(CHAT).unwrap().unwrap().0.status
}

fn lock(home: &Path) -> std::fs::File {
    let file = std::fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(home.join("server.lock"))
        .unwrap();
    // SAFETY: a valid descriptor while `file` lives.
    assert_eq!(
        unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) },
        0
    );
    file
}

fn tessera(home: &Path, args: &[&str]) -> Child {
    Command::new(env!("CARGO_BIN_EXE_tessera"))
        .arg("--home")
        .arg(home)
        .args(args)
        .env("HOME", home)
        .env("XDG_CONFIG_HOME", home.join("x"))
        .env("XDG_DATA_HOME", home.join("x"))
        .env("XDG_CACHE_HOME", home.join("x"))
        .env_remove("TESSERA")
        .env_remove("TESSERA_BACKGROUND")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap()
}

fn said(out: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    )
}

#[test]
fn a_busy_server_keeps_its_data_to_itself() {
    let home = home();
    let held = lock(home.path());
    let silent = TcpListener::bind("127.0.0.1:0").unwrap();
    std::fs::write(
        home.path().join("server.json"),
        serde_json::json!({
            "pid": std::process::id(),
            "url": format!("http://{}", silent.local_addr().unwrap()),
            "key": "",
        })
        .to_string(),
    )
    .unwrap();

    // All at once: each waits a while for an answer.
    let began = Instant::now();
    let asked: Vec<(&[&str], Child)> = [
        &["sessions"][..],
        &["--local", "sessions"],
        &["run", "Hello"],
        &["service", "wind-down"],
        &["update", "--check"],
        &["doctor"],
    ]
    .map(|args| (args, tessera(home.path(), args)))
    .into();
    for (args, child) in asked {
        let out = child.wait_with_output().unwrap();
        let said = said(&out);
        assert!(said.contains("didn't answer"), "{args:?}: {said}");
        // `doctor` tells what it knows; the others couldn't do their work.
        assert_eq!(out.status.success(), args == ["doctor"], "{args:?}: {said}");
        assert!(!said.contains("safe to restart"), "{args:?}: {said}");
    }
    assert!(began.elapsed() < Duration::from_secs(90));
    assert_eq!(status(home.path()), SessionStatus::Running);

    // The server is gone (killed: what it wrote down about itself is still
    // there). Now the data is anybody's, and the chat was cut off.
    drop(held);
    let out = tessera(home.path(), &["sessions"])
        .wait_with_output()
        .unwrap();
    assert!(out.status.success(), "{}", said(&out));
    assert!(said(&out).contains("Plan the garden"), "{}", said(&out));
    assert_eq!(status(home.path()), SessionStatus::Interrupted);
}

#[test]
fn a_server_that_is_still_starting_is_waited_for() {
    let home = home();
    // It has the data and hasn't written down where it listens.
    let held = lock(home.path());
    let asked = tessera(home.path(), &["doctor"]);
    std::thread::sleep(Duration::from_secs(1));
    let port = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let bind = format!("127.0.0.1:{port}");
    let mut server = tessera(home.path(), &["serve", "--no-scheduler", "--bind", &bind]);
    std::thread::sleep(Duration::from_secs(1));
    drop(held);
    let out = asked.wait_with_output();
    let _ = server.kill();
    let server = server.wait_with_output().unwrap();
    let out = said(&out.unwrap());
    assert!(
        out.contains(&format!("Server memory (local server http://{bind}")),
        "{out}\n{}",
        said(&server)
    );
}
