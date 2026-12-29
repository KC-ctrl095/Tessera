//! Starting again, so that the program now lying in its place runs.
//!
//! Under systemd through systemd: it ends what this service still runs and
//! reads its unit file anew. Everywhere else (a terminal, a container's
//! command, launchd, the desktop app, a system service without the right to
//! restart itself) in place: the same process runs the program again with
//! what it was started with, so whoever started it goes on waiting for it
//! and never sees it end.

use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::Duration;

/// This process ends to run this program.
static LEAVING: OnceLock<PathBuf> = OnceLock::new();

/// `main` runs this once everything has come to rest ([`in_place`]).
pub fn leaving() -> Option<&'static Path> {
    LEAVING.get().map(PathBuf::as_path)
}

/// Said by whoever stops the server or machine to start it again in place.
/// It gets as long to come to rest as systemd would give it.
pub fn leave(program: &Path) {
    let program = program.to_path_buf();
    let _ = LEAVING.set(program.clone());
    let _ = std::thread::Builder::new()
        .name("tessera-again".into())
        .spawn(move || {
            std::thread::sleep(Duration::from_secs(25));
            tracing::warn!("still not at rest: starting again anyway");
            in_place(&program);
        });
}

/// The systemd service this process is the main one of.
#[derive(Debug, Clone, PartialEq)]
pub struct Unit {
    pub name: String,
    /// The user's own systemd runs it, not the system's.
    pub user: bool,
}

#[cfg(target_os = "linux")]
impl Unit {
    /// Found out from where this process runs, and only if starting it again
    /// is sure to bring this very program back.
    pub fn mine() -> Option<Self> {
        if !Path::new("/run/systemd/system").exists() {
            return None;
        }
        let own = std::fs::read_to_string("/proc/self/cgroup").ok()?;
        let own = own
            .lines()
            .find_map(|l| l.strip_prefix("0::"))
            // Before cgroup v2, systemd's own tree.
            .or_else(|| {
                own.lines()
                    .find_map(|l| l.split_once(":name=systemd:").map(|x| x.1))
            })?;
        let (name, user) = crate::groups::unit_of(own).filter(|(n, _)| n.ends_with(".service"))?;
        let unit = Self {
            name: name.into(),
            user,
        };
        let about = unit.ask(&["show", "--property=MainPID,LoadState", "--", &unit.name])?;
        let says = |line: String| about.lines().any(|l| l == line);
        (says(format!("MainPID={}", std::process::id())) && says("LoadState=loaded".into()))
            .then_some(unit)
    }

    fn systemctl(&self) -> Option<std::process::Command> {
        let mut c = std::process::Command::new(tessera_secure::system_program("systemctl")?);
        if self.user {
            c.arg("--user");
        }
        c.stdin(std::process::Stdio::null());
        Some(c)
    }

    pub(super) fn ask(&self, args: &[&str]) -> Option<String> {
        let out = self.systemctl()?.args(args).output().ok()?;
        out.status
            .success()
            .then(|| String::from_utf8_lossy(&out.stdout).into_owned())
    }

    /// The new program, once it stays, brings its unit up to date for the
    /// next start (what a unit needs is known in one place, `tessera service
    /// refresh-unit`). Units without that work too, so nothing depends on it.
    pub fn refresh(&self, program: &Path) {
        let Some(timeout) = tessera_secure::system_program("timeout") else {
            return;
        };
        let mut c = std::process::Command::new(timeout);
        // It asks systemd by itself.
        c.env("PATH", tessera_secure::system_path())
            .arg("20")
            .arg(program)
            .args(["service", "refresh-unit", &self.name]);
        if self.user {
            c.arg("--own");
        }
        let _ = c.stdin(std::process::Stdio::null()).output();
    }

    /// Have systemd stop and start it, without waiting: the stop is us.
    /// False: it may not, or can't.
    pub fn restart(&self) -> bool {
        self.systemctl().is_some_and(|mut c| {
            c.args(["--no-block", "--no-ask-password", "restart", "--"])
                .arg(&self.name)
                .output()
                .is_ok_and(|o| under_way(o.status))
        })
    }
}

/// Whether systemd took it on. In units from before `KillMode=mixed` its
/// first signal reaches everything of ours, also the one that asked for it,
/// maybe before that could say so: ended by a signal is a yes. (Starting
/// again in place as well, systemd would wait for a stop that never comes.)
#[cfg(target_os = "linux")]
pub(super) fn under_way(asked: std::process::ExitStatus) -> bool {
    asked.success() || asked.code().is_none()
}

/// Run `program` in this very process, with the arguments and environment it
/// was started with. Returns only if that is impossible.
pub fn in_place(program: &Path) {
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        end_children();
        let mut args = std::env::args_os();
        let mut c = std::process::Command::new(program);
        if let Some(name) = args.next() {
            c.arg0(name);
        }
        let e = c.args(args).exec();
        eprintln!("Tessera couldn't start again ({}): {e}", program.display());
    }
    #[cfg(not(unix))]
    let _ = program;
}

/// What this process still runs ends with it, as it does when systemd stops
/// a service: started again it would otherwise go on beside the new one, as
/// a child nobody looks after.
#[cfg(unix)]
fn end_children() {
    #[cfg(target_os = "linux")]
    {
        let children = || -> Vec<i32> {
            std::fs::read_dir("/proc/self/task")
                .into_iter()
                .flatten()
                .flatten()
                .filter_map(|t| std::fs::read_to_string(t.path().join("children")).ok())
                .flat_map(|c| {
                    c.split_whitespace()
                        .filter_map(|p| p.parse().ok())
                        .collect::<Vec<i32>>()
                })
                .collect()
        };
        for round in 0..60 {
            // SAFETY: plain calls; only this process's own children, which
            // keep their number until they are waited for here.
            while unsafe { libc::waitpid(-1, std::ptr::null_mut(), libc::WNOHANG) } > 0 {}
            let left = children();
            if left.is_empty() {
                break;
            }
            let signal = match round {
                0 => libc::SIGTERM,
                30.. => libc::SIGKILL,
                _ => 0,
            };
            for pid in left {
                unsafe { libc::kill(pid, signal) };
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}
