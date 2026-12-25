//! Kyutai's Pocket TTS: a natural English voice, the server's default for
//! English wherever it runs well. The official program (MIT) and Kyutai's
//! weights without voice cloning (CC BY 4.0) are prepared like the other
//! engines: each file pinned to its size and SHA-256 and checked before it
//! is unpacked or run.
//!
//! The program has no line mode: its only resident form is `serve`, a small
//! HTTP server. Tessera starts it on 127.0.0.1 with a port the system picks,
//! reads that port from the program's own start line, and asks for speech
//! with the text alone. Tessera never sends a voice file or address: the
//! voice is one of Kyutai's built-in voices, loaded at start from its
//! pinned file.
//!
//! The program can only serve on a TCP port and takes no key (release
//! v4.0.1, `rust/src/server.rs`), so while the worker runs, anything on
//! this computer that can reach 127.0.0.1 can ask it too: other programs
//! of any user, a page in a local browser (a plain form post), an agent's
//! command. Besides `/tts` with a text it answers `/` and `/health`, and
//! `/tts` also takes a voice by address (`voice_url`) or as an uploaded
//! recording (`voice_wav`). What that can and can't do on Linux:
//! - The worker opens only its program, model, tokenizer and voice (to
//!   read), the system's shared libraries, and its own scratch folder (to
//!   write): Landlock, entered before the program runs (`process.rs`). It
//!   cannot open Tessera's keys, chats or anything else, whatever it is sent.
//!   Without Landlock on the computer the natural voice isn't used.
//! - Nothing leaves through it: no outgoing connection, no socket other
//!   than a plain TCP stream socket, no sending with fast open. A voice by
//!   address therefore fails.
//! - A caller can make it speak into the caller's own connection, upload a
//!   recording for it to read (into its scratch folder, all of it bounded
//!   together: `SCRATCH_MOST`), and keep it busy. A worker that works
//!   although Tessera asked it for nothing is stopped within about half a
//!   minute (`FOREIGN_CPU`); while it is kept busy the standard voice
//!   speaks, after about the time that voice needs for a sentence. One held
//!   by a reply read slowly uses no processor time: a sentence of Tessera's
//!   that gets no sound in time then counts as the voice failing, and the
//!   voice rests (`REST`). So a local caller can take the natural voice away
//!   for as long as it keeps at it, never speech itself.
//!
//! On Windows the worker runs in a job (memory limit, ends with Tessera)
//! with a cleared environment, but with no file or network boundary: there
//! a local caller can also make it fetch a voice by address. macOS has no
//! resident worker and keeps Piper.
//!
//! Piper stays installed and speaks instead whenever this voice isn't
//! installed, isn't fast enough on this computer, or fails.
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, BufReader};
use tokio::time::{Instant, timeout_at};

use super::catalog::{self, Download, Program};
use super::{Failure, Part, Scratch, process, space, stream};

macro_rules! release {
    ($file:literal) => {
        concat!(
            "https://github.com/kyutai-labs/pocket-tts/releases/download/v4.0.1/",
            $file
        )
    };
}

macro_rules! weights {
    ($($part:literal),+) => {
        concat!(
            "https://huggingface.co/kyutai/pocket-tts-without-voice-cloning/resolve/",
            "a7056f505a4a8ca72d8b5fb1440071d6f1a35739/languages/english/",
            $($part),+
        )
    };
}

/// What the processor can run, for the x86 builds: the regular releases
/// need x86-64-v3 (AVX2), the `-v2` ones only SSE4.2.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[cfg_attr(not(target_arch = "x86_64"), allow(dead_code))]
pub(super) enum Level {
    V3,
    V2,
    Older,
}

pub(super) fn level() -> Level {
    #[cfg(target_arch = "x86_64")]
    {
        use std::is_x86_feature_detected as has;
        if has!("avx")
            && has!("avx2")
            && has!("fma")
            && has!("bmi1")
            && has!("bmi2")
            && has!("f16c")
            && has!("lzcnt")
            && has!("movbe")
        {
            return Level::V3;
        }
        if has!("sse4.2") && has!("sse4.1") && has!("ssse3") && has!("popcnt") && has!("cmpxchg16b")
        {
            return Level::V2;
        }
        Level::Older
    }
    #[cfg(not(target_arch = "x86_64"))]
    Level::V3
}

/// The official program for this computer, if there is one that runs here.
pub(super) fn program() -> Option<Program> {
    #[cfg(test)]
    if USE_TEST_PROGRAM.get() {
        return Some(TEST_PROGRAM);
    }
    #[cfg(debug_assertions)]
    if std::env::var_os(TEST_PROGRAM_SWITCH).is_some() {
        return Some(TEST_PROGRAM);
    }
    // The worker answers on a local port: on Linux it only runs confined
    // to its own files, so without Landlock there is no natural voice.
    if cfg!(target_os = "linux") && !process::can_confine() {
        return None;
    }
    // The owner's own build, when the settings name one (`pocket_local.rs`).
    if let Some(own) = local::program() {
        return Some(own);
    }
    // A small board would download 233 MB to learn that it is too slow,
    // and measure with a worker of about 1 GB.
    if !roomy(
        std::thread::available_parallelism().map_or(1, |n| n.get()),
        memory_kb(),
    ) {
        return None;
    }
    program_for(std::env::consts::OS, std::env::consts::ARCH, level())
}

/// Enough computer for the natural voice to be worth offering: four
/// processors and 3 GB of memory (unknown memory counts as enough).
pub(super) fn roomy(cores: usize, memory_kb: Option<u64>) -> bool {
    cores >= 4 && memory_kb.is_none_or(|kb| kb >= 3 * 1024 * 1024 - 256 * 1024)
}

/// This computer's memory in kB, where the system says (Linux).
fn memory_kb() -> Option<u64> {
    let info = std::fs::read_to_string("/proc/meminfo").ok()?;
    let line = info.lines().find(|l| l.starts_with("MemTotal:"))?;
    line.split_whitespace().nth(1)?.parse().ok()
}

#[path = "pocket_local.rs"]
mod local;

/// Debug builds only: with this variable set, a program placed in
/// `voice/pocket-test/` stands in for the release (a local build for a
/// processor no release covers yet), so the whole path can be measured
/// there. Release builds never read it.
#[cfg(debug_assertions)]
pub const TEST_PROGRAM_SWITCH: &str = "TESSERA_TEST_POCKET_PROGRAM";
// Unit tests set it per thread, so other tests keep the real choice.
#[cfg(test)]
thread_local! {
    static USE_TEST_PROGRAM: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}
#[cfg(any(test, debug_assertions))]
const TEST_PROGRAM: Program = Program {
    dir: "pocket-test",
    bin: "pocket-tts",
    archive: Download {
        url: release!("not-downloaded"),
        sha256: "0000000000000000000000000000000000000000000000000000000000000000",
        size: 1_001,
    },
};

/// Release v4.0.1 (the program inside calls itself 3.3.0).
/// Each fingerprint matches the release's SHA256SUMS and GitHub's digest.
/// The `-v2` builds for processors without AVX2 are in the project's release
/// workflow, but no release has carried them yet: those computers keep Piper
/// until one does, then its pins go here.
/// macOS builds exist too, but a resident worker there has no guarantee
/// that it stops with Tessera (see `piper.rs`), so macOS keeps Piper.
pub(super) fn program_for(os: &str, arch: &str, level: Level) -> Option<Program> {
    let (dir, bin, archive) = match (os, arch, level) {
        ("linux", "x86_64", Level::V3) => (
            "pocket-4.0.1",
            "pocket-tts",
            Download {
                url: release!("pocket-tts-3.3.0-x86_64-unknown-linux-gnu.tar.gz"),
                sha256: "9abff0aa138a804e44052952d8c3bdaae247fb267ca8f4b83fe178897d1a0559",
                size: 8_641_335,
            },
        ),
        ("linux", "aarch64", _) => (
            "pocket-4.0.1",
            "pocket-tts",
            Download {
                url: release!("pocket-tts-3.3.0-aarch64-unknown-linux-gnu.tar.gz"),
                sha256: "2b9a727bffd86ea6d73370d675cbd91a7db118f11b7f5a60343c2d5da12b187a",
                size: 8_172_287,
            },
        ),
        ("windows", "x86_64", Level::V3) => (
            "pocket-4.0.1",
            "pocket-tts.exe",
            Download {
                url: release!("pocket-tts-3.3.0-x86_64-pc-windows-msvc.zip"),
                sha256: "98753041f2e65744b989776f87bccb93f1f574a08afe1890c5427ec94cd6309c",
                size: 7_914_990,
            },
        ),
        _ => return None,
    };
    Some(Program { dir, bin, archive })
}

