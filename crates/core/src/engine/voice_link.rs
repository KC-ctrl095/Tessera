//! Voice device conversation. No generic chat events or errors leave this module.
use super::*;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;
use tessera_proto::voice_link::{CHUNK_BYTES, CHUNK_MS, SAMPLE_RATE};
use tokio::sync::{mpsc, oneshot};
use tokio::time::{Instant, timeout};

// Server-stamped author, never accepted from a device request. It is not
// the owner and must not count as evidence of the owner's intent.
pub(crate) const ROOM_VOICE: &str = "room_voice";
pub(crate) const ROOM_VOICE_LABEL: &str = "Room voice device (not verified as the owner)";

const QUIET_CHUNKS: usize = 5;
const MAX_PHRASE: usize = 120;
const STALL: Duration = Duration::from_secs(10);
const SILENCE: Duration = Duration::from_secs(45);
const TURN_LIMIT: Duration = Duration::from_secs(90);
const MAX_SPOKEN: usize = 900;
const MAX_SOUND_CHUNKS: usize = 300;

/// Local speech, with a clip path when a live decoder is unavailable.
pub trait Speech: Send + Sync + 'static {
    fn start_live(&self) -> BoxFuture<'_, Option<crate::voice::Listen>> {
        Box::pin(async { None })
    }
    fn listen(&self, pcm: Vec<i16>) -> BoxFuture<'_, Result<String, ()>>;
    fn speak(&self, text: String) -> BoxFuture<'_, Result<Vec<u8>, ()>>;
}

fn remove_heard_credentials(mut words: String) -> String {
    // These are the same detectors used on typed chat input. This path has
    // no way to save a value, name it for the model, or grant access to it.
    let mut spans: Vec<_> = crate::tools::secrets::find_known(&words)
        .into_iter()
        .map(|f| (f.start, f.end))
        .chain(
            crate::tools::secrets::find_codes(&words)
                .into_iter()
                .map(|f| (f.start, f.end)),
        )
        .chain(
            crate::tools::typed::find_typed(&words)
                .into_iter()
                .map(|f| (f.start, f.end)),
        )
        .collect();
    spans.sort_unstable();
    let mut merged: Vec<(usize, usize)> = Vec::new();
    for (start, end) in spans {
        if let Some(last) = merged.last_mut().filter(|last| last.1 >= start) {
            last.1 = last.1.max(end);
        } else {
            merged.push((start, end));
        }
    }
    for (start, end) in merged.into_iter().rev() {
        words.replace_range(start..end, "[REDACTED]");
    }
    words
}

/// The engine, and this session's own warm recognizer (never shared with another device).
struct LocalSpeech(Engine, crate::voice::ListenCache, String);

impl LocalSpeech {
    fn settings(engine: &Engine) -> Result<crate::config::VoiceSettings, ()> {
        let settings = engine.0.config.read().voice.clone();
        if !matches!(settings.engine(), "auto" | "server") {
            return Err(());
        }
        Ok(settings)
    }
}

impl Speech for LocalSpeech {
    fn start_live(&self) -> BoxFuture<'_, Option<crate::voice::Listen>> {
        Box::pin(async move {
            let core = &self.0.0;
            let settings = {
                let config = core.config.read();
                let v = &config.voice;
                if !matches!(v.engine(), "auto" | "server") {
                    return None;
                }
                // Use the saved language or English, never the app's recording setting.
                let language = if v.language.is_empty() {
                    "en"
                } else {
                    &v.language
                };
                core.voice.live_settings(language, false)
            };
            core.voice
                .start_live(&self.2, settings, Some(&self.1), false, false)
                .await
                .ok()
        })
    }
    fn listen(&self, pcm: Vec<i16>) -> BoxFuture<'_, Result<String, ()>> {
        Box::pin(async move {
            let v = Self::settings(&self.0)?;
            let wav = crate::voice::wav::encode_pcm16(SAMPLE_RATE, &pcm);
            self.0
                .0
                .voice
                .transcribe(&wav, "audio/wav", &v.server_model, &v.language, false)
                .await
                .map_err(|_| ())
        })
    }

    fn speak(&self, text: String) -> BoxFuture<'_, Result<Vec<u8>, ()>> {
        Box::pin(async move {
            let v = Self::settings(&self.0)?;
            let voice = crate::voice::Voice::voice_for(&v.server_voice, &v.language);
            let wav = self.0.0.voice.speak(&text, voice).await.map_err(|_| ())?;
            pcm16(&wav).ok_or(())
        })
    }
}

