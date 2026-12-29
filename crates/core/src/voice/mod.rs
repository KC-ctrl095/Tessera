//! The server's own speech engines: whisper.cpp turns speech into text and
//! Piper turns text into speech. They are prepared in the background from their
//! official releases, each file checked against a fixed size and SHA-256
//! before it is unpacked or run (`catalog.rs`), into `<data>/voice`. They run
//! one at a time per direction, below the server (lowest priority, like
//! agents' commands), with a cleared environment and a time limit.
//!
//! Audio is written to a private temporary file only because the engines
//! read files, and deleted as soon as they are done; nothing is kept unless
//! the user turned on keeping recordings (`keep`).

pub mod catalog;
pub mod hint;
pub mod wav;

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use parking_lot::Mutex;
use tessera_proto::{VoiceChoice, VoiceServer};
use tokio::sync::Semaphore;

mod download;
mod live;
mod prepare;
use crate::programs::installed as which;
use prepare::{Blocked, Target};
mod vosk;
pub use live::{FORMAT as LISTEN_FORMAT, Heard, Listen, ListenCache};
mod piper;
mod pocket;
mod process;
mod refine;
mod sherpa;
mod stream;
pub use pocket::Listener;
pub(crate) use pocket::Standby;
pub use stream::{
    FORMAT as SPEECH_FORMAT, Piece, QUEUE as SPEECH_QUEUE, STALL as SPEECH_STALL, Spoken,
};

static LISTEN_EXE: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();
fn worker_exe() -> Option<&'static Path> {
    LISTEN_EXE.get().map(PathBuf::as_path)
}

/// CLI entry before loading server settings, provider keys, or a runtime.
/// Other embeddings leave streaming disabled unless they implement this entry.
pub fn listen_worker_entry() -> Option<i32> {
    let mut args = std::env::args_os().skip(1);
    let first = args.next();
    let last = first.as_deref() == Some(std::ffi::OsStr::new(refine::WORKER_ARG));
    if !last && first.as_deref() != Some(std::ffi::OsStr::new(live::WORKER_ARG)) {
        if let Ok(exe) = std::env::current_exe() {
            let _ = LISTEN_EXE.set(exe);
        }
        return None;
    }
    let (Some(lib), Some(model)) = (args.next(), args.next()) else {
        return Some(2);
    };
    if last {
        // The final hearing: no debug-only argument, nothing else to check.
        if args.next().is_some() {
            return Some(2);
        }
        // Where there is no sandbox to enter (Windows) nothing in here can
        // end early, and the closure is only there for the line that can.
        #[allow(clippy::redundant_closure_call)]
        let result = (|| {
            let (lib, model) = (Path::new(&lib), Path::new(&model));
            #[cfg(all(
                target_os = "linux",
                any(target_arch = "x86_64", target_arch = "aarch64")
            ))]
            crate::sandbox::speech::enter(lib, true, model, &std::env::current_dir()?)?;
            sherpa::run(lib, model, refine::threads())
        })();
        return Some(i32::from(result.is_err()));
    }
    let outside = args.next();
    if args.next().is_some() {
        return Some(2);
    }
    let result = (|| {
        let (lib, model) = (Path::new(&lib), Path::new(&model));
        #[cfg(all(
            target_os = "linux",
            any(target_arch = "x86_64", target_arch = "aarch64")
        ))]
        {
            let scratch = std::env::current_dir()?;
            crate::sandbox::speech::enter(lib, false, model, &scratch)?;
            #[cfg(debug_assertions)]
            if let Some(outside) = outside {
                crate::sandbox::speech::verify(Path::new(&outside))?;
                return vosk::run(lib, model);
            }
        }
        if outside.is_some() {
            return Err(std::io::Error::other("Unexpected speech worker argument"));
        }
        vosk::run(lib, model)
    })();
    Some(i32::from(result.is_err()))
}
mod retention;
mod space;
use process::{AUDIO_BYTES, AUDIO_SECONDS, Limits};

/// Why the server's engines couldn't do it.
#[derive(Debug, Clone, PartialEq)]
pub enum Failure {
    /// Not downloaded yet, or not made for this computer.
    NotReady(String),
    /// Busy with another recording (only partial results are turned away).
    Busy,
    /// The request itself can't work (an audio format the engine can't read).
    Bad(String),
    /// The engine failed or took too long.
    Failed(String),
}

impl std::fmt::Display for Failure {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Failure::NotReady(m) | Failure::Bad(m) | Failure::Failed(m) => f.write_str(m),
            Failure::Busy => f.write_str("the voice engine is busy"),
        }
    }
}

#[derive(Default, Clone)]
struct Install {
    target: Option<Target>,
    state: &'static str,
    done: u64,
    total: u64,
    error: Option<String>,
}

/// The server's speech engines and their downloads.
pub struct Voice {
    dir: PathBuf,
    install: Mutex<Install>,
    pub(crate) availability: tokio::sync::watch::Sender<()>,
    preparation: Mutex<Option<tokio::sync::watch::Sender<Option<Target>>>>,
    listen: Semaphore,
    live_slots: live::Slots,
    live_settings: tokio::sync::watch::Sender<u64>,
    speak: piper::Speaker,
    pocket: pocket::Speaker,
    /// Seconds of work per second of speech (smoothed over final results).
    pace: Mutex<Option<f64>>,
    /// The same for second hearings ([`Voice::refine`]).
    refine_pace: Mutex<Option<f64>>,
    /// Until when the user's transcription service is left alone after it
    /// didn't answer.
    service_rest: Mutex<Option<Instant>>,
    /// The open final-hearing worker ([`refine`]), if any.
    final_worker: Arc<tokio::sync::Mutex<Option<refine::Final>>>,
    /// Until when no final-hearing worker is opened after one failed to.
    final_rest: Mutex<Option<Instant>>,
    /// Seconds of work per second of speech of the final hearing, lately.
    final_pace: Mutex<Option<f64>>,
}

/// How long a second hearing may add to a phrase of `secs` seconds: about a
/// second for five seconds of speech, a few seconds for a long dictation.
pub fn refine_budget(secs: f64) -> Duration {
    Duration::from_secs_f64((0.4 + 0.14 * secs).clamp(0.8, 6.0))
}

/// How long a transcription service that didn't answer is left alone.
const SERVICE_REST: Duration = Duration::from_secs(60);

/// The longest text one `speak` takes.
pub const MAX_SPEAK_CHARS: usize = 4_000;

impl Voice {
    pub fn new(data_dir: &Path) -> Self {
        let dir = data_dir.join("voice");
        // Temporary audio of a run that never finished (the server stopped).
        let _ = std::fs::remove_dir_all(dir.join("tmp"));
        Self {
            dir,
            install: Mutex::new(Install::default()),
            availability: tokio::sync::watch::Sender::new(()),
            preparation: Mutex::new(None),
            listen: Semaphore::new(1),
            live_slots: live::Slots::default(),
            live_settings: tokio::sync::watch::Sender::new(0),
            speak: piper::Speaker::default(),
            pocket: pocket::Speaker::default(),
            pace: Mutex::new(None),
            refine_pace: Mutex::new(None),
            service_rest: Mutex::new(None),
            final_worker: Arc::new(tokio::sync::Mutex::new(None)),
            final_rest: Mutex::new(None),
            final_pace: Mutex::new(None),
        }
    }