/// The English model (100M parameters, float32) and its tokenizer.
pub(super) const MODEL: Download = Download {
    url: weights!("model.safetensors"),
    sha256: "4c56cbd171c63e8a26ea61f5d48b8a0cd8f3c51f4652c0ab9a19bfcced8c931d",
    size: 219_029_196,
};
pub(super) const TOKENIZER: Download = Download {
    url: weights!("tokenizer.json"),
    sha256: "f498428e1eafee50492f7be13dc9bfafcfc12e508cd0eb1b01c92ecd5d8c6687",
    size: 245_020,
};

/// One of Kyutai's built-in voices (a prepared voice state, not a recording).
pub struct PocketVoice {
    pub id: &'static str,
    pub name: &'static str,
    pub label: &'static str,
    pub file: Download,
}

macro_rules! voice {
    ($name:literal, $label:literal, $sha:literal, $size:literal) => {
        PocketVoice {
            id: concat!("pocket-", $name),
            name: $name,
            label: $label,
            file: Download {
                url: weights!("embeddings/", $name, ".safetensors"),
                sha256: $sha,
                size: $size,
            },
        }
    };
}

/// Only voices whose recordings anyone may use (CC0 or CC BY 4.0, see
/// THIRD_PARTY_NOTICES.md). The non-commercial ones (cosette from Expresso,
/// jean from EARS) are left out.
pub const VOICES: &[PocketVoice] = &[
    // Kyutai's own default. CC BY 4.0, voiced by Alba MacKenna.
    voice!(
        "alba",
        "English, Alba (natural)",
        "5850f417028fb2bf6de31e5e395e56ee7a21ac0e52ef31aebd4a6a2847d72e9c",
        6_244_152
    ),
    // CC0, Unmute voice donations.
    voice!(
        "marius",
        "English, Marius (natural)",
        "05621a1fa88bfe110063dd6fd206d0262891e374a36a04edc309317e961f14c9",
        6_244_152
    ),
    voice!(
        "javert",
        "English, Javert (natural)",
        "2bfe465c053195e9650cbdee889de3c941971ced3f2c69f71ad3e91cde202948",
        6_145_848
    ),
    // CC BY 4.0, VCTK (University of Edinburgh).
    voice!(
        "fantine",
        "English, Fantine (natural)",
        "2c3cde0d2324a9bf4d77dc28f9bfb9fe78e8e1f8c29a412f035fb4855b09fda3",
        6_440_760
    ),
    voice!(
        "eponine",
        "English, Eponine (natural)",
        "ea923ff050147966af1c7ebd0978fd16f099ead813dfcd1fd2f927d709307f50",
        6_932_280
    ),
    voice!(
        "azelma",
        "English, Azelma (natural)",
        "3073cbb90cd659fbfe15aa38449ddd4588c6d6c1a1de64fa36422bbb95f96b4e",
        7_178_040
    ),
];

pub const DEFAULT_VOICE: &str = "pocket-alba";

pub fn voice(id: &str) -> Option<&'static PocketVoice> {
    VOICES.iter().find(|v| v.id == id)
}

/// The Piper voice that speaks when a Pocket voice can't.
pub(super) fn fallback() -> &'static str {
    catalog::voice_for("en").id
}

/// English speech hints: empty (the server's default), `en`, `en-GB`…
pub(super) fn english(language: &str) -> bool {
    let short = language.trim().split(['-', '_']).next().unwrap_or("");
    short.is_empty() || short.eq_ignore_ascii_case("en")
}

/// The voice the settings ask for: an explicit choice is kept (a Piper
/// voice stays Piper), "by language" means Pocket for English where this
/// computer has a build of it, Piper otherwise.
pub(super) fn wanted(chosen: &str, language: &str, build: bool) -> &'static str {
    if let Some(v) = voice(chosen) {
        return v.id;
    }
    if let Some(v) = catalog::voice(chosen) {
        return v.id;
    }
    if build && english(language) {
        return DEFAULT_VOICE;
    }
    catalog::voice_for(language).id
}

pub(super) fn files(v: &PocketVoice) -> [Part; 3] {
    [
        Part::File("pocket/model.safetensors".into(), MODEL),
        Part::File("pocket/tokenizer.json".into(), TOKENIZER),
        Part::File(format!("pocket/voices/{}.safetensors", v.name), v.file),
    ]
}

/// What preparing a Pocket voice downloads: the program, the model and the
/// voice, plus the Piper voice that stands in for it.
pub(super) fn parts(voice_id: &str) -> Vec<Part> {
    let mut out = Vec::new();
    let Some(v) = voice(voice_id) else {
        return out;
    };
    // Without a build here (a moved computer) the stand-in still comes.
    if let Some(p) = program() {
        // The owner's own build is already here; nothing is fetched for it.
        if !local::is(&p) {
            out.push(Part::Program(p));
        }
        out.extend(files(v));
    }
    if catalog::piper().is_some()
        && let Some(f) = catalog::voice(fallback())
    {
        out.extend([
            Part::File(format!("voices/{}.onnx", f.id), f.onnx),
            Part::File(format!("voices/{}.onnx.json", f.id), f.json),
        ]);
    }
    out
}

/// Seconds of work per second of speech this computer needs at most. Below
/// 1 the next sentence is ready before the current one ends; the margin
/// covers a busier moment than the one measured.
pub const MAX_PACE: f64 = 0.75;
/// A "too slow" verdict is measured again after this long (the computer may
/// have been busy).
const RECHECK: Duration = Duration::from_secs(24 * 3600);
/// The speed check in the background waits until nobody has used the voice
/// for this long: measured beside a conversation (the standard voice, the
/// live decoder and the final hearing all at work) it reads slow, and that
/// verdict would stand for a day.
const QUIET: Duration = Duration::from_secs(300);
/// The fixed sentence of the speed check (about four seconds of speech).
pub const CHECK_TEXT: &str =
    "I looked through the garden plan, and Tuesday afternoon is best for the seedlings.";

/// How fast this computer runs the voice, measured once after install.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Fitness {
    /// The program it was measured with (its archive's SHA-256).
    pub program: String,
    pub threads: usize,
    /// Seconds of work per second of speech.
    pub pace: f64,
    /// Until the first sound, in milliseconds.
    pub first_ms: u64,
    /// When (seconds since 1970).
    pub at: u64,
    /// How long the listener of a streamed sentence waits for its first
    /// sound here, in seconds per second of speech: when the start rule
    /// (`stream.rs`) would have let the check's sentence begin, given the
    /// way its audio arrived. Absent in a verdict from before it was
    /// measured.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub start: Option<f64>,
    /// What Piper needs on this computer, in the same check: seconds of
    /// work per second of speech once it runs. Absent where it couldn't
    /// be measured.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub piper: Option<f64>,
    /// The program can't run on this computer's processor at all. That
    /// doesn't change with time: it is never measured again.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub broken: bool,
}

/// How much later than this computer's Piper a streamed sentence of the
/// natural voice may start, per second of speech: half a second on the
/// check's sentence.
pub const LATER: f64 = 0.12;

impl Fitness {
    /// Fast enough to speak here: it makes speech faster than it plays,
    /// and a streamed sentence starts no later than Piper has one whole:
    /// Piper on a slow server ([`WHOLE_PACE`]) and, where it was measured,
    /// Piper on this computer (within [`LATER`]). On a slow computer the
    /// program hands its audio over in lumps too large for an early start,
    /// and Piper is sooner. A verdict without a measured start (from
    /// before it was measured) is no verdict: the voice is measured again.
    pub fn able(&self) -> bool {
        let latest = self
            .piper
            .map_or(WHOLE_PACE, |piper| WHOLE_PACE.min(piper + LATER));
        !self.broken && self.pace <= MAX_PACE && self.start.is_some_and(|start| start <= latest)
    }

    /// A verdict to go by for now: measured the way it is judged today
    /// (with a start), or a check that failed.
    fn measured(&self) -> bool {
        self.start.is_some() || self.pace > MAX_PACE
    }
}

fn now() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

fn fitness_path(root: &Path) -> PathBuf {
    root.join("pocket").join("fitness.json")
}

/// The saved verdict for this program and thread count, if it still holds.
pub(super) fn fitness(root: &Path, p: &Program) -> Option<Fitness> {
    let saved: Fitness = serde_json::from_slice(&std::fs::read(fitness_path(root)).ok()?).ok()?;
    let recent = now().saturating_sub(saved.at) < RECHECK.as_secs();
    let fresh = saved.able() || saved.broken || (saved.measured() && recent);
    (saved.program == p.archive.sha256 && saved.threads == threads() && fresh).then_some(saved)
}

fn save_fitness(root: &Path, f: &Fitness) -> Result<(), String> {
    let path = fitness_path(root);
    let tmp = path.with_extension("json.new");
    std::fs::create_dir_all(root.join("pocket"))
        .and_then(|()| std::fs::write(&tmp, serde_json::to_vec(f).unwrap_or_default()))
        .and_then(|()| crate::platform::put_in_place(&tmp, &path))
        .map_err(|e| format!("can't save the voice speed check: {e}"))
}