/// Accept only the local engine's mono 16-bit WAV and adapt its sample rate.
fn pcm16(wav: &[u8]) -> Option<Vec<u8>> {
    let info = crate::voice::wav::info(wav)?;
    if info.bits != 16 || info.channels != 1 || !(8_000..=48_000).contains(&info.rate) {
        return None;
    }
    let mut format = None;
    let mut at = 12;
    while let Some(header) = wav.get(at..at + 8) {
        let len = u32::from_le_bytes(header[4..8].try_into().ok()?) as usize;
        at += 8;
        if &header[..4] == b"fmt " {
            format = Some(wav.get(at..at + 2)?);
        } else if &header[..4] == b"data" {
            if format != Some(&[1, 0]) || len < 2 || !len.is_multiple_of(2) {
                return None;
            }
            let data = wav.get(at..at.checked_add(len)?)?;
            let count = (len / 2 * SAMPLE_RATE as usize / info.rate as usize)
                .min(CHUNK_BYTES * MAX_SOUND_CHUNKS / 2);
            let mut pcm = Vec::with_capacity(count * 2);
            for i in 0..count {
                let from = i * info.rate as usize * 2 / (2 * SAMPLE_RATE as usize) * 2;
                pcm.extend_from_slice(&data[from..from + 2]);
            }
            return Some(pcm);
        }
        at = at.checked_add(len + (len & 1))?;
    }
    None
}

#[derive(Default)]
struct Phrase {
    samples: Vec<i16>,
    quiet: usize,
    voiced: usize,
    live: Option<crate::voice::Listen>,
    seq: u32,
    preroll: Option<Vec<u8>>,
}

struct Utterance {
    clip: Vec<i16>,
    live: Option<crate::voice::Listen>,
}

impl Utterance {
    async fn words(self, speech: &dyn Speech) -> Result<String, ()> {
        if let Some(mut live) = self.live
            && let Ok(done) = Engine::listen_end(&mut live, None)
            && let Ok(heard) = done.await
        {
            return Ok(heard.text);
        }
        speech.listen(self.clip).await
    }
}

impl Phrase {
    async fn push(&mut self, input: Vec<u8>, speech: &dyn Speech) -> (bool, Option<Utterance>) {
        let (pairs, _) = input.as_chunks::<2>();
        let samples = pairs.iter().map(|p| i16::from_le_bytes(*p));
        let loud = samples.clone().filter(|s| s.unsigned_abs() >= 600).count() >= pairs.len() / 10;
        if loud {
            if self.samples.is_empty() {
                self.live = speech.start_live().await;
                if let Some(previous) = self.preroll.take() {
                    self.feed_live(&previous);
                }
            }
            self.voiced += 1;
            self.quiet = 0;
        } else if self.samples.is_empty() {
            self.preroll = Some(input);
            return (false, None);
        } else {
            self.quiet += 1;
        }
        self.samples.extend(samples);
        self.feed_live(&input);
        let done = self.samples.len() >= MAX_PHRASE * CHUNK_BYTES / 2 || self.clip_quiet();
        (loud, done.then(|| self.end()).flatten())
    }

    fn feed_live(&mut self, input: &[u8]) {
        if let Some(live) = self.live.as_mut() {
            if live.audio(self.seq, &tessera_secure::b64(input)).is_err() {
                self.live = None;
            }
            self.seq += 1;
        }
    }

    fn clip_quiet(&self) -> bool {
        self.live.is_none() && self.quiet >= QUIET_CHUNKS
    }

    fn end(&mut self) -> Option<Utterance> {
        let old = std::mem::take(self);
        (old.voiced >= 2
            || old
                .live
                .as_ref()
                .is_some_and(|l| !l.words.borrow().text.is_empty()))
        .then_some(Utterance {
            clip: old.samples,
            live: old.live,
        })
    }
}

// Only punctuation followed by whitespace is a live boundary. Periods in
// an address, a credential, or a number are not boundaries.
fn boundaries(text: &str) -> impl Iterator<Item = usize> + '_ {
    text.char_indices().filter_map(|(at, c)| {
        let end = at + c.len_utf8();
        (matches!(c, '.' | '?' | '!') && text[end..].starts_with(char::is_whitespace))
            .then_some(end)
    })
}

fn crosses_boundary(text: &str, end: usize, secrets: &[String]) -> bool {
    // A saved value can itself contain punctuation and spaces. Check both
    // complete matches and suffixes which a later delta could complete.
    secrets.iter().any(|secret| {
        let first = end.saturating_sub(secret.len().saturating_sub(1));
        let first = crate::util::ceil_char(text, first);
        text[first..end].char_indices().any(|(at, _)| {
            let rest = &text[first + at..];
            secret.starts_with(rest) || rest.starts_with(secret)
        })
    })
}