    /// The user's transcription service failed less than a minute ago.
    pub fn service_resting(&self) -> bool {
        self.service_rest
            .lock()
            .is_some_and(|until| Instant::now() < until)
    }

    /// Remember whether the transcription service answered.
    pub fn service_answered(&self, ok: bool) {
        *self.service_rest.lock() = (!ok).then(|| Instant::now() + SERVICE_REST);
    }

    pub fn dir(&self) -> &Path {
        &self.dir
    }

    /// The speech model for `pref` (`auto`, `tiny`, `base`): `auto` takes
    /// `base` where it is quick (AVX2, Apple silicon), `tiny` elsewhere.
    pub fn model_for(pref: &str) -> &'static str {
        match pref {
            "tiny" | "tiny.en" => "tiny",
            "base" | "base.en" => "base",
            _ if fast_cpu() => "base",
            _ => "tiny",
        }
    }

    /// The model file id for `pref` and a speech `language`: English gets
    /// the English-only model of that size.
    pub fn model_id(pref: &str, language: &str) -> &'static str {
        match (Self::model_for(pref), english(language)) {
            ("base", true) => "base.en",
            ("base", false) => "base",
            (_, true) => "tiny.en",
            _ => "tiny",
        }
    }

    /// The voice id for the setting (`server_voice`, else by `language`:
    /// the natural voice for English where this computer has a build of it).
    pub fn voice_for(chosen: &str, language: &str) -> &'static str {
        pocket::wanted(chosen, language, pocket::program().is_some())
    }

    fn program(&self, p: Option<catalog::Program>, path_name: &str) -> Option<PathBuf> {
        match p {
            Some(p) => self.program_path(p),
            // Nothing to download for this computer: one the user installed.
            None => which(path_name),
        }
    }

    fn program_path(&self, p: catalog::Program) -> Option<PathBuf> {
        let root = self.dir.join(p.dir);
        Part::Program(p)
            .usable(&self.dir)
            .then(|| find_bin(&root, p.bin, 3))
            .flatten()
    }

    fn whisper_bin(&self) -> Option<PathBuf> {
        self.program(catalog::whisper(), "whisper-cli")
    }

    fn piper_bin(&self) -> Option<PathBuf> {
        catalog::piper().and_then(|p| self.program_path(p))
    }

    /// The model file to use: the chosen one for the language, else any that
    /// is there (an English-only one only for English or an unknown language).
    fn model_file(&self, pref: &str, language: &str) -> Option<PathBuf> {
        let want = Self::model_id(pref, language);
        let other = language
            .split(['-', '_'])
            .next()
            .is_some_and(|l| !l.is_empty() && !english(l));
        [want, "base.en", "tiny.en", "base", "tiny"]
            .into_iter()
            .filter(|m| !(other && m.ends_with(".en")))
            .filter_map(catalog::model)
            .find_map(|(file, pin)| {
                let part = Part::File(format!("models/{file}"), pin);
                part.available(&self.dir)
                    .then(|| part.destination(&self.dir))
            })
    }

    fn voice_file(&self, id: &str) -> Option<PathBuf> {
        let v = catalog::voice(id)?;
        let onnx = Part::File(format!("voices/{}.onnx", v.id), v.onnx);
        let json = Part::File(format!("voices/{}.onnx.json", v.id), v.json);
        (onnx.available(&self.dir) && json.available(&self.dir))
            .then(|| onnx.destination(&self.dir))
    }

    fn parts(&self, model: &str, voice: &str, stream: Option<catalog::StreamModel>) -> Vec<Part> {
        let mut out = Vec::new();
        out.extend(catalog::whisper().map(Part::Program));
        if let Some((file, pin)) = catalog::model(model)
            && (catalog::whisper().is_some() || self.whisper_bin().is_some())
        {
            out.push(Part::File(format!("models/{file}"), pin));
        }
        if let Some(p) = catalog::piper() {
            out.push(Part::Program(p));
            if let Some(v) = catalog::voice(voice) {
                out.extend([
                    Part::File(format!("voices/{}.onnx", v.id), v.onnx),
                    Part::File(format!("voices/{}.onnx.json", v.id), v.json),
                ]);
            }
        }
        out.extend(pocket::parts(voice));
        if let Some(model) = stream
            && worker_exe().is_some()
            && (cfg!(windows) || unzip_program().is_some())
            && let Some(runtime) = catalog::stream_runtime()
        {
            out.extend([Part::Program(runtime), Part::Program(model.program)]);
            // English phrases get their final words from Parakeet, where
            // its worker can run (it needs Landlock on Linux).
            if model.name == catalog::STREAM_MODEL_NAME
                && refine::runs_here()
                && let Some(final_runtime) = catalog::final_runtime()
            {
                out.extend([
                    Part::Program(final_runtime),
                    Part::Program(catalog::FINAL_MODEL),
                ]);
            }
        }
        out
    }

    /// Where the engines stand, for `VoiceConfig::server`.
    pub fn status(&self, model_pref: &str, voice_id: &str) -> VoiceServer {
        self.status_for(model_pref, voice_id, "")
    }

    pub(crate) fn status_for(
        &self,
        model_pref: &str,
        voice_id: &str,
        language: &str,
    ) -> VoiceServer {
        let model = Self::model_id(model_pref, &server_language(language));
        let stream = catalog::stream_model(language);
        let listen =
            self.whisper_bin().is_some() && self.model_file(model_pref, language).is_some();
        let speak = self.speaks(voice_id);
        let can_listen = catalog::whisper().is_some() || self.whisper_bin().is_some();
        let can_speak = catalog::piper().is_some();
        let inst = self.install.lock().clone();
        let work = self.parts(
            model,
            voice_id,
            stream.or_else(|| catalog::stream_model("en")),
        );
        let total: u64 = work.iter().map(Part::size).sum();
        let missing = work
            .iter()
            .filter(|p| !p.available(&self.dir))
            .map(Part::size)
            .sum();
        let active = matches!(inst.state, "queued" | "getting_ready");
        let state = if active {
            "installing"
        } else if !can_listen && !can_speak {
            "unsupported"
        } else if inst.error.is_some() {
            "failed"
        } else if missing == 0 && (listen || !can_listen) && (speak || !can_speak) {
            "ready"
        } else {
            "missing"
        };
        let live = (*self.pace.lock()).map_or(fast_cpu(), |p| p < 0.45);
        let mut status = VoiceServer {
            state: state.into(),
            error: inst.error,
            download_bytes: missing,
            done_bytes: inst.done,
            total_bytes: if inst.total == 0 { total } else { inst.total },
            preparation: (!inst.state.is_empty()).then(|| inst.state.into()),
            // The size ("tiny", "base"), whichever language the file is for.
            model: Self::model_for(
                self.model_file(model_pref, language)
                    .and_then(|p| {
                        ["tiny", "base", "tiny.en", "base.en"]
                            .into_iter()
                            .find(|m| catalog::model(m).is_some_and(|(f, _)| p.ends_with(f)))
                    })
                    .unwrap_or(model),
            )
            .into(),
            listen,
            speak,
            voice: voice_id.into(),
            live: listen && live,
            stream: stream.is_some_and(|model| self.live_ready(model)),
            stream_languages: ["en", "nl", "de", "fr", "es"]
                .into_iter()
                .filter(|l| catalog::stream_model(l).is_some_and(|m| self.live_ready(m)))
                .map(str::to_string)
                .collect(),
            voices: catalog::VOICES
                .iter()
                .map(|v| VoiceChoice {
                    id: v.id.into(),
                    label: v.label.into(),
                    language: v.language.into(),
                    installed: self.voice_file(v.id).is_some(),
                    size_bytes: v.onnx.size + v.json.size,
                })
                .collect(),
        };
        self.pocket_status(&mut status, voice_id);
        status
    }

    pub(crate) fn natural_voice(&self, voice_id: &str) -> Option<Standby> {
        pocket::voice(voice_id).map(|_| self.pocket_standby(voice_id))
    }

    pub(crate) fn preparation_state_name(&self) -> &'static str {
        self.install.lock().state
    }

    pub(crate) fn set_preparation(
        self: &Arc<Self>,
        settings: &crate::config::VoiceSettings,
        start: bool,
        manual: bool,
    ) {
        let language = server_language(&settings.language);
        let needed = matches!(settings.engine(), "auto" | "server" | "service");
        let target = Target {
            model: Self::model_id(&settings.server_model, &language),
            voice: Self::voice_for(&settings.server_voice, &language).into(),
            language,
            automatic: needed && settings.prepare_in_background,
            manual: needed && manual,
        };
        let mut worker = self.preparation.lock();
        if worker.is_none() && start {
            let (tx, rx) = tokio::sync::watch::channel(None);
            if let Err(e) = prepare::worker(Arc::downgrade(self), rx) {
                tracing::warn!("can't start voice preparation: {e}");
                *self.install.lock() = Install {
                    state: "failed",
                    error: Some("Couldn't start voice preparation.".into()),
                    ..Default::default()
                };
                return;
            }
            *worker = Some(tx);
        }
        let Some(tx) = worker.as_ref() else { return };
        let mut install = self.install.lock();
        if install.target.as_ref().is_some_and(|old| {
            (needed || !old.manual)
                && old.model == target.model
                && old.voice == target.voice
                && old.language == target.language
                && old.automatic == target.automatic
        }) && (!manual || matches!(install.state, "queued" | "getting_ready"))
        {
            return;
        }
        *install = Install {
            target: Some(target.clone()),
            state: if target.automatic || target.manual {
                "queued"
            } else {
                "off"
            },
            ..Default::default()
        };
        tx.send_replace(Some(target));
        self.availability.send_replace(());
    }

    pub(crate) fn stop_preparation(&self) {
        // Close the input; the worker cancels any current request or unpack.
        self.preparation.lock().take();
    }

    fn preparation_state(
        &self,
        target: Option<&Target>,
        state: &'static str,
        error: Option<String>,
    ) {
        let mut i = self.install.lock();
        if i.target.as_ref() == target {
            i.state = state;
            if let Some(e) = &error {
                tracing::debug!("voice preparation {state}: {e}");
            }
            i.error = error;
            self.availability.send_replace(());
        }
    }

    fn preparation_progress(&self, target: &Target, done: u64, total: u64) {
        let mut i = self.install.lock();
        if i.target.as_ref() == Some(target) {
            i.state = "getting_ready";
            i.done = done;
            i.total = total;
            i.error = None;
        }
    }

    async fn install_parts(
        &self,
        http: &reqwest::Client,
        parts: &[&Part],
        free: &(dyn Fn(&Path) -> Result<u64, String> + Sync),
        progress: impl Fn(u64),
    ) -> Result<(), Blocked> {
        let work = |parts: &[&Part]| parts.iter().map(|p| p.work(&self.dir)).sum::<u64>();
        let admit = |needed| {
            space::admit(free(&self.dir).map_err(Blocked::Disk)?, needed).map_err(Blocked::Disk)
        };
        let mut base = 0;
        if !parts.is_empty() {
            admit(work(parts))?;
        }
        for (index, part) in parts.iter().enumerate() {
            let dest = part.destination(&self.dir);
            let pin = part.pin();
            let remaining = work(&parts[index..]);
            let on_disk = part.saved(&self.dir);
            let check = |got: u64| admit(remaining.saturating_add(on_disk).saturating_sub(got));
            check(on_disk)?;
            if let Some(parent) = dest.parent() {
                std::fs::create_dir_all(parent)
                    .map_err(|e| format!("can't make a voice folder: {e}"))?;
            }
            progress(base + on_disk);
            if !matches!(part, Part::Program(_)) || !download::matches_pin(&dest, pin).await? {
                tokio::select! {
                    () = prepare::wait_until_metered() => return Err(Blocked::Metered),
                    result = async {
                        if prepare::metered().await { return Err(Blocked::Metered); }
                        download::fetch(http, pin, &dest, |n| progress(base + n), check, true).await
                    } => result?,
                }
            }
            match part {
                Part::File(..) => {}
                Part::Program(p) => {
                    let extracted = |used: u64| {
                        check(pin.size.saturating_add(used)).map_err(|e| format!("{e:?}"))
                    };
                    let unpacked = unpack_archive(
                        &dest,
                        &self.dir.join(p.dir),
                        p.dir,
                        pin.url.ends_with(".zip"),
                        &extracted,
                    )
                    .await;
                    if let Err(e) = unpacked {
                        // The guard can trip while another task is writing.
                        if e.contains(space::LOW_DISK) {
                            return Err(Blocked::Disk(e));
                        }
                        return Err(Blocked::Failed(e));
                    }
                    if find_bin(&self.dir.join(p.dir), p.bin, 3).is_none() {
                        return Err(Blocked::Failed(format!("{} wasn't in the download", p.bin)));
                    }
                }
            }
            part.mark(&self.dir)?;
            if matches!(part, Part::Program(_)) {
                let _ = std::fs::remove_file(&dest);
            }
            base += pin.size;
        }
        Ok(())
    }

    pub(crate) fn reset_listen(&self) {
        self.live_settings.send_modify(|n| *n = n.wrapping_add(1));
    }

    /// Speak a few words and hear them back: proves both engines run on
    /// this computer (and measures how quick the speech model is here).
    async fn check(&self, model: &str, voice: &str) -> Result<(), String> {
        // A natural voice is measured on its own (`check_pocket`).
        let voice = pocket::voice(voice).map_or(voice, |_| pocket::fallback());
        let spoken = if self.piper_bin().is_some() && self.voice_file(voice).is_some() {
            Some(
                self.speak_piper(
                    "Testing, one two three.",
                    voice,
                    self.piper_generation(),
                    true,
                )
                .await
                .map_err(|e| format!("the voice doesn't run on this computer: {e}"))?,
            )
        } else {
            None
        };
        if self.whisper_bin().is_some() && self.model_file(model, "en").is_some() {
            let audio = match &spoken {
                Some(w) => w.clone(),
                // A tiny synthetic signal passes the silent-input fast path
                // so the engine is still checked when Piper isn't present.
                None => wav::encode_pcm16(16_000, &[100; 8_000]),
            };
            self.transcribe(&audio, "audio/wav", model, "en", false)
                .await
                .map_err(|e| format!("speech recognition doesn't run on this computer: {e}"))?;
        }
        Ok(())
    }

    /// Speech to text with the server's model. `partial`: the words so far
    /// while the user still speaks; turned away when the engine is busy.
    pub async fn transcribe(
        &self,
        audio: &[u8],
        mime: &str,
        model_pref: &str,
        language: &str,
        partial: bool,
    ) -> Result<String, Failure> {
        self.transcribe_hinted(audio, mime, model_pref, language, partial, "")
            .await
    }

    /// [`transcribe`](Self::transcribe) with a vocabulary `hint` (see
    /// [`hint::vocabulary`]); partial results never use it.
    pub async fn transcribe_hinted(
        &self,
        audio: &[u8],
        mime: &str,
        model_pref: &str,
        language: &str,
        partial: bool,
        hint: &str,
    ) -> Result<String, Failure> {
        let not_ready =
            || Failure::NotReady("the server's speech recognition isn't set up yet".into());
        let bin = self.whisper_bin().ok_or_else(not_ready)?;
        let model = self
            .model_file(model_pref, language)
            .ok_or_else(not_ready)?;
        if audio.len() as u64 > AUDIO_BYTES {
            return Err(Failure::Bad("the recording is larger than 16 MB".into()));
        }
        let info = wav::info(audio);
        if let Some(i) = info {
            if i.seconds() > AUDIO_SECONDS {
                return Err(Failure::Bad("record at most two minutes at a time".into()));
            }
            if i.seconds() < 0.1 || wav::silent(audio) {
                return Ok(String::new());
            }
        }
        let _turn = if partial {
            self.listen.try_acquire().map_err(|_| Failure::Busy)?
        } else {
            tokio::time::timeout(Duration::from_secs(90), self.listen.acquire())
                .await
                .map_err(|_| Failure::Busy)?
                .map_err(|_| Failure::Busy)?
        };
        let tmp = Scratch::new(&self.dir.join("tmp")).map_err(Failure::Failed)?;
        let (input, secs) = match info {
            Some(i) => (
                tmp.write("in.wav", audio).map_err(Failure::Failed)?,
                Some(i.seconds()),
            ),
            None => {
                let path = convert(&tmp, audio, mime).await?;
                let bytes = read_audio(&path).await?;
                let secs = wav::info(&bytes).map(|i| i.seconds());
                (path, secs)
            }
        };
        if secs.is_some_and(|s| s > AUDIO_SECONDS) {
            return Err(Failure::Bad("record at most two minutes at a time".into()));
        }
        if secs.is_some_and(|s| s < 0.1) {
            return Ok(String::new());
        }
        let (args, whole, shortened) = whisper_args(
            &model,
            &input,
            language,
            secs,
            if partial { "" } else { hint },
        );
        let limit = secs.map_or(300.0, |s| (30.0 + 8.0 * s).min(600.0));
        let started = Instant::now();
        let out = run(&bin, &args, None, &tmp.dir, Duration::from_secs_f64(limit)).await?;
        if let Some(s) = secs.filter(|s| !partial && *s >= 1.0) {
            let pace = started.elapsed().as_secs_f64() / s;
            let mut p = self.pace.lock();
            *p = Some(p.map_or(pace, |old| old * 0.6 + pace * 0.4));
        }
        let text = clean_transcript(&String::from_utf8_lossy(&out));
        // With a part of the window Whisper can still repeat what it heard
        // until it runs out of room ("Yes. Yes. Yes. …"). Then it is asked
        // again with the whole window: slower, and only when that happened.
        let text = if shortened && looped(&text, 3) {
            let out = run(&bin, &whole, None, &tmp.dir, Duration::from_secs_f64(limit)).await?;
            clean_transcript(&String::from_utf8_lossy(&out))
        } else {
            text
        };
        // Over noise Whisper can answer with its prompt. The hint is never
        // the person's words: hear the clip once more without it.
        let text = if !partial && echoes_hint(&text, hint) {
            let (plain, _, _) = whisper_args(&model, &input, language, secs, "");
            let out = run(&bin, &plain, None, &tmp.dir, Duration::from_secs_f64(limit)).await?;
            clean_transcript(&String::from_utf8_lossy(&out))
        } else {
            text
        };
        Ok(filter_transcript(text, secs))
    }

    /// A second, more careful hearing of a phrase the live decoder already
    /// turned into words. English: Parakeet ([`refine`]) when it is installed
    /// and open; it is several times quicker than Whisper and hears better.
    /// Otherwise (also while Parakeet is opening, resting or busy) Whisper
    /// with the vocabulary `hint` over the same 16 kHz PCM.
    /// `None` (keep the live words) when neither is there, is busy with
    /// another phrase, can't finish within `budget`, or Whisper comes back
    /// with nothing better than an echo of the hint. It never waits longer
    /// than `budget` in all: the person is waiting for their words.
    pub async fn refine(
        self: &Arc<Self>,
        pcm: &[u8],
        model_pref: &str,
        language: &str,
        hint: &str,
        budget: Duration,
    ) -> Option<String> {
        self.refine_for("", pcm, model_pref, language, hint, budget)
            .await
    }

    /// Only an installed English worker needs time to open.
    pub(crate) fn final_budget(&self, secs: f64, language: &str) -> Duration {
        if (language.is_empty() || english(language)) && self.final_files().is_some() {
            refine::decode_budget(secs) + refine::READY
        } else {
            refine_budget(secs)
        }
    }

    /// [`refine`](Self::refine) for `device`'s phrase: the final hearing's
    /// worker hears one device's phrases at a time.
    pub async fn refine_for(
        self: &Arc<Self>,
        device: &str,
        pcm: &[u8],
        model_pref: &str,
        language: &str,
        hint: &str,
        budget: Duration,
    ) -> Option<String> {
        let secs = pcm.len() as f64 / 32_000.0;
        if !(0.3..=AUDIO_SECONDS).contains(&secs) || budget.is_zero() {
            return None;
        }
        let started = Instant::now();
        let left = || budget.saturating_sub(started.elapsed());
        let parakeet = (language.is_empty() || english(language)) && self.final_files().is_some();
        if parakeet {
            match self.hear_final(device, pcm, budget).await {
                refine::Hearing::Words(text) => return Some(text),
                refine::Hearing::Nothing => return None,
                // Not open yet, resting or busy with another phrase:
                // Whisper may still make it.
                refine::Hearing::Unavailable => {}
            }
        }
        // Whisper may still make it with what is left. Opening the
        // English worker never extends Whisper's own decode allowance.
        let budget = left().min(refine_budget(secs));
        if budget.is_zero() {
            return None;
        }
        let bin = self.whisper_bin()?;
        let model = self.model_file(model_pref, language)?;
        // Measured pace (seconds of work per second of speech; a short clip
        // still costs a few seconds' worth): skip what can't make it, and let
        // the estimate fade so a passing slow spell isn't remembered forever.
        {
            let mut pace = self.refine_pace.lock();
            if let Some(p) = *pace
                && p * secs.max(REFINE_FLOOR_SECS) > budget.as_secs_f64() * 1.25
            {
                *pace = Some(p * 0.95);
                return None;
            }
        }
        let _turn = self.listen.try_acquire().ok()?;
        let samples: Vec<i16> = pcm
            .as_chunks::<2>()
            .0
            .iter()
            .map(|b| i16::from_le_bytes(*b))
            .collect();
        let wav = wav::encode_pcm16(16_000, &samples);
        if wav::silent(&wav) {
            return None;
        }
        let tmp = Scratch::new(&self.dir.join("tmp")).ok()?;
        let input = tmp.write("in.wav", &wav).ok()?;
        let (args, _, _) = whisper_args(&model, &input, language, Some(secs), hint);
        let started = Instant::now();
        // The engine's own limit stays generous (it also caps CPU seconds,
        // which several threads use up faster than the clock); the budget is
        // the wall-clock deadline, and dropping the run stops the engine.
        let out = tokio::time::timeout(
            budget,
            run(&bin, &args, None, &tmp.dir, Duration::from_secs(120)),
        )
        .await;
        let took = started.elapsed().as_secs_f64() / secs.max(REFINE_FLOOR_SECS);
        {
            let mut pace = self.refine_pace.lock();
            *pace = Some(if out.is_err() {
                // Stopped at the deadline: it would have needed longer still.
                pace.unwrap_or(0.0).max(took * 1.5)
            } else {
                pace.map_or(took, |old| old * 0.5 + took * 0.5)
            });
        }
        let Ok(Ok(out)) = out else {
            return None;
        };
        let text = clean_transcript(&String::from_utf8_lossy(&out));
        if looped(&text, 3) || echoes_hint(&text, hint) {
            return None;
        }
        let text = filter_transcript(text, Some(secs));
        (!text.is_empty()).then_some(text)
    }

    /// Text to speech with the server's voice: a WAV file. For a listener
    /// without a device of its own (a voice link, this computer).
    pub async fn speak(&self, text: &str, voice_id: &str) -> Result<Vec<u8>, Failure> {
        let listener = Listener::default();
        self.speak_at(text, voice_id, self.piper_generation(), &listener)
            .await
    }

    pub(crate) async fn speak_at(
        &self,
        text: &str,
        voice_id: &str,
        generation: u64,
        listener: &Listener,
    ) -> Result<Vec<u8>, Failure> {
        if pocket::voice(voice_id).is_some() {
            return self
                .speak_pocket(text, voice_id, generation, listener)
                .await;
        }
        self.speak_piper(text, voice_id, generation, false).await
    }

    pub(crate) fn warm_piper(&self, voice_id: &str) {
        // The natural voice, and Piper beside it always: Piper takes a
        // sentence over within a second or two whenever the natural voice
        // is still starting, busy or has gone quiet, and can't load first.
        self.warm_pocket(voice_id);
        let voice_id = pocket::voice(voice_id).map_or(voice_id, |_| pocket::fallback());
        if let (Some(bin), Some(model)) = (self.piper_bin(), self.voice_file(voice_id)) {
            self.speak
                .warm(&self.dir.join("tmp"), bin, model, self.piper_generation());
        }
    }

    pub(crate) fn piper_generation(&self) -> u64 {
        self.speak.generation()
    }

    pub(crate) fn reset_piper(&self) {
        self.speak.reset();
        self.pocket.reset();
    }

    async fn speak_piper(
        &self,
        text: &str,
        voice_id: &str,
        generation: u64,
        check: bool,
    ) -> Result<Vec<u8>, Failure> {
        let not_ready = || Failure::NotReady("the server's voice isn't set up yet".into());
        let bin = self.piper_bin().ok_or_else(not_ready)?;
        let model = self.voice_file(voice_id).ok_or_else(not_ready)?;
        // Piper reads a line at a time and each line replaces the file: one line.
        let line: String = text
            .chars()
            .map(|c| if c.is_control() { ' ' } else { c })
            .take(MAX_SPEAK_CHARS)
            .collect();
        let line = line.split_whitespace().collect::<Vec<_>>().join(" ");
        if line.is_empty() {
            return Err(Failure::Bad("nothing to say".into()));
        }
        let limit = Duration::from_secs((20 + line.len() as u64 / 8).min(300));
        self.speak
            .speak(
                &self.dir.join("tmp"),
                piper::Speech {
                    bin,
                    model,
                    text: line,
                    generation,
                    check,
                },
                limit,
            )
            .await
    }

    /// Keep a recording (the user turned keeping on): `voice/recordings`.
    pub fn keep(&self, audio: &[u8], mime: &str) -> std::io::Result<PathBuf> {
        space::admit(
            space::available(&self.dir).map_err(std::io::Error::other)?,
            audio.len() as u64,
        )
        .map_err(std::io::Error::other)?;
        let dir = self.dir.join("recordings");
        std::fs::create_dir_all(&dir)?;
        let ext = match mime.split(';').next().unwrap_or("").trim() {
            "audio/wav" | "audio/x-wav" | "audio/wave" => "wav",
            "audio/ogg" => "ogg",
            "audio/mpeg" | "audio/mp3" => "mp3",
            "audio/mp4" | "audio/m4a" | "audio/x-m4a" | "audio/aac" => "m4a",
            "audio/flac" => "flac",
            _ => "webm",
        };
        let stamp = time::OffsetDateTime::now_utc()
            .format(time::macros::format_description!(
                "[year][month][day]-[hour][minute][second]"
            ))
            .unwrap_or_default();
        let path = dir.join(format!("{stamp}-{:016x}.{ext}", rand::random::<u64>()));
        retention::write_checked(&path, audio, &|work| {
            space::admit(space::available(&dir).map_err(std::io::Error::other)?, work)
                .map_err(std::io::Error::other)
        })?;
        Ok(path)
    }

    /// Recordings kept, and their total size.
    pub fn kept(&self) -> (u32, u64) {
        let Ok(rd) = std::fs::read_dir(self.dir.join("recordings")) else {
            return (0, 0);
        };
        rd.flatten()
            .filter_map(|e| e.metadata().ok().filter(|m| m.is_file()))
            .fold((0, 0), |(n, b), m| (n + 1, b + m.len()))
    }

    pub fn delete_kept(&self) -> std::io::Result<()> {
        match std::fs::remove_dir_all(self.dir.join("recordings")) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }
}