/// Threads for the voice: most of the computer, leaving room for the server.
/// Decided once per run: a CPU limit that changes while the server runs
/// (a control group) would otherwise void the speed check each time.
pub(super) fn threads() -> usize {
    static THREADS: std::sync::OnceLock<usize> = std::sync::OnceLock::new();
    *THREADS
        .get_or_init(|| threads_for(std::thread::available_parallelism().map_or(1, |n| n.get())))
}

pub(super) fn threads_for(cores: usize) -> usize {
    cores.saturating_sub(2).clamp(1, 8).min(cores.max(1))
}

/// Why the voice in the settings isn't the one speaking, in plain words.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Standby {
    /// Ready, measured fast enough: Pocket speaks.
    Speaks,
    /// No build for this computer's processor or system.
    NoBuild,
    /// Not downloaded yet (or the speed check hasn't run).
    NotReady,
    /// Measured too slow here.
    TooSlow,
    /// Failed a moment ago; tried again later.
    Resting,
}

impl Standby {
    pub fn note(self) -> Option<&'static str> {
        match self {
            Standby::TooSlow => Some("too slow on this computer, the standard voice speaks"),
            Standby::Resting => Some("stopped working just now, the standard voice speaks"),
            _ => None,
        }
    }
}

/// The choice rule on its own, for the settings and the tests.
pub(super) fn standby(build: bool, installed: bool, fit: Option<bool>, resting: bool) -> Standby {
    match (build, installed, fit) {
        (false, ..) => Standby::NoBuild,
        (true, false, _) | (true, true, None) => Standby::NotReady,
        (true, true, Some(false)) => Standby::TooSlow,
        (true, true, Some(true)) if resting => Standby::Resting,
        (true, true, Some(true)) => Standby::Speaks,
    }
}

/// How long the voice rests after it failed, before it is tried again.
/// A voice that has to rest again soon after rests twice as long each time
/// ([`LONGEST_REST`] at most), so a computer that is busy all day doesn't
/// change voices every ten minutes.
const REST: Duration = Duration::from_secs(600);
const LONGEST_REST: Duration = Duration::from_secs(8 * 3600);
/// A rest that ended this long ago says nothing about now.
const FORGET: Duration = Duration::from_secs(2 * 3600);
/// For an app that doesn't name its replies ([`Listener`]), a reply is a
/// run of its sentences with less than this between them. The voice that
/// speaks a reply's first sentence speaks them all: a rest begins and ends
/// between replies, never inside one.
pub(super) const REPLY_GAP: Duration = Duration::from_secs(20);
/// A device's reply record is forgotten after this long without a sentence.
const KEPT: Duration = Duration::from_secs(3600);
/// A warm start gets this long. One that hangs holds nothing up: the
/// standard voice speaks meanwhile.
const START: Duration = Duration::from_secs(30);
/// Processor time one worker may use in its life: hours of speech. The
/// system stops a worker that reaches it, which is a reason to start a
/// fresh one, not to rest the voice.
const CPU_LIFE: Duration = Duration::from_secs(4 * 3600);
/// A worker past this much is replaced in a pause between replies, so the
/// limit above is never met in the middle of a sentence.
const CPU_RECYCLE: f64 = 3_600.0;
/// Processor seconds a worker may use between two looks (ten seconds apart)
/// while Tessera asked it for nothing. More means something else on this
/// computer is using its local port: the worker is stopped, and a fresh one
/// starts when the voice is next needed.
const FOREIGN_CPU: f64 = 4.0;
/// Above this live pace the voice isn't ahead of the listener any more:
/// a sentence would start no sooner than the standard voice has it whole.
/// Between [`MAX_PACE`] and this a streamed sentence only starts later.
pub(super) const REST_PACE: f64 = 0.90;
/// How soon Piper has a sentence whole on a slow server: about 0.40 s per
/// second of speech (2.2 s for a 20 word sentence).
/// The natural voice speaks only where its listener's first sound is no
/// later than that. For an app that asks for whole sentences that is the
/// whole sentence's time (the natural voice at 0.70 needs 3.9 s for those
/// 20 words: Piper keeps speaking). For a streamed sentence it is the wait
/// for its start ([`Fitness::start`]; on a slow server 3.0 s, so Piper there
/// too, while a short sentence would have started as soon as Piper's).
pub const WHOLE_PACE: f64 = 0.40;
/// Longer than Piper's two minutes: a reply that comes after a few minutes
/// of work (the agent ran tools) should find the voice that spoke before
/// it still loaded, or the standard voice speaks that whole reply.
pub(super) const IDLE: Duration = Duration::from_secs(300);

/// What becomes of the worker at one of the reaper's looks.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Fate {
    Keep,
    /// Unused for [`IDLE`], or no longer the one the settings ask for.
    Stop,
    /// It worked although Tessera asked it for nothing: something else on
    /// this computer is using its port.
    Foreign,
    /// It has used much of its processor time: a fresh one, between replies.
    Renew,
}

/// `idle`: since Tessera last asked the worker for anything or read from
/// it. `used`, `lately`: processor seconds in its life and since the look
/// before (ten seconds ago). `current`: alive and the one the settings want.
pub(super) fn fate(idle: Duration, used: f64, lately: f64, current: bool) -> Fate {
    if !current || idle >= IDLE {
        Fate::Stop
    } else if idle >= Duration::from_secs(20) && lately > FOREIGN_CPU {
        Fate::Foreign
    } else if used >= CPU_RECYCLE && idle >= REPLY_GAP {
        Fate::Renew
    } else {
        Fate::Keep
    }
}

/// Processor seconds the worker used since the look `seen` (its total then,
/// and when) that Tessera can't account for: none when Tessera asked it
/// something or read from it (`last`) since that look.
pub(super) fn foreign_cpu(
    seen: Option<(f64, std::time::Instant)>,
    last: std::time::Instant,
    used: f64,
) -> f64 {
    match seen {
        Some((before, at)) if at > last => (used - before).max(0.0),
        _ => 0.0,
    }
}

/// What one worker runs: the program, the model and the voice.
#[derive(Debug, Clone, PartialEq)]
pub(super) struct Spec {
    pub bin: PathBuf,
    pub model: PathBuf,
    pub tokenizer: PathBuf,
    pub voice: PathBuf,
    pub threads: usize,
}

/// The resident worker, one at a time, unloaded after [`IDLE`].
#[derive(Default)]
pub(super) struct Speaker {
    inner: Arc<Inner>,
}

#[derive(Default)]
struct Inner {
    worker: tokio::sync::Mutex<Option<Worker>>,
    generation: AtomicU64,
    reaper: std::sync::OnceLock<()>,
    rest: parking_lot::Mutex<Option<std::time::Instant>>,
    told: AtomicBool,
    checking: AtomicBool,
    /// How fast the latest streamed replies ran (`stream.rs`).
    live: parking_lot::Mutex<stream::Live>,
    /// The current rest is for being too slow just now, not for failing.
    behind: AtomicBool,
    /// A warm start holds the worker right now.
    starting: AtomicBool,
    /// Each device's reply being spoken and the voice that began it. How
    /// fast the worker runs and whether it rests are the computer's, for
    /// everyone; which voice a reply has and when its audio plays are only
    /// that listener's.
    runs: parking_lot::Mutex<std::collections::HashMap<String, Run>>,
    /// Rests in a row, and when the latest one ends.
    strikes: parking_lot::Mutex<(u32, Option<std::time::Instant>)>,
    /// When a voice request last arrived (a phrase ended, a sentence was
    /// asked for): the speed check waits for a quiet moment.
    active: parking_lot::Mutex<Option<std::time::Instant>>,
}

/// Who a sentence is spoken for: the device that asked and, where its app
/// names them, the reply (answer) the sentence belongs to.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Listener {
    device: String,
    reply: Option<String>,
}

impl Listener {
    /// `reply`: the app's name for the answer, the same for each of its
    /// sentences. Both are kept for a while, so they are cut short.
    pub fn new(device: Option<&str>, reply: Option<&str>) -> Self {
        let short = |s: &str| s.chars().take(128).collect::<String>();
        Self {
            device: device.map(short).unwrap_or_default(),
            reply: reply.filter(|r| !r.is_empty()).map(short),
        }
    }
}

/// One device's reply: which voice began it, when its latest sentence was
/// asked for or ended, and until when the audio sent so far plays.
#[derive(Clone)]
struct Run {
    reply: Option<String>,
    natural: bool,
    last: std::time::Instant,
    playing: Option<Instant>,
}

impl Run {
    fn new(listener: &Listener, natural: bool) -> Self {
        Self {
            reply: listener.reply.clone(),
            natural,
            last: std::time::Instant::now(),
            playing: None,
        }
    }

    /// The sentence asked for now belongs to this reply: the one the app
    /// named, or for an app that names none, one that came soon enough.
    fn holds(&self, listener: &Listener) -> bool {
        match (&listener.reply, &self.reply) {
            (Some(asked), Some(kept)) => asked == kept,
            (None, None) => self.last.elapsed() < REPLY_GAP,
            _ => false,
        }
    }
}

