//! The final hearing of an English live phrase on this server: Parakeet TDT
//! 110M through sherpa-onnx ([`super::sherpa`]), in one low-priority worker.
//! Opening the model takes about two seconds on a slow processor, so the
//! worker opens while the person is still speaking (`warm_final`, called when
//! a live phrase starts) and stays open between phrases for a few minutes.
use super::{Scratch, Voice, catalog, process, sherpa};
use std::{
    path::PathBuf,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

pub(super) const WORKER_ARG: &str = "--tessera-final-worker";
/// A worker without a phrase for this long is closed (its memory comes back).
const IDLE: Duration = Duration::from_secs(300);
/// Twelve fresh starts here took 1.88 to 2.53 s. Don't spend the
/// phrase's decode budget opening the model after idle or a device change.
pub(super) const READY: Duration = Duration::from_secs(3);

/// On a busy server the first decode, even of a short question, can
/// outlast the 800 ms clip allowance. Keep the long dictation limit.
pub(super) fn decode_budget(secs: f64) -> Duration {
    super::refine_budget(secs).max(Duration::from_secs(2))
}
/// Processor seconds one worker may use before the system stops it; the
/// next phrase opens a fresh one.
const CPU_SECONDS: Duration = Duration::from_secs(1_800);
/// Address space: onnxruntime reserves well beyond what it touches.
const MEMORY: u64 = 4 * 1024 * 1024 * 1024;
/// After a worker failed to open, phrases use the other routes this long
/// rather than paying for another attempt each time.
const REST: Duration = Duration::from_secs(600);

/// A worker silent this long after its phrase is stuck (at least; four
/// times the phrase's budget when that is more).
const STUCK: Duration = Duration::from_secs(8);
/// The model costs about this much however short the phrase is.
const FLOOR_SECS: f64 = 1.0;

/// Decoder threads: enough to be quick, leaving the server two processors
/// (the live decoder and the server itself run beside it).
pub(super) fn threads() -> i32 {
    threads_for(std::thread::available_parallelism().map_or(4, |n| n.get()))
}

pub(super) fn threads_for(cores: usize) -> i32 {
    cores.saturating_sub(2).clamp(1, 8) as i32
}

/// Whether the final hearing can run on this computer. On Linux its worker
/// only runs confined to its files (Landlock, `sandbox::speech`): without
/// it nothing is downloaded for it and Whisper keeps the second hearing.
pub(super) fn runs_here() -> bool {
    !cfg!(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )) || process::can_confine()
}

pub(super) struct Final {
    child: process::Child,
    _tmp: Scratch,
    input: tokio::process::ChildStdin,
    output: tokio::process::ChildStdout,
    used: Instant,
    /// The device whose phrases it hears. Another device gets a freshly
    /// opened worker: whatever a fault might leave in this one's memory
    /// can then never become another person's message.
    device: Option<String>,
}

impl Voice {
    /// The pinned final-hearing library and model folder, when installed
    /// (and its worker can run here at all).
    pub(super) fn final_files(&self) -> Option<(PathBuf, PathBuf)> {
        #[cfg(test)]
        if self.dir.join("final-worker").is_file() {
            return Some((self.dir.clone(), self.dir.clone()));
        }
        if !runs_here() {
            return None;
        }
        let lib = self.program_path(catalog::final_runtime()?)?;
        // The archive keeps the files together, one folder down.
        let encoder = self.program_path(catalog::FINAL_MODEL)?;
        let model = encoder.parent()?.to_path_buf();
        sherpa::MODEL_FILES
            .iter()
            .all(|f| model.join(f).is_file())
            .then_some((lib, model))
    }

    /// Start opening for this device while it speaks. The phrase itself
    /// uses the same path even if it beats this task to the lock.
    pub(super) fn warm_final(self: &Arc<Self>, device: &str) {
        if self.final_files().is_none() || self.final_resting() {
            return;
        }
        let device = device.to_owned();
        let voice = Arc::downgrade(self);
        tokio::spawn(async move {
            let Some(voice) = voice.upgrade() else { return };
            // A prewarm must never queue up behind a real phrase and evict
            // the worker it just opened.
            if let Ok(mut slot) = voice.final_worker.try_lock() {
                voice.prepare_final(&mut slot, &device).await;
            }
        });
    }

