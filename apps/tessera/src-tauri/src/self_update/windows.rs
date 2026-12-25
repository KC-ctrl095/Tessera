//! Windows: the published setup does it, for the app, the server and this
//! computer's machine together (windows/hooks.nsh stops them and starts them
//! again as they were). It shows a small window with its progress and asks
//! nothing: the person pressed Update. It closes this app when it is ready
//! to replace it, and opens the new one afterwards. Until then the app stays,
//! so whatever stops the setup before is said here.

/// `/P`: only its progress; `/UPDATE`: over the version that is there, its
/// shortcuts left alone; `/R`: open Tessera afterwards.
#[cfg_attr(not(windows), allow(dead_code))]
const ARGS: [&str; 3] = ["/P", "/UPDATE", "/R"];

/// Why this app can't be updated by the setup: it needs the folder a setup
/// made, or it would install a second Tessera beside this one.
fn refused(setup_made_it: bool, supported: bool) -> Option<String> {
    if !supported {
        Some("There is no setup for this kind of computer. Get the new version from the release page.".into())
    } else if !setup_made_it {
        Some(
            "This Tessera wasn't put here by its setup. Get the new version from the release page."
                .into(),
        )
    } else {
        None
    }
}

/// Windows didn't start the setup (its error number).
fn not_started(code: Option<i32>) -> String {
    match code {
        // Blocked by an administrator's rule or by Smart App Control.
        Some(1260 | 4551) => "Windows doesn't allow the setup on this computer. Ask whoever looks after it. Nothing was changed.".into(),
        // Found by the virus scanner.
        Some(225 | 226) => "Windows' virus protection stopped the setup. Nothing was changed.".into(),
        Some(32 | 33) => "Another program still holds the setup, most likely the virus scanner. Try again in a minute. Nothing was changed.".into(),
        Some(5) => "Windows didn't let the setup start. Nothing was changed.".into(),
        Some(code) => format!("The setup didn't start (Windows error {code}). Nothing was changed."),
        None => "The setup didn't start. Nothing was changed.".into(),
    }
}

/// The setup ended and this app is still here, so it didn't get as far as
/// replacing it (its exit code; NSIS: 1 closed by the person, 2 gave up).
fn not_finished(code: Option<i32>) -> String {
    match code {
        Some(1) => "The setup was closed. This is still the version before.".into(),
        _ => "The setup stopped before it was done. This is still the version before.".into(),
    }
}

#[cfg(windows)]
mod pc {
    use super::super::{NOW, Note, Stage, dir, fetch, progress, workshop};
    use super::*;
    use std::path::Path;
    use tauri::{AppHandle, Manager};
    use tessera_release::{File, Release, Source};

    pub fn why_not() -> Option<String> {
        let setup =
            std::env::current_exe().is_ok_and(|exe| exe.with_file_name("uninstall.exe").is_file());
        super::refused(setup, cfg!(target_arch = "x86_64"))
    }

    /// The server this app uses is the one in this app's own folder, running
    /// on this computer: by its key (not its address, which may lead through
    /// a tunnel) and by the program that runs it.
    pub async fn brings_server(app: &AppHandle) -> bool {
        #[derive(serde::Deserialize)]
        struct Lock {
            pid: u32,
        }
        let state = app.state::<crate::AppState>();
        let Some(id) = state.conn.lock().as_ref().map(|(id, _)| id.clone()) else {
            return false;
        };
        let key = {
            let cfg = state.config.lock();
            cfg.servers
                .iter()
                .find(|s| s.id == id)
                .map(|s| s.server_key.clone())
        };
        let Some(key) = key.filter(|k| !k.is_empty()) else {
            return false;
        };
        let Ok(own) = std::env::current_exe().map(|e| e.with_file_name("tessera.exe")) else {
            return false;
        };
        let running = crate::local_lock(app)
            .and_then(|l| std::fs::read(l).ok())
            .and_then(|b| serde_json::from_slice::<Lock>(&b).ok())
            .and_then(|l| crate::win::program_of(l.pid));
        running.is_some_and(|p| same(&p, &own))
            && crate::this_computers_key(&own).await == Some(key)
    }

