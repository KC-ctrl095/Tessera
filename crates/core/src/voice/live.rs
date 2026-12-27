//! One phrase per connection at a time. Only the model survives a phrase.
//! Bounded replies never go through the server event bus.
use super::{Failure, Scratch, Voice, catalog, process, space};
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use std::{
    path::PathBuf,
    sync::{
        Arc, Weak,
        atomic::{AtomicU8, Ordering},
    },
    time::Duration,
};
use tessera_proto::ListenFormat;
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    sync::{OwnedSemaphorePermit, Semaphore, mpsc, oneshot, watch},
    time::{Instant, timeout},
};
use tokio_util::sync::CancellationToken;

pub(super) const WORKER_ARG: &str = "--tessera-listen-worker";
const BYTES_PER_SEC: usize = 32_000;
pub(super) const CHUNK_BYTES: usize = BYTES_PER_SEC * 400 / 1000;
const PHRASE_BYTES: usize = BYTES_PER_SEC * 120;
pub(super) const OUTPUT: usize = 16 * 1024;
const IDLE: Duration = Duration::from_secs(5);
/// How long the decoder may take to open when it is tried out: at the lowest
/// priority, its files read (and looked at by a virus scanner) for the first
/// time. Nobody waits for it.
const CHECK: Duration = Duration::from_secs(60);
const DEADLINE: Duration = Duration::from_secs(125);
const BURST_BYTES: usize = BYTES_PER_SEC;
/// Chunks that may wait for a worker: more than `IDLE` of 100 ms chunks.
const START_QUEUE: usize = 64;
pub(super) const LIVE_CHECK: &str = "checked-v2";
// Every admitted frame can emit one hypothesis capped at OUTPUT. A two-minute
// phrase gets 25 frames/s and a burst of 10. Bound memory per frame, not by
// the sum of the growing prefixes already sent to the client.
const MAX_OUTPUT: usize = (120 * 25 + 11) * OUTPUT;

const WAITING: u8 = 0;
const SPEECH: u8 = 1;
const YIELDED: u8 = 2;

#[derive(Default)]
struct Slot {
    device: String,
    state: AtomicU8,
    yielded: CancellationToken,
}

impl Slot {
    fn claim(&self) -> bool {
        self.state
            .compare_exchange(WAITING, SPEECH, Ordering::AcqRel, Ordering::Acquire)
            != Err(YIELDED)
    }

    fn yield_if_waiting(&self) -> bool {
        if self
            .state
            .compare_exchange(WAITING, YIELDED, Ordering::AcqRel, Ordering::Acquire)
            .is_err()
        {
            return false;
        }
        self.yielded.cancel();
        true
    }
}

pub(super) struct Slots {
    permits: Arc<Semaphore>,
    owners: parking_lot::Mutex<Vec<Weak<Slot>>>,
}

impl Default for Slots {
    fn default() -> Self {
        Self {
            permits: Arc::new(Semaphore::new(2)),
            owners: Default::default(),
        }
    }
}

impl Slots {
    fn acquire(
        &self,
        device: &str,
        prewarm: bool,
    ) -> Result<(OwnedSemaphorePermit, Arc<Slot>), Failure> {
        let mut owners = self.owners.lock();
        owners.retain(|slot| slot.strong_count() > 0);
        // Include prewarmed and parked workers: both still hold a permit.
        if let Some(owner) = owners
            .iter()
            .filter_map(Weak::upgrade)
            .find(|slot| slot.device == device)
        {
            if !prewarm {
                owner.yield_if_waiting();
            }
            return Err(Failure::Busy);
        }
        let Ok(permit) = self.permits.clone().try_acquire_owned() else {
            // Speculative requests never displace anyone. Keep the permit
            // until the displaced worker has stopped; the speaker can retry.
            if !prewarm
                && !owners
                    .iter()
                    .filter_map(Weak::upgrade)
                    .any(|slot| slot.yielded.is_cancelled())
            {
                owners
                    .iter()
                    .filter_map(Weak::upgrade)
                    .any(|slot| slot.yield_if_waiting());
            }
            return Err(Failure::Busy);
        };
        let slot = Arc::new(Slot {
            device: device.into(),
            ..Slot::default()
        });
        if !prewarm {
            slot.claim();
        }
        owners.push(Arc::downgrade(&slot));
        Ok((permit, slot))
    }
}