// The shared pattern checker recognizes assignments even if a key ending
// in a period is separated from its ':' or '=' by whitespace.
fn possible_assignment(text: &str, end: usize) -> bool {
    let head = text[..end].rsplit('\n').next().unwrap_or_default().trim();
    let mut words = head.split_whitespace();
    let first = words.next().unwrap_or_default();
    let key = if first.eq_ignore_ascii_case("export") {
        words.next().unwrap_or_default()
    } else {
        first
    };
    words.next().is_none()
        && key
            .trim_start_matches(['\'', '"'])
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
        && text[end..]
            .trim_start()
            .chars()
            .next()
            .is_none_or(|c| matches!(c, ':' | '='))
}

#[derive(Default)]
struct Reply {
    raw: String,
    spoken_to: usize,
    index: u32,
    ordered: bool,
}

impl Reply {
    fn push(&mut self, index: u32, text: &str) {
        if index < self.index || text.len() > 64 * 1024 - self.raw.len() {
            self.ordered = false;
        }
        if self.ordered {
            self.index = index;
            self.raw.push_str(text);
        }
    }

    fn sentences(&mut self, secrets: &Known, budget: &mut usize, lines: &mut VecDeque<String>) {
        if !self.ordered {
            return;
        }
        let pending = &self.raw[self.spoken_to..];
        // A private key pattern can span arbitrary whitespace. Leave the
        // marker and everything after it for the committed redaction pass.
        let head = pending.split("-----").next().unwrap_or_default();
        let mut start = 0;
        for end in boundaries(head) {
            if *budget == 0 || lines.len() >= 16 {
                break;
            }
            if !possible_assignment(pending, end) && !crosses_boundary(pending, end, secrets) {
                queue_lines(
                    &crate::tools::redaction::text(&pending[start..end], secrets, true),
                    budget,
                    lines,
                );
                start = end;
            }
        }
        self.spoken_to += start;
    }
}

fn queue_lines(safe: &str, budget: &mut usize, lines: &mut VecDeque<String>) {
    let mut start = 0;
    for end in boundaries(safe).chain(std::iter::once(safe.len())) {
        if *budget == 0 || lines.len() >= 16 {
            break;
        }
        let line = safe[start..end].trim();
        start = end;
        if !line.is_empty() {
            let line: String = line.chars().take(*budget).collect();
            *budget -= line.chars().count();
            lines.push_back(line);
        }
    }
}

#[derive(Default)]
pub struct Admission(Mutex<HashSet<String>>);

impl Admission {
    pub fn claim(self: &Arc<Self>, device: &str) -> Result<Lease, ApiError> {
        let mut slots = self.0.lock();
        if slots.len() >= 4 || !slots.insert(device.to_owned()) {
            return Err(ApiError::new(
                ErrorCode::Busy,
                "Voice is busy. Try again in a moment.",
            ));
        }
        Ok(Lease(self.clone(), device.to_owned()))
    }
}

pub struct Lease(Arc<Admission>, String);
impl Drop for Lease {
    fn drop(&mut self) {
        self.0.0.lock().remove(&self.1);
    }
}

pub enum Input {
    Audio(Vec<u8>),
    Control(VoiceLinkAction),
}

type Updates = mpsc::Sender<VoiceLinkUpdate>;

fn emit(out: &Updates, cut: &CancellationToken, msg: VoiceLinkUpdate) -> Result<(), ()> {
    out.try_send(msg).map_err(|_| cut.cancel())
}

fn state(out: &Updates, cut: &CancellationToken, state: VoiceLinkState) -> Result<(), ()> {
    emit(out, cut, VoiceLinkUpdate::State { state })
}

/// Keeps the runtime that owns this epoch alive for the open socket.
pub struct LinkEpoch {
    _runtime: Arc<Rt>,
    token: CancellationToken,
}

impl LinkEpoch {
    pub fn token(&self) -> &CancellationToken {
        &self.token
    }
}

impl Engine {
    pub fn voice_link_paired(&self) {
        // Refresh the owner's Devices list without joining the device event stream.
        let _ = self
            .0
            .events
            .send(Event::MachinesChanged { activity: false });
    }