impl Inner {
    /// The voice rests: twice as long when it rested not long ago.
    fn rest(&self, behind: bool) -> Duration {
        let now = std::time::Instant::now();
        let mut strikes = self.strikes.lock();
        if strikes.1.is_none_or(|ended| now > ended + FORGET) {
            strikes.0 = 0;
        }
        let rest = REST.saturating_mul(1 << strikes.0.min(8)).min(LONGEST_REST);
        strikes.0 += 1;
        strikes.1 = Some(now + rest);
        *self.rest.lock() = Some(now + rest);
        self.behind.store(behind, Ordering::Relaxed);
        rest
    }

    /// The natural voice failed: the standard voice speaks for a while.
    /// The log says so once.
    fn failed(&self, why: &Failure) {
        self.rest(false);
        if !self.told.swap(true, Ordering::Relaxed) {
            tracing::warn!("the natural voice failed, the standard voice speaks for now: {why}");
        }
    }
}

impl Speaker {
    pub fn reset(&self) {
        self.inner.generation.fetch_add(1, Ordering::Relaxed);
    }

    pub fn resting(&self) -> bool {
        self.inner
            .rest
            .lock()
            .is_some_and(|until| std::time::Instant::now() < until)
    }

    /// The natural voice couldn't speak a sentence, and the standard voice
    /// speaks it and the rest of this listener's reply. Only a real failure
    /// earns a rest: a busy worker, one that is still starting, one the
    /// system stopped at its processor limit (a fresh one starts) or a
    /// sentence too long for it are not the voice failing.
    pub fn gave_up(&self, listener: &Listener, why: &Failure) {
        self.yields(listener);
        if let Failure::Failed(_) = why {
            self.inner.failed(why);
        }
    }

    /// Whether the natural voice speaks the sentence asked for now.
    /// `fresh` is what a new reply would get (installed, fast enough, not
    /// resting). It decides a reply's first sentence only: the voice that
    /// began a reply keeps it, so the listener never hears it change
    /// because a rest began or ended half way through an answer. Another
    /// device's reply never decides it.
    pub fn takes(&self, listener: &Listener, fresh: bool) -> bool {
        let mut runs = self.inner.runs.lock();
        runs.retain(|_, run| run.last.elapsed() < KEPT);
        if let Some(run) = runs.get_mut(&listener.device)
            && run.holds(listener)
        {
            run.last = std::time::Instant::now();
            return run.natural;
        }
        runs.insert(listener.device.clone(), Run::new(listener, fresh));
        fresh
    }

    /// The sentence is expected to run past what one reply may hold (two
    /// minutes of audio): the standard voice speaks it, rather than the
    /// natural one for two minutes and then the standard one all over.
    pub fn too_long(&self, fit: &Fitness, line: &str) -> bool {
        self.live(fit).seconds(line.chars().count()) > process::AUDIO_SECONDS * 0.9
    }

    /// The standard voice has this listener's reply from here on. A late
    /// request of a reply that is over changes nothing.
    fn yields(&self, listener: &Listener) {
        let mut runs = self.inner.runs.lock();
        match runs.get_mut(&listener.device) {
            Some(run) if run.reply == listener.reply => {
                (run.natural, run.last) = (false, std::time::Instant::now());
            }
            Some(_) => {}
            None => {
                runs.insert(listener.device.clone(), Run::new(listener, false));
            }
        }
    }

    /// Until when the listener is busy with the audio of this reply sent
    /// so far (a sentence asked for ahead of time plays after that).
    fn playing(&self, listener: &Listener) -> Option<Instant> {
        let runs = self.inner.runs.lock();
        let run = runs.get(&listener.device)?;
        (run.reply == listener.reply).then_some(run.playing)?
    }

    /// A sentence went out to `listener`: `seconds` of audio that began
    /// playing at `from` at the earliest. The reply's pause counts from here.
    fn sent(&self, listener: &Listener, from: Instant, seconds: f64) {
        if let Some(run) = self.inner.runs.lock().get_mut(&listener.device)
            && run.reply == listener.reply
        {
            let from = run.playing.map_or(from, |until| until.max(from));
            run.playing = Some(from + Duration::from_secs_f64(seconds.max(0.0)));
            run.last = std::time::Instant::now();
        }
    }

    /// The rest in force is for falling behind (a busy moment).
    pub fn behind(&self) -> bool {
        self.resting() && self.inner.behind.load(Ordering::Relaxed)
    }

    /// The live speed, or the speed check's while there is no fresh one.
    pub fn live(&self, fit: &Fitness) -> stream::Live {
        self.inner
            .live
            .lock()
            .or(stream::Live::measured(fit.pace, fit.first_ms))
    }

    /// One sentence ran: remember its speed. Falling behind the listener
    /// once only makes the next sentences start with more in hand
    /// (`stream::Live::saw`). A voice that falls behind again soon after,
    /// or isn't ahead of the listener any more, rests, and the standard
    /// voice speaks: from the next reply on, never inside this one.
    fn saw(&self, fit: &Fitness, seen: &stream::Seen) {
        let (pace, again) = {
            let mut live = self.inner.live.lock();
            let mut now = live.or(stream::Live::measured(fit.pace, fit.first_ms));
            let again = seen.behind && now.cautious();
            now.saw(seen);
            *live = now;
            (now.pace(), again)
        };
        if (again || pace > REST_PACE) && !self.resting() {
            let rest = self.inner.rest(true);
            tracing::info!(
                "the natural voice can't keep up right now ({pace:.2} s of work per second of speech), the standard voice speaks for {} minutes after this reply",
                rest.as_secs() / 60
            );
        }
    }

    /// The voice is in use (a phrase ended, a sentence was asked for).
    pub fn heard(&self) {
        *self.inner.active.lock() = Some(std::time::Instant::now());
    }

    /// Measure in the background (one check at a time), once the voice
    /// has been left alone for [`QUIET`]; Piper speaks meanwhile. Every
    /// check waits so, the first one after an install too: measured beside
    /// a conversation the voice reads slow, and that verdict stands a day.
    pub fn check_later(
        &self,
        root: &Path,
        p: Program,
        spec: Spec,
        piper: Option<Stand>,
        availability: &tokio::sync::watch::Sender<()>,
    ) {
        let Some(checking) = Checking::claim(&self.inner) else {
            return;
        };
        let root = root.to_owned();
        // How much longer the voice must be left alone, as of now.
        let wait = |inner: &Inner| {
            let ago = (*inner.active.lock())?.elapsed();
            (ago < QUIET).then(|| QUIET - ago)
        };
        let availability = availability.clone();
        let mut more = wait(&checking.0);
        tokio::spawn(async move {
            while let Some(longer) = more {
                tokio::time::sleep(longer).await;
                more = wait(&checking.0);
            }
            let measured = measure(&root, &p, &spec, piper.as_ref()).await;
            record(&root, &p, &spec, measured);
            // An unwritable verdict must not immediately start another check.
            if fitness(&root, &p).is_some() {
                availability.send_replace(());
            }
            drop(checking);
        });
    }

    fn reaper(&self) {
        self.inner.reaper.get_or_init(|| {
            let inner = Arc::downgrade(&self.inner);
            tokio::spawn(async move {
                loop {
                    tokio::time::sleep(Duration::from_secs(10)).await;
                    let Some(inner) = inner.upgrade() else { break };
                    let Ok(mut slot) = inner.worker.try_lock() else {
                        continue;
                    };
                    let Some(w) = slot.as_mut() else { continue };
                    let (used, lately) = w.cpu_used();
                    let current =
                        w.generation == inner.generation.load(Ordering::Relaxed) && w.alive();
                    let fate = fate(w.idle(), used, lately, current);
                    if fate == Fate::Keep {
                        continue;
                    }
                    let (home, spec) = (w.home.clone(), w.spec.clone());
                    if let Some(w) = slot.take() {
                        w.stop().await;
                    }
                    match fate {
                        Fate::Foreign => tracing::warn!(
                            "something else on this computer used the natural voice's worker; it was stopped and starts again when the voice is needed"
                        ),
                        // Still in use: a fresh one, in this pause.
                        Fate::Renew => inner.start(&mut slot, &home, &spec).await,
                        _ => {}
                    }
                }
            });
        });
    }

    /// Start the worker ahead of the first reply, if it isn't running.
    pub fn warm(&self, scratch: &Path, spec: Spec) {
        if !cfg!(any(target_os = "linux", windows)) {
            return;
        }
        self.reaper();
        let inner = self.inner.clone();
        let scratch = scratch.to_owned();
        tokio::spawn(async move {
            let Ok(mut slot) = inner.worker.try_lock() else {
                return;
            };
            let generation = inner.generation.load(Ordering::Relaxed);
            if slot
                .as_ref()
                .is_some_and(|w| w.spec != spec || w.generation != generation || !w.alive())
                && let Some(old) = slot.take()
            {
                old.stop().await;
            }
            if slot.is_none() {
                inner.start(&mut slot, &scratch, &spec).await;
            }
        });
    }