struct Worker {
    child: process::Child,
    tmp: Scratch,
    _permit: OwnedSemaphorePermit,
    slot: Arc<Slot>,
    model: &'static str,
    born: Instant,
}

/// A live decoder can be reused only by the socket that owns this cache.
#[derive(Default)]
pub struct ListenCache(Arc<parking_lot::Mutex<Cache>>);

#[derive(Default)]
struct Cache {
    ready: Option<(Instant, Worker)>,
    generation: u64,
}

impl ListenCache {
    pub fn clear(&self) {
        let mut cache = self.0.lock();
        cache.generation += 1;
        cache.ready.take();
    }
}

impl Drop for ListenCache {
    fn drop(&mut self) {
        self.clear();
    }
}

pub const FORMAT: ListenFormat = ListenFormat {
    sample_rate: 16_000,
    chunk_ms: 100,
};

#[derive(Debug, Default, Clone, PartialEq, Serialize, Deserialize)]
pub struct Words {
    pub text: String,
    pub endpoint: bool,
    pub stable: u32,
}

/// What the live decoder heard for a whole phrase, with the phrase itself
/// (16 kHz 16-bit PCM, at most two minutes, only in memory) for a second
/// hearing.
#[derive(Debug, Default)]
pub struct Heard {
    pub text: String,
    pub pcm: Vec<u8>,
}

type Finish = oneshot::Receiver<Result<Heard, Failure>>;
enum Input {
    Audio(Vec<u8>),
    End(oneshot::Sender<Result<Heard, Failure>>),
}

pub(crate) struct LiveSettings {
    language: String,
    keep: bool,
    changes: watch::Receiver<u64>,
}

pub struct Listen {
    input: mpsc::Sender<Input>,
    pub words: watch::Receiver<Words>,
    pub cancel: CancellationToken,
    slot: Weak<Slot>,
    settings: watch::Receiver<u64>,
    seq: u32,
    bytes: usize,
    started: Instant,
    tick: Instant,
    chunk_credit: u64,
    ended: bool,
    language: String,
}

fn unavailable() -> Failure {
    Failure::NotReady("Live speech recognition is not ready. Use a recording instead.".into())
}
fn stopped() -> Failure {
    Failure::Failed("Live speech recognition stopped. Use a recording instead.".into())
}

impl Listen {
    pub fn active(&self) -> bool {
        !self.cancel.is_cancelled()
            && self
                .slot
                .upgrade()
                .is_some_and(|slot| !slot.yielded.is_cancelled())
            && !self.input.is_closed()
            && !self.settings.has_changed().unwrap_or(true)
    }

    pub fn audio(&mut self, seq: u32, audio: &str) -> Result<(), Failure> {
        let accepted = self.admit(seq, audio);
        if accepted.is_err() {
            self.cancel.cancel();
        }
        accepted
    }

    fn admit(&mut self, seq: u32, audio: &str) -> Result<(), Failure> {
        if self.ended || !self.active() {
            return Err(stopped());
        }
        if seq != self.seq {
            return Err(Failure::Bad(
                "Live audio chunks must arrive in order.".into(),
            ));
        }
        let bad_audio = || Failure::Bad("Send up to 400 ms of 16-bit live audio per chunk.".into());
        if audio.len() > CHUNK_BYTES.div_ceil(3) * 4 {
            return Err(bad_audio());
        }
        let audio = base64::engine::general_purpose::STANDARD
            .decode(audio)
            .map_err(|_| bad_audio())?;
        if audio.is_empty() || audio.len() > CHUNK_BYTES || audio.len() % 2 != 0 {
            return Err(bad_audio());
        }
        let bytes = self.bytes + audio.len();
        if bytes > PHRASE_BYTES {
            return Err(Failure::Bad("Record at most two minutes at a time.".into()));
        }
        let credit =
            self.started.elapsed().as_millis().min(120_000) as usize * (BYTES_PER_SEC / 1000);
        if bytes > credit + BURST_BYTES {
            return Err(Failure::Busy);
        }
        let now = Instant::now();
        self.chunk_credit = (self.chunk_credit
            + now.duration_since(self.tick).as_micros().min(400_000) as u64)
            .min(400_000);
        self.tick = now;
        if self.chunk_credit < 40_000 {
            return Err(Failure::Busy);
        }
        self.chunk_credit -= 40_000;
        if !self.slot.upgrade().is_some_and(|slot| slot.claim()) {
            return Err(stopped());
        }
        self.send(Input::Audio(audio))?;
        self.seq += 1;
        self.bytes = bytes;
        Ok(())
    }