enum Part {
    Program(catalog::Program),
    File(String, catalog::Download),
}

impl Part {
    fn pin(&self) -> &catalog::Download {
        match self {
            Part::Program(p) => &p.archive,
            Part::File(_, d) => d,
        }
    }

    fn size(&self) -> u64 {
        self.pin().size
    }

    fn destination(&self, root: &Path) -> PathBuf {
        match self {
            Part::Program(p) => root
                .join("downloads")
                .join(format!("{}-{}.download", p.dir, p.archive.sha256)),
            Part::File(rel, _) => root.join(rel),
        }
    }

    fn receipt(&self, root: &Path) -> PathBuf {
        match self {
            Part::Program(p) => root.join(p.dir).join(".pin"),
            Part::File(..) => suffixed(&self.destination(root), ".pin"),
        }
    }

    fn fingerprint(&self) -> String {
        format!("{} {}", self.pin().size, self.pin().sha256)
    }

    // Old installs didn't keep receipts. They remain usable until replaced;
    // new installs record the exact pin so a release change is not missed.
    fn usable(&self, root: &Path) -> bool {
        match std::fs::read_to_string(self.receipt(root)) {
            Ok(saved) => {
                saved == self.fingerprint()
                    && (!matches!(self, Self::File(..))
                        || self
                            .destination(root)
                            .metadata()
                            .is_ok_and(|m| m.len() == self.size()))
            }
            Err(e) => e.kind() == std::io::ErrorKind::NotFound,
        }
    }