    /// The worker for `spec`, ready and free, or why the standard voice
    /// should speak this sentence instead. The listener never waits for a
    /// model to load: a worker that isn't running is started in the
    /// background (also when the person stops the sentence meanwhile) and
    /// the answer is `NotReady`. A start in progress is waited for only as
    /// long as the standard voice would need for the sentence (`soon`); a
    /// sentence ahead of this one is waited for, as it has its own limits.
    async fn ready(
        &self,
        scratch: &Path,
        spec: &Spec,
        soon: Duration,
        deadline: Instant,
    ) -> Result<tokio::sync::MutexGuard<'_, Option<Worker>>, Failure> {
        let mut slot = match self.inner.worker.try_lock() {
            Ok(slot) => slot,
            Err(_) if self.inner.starting.load(Ordering::Relaxed) => {
                tokio::time::timeout(soon, self.inner.worker.lock())
                    .await
                    .map_err(|_| Failure::Busy)?
            }
            Err(_) => timeout_at(deadline, self.inner.worker.lock())
                .await
                .map_err(|_| Failure::Busy)?,
        };
        let generation = self.inner.generation.load(Ordering::Relaxed);
        if slot
            .as_ref()
            .is_some_and(|w| w.spec != *spec || w.generation != generation || !w.alive())
            && let Some(old) = slot.take()
        {
            old.stop().await;
        }
        if slot.is_none() {
            drop(slot);
            // Not after a start that just failed: the voice rests.
            if !self.resting() {
                self.warm(scratch, spec.clone());
            }
            return Err(Failure::NotReady("The natural voice is starting.".into()));
        }
        Ok(slot)
    }

    /// A reply failed: the worker can't be handed to the next caller with
    /// a half-read reply. A worker the system stopped at its processor
    /// limit is no failure of the voice: a fresh one starts at once.
    async fn retire(
        &self,
        slot: &mut Option<Worker>,
        scratch: &Path,
        spec: &Spec,
        failure: Failure,
    ) -> Failure {
        let Some(w) = slot.take() else {
            return failure;
        };
        if !w.stop_at_limit().await {
            return failure;
        }
        tracing::info!("the natural voice's worker reached its processor limit and starts again");
        self.warm(scratch, spec.clone());
        Failure::NotReady("The natural voice is starting again.".into())
    }

    /// Speak `text` (one line, already cleaned) as a 24 kHz WAV.
    pub async fn speak(
        &self,
        scratch: &Path,
        spec: &Spec,
        fit: &Fitness,
        text: &str,
        limit: Duration,
        listener: &Listener,
    ) -> Result<Vec<u8>, Failure> {
        if !cfg!(any(target_os = "linux", windows)) {
            return Err(Failure::NotReady("no resident voice on this system".into()));
        }
        self.reaper();
        let deadline = Instant::now() + limit;
        let late = || Failure::Failed("The natural voice took too long.".into());
        let expect = self.live(fit).seconds(text.chars().count());
        let soon = Duration::from_secs_f64(1.0 + WHOLE_PACE * expect);
        let mut slot = self.ready(scratch, spec, soon, deadline).await?;
        let worker = slot.as_mut().expect("ready");
        // A whole sentence is only asked of a voice that has it sooner
        // than it plays: one that needs longer than that has gone quiet.
        let whole = deadline.min(Instant::now() + Duration::from_secs_f64(3.0 + expect));
        let began = Instant::now();
        let failure = match timeout_at(whole, worker.speak(text, |_| {})).await {
            Ok(Ok(wav)) => {
                let seconds = super::wav::info(&wav).map_or(0.0, |i| i.seconds());
                self.sent(listener, began, seconds);
                return Ok(wav);
            }
            Ok(Err(e)) => e,
            Err(_) => late(),
        };
        Err(self.retire(&mut slot, scratch, spec, failure).await)
    }

    /// Speak `text` in pieces into `out` as the worker makes them (see
    /// `stream.rs`). When the caller goes away mid-sentence the reply is
    /// dropped, and the worker stops making the rest.
    #[allow(clippy::too_many_arguments)]
    pub async fn stream(
        &self,
        scratch: &Path,
        spec: &Spec,
        fit: &Fitness,
        text: &str,
        limit: Duration,
        listener: &Listener,
        out: &mut stream::Out<'_>,
    ) -> Result<(), Failure> {
        if !cfg!(any(target_os = "linux", windows)) {
            return Err(Failure::NotReady("no resident voice on this system".into()));
        }
        self.reaper();
        let deadline = Instant::now() + limit;
        let live = self.live(fit);
        let soon = stream::soon(&live, text.chars().count());
        let mut slot = self.ready(scratch, spec, soon, deadline).await?;
        let worker = slot.as_mut().expect("ready");
        let playing = self.playing(listener);
        let sentence = stream::natural(worker, text, &live, playing, out);
        let failure = match timeout_at(deadline, sentence).await {
            Ok(Ok(seen)) => {
                self.sent(listener, seen.from, seen.seconds);
                self.saw(fit, &seen);
                return Ok(());
            }
            Ok(Err(e)) => e,
            // Late because the device kept it waiting (a second or more of
            // the overrun): the device's doing, like one that stalled.
            Err(_)
                if out.waited() >= Duration::from_secs(1)
                    && (deadline - limit).elapsed().saturating_sub(out.waited()) < limit =>
            {
                out.stalled = true;
                Failure::Failed("This device stopped taking the speech.".into())
            }
            Err(_) => Failure::Failed("The natural voice took too long.".into()),
        };
        // The device's doing: the worker is fine, and its dropped reply ends
        // on its own.
        if out.stalled {
            return Err(failure);
        }
        Err(self.retire(&mut slot, scratch, spec, failure).await)
    }
}

/// The voice is being measured until this is dropped: a check that ends
/// any way at all, cancelled half way included, lets the next one run.
struct Checking(Arc<Inner>);

impl Checking {
    fn claim(inner: &Arc<Inner>) -> Option<Self> {
        (!inner.checking.swap(true, Ordering::Relaxed)).then(|| Self(inner.clone()))
    }
}

impl Drop for Checking {
    fn drop(&mut self) {
        self.0.checking.store(false, Ordering::Relaxed);
    }
}

impl Inner {
    /// Start a worker into `slot` (held by the caller, empty). A start
    /// that fails or hangs is a failure of the voice: it rests, or every
    /// reply would pay for another attempt.
    async fn start(&self, slot: &mut Option<Worker>, scratch: &Path, spec: &Spec) {
        // Cancelling the start must also restore the normal sentence wait.
        struct Starting<'a>(&'a AtomicBool);
        impl Drop for Starting<'_> {
            fn drop(&mut self) {
                self.0.store(false, Ordering::Relaxed);
            }
        }
        let generation = self.generation.load(Ordering::Relaxed);
        self.starting.store(true, Ordering::Relaxed);
        let _starting = Starting(&self.starting);
        let started = Worker::start(scratch, spec, generation, false, Instant::now() + START).await;
        match started {
            Ok(worker) => *slot = Some(worker),
            Err(e) => self.failed(&e),
        }
    }
}

impl super::Voice {
    /// What the worker for `voice_id` runs, when everything is installed.
    pub(super) fn pocket_spec(&self, voice_id: &str) -> Option<Spec> {
        let v = voice(voice_id)?;
        let bin = self.program_path(program()?)?;
        let [model, tokenizer, file] = files(v);
        [&model, &tokenizer, &file]
            .iter()
            .all(|p| p.available(&self.dir))
            .then(|| Spec {
                bin,
                model: model.destination(&self.dir),
                tokenizer: tokenizer.destination(&self.dir),
                voice: file.destination(&self.dir),
                threads: threads(),
            })
    }

    pub(super) fn pocket_standby(&self, voice_id: &str) -> Standby {
        let Some(p) = program() else {
            return Standby::NoBuild;
        };
        let spec = self.pocket_spec(voice_id);
        let fit = fitness(&self.dir, &p).map(|f| f.able());
        // Installed but not (or no longer) measured: measure now, off the
        // user's path. Needs a runtime; the status of a plain call has none.
        if let Some(spec) = spec.clone()
            && fit.is_none()
            && tokio::runtime::Handle::try_current().is_ok()
        {
            self.pocket.check_later(
                &self.dir,
                p,
                spec,
                self.pocket_stand_in(),
                &self.availability,
            );
        }
        standby(true, spec.is_some(), fit, self.pocket.resting())
    }

    /// The standard voice's program and model, to time beside the natural one.
    fn pocket_stand_in(&self) -> Option<Stand> {
        Some(Stand {
            bin: self.piper_bin()?,
            model: self.voice_file(fallback())?,
        })
    }