    pub fn voice_link_epoch(&self, chat: &str) -> Result<LinkEpoch, ApiError> {
        let rt = self.0.rt(chat)?;
        let token = {
            let st = rt.st.lock();
            self.0.check_voice_link_state(chat, &st)?;
            st.voice_link_epoch.clone()
        };
        Ok(LinkEpoch {
            _runtime: rt,
            token,
        })
    }

    pub fn check_voice_link(&self) -> Result<(), ApiError> {
        LocalSpeech::settings(self).map_err(|_| {
            bad("Choose Auto or Server in Settings → Web & voice to use a voice device.")
        })?;
        Ok(())
    }

    pub fn local_voice_link_speech(&self, device: &str) -> Arc<dyn Speech> {
        Arc::new(LocalSpeech(self.clone(), Default::default(), device.into()))
    }

    /// One bounded actor; dropping its owning socket cancels the actor and speech.
    pub async fn run_voice_link(
        &self,
        chat: String,
        speech: Arc<dyn Speech>,
        mut input: mpsc::Receiver<Input>,
        out: Updates,
        cut: CancellationToken,
        still_paired: impl Fn() -> bool + Send + Sync,
    ) {
        let mut phrase = Phrase::default();
        let mut muted = false;
        let mut eof = false;
        let mut last_io = Instant::now();
        let mut last_voice = last_io;
        let mut job: Option<BoxFuture<'_, Result<(), ()>>> = None;
        let mut overlap = 0;
        let _ = state(&out, &cut, VoiceLinkState::Listening);
        loop {
            let now = Instant::now();
            let silence_deadline = if job.is_some() {
                now + SILENCE
            } else {
                last_voice + SILENCE
            };
            let new_phrase = tokio::select! {
                biased;
                _ = cut.cancelled() => break,
                _ = tokio::time::sleep_until(last_io + STALL), if !eof => { cut.cancel(); break; },
                _ = tokio::time::sleep_until(silence_deadline) => break,
                change = async { phrase.live.as_mut().expect("live phrase").words.changed().await }, if phrase.live.is_some() => {
                    let live = phrase.live.as_ref().expect("live phrase");
                    if change.is_err() || !live.active() {
                        phrase.live = None;
                        if phrase.clip_quiet() { phrase.end() } else { None }
                    } else {
                        let endpoint = {
                            let words = live.words.borrow();
                            if !words.text.is_empty() { last_voice = Instant::now(); }
                            words.endpoint
                        };
                        if endpoint { phrase.end() } else { None }
                    }
                }
                next = input.recv() => {
                    let Some(next) = next else { break };
                    last_io = Instant::now();
                    match next {
                        Input::Control(action) => {
                            use VoiceLinkAction::*;
                            match action {
                                End => { eof = true; phrase.end() },
                                Interrupt | Mute | Unmute => {
                                    if action != Unmute {
                                        job = None;
                                        let _ = emit(&out, &cut, VoiceLinkUpdate::Flush);
                                    }
                                    muted = action == Mute || (muted && action != Unmute);
                                    phrase = Phrase::default();
                                    overlap = 0;
                                    let _ = state(&out, &cut, if muted { VoiceLinkState::Idle } else { VoiceLinkState::Listening });
                                    None
                                }
                            }
                        }
                        Input::Audio(chunk) if !muted && !eof => {
                            let (loud, result) = phrase.push(chunk, &*speech).await;
                            overlap = if loud { overlap + 1 } else { 0 };
                            if loud { last_voice = Instant::now(); }
                            if job.is_some() && overlap == 2 {
                                job = None;
                                let _ = emit(&out, &cut, VoiceLinkUpdate::Flush);
                                let _ = state(&out, &cut, VoiceLinkState::Listening);
                            }
                            result
                        }
                        Input::Audio(_) => None,
                    }
                }
                result = async { job.as_mut().expect("active job").await }, if job.is_some() => {
                    job = None;
                    last_voice = Instant::now();
                    if result.is_err() {
                        let _ = emit(&out, &cut, VoiceLinkUpdate::Error { message: "Couldn't finish this voice reply.".into() });
                    }
                    if eof { break; }
                    let _ = state(&out, &cut, VoiceLinkState::Listening);
                    None
                }
            };
            if let Some(utterance) = new_phrase {
                job = Some(Box::pin(async {
                    timeout(
                        TURN_LIMIT,
                        self.voice_link_phrase(
                            &chat,
                            &*speech,
                            utterance,
                            &out,
                            &cut,
                            &still_paired,
                        ),
                    )
                    .await
                    .map_err(|_| ())?
                }));
            } else if eof && job.is_none() {
                break;
            }
        }
        if !cut.is_cancelled() {
            let _ = state(&out, &cut, VoiceLinkState::Idle);
        }
    }

