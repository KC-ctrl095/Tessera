//! A single idle-priority worker owns all private voice downloads.
#[cfg(test)]
use super::download_client;
use super::{Part, Voice, catalog, download_builder, space};
use std::path::Path;
use std::sync::Weak;
use std::time::Duration;
#[cfg(any(target_os = "linux", windows))]
use tokio::process::Command;
use tokio::sync::watch;

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Target {
    pub model: &'static str,
    pub voice: String,
    pub language: String,
    pub automatic: bool,
    pub manual: bool,
}

#[derive(Debug)]
pub(super) enum Blocked {
    Disk(String),
    Offline,
    Metered,
    Failed(String),
}

impl Blocked {
    pub(super) fn status(self) -> (&'static str, String) {
        match self {
            Self::Disk(e) => ("low_disk", e),
            Self::Offline => ("offline", "The download source can't be reached.".into()),
            Self::Metered => ("metered", "This connection has a data limit.".into()),
            Self::Failed(e) => ("failed", e),
        }
    }
}

impl From<String> for Blocked {
    fn from(value: String) -> Self {
        Self::Failed(value)
    }
}

pub(super) fn worker(
    voice: Weak<Voice>,
    rx: watch::Receiver<Option<Target>>,
) -> std::io::Result<()> {
    // Never fall back to a client without the address and redirect checks.
    let http = download_builder().build().map_err(std::io::Error::other)?;
    std::thread::Builder::new()
        .name("voice-preparation".into())
        .spawn(move || {
            idle_priority();
            if let Ok(rt) = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            {
                rt.block_on(run(
                    voice,
                    rx,
                    &http,
                    |v, t, stream| v.parts(t.model, &t.voice, stream),
                    &space::available,
                ));
            }
        })?;
    Ok(())
}

pub(super) fn idle_priority() {
    #[cfg(target_os = "linux")]
    // The calling thread only. Don't change the server's OOM score.
    unsafe {
        libc::setpriority(libc::PRIO_PROCESS, 0, 19);
        libc::syscall(libc::SYS_ioprio_set, 1, 0, 3 << 13); // Idle I/O class
    }
    #[cfg(target_os = "macos")]
    unsafe {
        unsafe extern "C" {
            fn pthread_set_qos_class_self_np(class: u32, priority: i32) -> i32;
        }
        pthread_set_qos_class_self_np(0x09, 0); // QOS_CLASS_BACKGROUND
    }
    #[cfg(windows)]
    unsafe {
        use windows_sys::Win32::System::Threading::{
            GetCurrentThread, SetThreadPriority, THREAD_MODE_BACKGROUND_BEGIN,
        };
        SetThreadPriority(GetCurrentThread(), THREAD_MODE_BACKGROUND_BEGIN);
    }
}

async fn run(
    voice: Weak<Voice>,
    mut rx: watch::Receiver<Option<Target>>,
    http: &reqwest::Client,
    plan: impl Fn(&Voice, &Target, Option<catalog::StreamModel>) -> Vec<Part>,
    free: &(dyn Fn(&Path) -> Result<u64, String> + Sync),
) {
    // Let the server and its other startup tasks come up first.
    tokio::time::sleep(Duration::from_secs(3)).await;
    let mut retry = Backoff::default();
    loop {
        let target = rx.borrow_and_update().clone();
        let result = if let Some(t) = target.as_ref().filter(|t| t.automatic || t.manual) {
            let Some(me) = voice.upgrade() else { break };
            let stream = catalog::stream_model(&t.language).or_else(|| catalog::stream_model("en"));
            let work = plan(&me, t, stream);
            tokio::select! {
                biased;
                change = rx.changed() => {
                    if change.is_err() { break }
                    retry = Backoff::default();
                    continue;
                }
                r = me.prepare_once(http, &work, stream, t, free) => Some(r),
            }
        } else {
            None
        };
        // Only the current request may publish a result.
        match rx.has_changed() {
            Ok(false) => {}
            Err(_) => break,
            Ok(true) => {
                retry = Backoff::default();
                continue;
            }
        }
        let Some(me) = voice.upgrade() else { break };
        let waiting = if let Some(result) = result {
            let (state, error) = match result {
                Ok(false) => ("unsupported", None),
                Ok(true) => ("ready", None),
                Err(e) => {
                    let (state, error) = e.status();
                    (state, Some(error))
                }
            };
            me.preparation_state(target.as_ref(), state, error);
            matches!(state, "low_disk" | "metered" | "offline")
                && target.is_some_and(|t| t.automatic)
        } else {
            false
        };
        drop(me);
        if waiting {
            tokio::select! {
                _ = tokio::time::sleep(retry.next()) => continue,
                changed = rx.changed() => if changed.is_err() { break },
            }
        } else if rx.changed().await.is_err() {
            break;
        }
        retry = Backoff::default();
    }
}