    /// Whether the server can speak with `voice_id`, Pocket or its stand-in.
    pub(super) fn speaks(&self, voice_id: &str) -> bool {
        let piper = |id| self.piper_bin().is_some() && self.voice_file(id).is_some();
        match voice(voice_id) {
            Some(_) => self.pocket_standby(voice_id) == Standby::Speaks || piper(fallback()),
            None => piper(voice_id),
        }
    }

    /// The settings show the voice that really speaks, and offer the natural
    /// voices where this computer has a build of them.
    pub(super) fn pocket_status(&self, status: &mut tessera_proto::VoiceServer, voice_id: &str) {
        let Some(p) = program() else { return };
        let standby = self.pocket_standby(voice_id);
        if voice(voice_id).is_some() && standby != Standby::Speaks {
            status.voice = fallback().into();
        }
        let measured = fitness(&self.dir, &p).map(|f| f.able());
        let shared = MODEL.size + TOKENIZER.size + p.archive.size;
        status
            .voices
            .extend(VOICES.iter().map(|v| tessera_proto::VoiceChoice {
                id: v.id.into(),
                label: match note_for(measured, self.pocket.resting(), self.pocket.behind()) {
                    Some(note) => format!("{} · {note}", v.label),
                    None => v.label.into(),
                },
                language: "en".into(),
                installed: self.pocket_spec(v.id).is_some(),
                size_bytes: v.file.size + shared,
            }));
    }

    /// Speak with Pocket; Piper speaks instead when Pocket can't.
    pub(super) async fn speak_pocket(
        &self,
        text: &str,
        voice_id: &str,
        generation: u64,
        listener: &Listener,
    ) -> Result<Vec<u8>, Failure> {
        if let Some((spec, fit)) = self.pocket_turn(voice_id, true, listener) {
            let line = one_line(text);
            if line.is_empty() {
                return Err(Failure::Bad("nothing to say".into()));
            }
            let limit = Duration::from_secs((20 + line.len() as u64 / 8).min(300));
            let spoken = if self.pocket.too_long(&fit, &line) {
                Err(Failure::Bad(
                    "That sentence is too long for the natural voice.".into(),
                ))
            } else {
                self.pocket
                    .speak(&self.dir.join("tmp"), &spec, &fit, &line, limit, listener)
                    .await
            };
            match spoken {
                Ok(wav) => return Ok(wav),
                Err(e) => self.pocket.gave_up(listener, &e),
            }
        }
        self.speak_piper(text, fallback(), generation, false).await
    }

    /// What the natural voice needs to speak the sentence asked for now,
    /// if it is the voice of this reply (`Speaker::takes`). `whole`: the
    /// app wants whole sentences, which the natural voice only speaks where
    /// it has them about as soon as Piper.
    pub(super) fn pocket_turn(
        &self,
        voice_id: &str,
        whole: bool,
        listener: &Listener,
    ) -> Option<(Spec, Fitness)> {
        // Before the look at where the voice stands: that may start the
        // speed check, which waits for the voice to be left alone.
        self.pocket.heard();
        let standby = self.pocket_standby(voice_id);
        let fresh = standby == Standby::Speaks && (!whole || self.pocket_whole());
        // A reply that began with the natural voice keeps it through a rest
        // that started meanwhile; nothing else (not installed, too slow)
        // can be spoken through.
        if !self.pocket.takes(listener, fresh)
            || !matches!(standby, Standby::Speaks | Standby::Resting)
        {
            return None;
        }
        let fit = program().and_then(|p| fitness(&self.dir, &p))?;
        Some((self.pocket_spec(voice_id)?, fit))
    }

    /// Whether whole sentences (an app that doesn't take streamed speech)
    /// come from the natural voice: only where it has them about as soon
    /// as Piper ([`WHOLE_PACE`]), by the speed check and by its latest
    /// replies. Streamed sentences don't wait for their end, so they only
    /// need the speed check ([`MAX_PACE`]).
    pub(super) fn pocket_whole(&self) -> bool {
        program()
            .and_then(|p| fitness(&self.dir, &p))
            .is_some_and(|f| f.pace <= WHOLE_PACE && self.pocket.live(&f).pace() <= WHOLE_PACE)
    }

    /// Start the worker before the first reply. False: Piper will speak.
    pub(super) fn warm_pocket(&self, voice_id: &str) -> bool {
        self.pocket.heard();
        if self.pocket_standby(voice_id) != Standby::Speaks {
            return false;
        }
        match self.pocket_spec(voice_id) {
            Some(spec) => {
                self.pocket.warm(&self.dir.join("tmp"), spec);
                true
            }
            None => false,
        }
    }

    /// After an install: measure how fast the voice runs here, in the
    /// background once the voice is left alone (`Speaker::check_later`).
    pub(super) fn check_pocket(&self, voice_id: &str) {
        let (Some(p), Some(spec)) = (program(), self.pocket_spec(voice_id)) else {
            return;
        };
        if fitness(&self.dir, &p).is_none() {
            self.pocket.check_later(
                &self.dir,
                p,
                spec,
                self.pocket_stand_in(),
                &self.availability,
            );
        }
    }
}

fn record(root: &Path, p: &Program, spec: &Spec, result: Result<Fitness, Failure>) {
    match result {
        Ok(f) => tracing::info!(
            "natural voice speed check: {:.2} s of work per second of speech, first audio after {} ms, a streamed sentence starts after {:.2} s per second of speech",
            f.pace,
            f.first_ms,
            f.start.unwrap_or(f.pace)
        ),
        Err(e) => {
            tracing::warn!("natural voice speed check failed, the standard voice speaks: {e}");
            // Recorded as too slow: checked again after a day. A program
            // this processor can't run stays that way for this program.
            let _ = save_fitness(
                root,
                &Fitness {
                    program: p.archive.sha256.into(),
                    threads: spec.threads,
                    pace: 99.0,
                    first_ms: 0,
                    at: now(),
                    start: None,
                    piper: None,
                    broken: e.to_string().contains(ILLEGAL),
                },
            );
        }
    }
}

/// The note a natural voice carries in the settings, if any.
fn note_for(measured: Option<bool>, resting: bool, behind: bool) -> Option<&'static str> {
    match (measured, resting) {
        (Some(false), _) => Standby::TooSlow.note(),
        (Some(true), true) if behind => Some("busy just now, the standard voice speaks"),
        (Some(true), true) => Standby::Resting.note(),
        _ => None,
    }
}

/// The standard voice to time in the same check.
#[derive(Debug, Clone)]
pub struct Stand {
    pub bin: PathBuf,
    pub model: PathBuf,
}

/// What Piper needs on this computer once it runs, in seconds of work per
/// second of speech: the difference between a short and a long sentence,
/// so the time its model takes to load (a warm Piper doesn't pay it)
/// isn't counted.
async fn piper_pace(scratch: &Path, stand: &Stand) -> Option<f64> {
    let mut took = [0.0; 2];
    let mut made = [0.0; 2];
    for (i, text) in ["Ready.", CHECK_TEXT].into_iter().enumerate() {
        let speech = super::piper::Speech {
            bin: stand.bin.clone(),
            model: stand.model.clone(),
            text: text.into(),
            generation: 0,
            check: true,
        };
        let started = Instant::now();
        let wav = super::piper::one_shot(scratch, &speech, Duration::from_secs(60))
            .await
            .ok()?;
        took[i] = started.elapsed().as_secs_f64();
        made[i] = super::wav::info(&wav)?.seconds();
    }
    let more = made[1] - made[0];
    (more > 0.5).then(|| ((took[1] - took[0]).max(0.0) / more * 100.0).round() / 100.0)
}

/// What a program this processor can't run says when it stops.
const ILLEGAL: &str = "Illegal instruction";