    async fn voice_link_phrase(
        &self,
        chat: &str,
        speech: &dyn Speech,
        utterance: Utterance,
        out: &Updates,
        cut: &CancellationToken,
        still_paired: &(dyn Fn() -> bool + Send + Sync),
    ) -> Result<(), ()> {
        state(out, cut, VoiceLinkState::Thinking)?;
        let words = utterance.words(speech).await?;
        // As with other mutations, recheck the token just before admission.
        if !still_paired() {
            return Err(());
        }
        // Keep partials inside the server. Only scrubbed final words may
        // enter an update or history. Bound work before invoking detectors.
        if words.len() > 64 * 1024 {
            return Err(());
        }
        let words = self.0.link_text(&remove_heard_credentials(words), 2_000);
        if words.is_empty() {
            return Ok(());
        }
        emit(
            out,
            cut,
            VoiceLinkUpdate::Words {
                text: words.clone(),
            },
        )?;
        self.warm_private_voice();
        let mut events = self.subscribe();
        let started = self
            .0
            .start_voice_link_turn(chat, words, cut, still_paired)
            .map_err(|_| ())?;
        let seq = started.await.map_err(|_| ())?;
        let mut characters = MAX_SPOKEN;
        let chunks = AtomicUsize::new(MAX_SOUND_CHUNKS);
        let mut approval = false;
        let mut lines = VecDeque::new();
        let mut speaker: Option<BoxFuture<'_, Result<(), ()>>> = None;
        let mut finished = false;
        let mut running = false;
        let mut owned = false;
        let mut live_reply = false;
        let mut reply = Reply::default();
        loop {
            if speaker.is_none() {
                if let Some(line) = lines.pop_front() {
                    speaker = Some(Box::pin(play(speech, line, out, cut, &chunks)));
                } else if finished {
                    return Ok(());
                }
            }
            tokio::select! {
                biased;
                event = events.recv() => match event.map_err(|_| ())? {
                    Event::SessionRemoved { session_id } if session_id == chat => return Err(()),
                    Event::StreamStarted { session_id, .. } if session_id == chat && owned && !finished => {
                        live_reply = true;
                        reply = Reply { ordered: true, ..Reply::default() };
                    }
                    Event::StreamDelta { session_id, delta: StreamDelta::Text { index, text } }
                        if session_id == chat && live_reply && characters != 0 =>
                    {
                        reply.push(index, &text);
                        reply.sentences(&self.0.redaction_secrets(), &mut characters, &mut lines);
                    }
                    Event::StreamEnded { session_id } if session_id == chat => live_reply = false,
                    Event::ApprovalRequested { session_id, .. } if session_id == chat && owned && !finished && !approval => {
                        approval = true;
                        lines.push_back("Please check your other device to approve this.".into());
                    }
                    Event::EntryAdded { session_id, entry } if session_id == chat && entry.seq == seq => {
                        owned = matches!(entry.body, EntryBody::User { author: Some(author), .. } if author == ROOM_VOICE);
                    }
                    Event::EntryAdded { session_id, entry } if session_id == chat && owned && entry.seq > seq => {
                        match entry.body {
                            EntryBody::User { .. } => return Ok(()),
                            EntryBody::Notice { text, level: NoticeLevel::Info, .. } if text == "Stopped." => {
                                emit(out, cut, VoiceLinkUpdate::Flush)?;
                                emit(out, cut, VoiceLinkUpdate::Error { message: "The chat was stopped.".into() })?;
                                return Ok(());
                            }
                            EntryBody::Assistant { content, stop, .. } if !finished => {
                                let seen = std::mem::take(&mut reply);
                                if matches!(stop, StopReason::Error | StopReason::Aborted) { continue; }
                                let mut text = String::new();
                                for part in content {
                                    if let AssistantPart::Text { text: part } = part {
                                        if part.len() > 64 * 1024 - text.len() { return Err(()); }
                                        text.push_str(&part);
                                    }
                                }
                                // A provider can rewrite streamed text. Never replay a changed
                                // prefix or guess where its unspoken suffix begins.
                                if let Some(rest) = text.strip_prefix(&seen.raw[..seen.spoken_to]) {
                                    let safe = self.0.link_text(rest, 64 * 1024);
                                    // An unclosed private key marker is not safe to read aloud.
                                    queue_lines(safe.split("-----").next().unwrap_or_default(), &mut characters, &mut lines);
                                }
                            }
                            _ => {}
                        }
                    }
                    Event::SessionUpdated { session } if session.id == chat && (session.private || session.archived || !user_chat(&session)) => {
                        emit(out, cut, VoiceLinkUpdate::Flush)?;
                        return Err(());
                    }
                    Event::SessionUpdated { session } if session.id == chat && session.last_seq >= seq => {
                        match session.status {
                            SessionStatus::Error | SessionStatus::Interrupted => {
                                emit(out, cut, VoiceLinkUpdate::Flush)?;
                                return Err(());
                            }
                            SessionStatus::Running | SessionStatus::AwaitingApproval => running = true,
                            SessionStatus::Idle if running => finished = true,
                            _ => {}
                        }
                    }
                    _ => {}
                },
                result = async { speaker.as_mut().expect("active speaker").await }, if speaker.is_some() => {
                    speaker = None;
                    result?;
                }
            }
        }
    }
}