    /// Replace under the same lock that protects the whole exchange. A
    /// worker that served another device never receives this phrase.
    async fn prepare_final(self: &Arc<Self>, slot: &mut Option<Final>, device: &str) {
        if let Some(w) = slot.as_mut()
            && w.device.as_deref().is_none_or(|d| d == device)
        {
            w.used = Instant::now();
            return;
        }
        let replacing = slot.is_some();
        if let Some(old) = slot.take() {
            old.child.stop().await;
        }
        if !self.final_resting() {
            *slot = self.open_final().await;
            // A replacement inherits the existing idle closer.
            if !replacing && slot.is_some() {
                self.close_when_idle();
            }
        }
    }

    fn final_resting(&self) -> bool {
        self.final_rest
            .lock()
            .is_some_and(|until| Instant::now() < until)
    }

    async fn open_final(&self) -> Option<Final> {
        let (lib, model) = self.final_files()?;
        #[cfg(test)]
        if self.dir.join("final-worker").is_file() {
            return self
                .open_final_with(&self.dir.join("final-worker"), &[])
                .await;
        }
        let exe = super::worker_exe()?;
        let pinned = |p: PathBuf| {
            let real = crate::platform::canonicalize(&p).ok()?;
            real.to_str().map(String::from)
        };
        let args = [WORKER_ARG.into(), pinned(lib)?, pinned(model)?];
        self.open_final_with(exe, &args).await
    }

    /// Start `exe` as the worker and wait for it to say its model is open.
    async fn open_final_with(&self, exe: &std::path::Path, args: &[String]) -> Option<Final> {
        let tmp = Scratch::new(&self.dir.join("tmp")).ok()?;
        let mut limits = process::Limits::engine(CPU_SECONDS);
        limits.memory = MEMORY;
        let mut child = process::spawn(exe, args, &tmp.dir, limits, true, true)
            .await
            .ok()?;
        let input = child.process.stdin.take()?;
        let mut output = child.process.stdout.take()?;
        // A background prewarm may outlive a waiting phrase. Give the model
        // a chance to finish before putting it to rest for ten minutes.
        match tokio::time::timeout(Duration::from_secs(20), output.read_u8()).await {
            Ok(Ok(1)) => Some(Final {
                child,
                _tmp: tmp,
                input,
                output,
                used: Instant::now(),
                device: None,
            }),
            _ => {
                child.stop().await;
                *self.final_rest.lock() = Some(Instant::now() + REST);
                tracing::info!("the final speech worker didn't open");
                None
            }
        }
    }