/// Measure the voice once, at idle priority, off the user's path, and keep
/// the verdict: the first sound and the pace on [`CHECK_TEXT`], and beside
/// them what the standard voice (`piper`) needs for the same sentence.
pub(super) async fn measure(
    root: &Path,
    p: &Program,
    spec: &Spec,
    piper: Option<&Stand>,
) -> Result<Fitness, Failure> {
    let scratch = root.join("tmp");
    let deadline = Instant::now() + Duration::from_secs(180);
    let mut worker = Worker::start(&scratch, spec, 0, true, deadline).await?;
    let result = timeout_at(deadline, async {
        // Twice, and the slower of the two counts: the way the program
        // hands over its audio differs from one run to the next, and a
        // lucky run must not decide for every sentence after it.
        let mut worst: Option<Fitness> = None;
        for _ in 0..2 {
            let started = Instant::now();
            let mut first = None;
            // Each arrival: seconds after the request, seconds of speech in it.
            let mut lumps: Vec<(f64, f64)> = Vec::new();
            let wav = worker
                .speak(CHECK_TEXT, |samples| {
                    first.get_or_insert_with(|| started.elapsed());
                    lumps.push((
                        started.elapsed().as_secs_f64(),
                        samples.len() as f64 / SAMPLE_RATE as f64,
                    ));
                })
                .await?;
            let spent = started.elapsed();
            let secs = super::wav::info(&wav).map_or(0.0, |i| i.seconds());
            if secs < 1.0 {
                return Err(Failure::Failed("the natural voice made no speech".into()));
            }
            let pace = (spent.as_secs_f64() / secs * 100.0).round() / 100.0;
            let first_ms = first.unwrap_or(spent).as_millis() as u64;
            // When a listener of this very sentence would have heard its start.
            let start = stream::start_of(
                &lumps,
                &stream::Live::measured(pace, first_ms),
                CHECK_TEXT.chars().count(),
            );
            let start = (start / secs * 100.0).round() / 100.0;
            worst = Some(match worst {
                Some(before) => Fitness {
                    pace: before.pace.max(pace),
                    first_ms: before.first_ms.max(first_ms),
                    start: Some(before.start.unwrap_or(start).max(start)),
                    ..before
                },
                None => Fitness {
                    program: p.archive.sha256.into(),
                    threads: spec.threads,
                    pace,
                    first_ms,
                    at: now(),
                    start: Some(start),
                    piper: None,
                    broken: false,
                },
            });
        }
        Ok(worst.expect("measured twice"))
    })
    .await
    .map_err(|_| Failure::Failed("the natural voice speed check took too long".into()))
    .and_then(|r| r);
    // A worker the processor stopped (an instruction it doesn't have) says
    // so only by the way it ended.
    let illegal = worker.stopped_by().await == Some(libc_sigill());
    let mut fitness = result.map_err(|e| {
        if illegal {
            Failure::Failed(format!("pocket-tts stopped: {ILLEGAL}"))
        } else {
            e
        }
    })?;
    if let Some(stand) = piper {
        fitness.piper = piper_pace(&scratch, stand).await;
    }
    save_fitness(root, &fitness).map_err(Failure::Failed)?;
    Ok(fitness)
}

/// The model's settings for the program, with the local files in place of
/// the download addresses. Copied from the release's `english.yaml` (v4.0.1),
/// without the voice-cloning weights.
fn config(model: &Path, tokenizer: &Path) -> String {
    let quoted = |p: &Path| {
        let s = p.to_string_lossy();
        format!("\"{}\"", s.replace('\\', "\\\\").replace('"', "\\\""))
    };
    format!(
        "weights_path: {}\ndefault_temperature: 0.3\nreplace_characters:\n  '\u{2019}': \"'\"\n  '\u{2018}': \"'\"\n{}",
        quoted(model),
        CONFIG_BODY.replace("TOKENIZER_PATH", &quoted(tokenizer))
    )
}

const CONFIG_BODY: &str = "flow_lm:
  insert_bos_before_voice: true
  dtype: float32
  flow:
    depth: 6
    dim: 512
  transformer:
    d_model: 1024
    hidden_scale: 4
    max_period: 10000
    num_heads: 16
    num_layers: 6
  lookup_table:
    dim: 1024
    n_bins: 4000
    tokenizer: tokenizers
    tokenizer_path: TOKENIZER_PATH
mimi:
  dtype: float32
  sample_rate: 24000
  inner_dim: 32
  outer_dim: 512
  channels: 1
  frame_rate: 12.5
  seanet:
    dimension: 512
    channels: 1
    n_filters: 64
    n_residual_layers: 1
    ratios:
    - 6
    - 5
    - 4
    kernel_size: 7
    residual_kernel_size: 3
    last_kernel_size: 3
    dilation_base: 2
    pad_mode: constant
    compress: 2
  transformer:
    d_model: 512
    num_heads: 8
    num_layers: 2
    layer_scale: 0.01
    context: 250
    dim_feedforward: 2048
    input_dimension: 512
    output_dimensions:
    - 512
  quantizer:
    dimension: 32
    output_dimension: 512
";

/// All a worker may keep in its scratch folder at once: its settings, and
/// two uploads at their limit (each file is held to half of this).
#[cfg(target_os = "linux")]
const SCRATCH_MOST: u64 = 64 * 1024 * 1024;

/// The program's start line, written once it listens: the only stderr line
/// Tessera reads. Everything else it says is drained unread.
const READY: &str = "INFO: Server running on http://127.0.0.1:";
const SAMPLE_RATE: u32 = 24_000;

pub(super) struct Worker {
    /// First, so it ends before the worker does.
    _watch: Option<process::Watch>,
    child: process::Child,
    port: u16,
    http: reqwest::Client,
    spec: Spec,
    generation: u64,
    /// When Tessera last asked it for something or read from it (shared
    /// with the reply being read, which also notes when it is dropped).
    last: Arc<parking_lot::Mutex<std::time::Instant>>,
    gone: Arc<AtomicBool>,
    /// Where its scratch folder was made (for a replacement).
    home: PathBuf,
    /// Processor seconds used when the reaper last looked, and when.
    cpu_seen: Option<(f64, std::time::Instant)>,
    _scratch: Scratch,
}

impl Worker {
    fn alive(&self) -> bool {
        !self.gone.load(Ordering::Relaxed)
    }

    async fn stop(self) {
        self.child.stop().await;
    }

    /// Stop it, and say which signal had ended it already, if one had
    /// (its processor limit, an instruction this processor lacks).
    async fn stopped_by(self) -> Option<i32> {
        let status = self.child.stop().await?;
        #[cfg(unix)]
        {
            use std::os::unix::process::ExitStatusExt as _;
            status.signal()
        }
        #[cfg(not(unix))]
        {
            let _ = status;
            None
        }
    }

    /// Stop it, and say whether the system had already stopped it for
    /// using up its processor time.
    async fn stop_at_limit(self) -> bool {
        #[cfg(unix)]
        let limit = Some(libc::SIGXCPU);
        #[cfg(not(unix))]
        let limit = Some(-1);
        self.stopped_by().await == limit
    }

    /// A reply ended: the idle time counts from now.
    pub(super) fn touch(&mut self) {
        *self.last.lock() = std::time::Instant::now();
    }

    fn idle(&self) -> Duration {
        self.last.lock().elapsed()
    }

    /// Processor seconds the worker has used in its life, and since the
    /// last call where Tessera asked it nothing in between: a look taken
    /// before or during Tessera's own latest work is no baseline, so what
    /// counts as someone else's use always lies between two idle looks.
    /// Zero where the system doesn't say.
    fn cpu_used(&mut self) -> (f64, f64) {
        let before = self.cpu_seen.map_or(0.0, |(used, _)| used);
        let used = self
            .child
            .process
            .id()
            .and_then(process::cpu_seconds)
            .unwrap_or(before);
        let lately = foreign_cpu(self.cpu_seen, *self.last.lock(), used);
        self.cpu_seen = Some((used, std::time::Instant::now()));
        (used, lately)
    }