    fn available(&self, root: &Path) -> bool {
        self.usable(root)
            && match self {
                Part::Program(p) => find_bin(&root.join(p.dir), p.bin, 3).is_some(),
                Part::File(..) => self.destination(root).is_file(),
            }
    }

    fn mark(&self, root: &Path) -> Result<(), String> {
        let receipt = self.receipt(root);
        let tmp = suffixed(&receipt, ".new");
        std::fs::write(&tmp, self.fingerprint())
            .and_then(|()| crate::platform::put_in_place(&tmp, &receipt))
            .map_err(|e| format!("can't record the checked voice download: {e}"))
    }

    async fn current(
        &self,
        root: &Path,
        free: &(dyn Fn(&Path) -> Result<u64, String> + Sync),
    ) -> Result<bool, Blocked> {
        if !self.available(root) {
            return Ok(false);
        }
        if self.receipt(root).is_file() {
            return Ok(true);
        }
        if matches!(self, Self::File(..))
            && download::matches_pin(&self.destination(root), self.pin()).await?
        {
            space::admit(free(root).map_err(Blocked::Disk)?, 256).map_err(Blocked::Disk)?;
            self.mark(root)?;
            return Ok(true);
        }
        // A legacy extracted archive can't be verified against its archive pin.
        Ok(false)
    }