    fn same(a: &std::path::Path, b: &std::path::Path) -> bool {
        match (a.canonicalize(), b.canonicalize()) {
            (Ok(a), Ok(b)) => a == b,
            _ => false,
        }
    }

    pub async fn install(
        app: &AppHandle,
        source: &Source,
        release: &Release,
        file: &File,
    ) -> Result<(), String> {
        let work = workshop(app).map_err(|e| e.to_string())?;
        let done = run(app, source, release, file, &work).await;
        // Still here: the setup is over, so is its file.
        let _ = std::fs::remove_dir_all(&work);
        done
    }

    /// The setup opens this app before it has ended itself: its file goes
    /// a moment later, unless the next update is under way by then.
    pub fn tidy(app: &AppHandle) {
        let gone = |work: &Path| !work.exists() || std::fs::remove_dir_all(work).is_ok();
        let Ok(work) = workshop(app) else { return };
        if work.exists() {
            std::thread::spawn(move || {
                for _ in 0..30 {
                    std::thread::sleep(std::time::Duration::from_secs(2));
                    if NOW.lock().is_some() || gone(&work) {
                        break;
                    }
                }
            });
        }
    }

    async fn run(
        app: &AppHandle,
        source: &Source,
        release: &Release,
        file: &File,
        work: &Path,
    ) -> Result<(), String> {
        let setup = work.join("tessera-setup.exe");
        fetch(app, source, release, file, &setup)
            .await
            .map_err(|e| e.to_string())?;
        progress(app, Stage::Installing, None);
        let dir = dir(app);
        let (size, hash) = (file.size, file.sha256.clone());
        Note::new(&release.version)
            .with_window(app)
            .write(&dir)
            .map_err(|e| e.to_string())?;
        let folder = work.to_path_buf();
        let ended = tauri::async_runtime::spawn_blocking(move || {
            // Nobody changes the file between this look at it and its start.
            let held = tessera_core::updates::held(&setup, size, &hash)?;
            tessera_core::platform::windows::keep_std_handles_private();
            let pause = std::time::Duration::from_secs(1);
            let started = tessera_core::platform::once_let_go(15, pause, || {
                std::process::Command::new(&setup)
                    .args(ARGS)
                    .current_dir(&folder)
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .spawn()
            });
            drop(held);
            let mut child = started.map_err(|e| not_started(e.raw_os_error()))?;
            // It closes this app on its way: getting an answer means it didn't.
            child.wait().map_err(|e| e.to_string())
        })
        .await
        .map_err(|e| e.to_string())
        .and_then(|r| r);
        match ended {
            Ok(status) if status.success() => {
                progress(app, Stage::Restarting, None);
                Ok(())
            }
            Ok(status) => {
                Note::gone(&dir);
                Err(not_finished(status.code()))
            }
            Err(why) => {
                Note::gone(&dir);
                Err(why)
            }
        }
    }
}
#[cfg(windows)]
pub(super) use pc::{brings_server, install, tidy, why_not};

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_tessera_the_setup_made_is_updated_by_it() {
        assert_eq!(refused(true, true), None);
        assert!(refused(false, true).unwrap().contains("release page"));
        assert!(refused(true, false).unwrap().contains("no setup"));
    }

    #[test]
    fn the_setup_opens_the_app_again_and_asks_nothing() {
        assert_eq!(ARGS, ["/P", "/UPDATE", "/R"]);
    }

    #[test]
    fn what_stopped_the_setup_is_said_in_plain_words() {
        for code in [Some(5), Some(32), Some(225), Some(740), Some(1260), None] {
            let said = not_started(code);
            assert!(said.ends_with("Nothing was changed."), "{said}");
        }
        assert!(not_started(Some(225)).contains("virus"));
        assert!(not_started(Some(32)).contains("Try again"));
        assert!(not_started(Some(740)).contains("740"));
        assert!(not_finished(Some(1)).contains("closed"));
        assert!(not_finished(Some(2)).contains("stopped"));
    }
}