#[derive(Default)]
struct Backoff(u32);
impl Backoff {
    fn next(&mut self) -> Duration {
        let secs = (15 << self.0.min(5)).min(300);
        self.0 += 1;
        Duration::from_secs(secs)
    }
}

impl Voice {
    async fn prepare_once(
        &self,
        http: &reqwest::Client,
        work: &[Part],
        stream: Option<catalog::StreamModel>,
        target: &Target,
        free: &(dyn Fn(&Path) -> Result<u64, String> + Sync),
    ) -> Result<bool, Blocked> {
        let total = work.iter().map(Part::size).sum();
        self.preparation_progress(target, 0, total);
        let mut missing = Vec::new();
        let mut done = 0;
        for part in work {
            if part.current(&self.dir, free).await? {
                done += part.size();
                self.preparation_progress(target, done, total);
            } else {
                missing.push(part);
            }
            tokio::task::yield_now().await;
        }
        let installed = self
            .install_parts(http, &missing, free, |bytes| {
                self.preparation_progress(target, done + bytes, total);
            })
            .await;
        if installed.is_ok() && target.manual {
            self.check(target.model, &target.voice).await?;
        }
        self.check_pocket(&target.voice);
        // Words while somebody speaks need the decoder alone. What hears the
        // phrase once more comes after it, and may be missing.
        if let Some(stream) = stream
            && !self.live_ready(stream)
            && super::worker_exe().is_some()
            && self.live_files(stream).is_some()
        {
            space::admit(
                free(&self.dir).map_err(Blocked::Disk)?,
                super::AUDIO_BYTES * 2,
            )
            .map_err(Blocked::Disk)?;
            self.check_live(stream).await.map_err(|e| e.to_string())?;
        }
        installed?;
        Ok(!work.is_empty())
    }
}

pub(super) async fn wait_until_metered() {
    loop {
        tokio::time::sleep(Duration::from_secs(30)).await;
        if metered().await {
            return;
        }
    }
}

/// Probe the server's connection, never the phone's. Network errors from the
/// actual pinned source handle offline hosts, without a separate internet probe.
pub(super) async fn metered() -> bool {
    if std::env::var("TESSERA_VOICE_METERED").as_deref() == Ok("1") {
        return true;
    }
    #[cfg(target_os = "linux")]
    return match tessera_secure::system_program("nmcli") {
        Some(nmcli) => {
            let ask = ["-t", "-f", "METERED", "general", "status"];
            probe(&nmcli, &ask, &["yes", "guess-yes"]).await
        }
        None => false,
    };
    #[cfg(windows)]
    return probe(Path::new("powershell.exe"), &["-NoProfile", "-NonInteractive", "-Command", concat!(
        "$p = [Windows.Networking.Connectivity.NetworkInformation,Windows,ContentType=WindowsRuntime]::GetInternetConnectionProfile(); ",
        "if ($p) { $p.GetConnectionCost().NetworkCostType.ToString() }"
    )], &["fixed", "variable"]).await;
    #[cfg(not(any(target_os = "linux", windows)))]
    false
}

#[cfg(any(target_os = "linux", windows))]
async fn probe(bin: &Path, args: &[&str], metered: &[&str]) -> bool {
    let mut cmd = Command::new(bin);
    cmd.args(args).env("LC_ALL", "C").kill_on_drop(true);
    #[cfg(windows)]
    cmd.creation_flags(0x08000000 | 0x40); // No window, idle priority
    tokio::time::timeout(Duration::from_secs(4), cmd.output())
        .await
        .ok()
        .and_then(Result::ok)
        .is_some_and(|out| {
            out.status.success()
                && String::from_utf8_lossy(&out.stdout).lines().any(|line| {
                    let word = line.split([' ', '\r']).next().unwrap_or("");
                    metered.iter().any(|m| word.eq_ignore_ascii_case(m))
                })
        })
}

#[cfg(test)]
mod tests;