    /// Close the worker once it has had no phrase for `IDLE`.
    fn close_when_idle(self: &Arc<Self>) {
        let voice = Arc::downgrade(self);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(IDLE).await;
                let Some(voice) = voice.upgrade() else { return };
                let Ok(mut slot) = voice.final_worker.try_lock() else {
                    continue; // busy with a phrase right now
                };
                match slot.as_ref() {
                    Some(w) if w.used.elapsed() >= IDLE => {
                        if let Some(w) = slot.take() {
                            w.child.stop().await;
                        }
                        return;
                    }
                    Some(_) => {}
                    None => return,
                }
            }
        });
    }

    /// Hear `pcm` (16 kHz 16-bit mono) with the open worker within
    /// `budget`.
    ///
    /// The phrase and its answer cross the worker's pipes in a task of
    /// their own, which always reads the whole answer. A caller that stops
    /// waiting (the budget ran out, the person interrupted, the phone lost
    /// its connection) therefore never leaves an answer in the pipe for the
    /// next phrase to read as its own, and a worker that was only a little
    /// late stays open: opening the model again costs seconds.
    pub(super) async fn hear_final(
        self: &Arc<Self>,
        device: &str,
        pcm: &[u8],
        budget: Duration,
    ) -> Hearing {
        if pcm.len() > sherpa::PHRASE_BYTES || !pcm.len().is_multiple_of(2) {
            return Hearing::Unavailable;
        }
        let secs = pcm.len() as f64 / 32_000.0;
        let deadline = tokio::time::Instant::now() + budget;
        let ready = async {
            let mut slot = self.final_worker.clone().lock_owned().await;
            if slot
                .as_ref()
                .is_some_and(|w| w.device.as_deref().is_none_or(|d| d == device))
            {
                return Ok(slot);
            }
            // Like a prewarm, an open that missed this phrase may still
            // finish for the next. Only the owner of the slot can start
            // one. A caller timing out in the queue leaves no work behind.
            let voice = self.clone();
            let device = device.to_owned();
            tokio::spawn(async move {
                voice.prepare_final(&mut slot, &device).await;
                slot
            })
            .await
        };
        let Ok(Ok(mut slot)) = tokio::time::timeout(budget.min(READY), ready).await else {
            return Hearing::Nothing;
        };
        let Some(w) = slot.as_mut() else {
            return Hearing::Unavailable;
        };
        w.device = Some(device.to_owned());
        let deadline = deadline.min(tokio::time::Instant::now() + decode_budget(secs));
        // What the worker needed lately says whether this phrase can make
        // it in what is left. The estimate fades, so a passing slow spell
        // isn't remembered forever.
        let left = deadline
            .saturating_duration_since(tokio::time::Instant::now())
            .as_secs_f64();
        {
            let mut pace = self.final_pace.lock();
            if let Some(p) = *pace
                && p * secs.max(FLOOR_SECS) > left * 1.25
            {
                *pace = Some(p * 0.95);
                return Hearing::Unavailable;
            }
        }
        let (answer, heard) = tokio::sync::oneshot::channel();
        let pcm = pcm.to_vec();
        let voice = Arc::downgrade(self);
        // A worker that hasn't answered long after its listener left is
        // stuck, not slow.
        let patience = Duration::from_secs_f64(left * 4.0).max(STUCK);
        tokio::spawn(async move {
            let started = Instant::now();
            let worker = slot.as_mut().expect("checked above");
            match tokio::time::timeout(patience, worker.exchange(&pcm)).await {
                Ok(Ok(text)) => {
                    worker.used = Instant::now();
                    if let Some(voice) = voice.upgrade() {
                        let took = started.elapsed().as_secs_f64() / secs.max(FLOOR_SECS);
                        let mut pace = voice.final_pace.lock();
                        *pace = Some(pace.map_or(took, |old| old * 0.5 + took * 0.5));
                    }
                    drop(slot);
                    let _ = answer.send(text);
                }
                _ => {
                    if let Some(w) = slot.take() {
                        w.child.stop().await;
                    }
                }
            }
        });
        match tokio::time::timeout_at(deadline, heard).await {
            Ok(Ok(text)) => {
                let text = text.trim().to_string();
                if text.is_empty() {
                    Hearing::Nothing
                } else {
                    Hearing::Words(text)
                }
            }
            // Late, or the worker stopped: the time is spent either way.
            _ => Hearing::Nothing,
        }
    }
}

/// What the final hearing made of a phrase.
#[derive(Debug, PartialEq)]
pub(super) enum Hearing {
    Words(String),
    /// It listened and has nothing better than the live words (or the
    /// phrase's time is used up).
    Nothing,
    /// It couldn't take the phrase (not open yet, resting, busy, or too
    /// slow for it just now): another engine may still have time to.
    Unavailable,
}

impl Final {
    /// One phrase out, its words back. Only ever called from the task that
    /// sees it through (see `hear_final`): stopped half way, the pipes
    /// would be in the middle of a phrase.
    async fn exchange(&mut self, pcm: &[u8]) -> std::io::Result<String> {
        self.input
            .write_all(&(pcm.len() as u32).to_le_bytes())
            .await?;
        self.input.write_all(pcm).await?;
        self.input.flush().await?;
        let n = self.output.read_u32_le().await? as usize;
        if n > sherpa::TEXT_BYTES {
            return Err(std::io::Error::other("final words too long"));
        }
        let mut text = vec![0; n];
        self.output.read_exact(&mut text).await?;
        Ok(String::from_utf8_lossy(&text).into_owned())
    }
}

#[cfg(test)]
#[path = "refine_tests.rs"]
mod tests;