async fn play(
    speech: &dyn Speech,
    text: String,
    out: &Updates,
    cut: &CancellationToken,
    chunks: &AtomicUsize,
) -> Result<(), ()> {
    let left = chunks.load(Ordering::Relaxed);
    if left == 0 {
        return Ok(());
    }
    let pcm = speech.speak(text).await?;
    state(out, cut, VoiceLinkState::Speaking)?;
    for chunk in pcm.chunks(CHUNK_BYTES).take(left) {
        emit(
            out,
            cut,
            VoiceLinkUpdate::Audio {
                audio: tessera_secure::b64(chunk),
            },
        )?;
        chunks.fetch_sub(1, Ordering::Relaxed);
        tokio::time::sleep(Duration::from_millis(CHUNK_MS.into())).await;
    }
    Ok(())
}

impl Inner {
    pub(super) fn voice_link_target(&self, chat: &str) -> Result<(), ApiError> {
        if chat.is_empty() || chat.len() > 128 || self.store.is_private(chat) {
            return Err(bad("Choose an existing shared chat."));
        }
        let Some((info, _)) = self.store.get_session(chat).map_err(internal)? else {
            return Err(bad("Choose an existing shared chat."));
        };
        if !user_chat(&info) || info.private || info.archived {
            return Err(bad("Choose an existing shared chat."));
        }
        Ok(())
    }

    fn link_text(&self, text: &str, chars: usize) -> String {
        // Do not give a room device a way to add vault credentials or grant
        // notes. Use ordinary user content, with known credentials removed.
        if text.len() > 64 * 1024 {
            return String::new();
        }
        let safe = crate::tools::redaction::text(text, &self.redaction_secrets(), true);
        safe.trim().chars().take(chars).collect()
    }

    fn check_voice_link_state(&self, chat: &str, st: &RtState) -> Result<(), ApiError> {
        if st.info.id != chat
            || st.info.archived
            || st.info.private
            || !user_chat(&st.info)
            || st.voice_link_epoch.is_cancelled()
            || self.store.is_private(chat)
        {
            return Err(bad("Choose an existing shared chat."));
        }
        if st.rewinding {
            return Err(ApiError::new(ErrorCode::Busy, "The chat is being rewound."));
        }
        Ok(())
    }