    fn saved(&self, root: &Path) -> u64 {
        let dest = self.destination(root);
        if matches!(self, Self::Program(_)) && dest.metadata().is_ok_and(|m| m.len() == self.size())
        {
            return self.size();
        }
        download::partial(&dest, self.pin())
            .metadata()
            .map_or(0, |m| m.len().min(self.size()))
    }

    fn work(&self, root: &Path) -> u64 {
        self.size().saturating_sub(self.saved(root))
            + if matches!(self, Part::Program(_)) {
                process::UNPACK_BYTES
            } else {
                0
            }
    }
}

/// A private folder for one run's files, removed when dropped.
struct Scratch {
    dir: PathBuf,
}

impl Scratch {
    fn new(parent: &Path) -> Result<Self, String> {
        Self::new_checked(parent, &|work| {
            space::admit(space::available(parent)?, work)
        })
    }

    fn new_checked(
        parent: &Path,
        admit: &dyn Fn(u64) -> Result<(), String>,
    ) -> Result<Self, String> {
        admit(AUDIO_BYTES * 2)?;
        let dir = parent.join(format!("run-{:016x}", rand::random::<u64>()));
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("can't make a temporary folder: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new()
                .mode(0o700)
                .create(&dir)
                .map_err(|e| format!("can't make a temporary folder: {e}"))?;
        }
        #[cfg(not(unix))]
        std::fs::create_dir(&dir).map_err(|e| format!("can't make a temporary folder: {e}"))?;
        Ok(Self { dir })
    }

