//! Android: the package goes to the system's installer (`AppUpdate.kt`), which
//! puts it over this app if both are signed with the same key. That is
//! compared before anything is downloaded: afterwards it could only fail.
//!
//! The package is kept in the app's own cache, which no other app can read,
//! until all of it is there and proven; then the installer gets its copy and
//! the file goes.

use serde::Deserialize;
use tessera_release::{File, Problem, Release};

/// What this phone says before an update.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", default)]
struct Ready {
    /// SHA-256 of what this app is signed with, lowercase hex.
    certificates: Vec<String>,
    /// The person allowed this app to install.
    allowed: bool,
    /// Whoever looks after this phone forbids it.
    blocked: bool,
    /// Free bytes, with what the system would clear for an app.
    free: u64,
}

/// How long going on by itself makes sense after the person was asked.
#[cfg_attr(not(target_os = "android"), allow(dead_code))]
const ASKED_SECS: u64 = 10 * 60;

fn now() -> u64 {
    crate::start_job::now_ms() / 1000
}

/// Whether what the person was asked for is still wanted.
pub(super) fn still(until: u64) -> bool {
    let now = now();
    now < until && until <= now + ASKED_SECS
}

/// What speaks against the update before anything is downloaded.
fn refused(ready: &Ready, release: &Release, file: &File) -> Option<String> {
    if let Some(new) = &release.android_certificate
        && !ready
            .certificates
            .iter()
            .any(|own| own.eq_ignore_ascii_case(new))
    {
        return Some(
            "This app was signed with another key, so Android can't put the new version over it. Remove this app, install the new one from the release page and pair it again. Your chats are on your server."
                .into(),
        );
    }
    if ready.blocked {
        return Some(
            "This phone doesn't allow installing the update. Ask whoever looks after it.".into(),
        );
    }
    // Here, in the installer, and installed.
    let needs = file.size * 3;
    (ready.free < needs).then(|| Problem::NoRoom(needs, ready.free).to_string())
}

#[cfg(target_os = "android")]
mod phone {
    use super::super::{GoOn, Note, Stage, dir, fetch, progress, workshop};
    use super::*;
    use serde::Serialize;
    use tauri::{AppHandle, Manager};
    use tessera_background::BackgroundExt;
    use tessera_release::Source;

    async fn ask<T: serde::de::DeserializeOwned>(
        app: &AppHandle,
        command: &str,
        args: impl Serialize,
    ) -> Result<T, String> {
        app.background().update_call(command, args).await
    }

    pub async fn allowed(app: &AppHandle) -> bool {
        ask::<Ready>(app, "updateReady", ())
            .await
            .is_ok_and(|r| r.allowed)
    }

    /// While this lives a phone that is put away goes on with the update.
    struct Busy(AppHandle);
    impl Busy {
        fn new(app: &AppHandle) -> Self {
            app.state::<crate::notify::Notifier>().updating(true);
            Self(app.clone())
        }
    }
    impl Drop for Busy {
        fn drop(&mut self) {
            self.0.state::<crate::notify::Notifier>().updating(false);
        }
    }

    pub async fn install(
        app: &AppHandle,
        source: &Source,
        release: &Release,
        file: &File,
        (manifest, signature): (&str, &str),
    ) -> Result<(), String> {
        let ready: Ready = ask(app, "updateReady", ()).await?;
        if let Some(why) = refused(&ready, release, file) {
            return Err(why);
        }
        let dir = dir(app);
        let mut note = Note::new(&release.version);
        if !ready.allowed {
            // Some Androids end the app when this is switched on: it goes on
            // by itself at its next start.
            note.go_on = Some(GoOn {
                manifest: manifest.into(),
                signature: signature.into(),
                until: now() + ASKED_SECS,
            });
            note.write(&dir).map_err(|e| e.to_string())?;
            let answer = ask::<Ready>(app, "updateAllow", ()).await;
            Note::gone(&dir);
            note.go_on = None;
            if !answer?.allowed {
                return Err("Android only installs the update if Tessera may do that. Try again and allow it.".into());
            }
        }
        let _busy = Busy::new(app);
        let work = workshop(app).map_err(|e| e.to_string())?;
        let done = async {
            let apk = work.join("tessera.apk");
            fetch(app, source, release, file, &apk)
                .await
                .map_err(|e| e.to_string())?;
            progress(app, Stage::Installing, None);
            note.write(&dir).map_err(|e| e.to_string())?;
            // When it works the system ends this app before it answers.
            let args = serde_json::json!({ "path": apk, "version": release.version });
            ask::<serde_json::Value>(app, "updateInstall", args)
                .await
                .map(|_| ())
        }
        .await;
        let _ = std::fs::remove_dir_all(&work);
        done.inspect_err(|_| Note::gone(&dir))
    }
}
#[cfg(target_os = "android")]
pub(super) use phone::{allowed, install};

#[cfg(test)]
mod tests {
    use super::*;

    fn release(certificate: Option<&str>) -> (Release, File) {
        let file = File {
            name: "tessera-android-arm64.apk".into(),
            size: 60_000_000,
            sha256: "0".repeat(64),
        };
        let release = Release {
            schema: 1,
            version: "9.0.0".into(),
            date: "2026-12-24".into(),
            notes: vec![],
            files: [("android-arm64".to_string(), file.clone())].into(),
            android_certificate: certificate.map(Into::into),
        };
        (release, file)
    }

    #[test]
    fn another_key_and_no_room_are_said_before_the_download() {
        let ready = |free| Ready {
            certificates: vec!["ab".repeat(32)],
            allowed: false,
            blocked: false,
            free,
        };
        let (same, file) = release(Some(&"AB".repeat(32)));
        assert_eq!(refused(&ready(1 << 30), &same, &file), None);
        let (other, _) = release(Some(&"cd".repeat(32)));
        let said = refused(&ready(1 << 30), &other, &file).unwrap();
        assert!(said.contains("Remove this app"), "{said}");
        // A release that doesn't say: the system finds out.
        let (silent, _) = release(None);
        assert_eq!(refused(&ready(1 << 30), &silent, &file), None);
        assert_eq!(
            refused(&ready(100_000_000), &same, &file).unwrap(),
            "There isn't enough room: it needs 180 MB, 100 MB are free."
        );
        let kept = Ready {
            blocked: true,
            ..ready(1 << 30)
        };
        assert!(
            refused(&kept, &same, &file)
                .unwrap()
                .contains("looks after")
        );
        // A phone that couldn't say who signed this app is not the same one.
        assert!(
            refused(
                &Ready {
                    free: 1 << 30,
                    ..Ready::default()
                },
                &same,
                &file
            )
            .is_some()
        );
    }

    #[test]
    fn it_goes_on_by_itself_only_soon_after_the_question() {
        assert!(still(now() + 60));
        assert!(!still(now().saturating_sub(1)));
        // A clock that was set back makes no old wish new.
        assert!(!still(now() + 2 * ASKED_SECS));
    }
}