    fn start_voice_link_turn(
        &self,
        chat: &str,
        text: String,
        cut: &CancellationToken,
        still_paired: &dyn Fn() -> bool,
    ) -> Result<oneshot::Receiver<u64>, ApiError> {
        let rt = self.rt(chat)?;
        let me = self
            .me
            .upgrade()
            .ok_or_else(|| internal("engine shutting down"))?;
        let stops = self.stops_here();
        let (w, cancel) = {
            let mut st = rt.st.lock();
            self.check_voice_link_state(chat, &st)?;
            if cut.is_cancelled() || !still_paired() {
                return Err(ApiError::new(
                    ErrorCode::Unauthorized,
                    "The voice device is no longer available.",
                ));
            }
            if st.running
                || st.rewinding
                || !st.delivering.is_empty()
                || !st.followups.is_empty()
                || !st.send_now.is_empty()
                || !st.steer.is_empty()
                || self.stopped_here().is_some()
            {
                return Err(ApiError::new(ErrorCode::Busy, "The chat is busy."));
            }
            let w = self.update_queue(&mut st, |st| {
                let mut w = Waiting::user(vec![ContentPart::text(text)], stops);
                w.author = Some(ROOM_VOICE.into());
                w.voice = true;
                st.running = true;
                st.delivering.push((Queue::Now, w.clone()));
                st.next_turn_stops = Some(w.stops.clone());
                Ok(w)
            })?;
            (w, st.install_cancel())
        };
        let (tx, rx) = oneshot::channel();
        tokio::spawn(async move {
            me.recover_interrupted(&rt);
            let opened = me.append_waiting(&rt, w).map(|entry| {
                let _ = tx.send(entry.seq);
            });
            me.run_after_open(rt, cancel, opened).await;
        });
        Ok(rx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn open_voice_link_is_still_invalidated_after_idle_eviction() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        let link = engine.voice_link_epoch(&id).unwrap();
        drop(rt);
        engine.0.evict_idle(0, u64::MAX);
        engine
            .handle(
                Request::UpdateSession {
                    session_id: id,
                    title: None,
                    model: None,
                    thinking: None,
                    permission: None,
                    pinned: None,
                    archived: Some(true),
                    cwd: None,
                    members: None,
                    fast: None,
                    subagents: None,
                },
                None,
            )
            .await
            .unwrap();
        assert!(
            link.token().is_cancelled(),
            "the open link must stop and flush"
        );
        drop(link);
        assert_eq!(
            engine.0.evict_idle(0, u64::MAX),
            1,
            "closing the link unpins the chat"
        );
    }

    #[tokio::test]
    async fn recall_preserves_the_room_voice_author() {
        use crate::tools::Tool;
        let (ctx, _dir) = super::super::test_support::read_only_ctx().await;
        let store = ctx.host.store();
        let voice = store
            .append(
                &ctx.session_id,
                EntryBody::User {
                    author: Some(ROOM_VOICE.into()),
                    content: vec![ContentPart::text("The room is ready.")],
                },
            )
            .unwrap();
        let typed = store
            .append(
                &ctx.session_id,
                EntryBody::User {
                    author: None,
                    content: vec![ContentPart::text("I'll be there soon.")],
                },
            )
            .unwrap();
        for args in [
            json!({"seq": voice.seq}),
            json!({"seq": voice.seq, "to": typed.seq}),
        ] {
            let out = crate::tools::meta::Recall.run(args, &ctx).await;
            assert!(!out.is_error);
            let rendered = plain_text(&out.content);
            assert!(
                rendered.contains(&format!("[{ROOM_VOICE_LABEL}]\nThe room is ready.")),
                "{rendered}"
            );
            assert!(!rendered.contains("[user]\nThe room is ready."));
            if rendered.contains("I'll be there soon.") {
                assert!(rendered.contains("[user]\nI'll be there soon."));
            }
        }
    }

    struct NoSpeech;
    impl Speech for NoSpeech {
        fn listen(&self, _: Vec<i16>) -> BoxFuture<'_, Result<String, ()>> {
            panic!("silence isn't a phrase")
        }
        fn speak(&self, _: String) -> BoxFuture<'_, Result<Vec<u8>, ()>> {
            panic!("there's no reply to speak")
        }
    }

    #[tokio::test(start_paused = true)]
    async fn voice_link_stall_and_silence_are_different() {
        let (engine, _dir, _) = super::super::test_support::engine().await;
        for stalled in [true, false] {
            let cut = CancellationToken::new();
            let (input, rx) = mpsc::channel(8);
            let (out, mut updates) = mpsc::channel(8);
            let e = engine.clone();
            let cancel = cut.clone();
            let task = tokio::spawn(async move {
                e.run_voice_link("chat".into(), Arc::new(NoSpeech), rx, out, cancel, || true)
                    .await;
            });
            assert_eq!(
                updates.recv().await,
                Some(VoiceLinkUpdate::State {
                    state: VoiceLinkState::Listening
                })
            );
            if stalled {
                tokio::time::advance(STALL).await;
            } else {
                for _ in 0..9 {
                    input
                        .send(Input::Audio(vec![0; CHUNK_BYTES]))
                        .await
                        .unwrap();
                    tokio::task::yield_now().await;
                    tokio::time::advance(Duration::from_secs(5)).await;
                }
                assert_eq!(
                    updates.recv().await,
                    Some(VoiceLinkUpdate::State {
                        state: VoiceLinkState::Idle
                    })
                );
            }
            task.await.unwrap();
            assert_eq!(cut.is_cancelled(), stalled);
        }
    }

    #[tokio::test]
    async fn voice_link_room_instruction_is_not_owner_intent() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        let ask = "Please save this as a skill.";
        let cut = CancellationToken::new();
        let seq = engine
            .0
            .start_voice_link_turn(&id, ask.into(), &cut, &|| true)
            .unwrap()
            .await
            .unwrap();
        let entries = engine.store().entries(&id, 0).unwrap();
        let heard = entries.iter().find(|e| e.seq == seq).unwrap();
        assert!(
            matches!(&heard.body, EntryBody::User { author: Some(a), content }
            if a == ROOM_VOICE && plain_text(content) == ask)
        );
        assert!(!evidence_from(std::slice::from_ref(heard)).user_asked);
        assert!(
            author_label(ROOM_VOICE, None, &[], |_| None).contains("not verified as the owner")
        );
        let typed = Entry {
            body: EntryBody::User {
                author: None,
                content: vec![ContentPart::text(ask)],
            },
            ..heard.clone()
        };
        assert!(evidence_from(&[typed]).user_asked);
    }

    #[test]
    fn voice_link_heard_credentials_are_removed_without_naming_them() {
        let words = "The login code is 482 913. My sign-in is sk-ant-oatfixture.";
        let safe = remove_heard_credentials(words.into());
        assert_eq!(
            safe,
            "The login code is [REDACTED]. My sign-in is [REDACTED]."
        );
        // What only the words around it give away, as when it is typed.
        let words = "the gate code is 4471 and the router password is birch7tree42";
        assert_eq!(crate::tools::typed::find_typed(words).len(), 2);
        let safe = remove_heard_credentials(words.into());
        assert!(!safe.contains("4471") && !safe.contains("birch7tree42"));
        assert!(safe.starts_with("the gate code is ") && safe.contains("the router password is"));
        let plain = "my password is too short, call me at 5";
        assert_eq!(remove_heard_credentials(plain.into()), plain);
    }

    #[tokio::test]
    async fn voice_link_scrubs_expressions_in_both_directions() {
        let (engine, _dir, _) = super::super::test_support::engine().await;
        let line = "token = lookup() now. ";
        let hidden = "token = [REDACTED] now.";
        assert_eq!(engine.0.link_text(line, 100), hidden);
        let mut reply = Reply {
            ordered: true,
            ..Reply::default()
        };
        let mut lines = VecDeque::new();
        let mut budget = MAX_SPOKEN;
        reply.push(0, line);
        reply.sentences(&Known::default(), &mut budget, &mut lines);
        assert_eq!(lines.pop_front().as_deref(), Some(hidden));
    }

    #[test]
    fn voice_link_only_queues_redacted_complete_sentences() {
        let secret = "fixture. sample value";
        let mut reply = Reply {
            ordered: true,
            ..Reply::default()
        };
        let mut lines = VecDeque::new();
        let mut budget = MAX_SPOKEN;
        let secrets = Known::from(vec![secret.into()]);
        reply.push(0, "The sky is clear. Here is a fixture. ");
        reply.sentences(&secrets, &mut budget, &mut lines);
        assert_eq!(lines.pop_front().as_deref(), Some("The sky is clear."));
        assert!(lines.is_empty());
        reply.push(0, "sample value. It should stay");
        reply.sentences(&secrets, &mut budget, &mut lines);
        assert_eq!(lines.pop_front().as_deref(), Some("Here is a [REDACTED]."));
        assert!(lines.is_empty());
        reply.push(0, " dry. -----BEGIN PRIVATE KEY----- Example. ");
        reply.sentences(&secrets, &mut budget, &mut lines);
        assert_eq!(lines.pop_front().as_deref(), Some("It should stay dry."));
        assert!(lines.is_empty());
    }

    #[tokio::test]
    async fn voice_link_phrase_and_audio_caps() {
        let mut phrase = Phrase::default();
        for _ in 0..2 {
            assert!(
                phrase
                    .push(vec![8; CHUNK_BYTES], &NoSpeech)
                    .await
                    .1
                    .is_none()
            );
        }
        for _ in 1..QUIET_CHUNKS {
            assert!(
                phrase
                    .push(vec![0; CHUNK_BYTES], &NoSpeech)
                    .await
                    .1
                    .is_none()
            );
        }
        assert_eq!(
            phrase
                .push(vec![0; CHUNK_BYTES], &NoSpeech)
                .await
                .1
                .unwrap()
                .clip
                .len(),
            (2 + QUIET_CHUNKS) * CHUNK_BYTES / 2
        );
        let wave = crate::voice::wav::encode_pcm16(24_000, &[301; 2400]);
        assert_eq!(pcm16(&wave).unwrap(), 301i16.to_le_bytes().repeat(1600));
        assert!(pcm16(&wave[..wave.len() - 1]).is_none());
    }
}
