//! `tessera login claude` in a terminal, with stand-ins for Anthropic's
//! installer and for Claude Code (those of the server's tests) and an empty
//! private home: what is missing is offered, Claude Code's own sign-in gets
//! this terminal, and only what it says about itself afterwards counts.
#![cfg(unix)]
use std::os::unix::fs::{PermissionsExt, symlink};
use std::path::{Path, PathBuf};

use tessera_core::pty::{Spawned, Start, spawn};

mod at_a_terminal;
use at_a_terminal::{ended_well, until};

struct Place {
    root: tempfile::TempDir,
}

impl Place {
    fn new() -> Self {
        let root = tempfile::tempdir().unwrap();
        for dir in ["home", "bin", "fixtures", "data"] {
            std::fs::create_dir(root.path().join(dir)).unwrap();
        }
        let at = Self { root };
        // Only what the stand-ins need: never a real `claude` or `curl`.
        let real = std::env::var_os("PATH").unwrap();
        for name in [
            "bash", "env", "cat", "cp", "chmod", "mkdir", "rm", "sleep", "sort", "dirname",
            "readlink",
        ] {
            let found = std::env::split_paths(&real)
                .map(|d| d.join(name))
                .find(|p| p.is_file())
                .unwrap_or_else(|| panic!("{name} isn't on the PATH"));
            symlink(found, at.path("bin").join(name)).unwrap();
        }
        let from = Path::new(env!("CARGO_MANIFEST_DIR")).join("../server/tests/fixtures");
        for name in ["claude-stand-in.sh", "curl-stand-in.sh"] {
            let to = at.path("fixtures").join(name);
            std::fs::copy(from.join(name), &to).unwrap();
            std::fs::set_permissions(&to, PermissionsExt::from_mode(0o755)).unwrap();
        }
        symlink(
            at.path("fixtures").join("curl-stand-in.sh"),
            at.path("bin").join("curl"),
        )
        .unwrap();
        at
    }

    fn path(&self, name: &str) -> PathBuf {
        self.root.path().join(name)
    }

    /// How often Claude Code's sign-in ran.
    fn sign_ins(&self) -> usize {
        std::fs::read_to_string(self.path("home/stand-in/ran"))
            .unwrap_or_default()
            .lines()
            .filter(|l| l.starts_with("auth login"))
            .count()
    }

    fn start(&self) -> Spawned {
        self.start_with(&[])
    }

    fn start_with(&self, more: &[(&str, &str)]) -> Spawned {
        let env = [
            ("HOME", self.path("home")),
            ("PATH", self.path("bin")),
            ("TERM", "xterm-256color".into()),
            ("XDG_CONFIG_HOME", self.path("home/config")),
            ("XDG_DATA_HOME", self.path("home/data")),
            ("XDG_CACHE_HOME", self.path("home/cache")),
        ];
        let mut args = vec!["--local".into(), "--home".into(), self.path("data").into()];
        args.extend(["login", "claude"].map(Into::into));
        spawn(Start {
            program: env!("CARGO_BIN_EXE_tessera").into(),
            args,
            cwd: self.path("home"),
            env: env
                .into_iter()
                .map(|(k, v)| (k.into(), v.into()))
                .chain(more.iter().map(|(k, v)| (k.into(), v.into())))
                .collect(),
            cols: 100,
            rows: 30,
            sandbox: None,
        })
        .unwrap()
    }
}

async fn press(at: &mut Spawned, keys: &str) {
    at.pty.write_all(keys.as_bytes()).await.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn it_is_installed_and_signed_in_with_two_answers() {
    let place = Place::new();

    // Said no: the command to run by hand, and nothing was fetched.
    let (mut run, mut screen) = (place.start(), String::new());
    until(&mut run, &mut screen, "[Y/n]").await;
    press(&mut run, "n\r").await;
    until(&mut run, &mut screen, "claude.ai/install.sh | bash").await;
    assert!(ended_well(run, &mut screen).await, "{screen}");
    assert!(!place.path("home/stand-in/downloads").exists());

    // No internet: the installer's words, then that it didn't finish.
    std::fs::create_dir_all(place.path("home/stand-in")).unwrap();
    std::fs::write(place.path("home/stand-in/download"), "fails").unwrap();
    let (mut run, mut screen) = (place.start(), String::new());
    until(&mut run, &mut screen, "[Y/n]").await;
    press(&mut run, "\r").await;
    until(&mut run, &mut screen, "Could not resolve host").await;
    until(&mut run, &mut screen, "didn't finish").await;
    assert!(!ended_well(run, &mut screen).await, "{screen}");
    assert_eq!(place.sign_ins(), 0);

    // The whole way: Enter, then what Anthropic's page gives.
    std::fs::write(place.path("home/stand-in/download"), "well").unwrap();
    let (mut run, mut screen) = (place.start(), String::new());
    until(&mut run, &mut screen, "[Y/n]").await;
    press(&mut run, "\r").await;
    until(&mut run, &mut screen, "Paste code here if prompted").await;
    press(&mut run, "half\r").await;
    until(&mut run, &mut screen, "full code").await;
    press(&mut run, "made-up#code\r").await;
    until(&mut run, &mut screen, "Ready: ").await;
    assert!(ended_well(run, &mut screen).await, "{screen}");
    assert_eq!(place.sign_ins(), 1);

    // Again: there is nothing left to do, and nothing is asked. The same on a
    // computer without a command sandbox, like Windows and macOS.
    for more in [&[][..], &[("TESSERA_TEST_LANDLOCK_ABI", "-1")]] {
        let (mut run, mut screen) = (place.start_with(more), String::new());
        until(&mut run, &mut screen, "Ready: ").await;
        assert!(ended_well(run, &mut screen).await, "{screen}");
        assert!(!screen.contains("[Y/n]") && place.sign_ins() == 1);
    }
}
