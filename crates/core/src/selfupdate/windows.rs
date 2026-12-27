//! Windows: the published setup replaces everything that lies in Tessera's
//! folder (app, server, this computer's machine), stops what runs from there
//! before and starts it again afterwards (`windows/hooks.nsh`).
//!
//! It ends this very process on its way, so somebody has to stay who sees
//! that Tessera comes back whatever becomes of the setup: a copy of this
//! program outside that folder ([`see_through`], `tessera service
//! run-setup`). The note and the outcome are the same as everywhere; there
//! is nothing to put back, the setup keeps no version before.

use std::path::Path;

use tessera_proto::{ByHand, UpdateWay};

use super::way::by_hand;

/// Where a setup writes down the folder it installed into (per user).
#[cfg(windows)]
const INSTALLED: &str = r"Software\Microsoft\Windows\CurrentVersion\Uninstall\Tessera";
#[cfg(windows)]
const APP: &str = "tessera-app.exe";
#[cfg(windows)]
const PROGRAM: &str = "tessera.exe";
/// Our copy that sees the setup through, and the setup, both in `updates`.
#[cfg(windows)]
const HELPER: &str = "tessera-update.exe";
#[cfg(windows)]
const SETUP: &str = "tessera-setup.exe";

/// The setup installs into the folder it noted: only if that is this one,
/// and its uninstaller lies here, does it replace this very program.
fn decide(folder: &Path, uninstaller: bool, noted: Option<&str>) -> UpdateWay {
    let plain = |s: &str| {
        s.trim()
            .trim_matches('"')
            .trim_start_matches(r"\\?\")
            .trim_end_matches(['\\', '/'])
            .to_lowercase()
    };
    let here = plain(&folder.to_string_lossy());
    if uninstaller && noted.is_some_and(|n| plain(n) == here) {
        return UpdateWay::Itself;
    }
    by_hand(ByHand::Unpacked, None)
}

/// `/S`: nothing to see (nobody may sit there); `/UPDATE`: over the version
/// that is there; `/R`: open the app again, for who had it open.
fn setup_args(app_open: bool) -> Vec<&'static str> {
    let mut args = vec!["/S", "/UPDATE"];
    if app_open {
        args.push("/R");
    }
    args
}

/// Whether the setup and the app bring this server (or machine) back, or it
/// has to be started again as it was started: `entry` is what Windows starts
/// at sign-in under the name the setup knows.
#[cfg(windows)]
fn comes_by_itself(folder: &Path, app_open: bool, entry: Option<&str>) -> bool {
    let launcher = folder.join("tessera-service.exe");
    let from_here = entry
        .map(crate::platform::split_windows_args)
        .and_then(|args| args.into_iter().next())
        .is_some_and(|p| p.eq_ignore_ascii_case(&launcher.to_string_lossy()));
    from_here || app_open
}

#[cfg(windows)]
pub use pc::*;

#[cfg(windows)]
mod pc {
    use std::path::PathBuf;
    use std::process::{Command, Stdio};
    use std::time::Duration;

    use tessera_release::{Problem, Signed, Source};

    use super::super::{Here, Pending, Role, Stopped, stopped};
    use super::*;
    use crate::platform::{once_let_go, windows as win};

    /// Longer than any setup takes (its own steps have limits too).
    const LIMIT: Duration = Duration::from_secs(12 * 60);
    /// A program just written is tried so many times more, so far apart.
    const HELD: (u32, Duration) = (10, Duration::from_secs(1));

    pub fn way(program: &Path) -> UpdateWay {
        let folder = program.parent().unwrap_or(Path::new(""));
        decide(
            folder,
            folder.join("uninstall.exe").is_file(),
            win::user_value(INSTALLED, "InstallLocation").as_deref(),
        )
    }

    /// A setup somebody else started (the app, a person) is at it now.
    fn at_work() -> bool {
        win::user_value(win::UPDATE_KEY, "Installer")
            .and_then(|p| p.trim().parse().ok())
            .is_some_and(win::alive)
    }

    /// A setup that was proven, and what it was then.
    #[derive(Debug)]
    pub struct Setup {
        pub path: PathBuf,
        pub size: u64,
        pub sha256: String,
    }

    /// Fetch and prove the setup. Nothing that runs is touched.
    pub async fn fetch(
        source: &Source,
        signed: &Signed,
        here: &Here,
        mut percent: impl FnMut(u8),
    ) -> Result<Setup, Stopped> {
        let release = &signed.release;
        let file = release.file(&tessera_release::desktop_platform())?;
        std::fs::create_dir_all(&here.dir).map_err(Problem::from)?;
        let folder = here.program.parent().unwrap_or(Path::new(""));
        super::super::room(&here.dir, folder, file.size)?;
        percent(0);
        let part = here.dir.join(format!("{}{}", file.name, here.part()));
        tessera_release::download(source, release, file, &part, |have| {
            percent((have * 100 / file.size.max(1)).min(100) as u8);
        })
        .await?;
        let setup = here.dir.join(SETUP);
        crate::platform::put_in_place(&part, &setup).map_err(Problem::from)?;
        Ok(Setup {
            path: setup,
            size: file.size,
            sha256: file.sha256.clone(),
        })
    }

