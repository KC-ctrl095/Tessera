//! After an update the new program is on trial, whoever started it: these
//! tests are that "whoever", with the real program and the notes an update
//! leaves (docs/UPDATES.md). The version before is a small script here that
//! writes down that it runs.
#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

const CURRENT: &str = env!("CARGO_PKG_VERSION");

struct Home(tempfile::TempDir);

impl Home {
    fn new() -> Self {
        let home = Self(tempfile::tempdir().unwrap());
        std::fs::create_dir_all(home.at("bin")).unwrap();
        std::fs::create_dir_all(home.at("data/updates")).unwrap();
        // A program of its own: an update moves it.
        let made = env!("CARGO_BIN_EXE_tessera");
        std::fs::hard_link(made, home.program())
            .or_else(|_| std::fs::copy(made, home.program()).map(drop))
            .unwrap();
        // A copy can't be started while a command another test begins just now still holds it open for writing.
        for _ in 0..200 {
            match Command::new(home.program()).arg("--version").output() {
                Err(e) if e.kind() == std::io::ErrorKind::ExecutableFileBusy => {
                    std::thread::sleep(std::time::Duration::from_millis(10));
                }
                _ => break,
            }
        }
        home
    }

    fn at(&self, name: &str) -> PathBuf {
        self.0.path().join(name)
    }

    fn program(&self) -> PathBuf {
        self.at("bin/tessera")
    }

    /// The version before: it says `version`, or that it was started.
    fn previous(&self, version: &str) {
        let file = self.at("bin/tessera.previous");
        std::fs::write(
            &file,
            format!(
                "#!/bin/sh\n[ \"$1\" = --version ] && echo 'tessera {version}' && exit\necho \"$$ $*\" > '{}'\n",
                self.at("ran").display()
            ),
        )
        .unwrap();
        std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn note(&self, note: serde_json::Value) {
        let mut all = serde_json::json!({ "program": self.program(), "at": 1 });
        all.as_object_mut()
            .unwrap()
            .extend(note.as_object().unwrap().clone());
        std::fs::write(self.at("data/updates/pending.json"), all.to_string()).unwrap();
    }

    fn read(&self, name: &str) -> Option<serde_json::Value> {
        let bytes = std::fs::read(self.at("data/updates").join(name)).ok()?;
        serde_json::from_slice(&bytes).ok()
    }

    fn tessera(&self, args: &[&str]) -> Command {
        let mut c = Command::new(self.program());
        c.arg("--home")
            .arg(self.at("data"))
            .args(args)
            .env("XDG_CONFIG_HOME", self.at("x"))
            .env("XDG_DATA_HOME", self.at("x"))
            .env("XDG_CACHE_HOME", self.at("x"))
            .env_remove("TESSERA")
            .stdin(Stdio::null());
        c
    }

    /// `serve` with an address nobody can listen on: it ends by itself.
    fn serve_in_vain(&self) -> (u32, std::process::Output) {
        let child = self
            .tessera(&["serve", "--bind", "nonsense", "--no-scheduler"])
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        (child.id(), child.wait_with_output().unwrap())
    }
}

fn text(p: &Path) -> String {
    std::fs::read_to_string(p).unwrap_or_default()
}

#[test]
fn a_new_version_that_fails_three_times_gives_way_to_the_one_before() {
    let home = Home::new();
    home.previous("0.0.1");
    home.note(serde_json::json!({ "version": CURRENT, "from": "0.0.1" }));
    let (pid, out) = home.serve_in_vain();
    let said = String::from_utf8_lossy(&out.stderr).into_owned();
    // The one before runs, with the same arguments, in the same process: who
    // started it saw one program all along.
    let ran = text(&home.at("ran"));
    assert!(ran.starts_with(&format!("{pid} ")), "{ran:?} {said}");
    assert!(ran.contains("serve --bind nonsense"), "{ran:?}");
    assert_eq!(out.status.code(), Some(0), "{said}");
    assert!(text(&home.program()).starts_with("#!/bin/sh"));
    assert!(!home.at("bin/tessera.previous").exists());
    // Three starts, and what it said goes into the note for the one before.
    assert_eq!(said.matches("for the first time").count(), 3, "{said}");
    let note = home.read("pending.json").unwrap();
    let why = note["back"].as_str().unwrap();
    assert!(why.contains("0.0.1 runs again"), "{why}");
    assert!(why.contains("nonsense"), "{why}");
}

#[test]
fn the_one_before_says_why_it_is_back() {
    let home = Home::new();
    home.note(serde_json::json!({
        "version": "99.0.0", "from": CURRENT, "starts": 3, "back": "It didn't work.", "by_itself": true,
    }));
    home.serve_in_vain();
    let last = home.read("last.json").unwrap();
    assert_eq!(last["ok"], false, "{last}");
    assert_eq!(last["version"], "99.0.0");
    assert_eq!(last["message"], "It didn't work.");
    assert_eq!(last["by_itself"], true);
    assert!(home.read("pending.json").is_none());
}

/// Another version was put there by hand since: the note is nobody's.
#[test]
fn a_note_about_other_versions_is_thrown_away() {
    let home = Home::new();
    home.previous("0.0.1");
    home.note(serde_json::json!({ "version": "99.0.0", "from": "98.0.0", "starts": 3 }));
    home.serve_in_vain();
    assert!(home.read("pending.json").is_none());
    assert!(home.read("last.json").is_none());
    assert!(!home.at("ran").exists() && home.at("bin/tessera.previous").exists());
}

#[test]
fn an_agents_command_installs_nothing() {
    let home = Home::new();
    let out = home
        .tessera(&["update", "--yes"])
        .env("TESSERA", "1")
        // (Were it to ask, nobody answers there.)
        .env("TESSERA_UPDATE_SOURCE", "http://127.0.0.1:9")
        .env("TESSERA_UPDATE_KEY", "")
        .output()
        .unwrap();
    assert_ne!(out.status.code(), Some(0));
    let said = String::from_utf8_lossy(&out.stderr).into_owned();
    assert!(said.contains("only you install a new version"), "{said}");
}

#[test]
fn an_agents_command_offers_the_apps_nothing() {
    let home = Home::new();
    for args in [["updates", "add", "setup.exe"], ["updates", "remove", "x"]] {
        let out = home.tessera(&args).env("TESSERA", "1").output().unwrap();
        assert_ne!(out.status.code(), Some(0));
        let said = String::from_utf8_lossy(&out.stderr).into_owned();
        assert!(said.contains("only you offer your apps a build"), "{said}");
    }
    // Looking is fine.
    let out = home
        .tessera(&["updates", "list"])
        .env("TESSERA", "1")
        .output()
        .unwrap();
    assert_eq!(out.status.code(), Some(0));
}