    fn write(&self, name: &str, bytes: &[u8]) -> Result<PathBuf, String> {
        self.write_checked(name, bytes, &|work| {
            space::admit(space::available(&self.dir)?, work)
        })
    }

    fn write_checked(
        &self,
        name: &str,
        bytes: &[u8],
        admit: &dyn Fn(u64) -> Result<(), String>,
    ) -> Result<PathBuf, String> {
        admit(bytes.len() as u64)?;
        let path = self.dir.join(name);
        let mut o = std::fs::OpenOptions::new();
        o.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            o.mode(0o600);
        }
        use std::io::Write;
        let result = (|| {
            let mut file = o
                .open(&path)
                .map_err(|e| format!("can't write the recording: {e}"))?;
            let mut remaining = bytes.len() as u64;
            for chunk in bytes.chunks(64 * 1024) {
                admit(remaining)?;
                file.write_all(chunk)
                    .map_err(|e| format!("can't write the recording: {e}"))?;
                remaining -= chunk.len() as u64;
            }
            admit(0)
        })();
        if let Err(error) = result {
            let _ = std::fs::remove_file(&path);
            return Err(error);
        }
        Ok(path)
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// Choose a demuxer without probing. Older clients sent compressed audio;
/// current browser/Android capture writes PCM WAV directly.
fn compressed_format(audio: &[u8], mime: &str) -> Result<&'static str, Failure> {
    match mime.split(';').next().unwrap_or("").trim() {
        "audio/webm" if audio.starts_with(b"\x1a\x45\xdf\xa3") => Ok("matroska"),
        "audio/ogg" if audio.starts_with(b"OggS") => Ok("ogg"),
        "audio/mp4" | "audio/m4a" | "audio/x-m4a" if audio.get(4..8) == Some(b"ftyp") => Ok("mov"),
        _ => Err(Failure::Bad(
            "the server reads WAV, WebM, Ogg or MP4 audio recordings".into(),
        )),
    }
}

/// Normalize admitted legacy audio for Whisper. No demuxer or protocol probing.
async fn convert(tmp: &Scratch, audio: &[u8], mime: &str) -> Result<PathBuf, Failure> {
    let format = compressed_format(audio, mime)?;
    let Some(ffmpeg) = which("ffmpeg") else {
        return Err(Failure::Bad(
            "the server's speech recognition reads WAV recordings; update the Tessera app on this device".into(),
        ));
    };
    let input = tmp.write("in.audio", audio).map_err(Failure::Failed)?;
    let out = tmp.dir.join("in.wav");
    let mut flags = vec![
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file",
        "-f",
        format,
    ];
    if format == "mov" {
        flags.extend(["-enable_drefs", "0", "-use_absolute_path", "0"]);
    }
    flags.push("-i");
    let args: Vec<String> = flags
        .into_iter()
        .map(str::to_owned)
        .chain([
            input.to_string_lossy().into_owned(),
            "-map".into(),
            "0:a:0".into(),
            "-t".into(),
            "120.1".into(),
            "-ar".into(),
            "16000".into(),
            "-ac".into(),
            "1".into(),
            out.to_string_lossy().into_owned(),
        ])
        .collect();
    run(&ffmpeg, &args, None, &tmp.dir, Duration::from_secs(60)).await?;
    Ok(out)
}