    pub(crate) fn seconds(&self) -> f64 {
        self.bytes as f64 / BYTES_PER_SEC as f64
    }

    pub(crate) fn end(&mut self) -> Result<Finish, Failure> {
        if self.ended || !self.active() || !self.slot.upgrade().is_some_and(|slot| slot.claim()) {
            return Err(stopped());
        }
        let (done, result) = oneshot::channel();
        if let Err(error) = self.send(Input::End(done)) {
            self.cancel.cancel();
            return Err(error);
        }
        self.ended = true;
        Ok(result)
    }

    pub fn ended(&self) -> bool {
        self.ended
    }

    /// The speech language this phrase was started with.
    pub fn language(&self) -> &str {
        &self.language
    }

    fn send(&self, input: Input) -> Result<(), Failure> {
        self.input.try_send(input).map_err(|e| match e {
            mpsc::error::TrySendError::Full(_) => Failure::Busy,
            mpsc::error::TrySendError::Closed(_) => stopped(),
        })
    }
}

impl Drop for Listen {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

impl Voice {
    pub(super) fn live_program(&self) -> Option<PathBuf> {
        let runtime = catalog::stream_runtime()?;
        self.program_path(runtime)
    }

    pub(super) fn live_ready(&self, model: catalog::StreamModel) -> bool {
        let marker = self.dir.join(model.program.dir).join(LIVE_CHECK);
        let Some(runtime) = catalog::stream_runtime() else {
            return false;
        };
        let checked = std::fs::read_to_string(marker).ok();
        let pin = super::Part::Program(runtime);
        (checked.as_deref() == Some(pin.fingerprint().as_str())
            || (checked.as_deref() == Some("ok") && !pin.receipt(&self.dir).exists()))
            && super::worker_exe().is_some()
            && self.live_files(model).is_some()
    }

    pub(super) fn live_model_file(&self, model: catalog::StreamModel) -> Option<PathBuf> {
        let dir = self.dir.join(model.program.dir).join(model.name);
        (super::Part::Program(model.program).usable(&self.dir)
            && dir.join("am/final.mdl").is_file())
        .then_some(dir)
    }

    pub(super) fn live_files(&self, model: catalog::StreamModel) -> Option<(PathBuf, PathBuf)> {
        Some((self.live_program()?, self.live_model_file(model)?))
    }

    pub(super) async fn check_live(&self, selected: catalog::StreamModel) -> Result<(), Failure> {
        let (lib, model) = self.live_files(selected).ok_or_else(unavailable)?;
        let exe = super::worker_exe().ok_or_else(unavailable)?;
        let (_tmp, mut child) = self.launch_live(exe, lib, model, true).await?;
        let mut output = child.process.stdout.take().expect("piped stdout");
        let ready = timeout(CHECK, output.read_u8()).await;
        child.stop().await;
        if !matches!(ready, Ok(Ok(1))) {
            return Err(stopped());
        }
        let runtime = catalog::stream_runtime().ok_or_else(unavailable)?;
        tokio::fs::write(
            self.dir.join(selected.program.dir).join(LIVE_CHECK),
            super::Part::Program(runtime).fingerprint(),
        )
        .await
        .map_err(|_| stopped())?;
        Ok(())
    }