    /// Write the note and start the setup, seen through by a copy of this
    /// program. Its process.
    pub fn start(
        here: &Here,
        setup: &Setup,
        version: &str,
        by_itself: bool,
        computers: bool,
    ) -> Result<u32, Stopped> {
        if at_work() {
            return Err(stopped("Another setup of Tessera is running right now."));
        }
        let folder = here.program.parent().unwrap_or(Path::new(""));
        let helper = here.dir.join(HELPER);
        std::fs::copy(&here.program, &helper).map_err(Problem::from)?;
        let app_open = win::runs_from(&folder.join(APP));
        let mut args: Vec<String> = ["service", "run-setup", "--setup"].map(String::from).into();
        args.push(setup.path.display().to_string());
        args.push("--size".into());
        args.push(setup.size.to_string());
        args.push("--sha256".into());
        args.push(setup.sha256.clone());
        args.push("--folder".into());
        args.push(folder.display().to_string());
        if app_open {
            args.push("--app".into());
        }
        let entry = win::run_entry(match here.role {
            Role::Server => "Tessera",
            Role::Node => "Tessera machine",
        });
        if !comes_by_itself(folder, app_open, entry.as_deref()) {
            args.push("--".into());
            args.extend(std::env::args().skip(1));
        }
        here.note(&Pending {
            version: version.into(),
            from: env!("CARGO_PKG_VERSION").into(),
            program: here.program.clone(),
            at: crate::util::now_ms(),
            by_itself,
            computers,
            shared: false,
            sha256: None,
            starts: 0,
            trouble: None,
            back: None,
        })
        .map_err(|e| stopped(format!("The update couldn't be noted: {e}")))?;
        once_let_go(HELD.0, HELD.1, || win::spawn_detached(&helper, &args, &[])).map_err(|e| {
            here.forget();
            stopped(format!("The setup didn't start: {e}"))
        })
    }

    /// The setup ends this process on its way: getting to the end of this
    /// means that it didn't.
    pub async fn wait(here: &Here, helper: u32) -> Stopped {
        let until = tokio::time::Instant::now() + LIMIT;
        while win::alive(helper) && tokio::time::Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(500)).await;
        }
        here.forget();
        stopped(format!(
            "The setup ended without changing anything, so {} still runs.",
            env!("CARGO_PKG_VERSION")
        ))
    }

    fn quietly(program: &Path) -> Command {
        let mut c = Command::new(program);
        // (Never `output`: what these start goes on running and would keep
        // its end open.)
        c.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        c
    }

    /// Run the setup to its end, then see that what ran before runs again:
    /// the startup entries (the setup puts them back itself, unless it was
    /// cut short), the app, and `again`, a Tessera nobody else starts.
    pub fn see_through(setup: &Setup, folder: &Path, app: bool, again: &[String]) -> bool {
        win::keep_std_handles_private();
        // Looked at once more, and held as it is while it runs: some time
        // has gone by since it was proven.
        let ended =
            crate::updates::held(&setup.path, setup.size, &setup.sha256).and_then(|_held| {
                once_let_go(HELD.0, HELD.1, || {
                    quietly(&setup.path)
                        .args(setup_args(app))
                        .current_dir(setup.path.parent().unwrap_or(folder))
                        .status()
                })
                .map_err(|e| e.to_string())
            });
        let went_well = ended.as_ref().is_ok_and(|s| s.success());
        if !went_well {
            tracing::warn!("the setup: {ended:?}");
        }
        let program = folder.join(PROGRAM);
        for _ in 0..3 {
            let back = quietly(&program)
                .args(["service", "restore-update"])
                .status();
            if back.is_ok_and(|s| s.success()) {
                break;
            }
            std::thread::sleep(Duration::from_secs(5));
        }
        let own = folder.join(APP);
        if app && !went_well && !win::runs_from(&own) {
            let _ = win::spawn_detached(&own, &[], &[]);
        }
        if !again.is_empty() && !win::runs_from(&program) {
            let _ = win::spawn_detached(&program, again, &[]);
        }
        let _ = std::fs::remove_file(&setup.path);
        went_well
    }

    impl Here {
        /// What the last setup was run with.
        pub(in super::super) fn tidy_setup(&self) {
            for file in [HELPER, SETUP] {
                let _ = std::fs::remove_file(self.dir.join(file));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_what_the_setup_put_there_is_updated_by_it() {
        let folder = Path::new(r"C:\Users\kim\AppData\Local\Tessera");
        // (As the setup writes it: in quotes.)
        let noted = Some(r#""C:\Users\Kim\AppData\Local\Tessera""#);
        assert_eq!(decide(folder, true, noted), UpdateWay::Itself);
        // Unpacked from the archive; its folder deleted from the registry;
        // a second Tessera beside the one the setup made.
        for (uninstaller, noted) in [(false, noted), (true, None), (true, Some(r"D:\Tessera"))] {
            let UpdateWay::ByHand { command, .. } = decide(folder, uninstaller, noted) else {
                panic!("{uninstaller} {noted:?}");
            };
            assert!(command.unwrap().contains("install.ps1"));
        }
    }

    #[test]
    fn the_app_opens_again_for_who_had_it_open() {
        assert_eq!(setup_args(false), ["/S", "/UPDATE"]);
        assert_eq!(setup_args(true), ["/S", "/UPDATE", "/R"]);
    }

    #[cfg(windows)]
    #[test]
    fn a_server_nobody_else_starts_is_started_as_it_was() {
        let folder = Path::new(r"C:\Tessera");
        let entry = r#""C:\Tessera\tessera-service.exe" --log x serve"#;
        assert!(comes_by_itself(folder, false, Some(entry)));
        assert!(comes_by_itself(folder, true, None));
        assert!(!comes_by_itself(folder, false, None));
        let other = r#""D:\Tessera\tessera-service.exe" --log x serve"#;
        assert!(!comes_by_itself(folder, false, Some(other)));
    }
}