async fn read_audio(path: &Path) -> Result<Vec<u8>, Failure> {
    let metadata = tokio::fs::metadata(path)
        .await
        .map_err(|e| Failure::Failed(format!("can't read speech: {e}")))?;
    if !metadata.is_file() {
        return Err(Failure::Failed(
            "speech must be a regular audio file".into(),
        ));
    }
    let size = metadata.len();
    if size > AUDIO_BYTES {
        return Err(Failure::Failed("speech is larger than 16 MB".into()));
    }
    use tokio::io::AsyncReadExt;
    let file = tokio::fs::File::open(path)
        .await
        .map_err(|e| Failure::Failed(format!("can't read speech: {e}")))?;
    let mut bytes = Vec::new();
    file.take(AUDIO_BYTES + 1)
        .read_to_end(&mut bytes)
        .await
        .map_err(|e| Failure::Failed(format!("can't read speech: {e}")))?;
    if bytes.len() as u64 > AUDIO_BYTES {
        return Err(Failure::Failed("speech is larger than 16 MB".into()));
    }
    if wav::info(&bytes).is_none_or(|i| i.seconds() > AUDIO_SECONDS) {
        return Err(Failure::Failed(
            "speech must be valid WAV, at most two minutes".into(),
        ));
    }
    Ok(bytes)
}

async fn run(
    bin: &Path,
    args: &[String],
    stdin: Option<String>,
    tmp: &Path,
    limit: Duration,
) -> Result<Vec<u8>, Failure> {
    process::run(bin, args, stdin, tmp, Limits::engine(limit)).await
}

/// whisper-cli's arguments for one clip: the quick ones (a part of the 30 s
/// window), the same with the whole window (for a retry), and whether the
/// window was shortened. `hint` becomes Whisper's prompt.
fn whisper_args(
    model: &Path,
    input: &Path,
    language: &str,
    secs: Option<f64>,
    hint: &str,
) -> (Vec<String>, Vec<String>, bool) {
    let threads = std::thread::available_parallelism().map_or(4, |n| n.get().clamp(1, 8));
    let lang = language.split(['-', '_']).next().unwrap_or("").trim();
    // It runs in the folder its recording is in.
    let here = input.parent().unwrap_or(input);
    let mut args: Vec<String> = vec![
        "-m".into(),
        process::told(here, model),
        "-f".into(),
        process::told(here, input),
        "-nt".into(),
        "-np".into(),
        "-t".into(),
        threads.to_string(),
        "-l".into(),
        if lang.len() == 2 {
            lang.to_ascii_lowercase()
        } else {
            "auto".into()
        },
        // Greedy and without retries at higher temperatures: quick.
        "-bs".into(),
        "1".into(),
        "-bo".into(),
        "1".into(),
        "-nf".into(),
    ];
    let hint = hint.trim();
    if !hint.is_empty() {
        args.extend(["--prompt".into(), hint.into()]);
    }
    let whole = args.clone();
    let mut shortened = false;
    if let Some(s) = secs {
        // The model looks at 30 s windows; a short clip needs a part of
        // one (50 positions a second), which is what makes it quick. Less
        // than 640 made the tiny model repeat 8 of 12 short phrases.
        let ctx = ((s * 50.0).ceil() as u32 + 128).clamp(640, 1500);
        args.extend(["-ac".into(), ctx.to_string()]);
        shortened = ctx < 1500;
    }
    (args, whole, shortened)
}

/// Whisper reads at least this much of its window however short the clip is
/// (`-ac` 640 positions), so short phrases cost about the same.
const REFINE_FLOOR_SECS: f64 = 4.0;

/// English (`en`, `en-GB`…) speech, which has English-only models.
fn english(language: &str) -> bool {
    language
        .split(['-', '_'])
        .next()
        .is_some_and(|l| l.eq_ignore_ascii_case("en"))
}

/// Whisper sometimes answers silence or noise with its prompt. Three hint
/// terms in a row, as the hint lists them, are the hint, not speech.
pub(crate) fn echoes_hint(text: &str, hint: &str) -> bool {
    let terms: Vec<String> = hint
        .trim_end_matches('.')
        .split(", ")
        .map(str::to_lowercase)
        .collect();
    let text = text.to_lowercase();
    terms.len() >= 3 && terms.windows(3).any(|w| text.contains(&w.join(", ")))
}

/// The text whisper printed, without the markers it uses for no speech.
fn clean_transcript(out: &str) -> String {
    let mut words = Vec::new();
    for line in out.lines() {
        let l = line.trim();
        let marker =
            |open: char, close: char| l.starts_with(open) && l.ends_with(close) && l.len() < 40;
        if l.is_empty() || marker('[', ']') || marker('(', ')') || marker('*', '*') {
            continue;
        }
        words.push(l);
    }
    words.join(" ")
}

/// Whisper stuck on a phrase: the same run of words (up to 40) three times
/// in a row. A person saying "no, no, no" looks the same, which only costs
/// a second, slower pass.
fn looped(text: &str, count: usize) -> bool {
    let words: Vec<String> = text
        .split_whitespace()
        .map(|w| {
            w.trim_matches(|c: char| !c.is_alphanumeric())
                .to_lowercase()
        })
        .filter(|w| !w.is_empty())
        .collect();
    let n = words.len();
    (1..=(n / count).min(40)).any(|p| {
        words
            .windows(p * count)
            .any(|run| run.chunks_exact(p).all(|part| part == &run[..p]))
    })
}

fn filter_transcript(text: String, secs: Option<f64>) -> String {
    // Only reject stand-alone stock sign-offs on short clips. Never blanket
    // reject a real short acknowledgement such as "Thank you".
    let sign_off = secs.is_some_and(|s| s < 4.0)
        && matches!(
            text.trim_matches(|c: char| !c.is_alphanumeric())
                .to_ascii_lowercase()
                .as_str(),
            "thanks for watching"
                | "thank you for watching"
                | "please subscribe"
                | "subtitles by the amara.org community"
        );
    if sign_off || looped(&text, 6) || !text.chars().any(char::is_alphanumeric) {
        String::new()
    } else {
        text
    }
}

/// `path` with `suffix` added to its name ("a.tar.gz" → "a.tar.gz.part").
fn suffixed(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    PathBuf::from(name)
}

/// A program in `root`, at most `depth` folders down.
fn find_bin(root: &Path, name: &str, depth: usize) -> Option<PathBuf> {
    let direct = root.join(name);
    if direct.is_file() {
        return Some(direct);
    }
    if depth == 0 {
        return None;
    }
    let mut dirs: Vec<PathBuf> = std::fs::read_dir(root)
        .ok()?
        .flatten()
        .filter(|e| e.file_type().is_ok_and(|t| t.is_dir()))
        .map(|e| e.path())
        .collect();
    dirs.sort();
    dirs.into_iter().find_map(|d| find_bin(&d, name, depth - 1))
}