    async fn launch_live(
        &self,
        exe: &std::path::Path,
        lib: PathBuf,
        model: PathBuf,
        preparation: bool,
    ) -> Result<(Scratch, process::Child), Failure> {
        let pinned =
            |path: PathBuf| crate::platform::canonicalize(&path).map_err(|_| unavailable());
        let lib = pinned(lib)?;
        let model = pinned(model)?;
        let tmp = Scratch::new(&self.dir.join("tmp")).map_err(Failure::Failed)?;
        let mut limits = process::Limits::engine(DEADLINE);
        limits.preparation = preparation;
        space::admit(
            space::available(&tmp.dir).map_err(Failure::Failed)?,
            limits.files,
        )
        .map_err(Failure::Failed)?;
        let args = [
            WORKER_ARG.into(),
            lib.to_str().ok_or_else(unavailable)?.into(),
            model.to_str().ok_or_else(unavailable)?.into(),
        ];
        let child = process::spawn(exe, &args, &tmp.dir, limits, true, true).await?;
        Ok((tmp, child))
    }

    fn checked_live(
        &self,
        selected: catalog::StreamModel,
    ) -> Result<(PathBuf, PathBuf, PathBuf), Failure> {
        #[cfg(test)]
        if self.dir.join("live-worker").is_file() {
            return Ok((
                self.dir.join("live-worker"),
                self.dir.clone(),
                self.dir.clone(),
            ));
        }
        if !self.live_ready(selected) {
            return Err(unavailable());
        }
        let (lib, model) = self.live_files(selected).ok_or_else(unavailable)?;
        let exe = super::worker_exe().ok_or_else(unavailable)?;
        Ok((exe.to_owned(), lib, model))
    }

    /// Subscribe under the config lock so a save during startup invalidates
    /// this phrase too, in particular if recording was just turned off.
    pub(crate) fn live_settings(&self, language: &str, keep: bool) -> LiveSettings {
        LiveSettings {
            language: language.into(),
            keep,
            changes: self.live_settings.subscribe(),
        }
    }