    pub(super) async fn start(
        scratch: &Path,
        spec: &Spec,
        generation: u64,
        idle: bool,
        deadline: Instant,
    ) -> Result<Self, Failure> {
        let tmp = Scratch::new(scratch).map_err(Failure::Failed)?;
        let cfg = tmp
            .write(
                "english.yaml",
                config(&spec.model, &spec.tokenizer).as_bytes(),
            )
            .map_err(Failure::Failed)?;
        let args = [
            "serve".into(),
            "--host".into(),
            "127.0.0.1".into(),
            "--port".into(),
            "0".into(),
            "--config".into(),
            cfg.to_string_lossy().into_owned(),
            "--default-voice".into(),
            spec.voice.to_string_lossy().into_owned(),
        ];
        let threads = spec.threads.to_string();
        let home = tmp.dir.to_string_lossy().into_owned();
        let hf = tmp.dir.join("hf").to_string_lossy().into_owned();
        let env = [
            ("RAYON_NUM_THREADS", threads.as_str()),
            ("XN_NUM_THREADS", threads.as_str()),
            // Any cache the program might write stays in its own folder.
            ("HOME", home.as_str()),
            ("USERPROFILE", home.as_str()),
            ("HF_HOME", hf.as_str()),
            ("HF_HUB_OFFLINE", "1"),
        ];
        let mut limits = process::Limits::engine(CPU_LIFE);
        // The model is 219 MB; with its working memory and threads the
        // worker stays near 1 GB.
        limits.memory = 3 * 1024 * 1024 * 1024;
        limits.preparation = idle;
        space::admit(
            space::available(&tmp.dir).map_err(Failure::Failed)?,
            limits.files,
        )
        .map_err(Failure::Failed)?;
        let read = [
            spec.model.as_path(),
            spec.tokenizer.as_path(),
            spec.voice.as_path(),
        ];
        #[cfg(not(test))]
        let write = [tmp.dir.as_path()];
        // The stand-in program of the tests keeps its notes beside itself.
        #[cfg(test)]
        let beside = spec.bin.parent().unwrap_or(&tmp.dir).to_owned();
        #[cfg(test)]
        let write = [tmp.dir.as_path(), beside.as_path()];
        let mut child = process::spawn_with(
            &spec.bin,
            &args,
            &tmp.dir,
            limits,
            false,
            true,
            process::Extra {
                env: &env,
                stderr: true,
                no_outgoing: true,
                files: Some(process::Files {
                    program: &spec.bin,
                    read: &read,
                    write: &write,
                }),
            },
        )
        .await?;
        // Uploads (a voice as a recording) land in the scratch folder.
        #[cfg(target_os = "linux")]
        let watch = process::watch_scratch(&child, &tmp.dir, SCRATCH_MOST);
        #[cfg(not(target_os = "linux"))]
        let watch = None;
        let stderr = child.process.stderr.take().expect("piped stderr");
        if let Some(mut stdout) = child.process.stdout.take() {
            tokio::spawn(async move {
                let mut sink = [0u8; 4096];
                while matches!(stdout.read(&mut sink).await, Ok(n) if n > 0) {}
            });
        }
        let mut lines = BufReader::new(stderr);
        let port = timeout_at(deadline, async {
            let mut line = Vec::new();
            loop {
                line.clear();
                // Bounded: a line longer than this is never the start line.
                let n = (&mut lines)
                    .take(4096)
                    .read_until(b'\n', &mut line)
                    .await
                    .unwrap_or(0);
                if n == 0 {
                    return None;
                }
                if let Some(port) = start_line_port(&line) {
                    return Some(port);
                }
            }
        })
        .await;
        let port = match port {
            Ok(Some(port)) => port,
            other => {
                let status = child.stop().await;
                return Err(match (other, status) {
                    (Err(_), _) => {
                        Failure::Failed("The natural voice took too long to start.".into())
                    }
                    #[cfg(unix)]
                    (_, Some(s))
                        if std::os::unix::process::ExitStatusExt::signal(&s)
                            == Some(libc::SIGILL) =>
                    {
                        Failure::Failed(
                            "pocket-tts stopped: Illegal instruction (this build may require CPU features unavailable here)".into(),
                        )
                    }
                    _ => Failure::Failed("The natural voice didn't start.".into()),
                });
            }
        };
        // Never read what it says; only notice when it ends.
        let gone = Arc::new(AtomicBool::new(false));
        let flag = gone.clone();
        tokio::spawn(async move {
            let mut sink = [0u8; 4096];
            let mut rest = lines.into_inner();
            while matches!(rest.read(&mut sink).await, Ok(n) if n > 0) {}
            flag.store(true, Ordering::Relaxed);
        });
        let http = reqwest::Client::builder()
            .no_proxy()
            .build()
            .map_err(|e| Failure::Failed(format!("can't reach the natural voice: {e}")))?;
        let mut worker = Self {
            _watch: watch,
            child,
            port,
            http,
            spec: spec.clone(),
            generation,
            last: Arc::new(parking_lot::Mutex::new(std::time::Instant::now())),
            gone,
            home: scratch.to_owned(),
            cpu_seen: None,
            _scratch: tmp,
        };
        // The first reply of a fresh worker is slow; take it now.
        let warmed = timeout_at(deadline, worker.speak("Ready.", |_| {})).await;
        if !matches!(warmed, Ok(Ok(_))) {
            worker.stop().await;
            return Err(Failure::Failed("The natural voice didn't answer.".into()));
        }
        Ok(worker)
    }

    /// Ask for one reply. Its samples are read with [`Reply::next`] as the
    /// program makes them. Dropping the reply closes the connection, and
    /// the program then stops making the rest.
    pub(super) async fn open(&mut self, text: &str) -> Result<Reply, Failure> {
        let response = self
            .http
            .post(format!("http://127.0.0.1:{}/tts", self.port))
            .form(&[("text", text)])
            .send()
            .await
            .map_err(|_| stopped())?;
        if !response.status().is_success() {
            return Err(stopped());
        }
        self.touch();
        Ok(Reply {
            response,
            header: Vec::with_capacity(44),
            odd: None,
            samples: 0,
            last: self.last.clone(),
        })
    }

    /// One reply, read as it streams. `heard` sees each piece of samples as
    /// it arrives (the first one is the first sound).
    pub(super) async fn speak(
        &mut self,
        text: &str,
        mut heard: impl FnMut(&[i16]),
    ) -> Result<Vec<u8>, Failure> {
        let mut reply = self.open(text).await?;
        let mut samples: Vec<i16> = Vec::new();
        while let Some(fresh) = reply.next().await? {
            heard(&fresh);
            samples.extend_from_slice(&fresh);
        }
        self.touch();
        Ok(super::wav::encode_pcm16(SAMPLE_RATE, &samples))
    }
}

fn stopped() -> Failure {
    Failure::Failed("The natural voice stopped.".into())
}

fn libc_sigill() -> i32 {
    #[cfg(unix)]
    {
        libc::SIGILL
    }
    #[cfg(not(unix))]
    -1
}

/// One streamed reply of the worker: 24 kHz samples, in the order made.
pub(super) struct Reply {
    response: reqwest::Response,
    header: Vec<u8>,
    odd: Option<u8>,
    samples: usize,
    last: Arc<parking_lot::Mutex<std::time::Instant>>,
}

impl Drop for Reply {
    /// Read to its end or given up: what the worker does from here on
    /// (it stops making a reply nobody reads) wasn't asked for.
    fn drop(&mut self) {
        *self.last.lock() = std::time::Instant::now();
    }
}

impl Reply {
    pub(super) const RATE: u32 = SAMPLE_RATE;

    /// The next whole samples, or `None` once the reply is complete. The
    /// reply is bounded like every other engine's audio.
    pub(super) async fn next(&mut self) -> Result<Option<Vec<i16>>, Failure> {
        // More than one reply may hold: the sentence's doing, not the voice's.
        let long = || Failure::Bad("That sentence is too long for the natural voice.".into());
        loop {
            let Some(chunk) = self.response.chunk().await.map_err(|_| stopped())? else {
                // A reply without its whole header is no reply.
                return if self.header.len() < 44 {
                    Err(stopped())
                } else {
                    Ok(None)
                };
            };
            let mut chunk = &chunk[..];
            if self.header.len() < 44 {
                let take = (44 - self.header.len()).min(chunk.len());
                self.header.extend_from_slice(&chunk[..take]);
                chunk = &chunk[take..];
                if self.header.len() == 44 && !plain_header(&self.header) {
                    return Err(Failure::Failed(
                        "The natural voice sent audio Tessera can't read.".into(),
                    ));
                }
            }
            // Whole samples only for the listener.
            let mut fresh: Vec<i16> = Vec::with_capacity(chunk.len() / 2 + 1);
            let mut bytes = chunk.iter().copied();
            if let Some(lo) = self.odd.take()
                && let Some(hi) = bytes.next()
            {
                fresh.push(i16::from_le_bytes([lo, hi]));
            }
            let rest: Vec<u8> = bytes.collect();
            let (pairs, tail) = rest.as_chunks::<2>();
            self.odd = tail.first().copied();
            fresh.extend(pairs.iter().map(|b| i16::from_le_bytes(*b)));
            self.samples += fresh.len();
            if self.samples * 2 > process::AUDIO_BYTES as usize
                || self.samples as f64 / SAMPLE_RATE as f64 > process::AUDIO_SECONDS
            {
                return Err(long());
            }
            if !fresh.is_empty() {
                *self.last.lock() = std::time::Instant::now();
                return Ok(Some(fresh));
            }
        }
    }
}

/// The text as one plain line (as Piper gets it), at most
/// [`super::MAX_SPEAK_CHARS`] characters.
pub(super) fn one_line(text: &str) -> String {
    let line: String = text
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(super::MAX_SPEAK_CHARS)
        .collect();
    line.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The port in the program's start line, if this is that line.
pub(super) fn start_line_port(line: &[u8]) -> Option<u16> {
    let line = std::str::from_utf8(line).ok()?.trim_end();
    let rest = line.strip_prefix(READY)?;
    let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
    let after = &rest[digits.len()..];
    if !(after.is_empty() || after.starts_with(' ')) {
        return None;
    }
    digits.parse().ok().filter(|p| *p != 0)
}

/// A streamed WAV header: RIFF, 16-bit PCM, mono, 24 kHz.
pub(super) fn plain_header(h: &[u8]) -> bool {
    h.len() == 44
        && &h[0..4] == b"RIFF"
        && &h[8..16] == b"WAVEfmt "
        && h[20..22] == 1u16.to_le_bytes()
        && h[22..24] == 1u16.to_le_bytes()
        && h[24..28] == SAMPLE_RATE.to_le_bytes()
        && h[34..36] == 16u16.to_le_bytes()
        && &h[36..40] == b"data"
}

#[cfg(test)]
#[path = "pocket_tests.rs"]
mod tests;