/// A saved language wins, otherwise the locale of the server process.
pub(crate) fn server_language(saved: &str) -> String {
    if !saved.is_empty() {
        return saved.into();
    }
    let system = ["LC_ALL", "LC_MESSAGES", "LANG"]
        .into_iter()
        .find_map(|key| std::env::var(key).ok().filter(|s| !s.is_empty()));
    let system = system.as_deref().unwrap_or("en");
    let lang = system
        .split(['.', '@'])
        .next()
        .unwrap_or("")
        .replace('_', "-");
    if catalog::stream_model(&lang).is_some() {
        lang
    } else {
        "en".into()
    }
}

/// Quick enough for the larger speech model and for live words.
fn fast_cpu() -> bool {
    #[cfg(target_arch = "x86_64")]
    {
        std::arch::is_x86_feature_detected!("avx2")
    }
    #[cfg(not(target_arch = "x86_64"))]
    {
        cfg!(all(target_os = "macos", target_arch = "aarch64"))
    }
}

/// The client for the pinned engine, model and voice downloads. GitHub and
/// Hugging Face answer every one with a redirect to their file storage, so
/// it follows redirects, unlike the providers' client (which must never
/// carry a key to another address). It sends no credentials, and the
/// size and SHA-256 pins decide what is used. No compressed transfers: the
/// pins are of the files as stored.
fn download_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .no_proxy()
        .dns_resolver(Arc::new(crate::tools::web::PublicOnly))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() > MAX_REDIRECTS {
                attempt.error("too many redirects")
            } else if crate::tools::web::internal_url(attempt.url()) {
                attempt.error("redirect to a local or private address")
            } else if redirect_allowed(attempt.url(), attempt.previous()) {
                attempt.follow()
            } else {
                attempt.error("redirect away from https")
            }
        }))
        .referer(false)
        .connect_timeout(Duration::from_secs(15))
        .read_timeout(Duration::from_secs(20))
}

#[cfg(test)]
fn download_client() -> reqwest::Client {
    download_builder().build().unwrap()
}

/// Redirects a download may follow before it is given up.
const MAX_REDIRECTS: usize = 5;

/// A download that started over https stays on https.
fn redirect_allowed(next: &reqwest::Url, previous: &[reqwest::Url]) -> bool {
    next.scheme() == "https" || previous.iter().all(|u| u.scheme() == "http")
}

#[cfg(test)]
use download::{fetch_checked_test as fetch_checked, fetch_test as fetch};

fn unzip_program() -> Option<ZipTool> {
    if let Some(bin) = which("unzip") {
        Some(ZipTool::Unzip(bin))
    } else {
        which("python3").map(ZipTool::Python)
    }
}

enum ZipTool {
    Unzip(PathBuf),
    Python(PathBuf),
}

/// Undoes `archive`'s bzip2 into `plain`; false when it has none. In here
/// rather than by tar: the one of Windows 10 can't, and on Linux it calls a
/// program that small systems don't have.
async fn undo_bzip2(
    archive: &Path,
    plain: &Path,
    admit: &(dyn Fn(u64) -> Result<(), String> + Sync),
) -> std::io::Result<bool> {
    use std::io::{Error, Read as _, Seek as _, Write as _};
    let mut packed = std::fs::File::open(archive)?;
    let mut kind = [0; 3];
    if packed.read_exact(&mut kind).is_err() || &kind != b"BZh" {
        return Ok(false);
    }
    packed.rewind()?;
    let mut packed = bzip2::read::MultiBzDecoder::new(std::io::BufReader::new(packed));
    let mut out = std::fs::File::create(plain)?;
    let mut part = vec![0; 1024 * 1024];
    let mut size = 0;
    loop {
        let n = packed.read(&mut part)?;
        if n == 0 {
            return Ok(true);
        }
        size += n as u64;
        admit(size).map_err(Error::other)?;
        if size > process::UNPACK_BYTES {
            return Err(Error::other("it is larger than allowed"));
        }
        out.write_all(&part[..n])?;
        // A change of the settings, or the end of the server, comes between.
        tokio::task::yield_now().await;
    }
}

/// Unpacks a checked archive into `into` (made fresh). Windows tar also reads ZIP.
async fn unpack_archive(
    archive: &Path,
    into: &Path,
    label: &str,
    zip: bool,
    admit: &(dyn Fn(u64) -> Result<(), String> + Sync),
) -> Result<(), String> {
    let staging = suffixed(into, ".unpacking");
    let _ = tokio::fs::remove_dir_all(&staging).await;
    tokio::fs::create_dir_all(&staging)
        .await
        .map_err(|e| format!("can't unpack {label}: {e}"))?;
    let tar = if cfg!(windows) {
        std::env::var_os("SystemRoot")
            .map(|r| PathBuf::from(r).join("System32").join("tar.exe"))
            .filter(|p| p.is_file())
            .unwrap_or_else(|| PathBuf::from("tar"))
    } else {
        which("tar").ok_or("Install tar to set up voice on the server.")?
    };
    let plain = staging.join("plain.tar");
    let archive = match undo_bzip2(archive, &plain, admit).await {
        Ok(true) => &plain,
        Ok(false) => archive,
        Err(e) => {
            let _ = tokio::fs::remove_dir_all(&staging).await;
            return Err(format!("can't unpack {label}: {e}"));
        }
    };
    let archive_arg = process::told(&staging, archive);
    let staging_arg = process::told(&staging, &staging);
    let (bin, args) = if zip && !cfg!(windows) {
        match unzip_program()
            .ok_or_else(|| "Install unzip to set up live speech recognition.".to_string())?
        {
            ZipTool::Unzip(bin) => (
                bin,
                vec!["-q".into(), archive_arg, "-d".into(), staging_arg],
            ),
            ZipTool::Python(bin) => (
                bin,
                vec![
                    "-I".into(),
                    "-m".into(),
                    "zipfile".into(),
                    "-e".into(),
                    archive_arg,
                    staging_arg,
                ],
            ),
        }
    } else {
        (
            tar,
            vec!["-xf".into(), archive_arg, "-C".into(), staging_arg],
        )
    };
    let mut limits = Limits::engine(Duration::from_secs(120));
    limits.files = process::UNPACK_BYTES;
    limits.preparation = true;
    let out = process::run_checked(&bin, &args, None, &staging, limits, admit).await;
    if let Err(e) = out {
        let _ = tokio::fs::remove_dir_all(&staging).await;
        return Err(format!("can't unpack {label}: {e}"));
    }
    let _ = tokio::fs::remove_dir_all(into).await;
    let into = into.to_path_buf();
    let done = move || {
        let _ = std::fs::remove_file(plain);
        crate::platform::put_in_place(&staging, &into)
    };
    tokio::task::spawn_blocking(done)
        .await
        .unwrap_or_else(|e| Err(std::io::Error::other(e)))
        .map_err(|e| format!("can't unpack {label}: {e}"))
}

#[cfg(test)]
mod tests;