    pub(crate) async fn start_live(
        self: &Arc<Self>,
        device: &str,
        snapshot: LiveSettings,
        cache: Option<&ListenCache>,
        prewarm: bool,
        refine: bool,
    ) -> Result<Listen, Failure> {
        let LiveSettings {
            language,
            keep,
            changes: settings,
        } = snapshot;
        let selected = catalog::stream_model(&language)
            .ok_or_else(|| Failure::Bad("Use a recording for this speech language.".into()))?;
        let (exe, lib, model) = self.checked_live(selected)?;
        // The final hearing opens its model while the person speaks, for
        // a client that will ask for it (`refine`). An older app or a voice
        // device never does: two seconds on every processor and 310 MB
        // would be spent on each of their phrases for nothing.
        if refine && selected.name == catalog::STREAM_MODEL_NAME {
            self.warm_final(device);
        }
        let (cached, parking) = match cache {
            Some(cache) => {
                let mut inner = cache.0.lock();
                let worker = inner.ready.take().and_then(|(since, worker)| {
                    (worker.slot.device == device
                        && worker.model == selected.name
                        && since.elapsed() < IDLE
                        && worker.born.elapsed() < DEADLINE
                        && !worker.slot.yielded.is_cancelled()
                        && (prewarm || worker.slot.claim()))
                    .then_some(worker)
                });
                inner.generation += 1;
                (worker, Some((Arc::downgrade(&cache.0), inner.generation)))
            }
            None => (None, None),
        };
        let worker = if let Some(worker) = cached {
            worker
        } else {
            let (permit, slot) = self.live_slots.acquire(device, prewarm)?;
            let (tmp, child) = self.launch_live(&exe, lib, model, false).await?;
            Worker {
                tmp,
                child,
                slot,
                _permit: permit,
                model: selected.name,
                born: Instant::now(),
            }
        };
        // What arrives while the pinned model opens waits here: a cold worker
        // takes well over a second on a slow processor, and twelve 100 ms
        // chunks answered Busy to a microphone speaking at its normal pace.
        // The worker has five seconds to open (`IDLE`); bytes and frame rate
        // have their own limits above, so this holds at most real-time sound.
        let (input, incoming) = mpsc::channel(START_QUEUE);
        let (publish, words) = watch::channel(Words::default());
        let cancel = CancellationToken::new();
        let handle = Listen {
            input,
            words,
            cancel: cancel.clone(),
            slot: Arc::downgrade(&worker.slot),
            settings: settings.clone(),
            seq: 0,
            bytes: 0,
            started: Instant::now(),
            tick: Instant::now(),
            chunk_credit: 400_000,
            ended: false,
            language,
        };
        let voice = self.clone();
        tokio::spawn(async move {
            let retain = keep.then_some(&*voice);
            let (result, finished, reusable, settings) =
                serve(worker, incoming, publish, settings, cancel, retain).await;
            if let Some(worker) = reusable {
                let mut settings = settings;
                if let Some((weak, generation)) = parking
                    && let Some(cache) = weak.upgrade()
                    && !settings.has_changed().unwrap_or(true)
                    && worker.born.elapsed() < DEADLINE
                {
                    let now = Instant::now();
                    let yielded = worker.slot.yielded.clone();
                    let parked = {
                        let mut cache = cache.lock();
                        if cache.generation == generation && cache.ready.is_none() {
                            worker.slot.state.store(WAITING, Ordering::Release);
                            cache.ready = Some((now, worker));
                            true
                        } else {
                            false
                        }
                    };
                    if parked {
                        tokio::spawn(async move {
                            tokio::select! { _ = yielded.cancelled() => {}, _ = settings.changed() => {}, _ = tokio::time::sleep(IDLE) => {} }
                            let expired = weak.upgrade().and_then(|cache| {
                                let mut cache = cache.lock();
                                if cache.generation == generation
                                    && cache.ready.as_ref().is_some_and(|(since, _)| *since == now)
                                {
                                    cache.ready.take()
                                } else {
                                    None
                                }
                            });
                            if let Some((_, worker)) = expired {
                                worker.child.stop().await;
                            }
                        });
                    }
                } else {
                    worker.child.stop().await;
                }
            }
            if let Some(done) = finished {
                let _ = done.send(result);
            }
        });
        Ok(handle)
    }
}

async fn serve(
    mut worker: Worker,
    mut incoming: mpsc::Receiver<Input>,
    publish: watch::Sender<Words>,
    mut settings: watch::Receiver<u64>,
    cancel: CancellationToken,
    retain: Option<&Voice>,
) -> (
    Result<Heard, Failure>,
    Option<oneshot::Sender<Result<Heard, Failure>>>,
    Option<Worker>,
    watch::Receiver<u64>,
) {
    let limits = process::Limits::engine(DEADLINE);
    let child = &mut worker.child;
    let tmp = &worker.tmp;
    let mut input = child.process.stdin.take().expect("piped stdin");
    let mut output = child.process.stdout.take().expect("piped stdout");
    let check = |used| {
        space::admit(
            space::available(&tmp.dir)?,
            limits.files.saturating_sub(used),
        )
    };
    // The phrase so far: admission caps it at two minutes of PCM.
    let mut kept = Vec::new();
    let mut output_total = 0;
    let mut finished = None;
    let before_keep = settings.clone();
    let work = async {
        if timeout(IDLE, output.read_u8())
            .await
            .map_err(|_| stopped())?
            .map_err(|_| stopped())?
            != 1
        {
            return Err(stopped());
        }
        loop {
            let next = timeout(IDLE, incoming.recv())
                .await
                .map_err(|_| stopped())?;
            let audio = match next {
                Some(Input::Audio(bytes)) => bytes,
                Some(Input::End(done)) => {
                    finished = Some(done);
                    Vec::new()
                }
                None => return Err(stopped()),
            };
            kept.extend_from_slice(&audio);
            let end = audio.is_empty();
            let words = timeout(IDLE, async {
                input.write_u16_le(audio.len() as u16).await?;
                input.write_all(&audio).await?;
                let len = output.read_u16_le().await? as usize;
                // Repeated partials are represented by a zero-length frame.
                if len == 0 && !end {
                    return Ok(None);
                }
                output_total += len;
                if len > OUTPUT || output_total > MAX_OUTPUT {
                    return Err(std::io::Error::other("oversized live result"));
                }
                let mut bytes = vec![0; len];
                output.read_exact(&mut bytes).await?;
                serde_json::from_slice::<Words>(&bytes)
                    .map(Some)
                    .map_err(std::io::Error::other)
            })
            .await
            .map_err(|_| stopped())?
            .map_err(|_| stopped())?;
            if end {
                let words = words.ok_or_else(stopped)?;
                if let Some(voice) = retain
                    && !kept.is_empty()
                    && !cancel.is_cancelled()
                    && !before_keep.has_changed().unwrap_or(true)
                {
                    let wav = super::wav::encode_pcm16(
                        16_000,
                        &kept
                            .as_chunks::<2>()
                            .0
                            .iter()
                            .map(|b| i16::from_le_bytes(*b))
                            .collect::<Vec<_>>(),
                    );
                    voice.keep(&wav, "audio/wav").map_err(|_| {
                        Failure::Failed("Couldn't keep the voice recording.".into())
                    })?;
                }
                return Ok(Heard {
                    text: words.text,
                    pcm: std::mem::take(&mut kept),
                });
            }
            if let Some(words) = words {
                publish.send_if_modified(|previous| {
                    if *previous == words {
                        return false;
                    }
                    *previous = words;
                    true
                });
            }
        }
    };
    let result = tokio::select! {
        biased;
        _ = cancel.cancelled() => Err(stopped()),
        _ = worker.slot.yielded.cancelled() => Err(stopped()),
        _ = settings.changed() => Err(stopped()),
        _ = process::watch_files(&tmp.dir, limits, &check) => Err(stopped()),
        value = timeout(DEADLINE, work) => value.unwrap_or_else(|_| Err(stopped())),
    };
    let reusable =
        if result.is_ok() && !cancel.is_cancelled() && !settings.has_changed().unwrap_or(true) {
            child.process.stdin = Some(input);
            child.process.stdout = Some(output);
            Some(worker)
        } else {
            worker.child.stop().await;
            None
        };
    (result, finished, reusable, settings)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(target_os = "linux")]
    impl Voice {
        pub(crate) fn install_live_worker(&self, script: &str) {
            use std::os::unix::fs::PermissionsExt;
            std::fs::create_dir_all(&self.dir).unwrap();
            let exe = self.dir.join("live-worker");
            std::fs::write(&exe, script).unwrap();
            std::fs::set_permissions(exe, std::fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    fn session() -> (Listen, mpsc::Receiver<Input>, watch::Sender<u64>, Arc<Slot>) {
        let slot = Arc::new(Slot::default());
        let (input, receiver) = mpsc::channel(4);
        let (_, words) = watch::channel(Words::default());
        let (settings, subscription) = watch::channel(0);
        (
            Listen {
                input,
                words,
                slot: Arc::downgrade(&slot),
                settings: subscription,
                cancel: CancellationToken::new(),
                seq: 0,
                bytes: 0,
                started: Instant::now(),
                tick: Instant::now(),
                chunk_credit: 400_000,
                ended: false,
                language: "en".into(),
            },
            receiver,
            settings,
            slot,
        )
    }

    impl Listen {
        /// An admitted phrase whose decoder takes `delay` to answer End.
        pub(crate) fn delayed_end(heard: Heard, delay: Duration) -> Self {
            let (mut live, mut receiver, settings, slot) = session();
            live.bytes = heard.pcm.len();
            tokio::spawn(async move {
                let _keep = (settings, slot);
                if let Some(Input::End(done)) = receiver.recv().await {
                    tokio::time::sleep(delay).await;
                    let _ = done.send(Ok(heard));
                }
            });
            live
        }
    }

    fn audio(size: usize) -> String {
        base64::engine::general_purpose::STANDARD.encode(vec![0; size])
    }

    #[test]
    fn waiting_slot_yields_before_an_active_phrase() {
        let slots = Slots::default();
        let (speaker, speaking) = slots.acquire("first", true).unwrap();
        assert!(speaking.claim());
        assert!(matches!(slots.acquire("first", false), Err(Failure::Busy)));
        let (standby, waiting) = slots.acquire("second", true).unwrap();
        assert!(matches!(slots.acquire("third", true), Err(Failure::Busy)));
        assert!(!waiting.yielded.is_cancelled());
        assert!(matches!(slots.acquire("third", false), Err(Failure::Busy)));
        assert!(waiting.yielded.is_cancelled());
        assert!(!waiting.claim());
        assert!(!speaking.yielded.is_cancelled());
        assert!(matches!(slots.acquire("third", false), Err(Failure::Busy)));
        drop(standby);
        drop(waiting);
        let (_new_permit, arriving) = slots.acquire("third", false).unwrap();
        assert!(matches!(slots.acquire("fourth", false), Err(Failure::Busy)));
        assert!(!arriving.yielded.is_cancelled());
        assert!(!speaking.yielded.is_cancelled());
        drop(speaker);
    }

    #[test]
    fn ordered_pcm_and_end_reach_only_their_worker() {
        let (mut first, mut first_worker, _settings, _slot) = session();
        let (mut other, mut other_worker, _other_settings, _other_slot) = session();
        first.audio(0, &audio(3_200)).unwrap();
        first.audio(1, &audio(CHUNK_BYTES)).unwrap();
        let mut end = first.end().unwrap();
        assert!(
            matches!(first_worker.try_recv().unwrap(), Input::Audio(pcm) if pcm.len() == 3_200)
        );
        assert!(
            matches!(first_worker.try_recv().unwrap(), Input::Audio(pcm) if pcm.len() == CHUNK_BYTES)
        );
        let Input::End(done) = first_worker.try_recv().unwrap() else {
            panic!("expected end");
        };
        done.send(Ok(Heard {
            text: "good morning".into(),
            pcm: vec![0; 4],
        }))
        .unwrap();
        let heard = end.try_recv().unwrap().unwrap();
        assert_eq!((heard.text.as_str(), heard.pcm.len()), ("good morning", 4));
        assert!(other_worker.try_recv().is_err());
        drop(first);
        assert!(!other.cancel.is_cancelled());
        other.audio(0, &audio(2)).unwrap();
    }

    #[test]
    fn gaps_bad_pcm_oversize_and_phrase_cap_close_the_stream() {
        for (seq, chunk) in [
            (1, audio(2)),
            (0, audio(3)),
            (0, audio(CHUNK_BYTES + 2)),
            (0, String::new()),
        ] {
            let (mut live, mut rx, _settings, _slot) = session();
            assert!(matches!(live.audio(seq, &chunk), Err(Failure::Bad(_))));
            assert!(live.cancel.is_cancelled());
            assert!(rx.try_recv().is_err());
        }
        let (mut live, _, _settings, _slot) = session();
        // Keep the worker side alive while checking the total phrase cap.
        let (tx, _rx) = mpsc::channel(1);
        live.input = tx;
        live.bytes = PHRASE_BYTES;
        assert!(matches!(live.audio(0, &audio(2)), Err(Failure::Bad(_))));
    }

    #[test]
    fn full_queue_or_audio_sent_faster_than_speech_is_busy() {
        let (mut live, _rx, _settings, _slot) = session();
        for seq in 0..4 {
            live.audio(seq, &audio(2)).unwrap();
        }
        assert_eq!(live.audio(4, &audio(2)), Err(Failure::Busy));
        assert!(live.cancel.is_cancelled());
        let (mut live, mut rx, _settings, _slot) = session();
        for seq in 0..2 {
            live.audio(seq, &audio(CHUNK_BYTES)).unwrap();
            rx.try_recv().unwrap();
        }
        assert_eq!(live.audio(2, &audio(CHUNK_BYTES)), Err(Failure::Busy));
    }

    #[test]
    fn disconnect_and_settings_change_invalidate_the_phrase() {
        let (mut live, _worker, settings, _slot) = session();
        let token = live.cancel.clone();
        live.audio(0, &audio(2)).unwrap();
        settings.send_replace(1);
        assert!(!live.active());
        assert!(live.end().is_err());
        drop(live);
        assert!(token.is_cancelled());
    }
}
