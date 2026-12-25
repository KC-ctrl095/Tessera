//! Streamed speech: one sentence sent to the app in pieces while the voice
//! is still making it, so the first sound doesn't wait for the last word.
//!
//! The listener must never hear a gap inside a word. Three rules see to it:
//!
//! 1. A sentence starts only once the audio in hand lasts as long as the
//!    engine still needs for the rest ([`Start`]). On a fast computer that
//!    is a fraction of a second; on a slow or busy one the start moves back,
//!    up to the whole sentence, which is what older apps always got.
//! 2. Pieces are cut at the pauses between phrases where there are any
//!    ([`Cutter`]), and say so. An app that still runs dry (a stalled phone
//!    link) finishes the phrase it is in and waits there once, for the rest.
//! 3. A natural voice that fell behind the listener starts its next
//!    sentences with more in hand; one that falls behind again rests, and
//!    the standard voice speaks whole sentences meanwhile (`pocket.rs`).
//!
//! The voice never changes inside a reply for any of that, and silence is
//! bounded: a natural voice that is busy, still starting, or has gone quiet
//! loses the sentence to the standard voice after about the time that voice
//! needs for it ([`soon`]).
//!
//! Pieces go only to the connection that asked, through a small queue
//! ([`QUEUE`]), and from there through that connection's own queue, which
//! the server keeps as short for speech (`crates/server/src/voice.rs`): a
//! device that reads slowly holds the engine back instead of filling
//! memory, and one that takes nothing for [`STALL`], or reads slower than
//! the speech plays, loses the sentence; the voice doesn't rest for it.

use std::time::Duration;

use tokio::sync::mpsc;
use tokio::time::{Instant, timeout, timeout_at};

use super::{Failure, pocket};

/// How the samples of a piece are written: signed 16-bit, mono, little-endian.
pub const FORMAT: &str = "pcm16";
/// The longest piece: half a second.
pub const PIECE_MS: usize = 500;
/// Pieces that may wait for the device before the engine is held back.
pub const QUEUE: usize = 8;
/// A device that takes no piece for this long loses the reply (here, and
/// in the server's queue for that device).
pub const STALL: Duration = Duration::from_secs(10);

/// One piece of a streamed sentence.
#[derive(Debug, Clone, PartialEq)]
pub struct Piece {
    pub rate: u32,
    pub pcm: Vec<i16>,
    /// It ends in a pause between phrases: a clean place to wait.
    pub pause: bool,
}

impl Piece {
    /// The samples as the wire carries them: base64 of [`FORMAT`].
    pub fn base64(&self) -> String {
        use base64::Engine as _;
        let bytes: Vec<u8> = self.pcm.iter().flat_map(|s| s.to_le_bytes()).collect();
        base64::engine::general_purpose::STANDARD.encode(bytes)
    }
}

/// What a streamed sentence amounted to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Spoken {
    pub pieces: u32,
    pub ms: u64,
}

/// A sample quieter than this (about 1 % of full scale) is no speech.
const QUIET: u16 = 400;
/// This much quiet in a row is a pause between phrases. The closure of a
/// "t" or "k" inside a word is shorter (60 to 80 ms in the voices measured).
const PAUSE_MS: usize = 120;

/// Cuts samples into pieces: after [`PAUSE_MS`] of quiet (a pause), and at
/// [`PIECE_MS`] at the latest.
pub(super) struct Cutter {
    rate: u32,
    quiet: usize,
}

impl Cutter {
    pub fn new(rate: u32) -> Self {
        Self { rate, quiet: 0 }
    }

    /// The pieces of `samples`, all of them: nothing is kept back, so what
    /// the engine made is with the listener as soon as it may be.
    pub fn cut(&mut self, samples: &[i16]) -> Vec<Piece> {
        let pause = (self.rate as usize * PAUSE_MS / 1000).max(1);
        let longest = (self.rate as usize * PIECE_MS / 1000).max(1);
        let mut out = Vec::new();
        let mut from = 0;
        for (i, sample) in samples.iter().enumerate() {
            self.quiet = if sample.unsigned_abs() < QUIET {
                self.quiet + 1
            } else {
                0
            };
            // Once per quiet stretch, however long it lasts.
            let at_pause = self.quiet == pause;
            if at_pause || i + 1 - from == longest {
                out.push(Piece {
                    rate: self.rate,
                    pcm: samples[from..=i].to_vec(),
                    pause: at_pause,
                });
                from = i + 1;
            }
        }
        if from < samples.len() {
            out.push(Piece {
                rate: self.rate,
                pcm: samples[from..].to_vec(),
                pause: false,
            });
        }
        out
    }
}

/// The least audio in hand before a sentence starts: two of the voice's
/// 80 ms frames, so one late frame or network packet isn't heard.
pub(super) const START_MIN: f64 = 0.16;
/// The audio in hand must cover the time the engine still needs, and this
/// much more: a tenth, plus a tenth of a second.
const MARGIN: f64 = 0.10;
const SLACK: f64 = 0.10;

/// When a streamed sentence may start: once what is in hand plays at least
/// as long as the engine still needs for the rest. Whatever way the rest
/// then arrives (this engine hands over audio in growing lumps, the last
/// one up to half the sentence), playback can't catch up with it.
#[derive(Debug, Clone, Copy)]
pub(super) struct Start {
    began: Instant,
    /// Seconds to the first audio.
    lead: f64,
    /// Seconds of work per second of speech after that.
    steady: f64,
    /// The sentence's expected length in seconds.
    expect: f64,
}

impl Start {
    pub fn new(began: Instant, live: &Live, chars: usize) -> Self {
        Self {
            began,
            lead: live.lead,
            // More in hand after a sentence that fell behind.
            steady: live.steady * live.margin,
            expect: live.seconds(chars),
        }
    }

    /// The first audio arrived. Later than usual means the computer is
    /// busy right now, and the rest will be slower by as much.
    pub fn first(&mut self, now: Instant) {
        let took = now.saturating_duration_since(self.began).as_secs_f64();
        if self.lead > 0.0 && took > self.lead {
            self.steady *= (took / self.lead).min(8.0);
        }
        self.lead = took;
    }

    /// The moment `have` seconds in hand cover the rest of the work.
    pub fn ready_at(&self, have: f64) -> Instant {
        if have < START_MIN {
            return self.began + Duration::from_secs(3600);
        }
        // More in hand than the whole sentence was expected to be: the
        // guess was short. Expect another second.
        let expect = self.expect.max(have + 1.0);
        let end = self.lead + self.steady * expect;
        let at = end - (have - SLACK) / (1.0 + MARGIN);
        self.began + Duration::from_secs_f64(at.max(0.0))
    }
}

/// When [`Start`] lets a sentence begin whose audio arrives as `lumps`
/// (seconds after the request, seconds of speech in each), in seconds after
/// the request: what a listener of that sentence waits for its first sound.
pub(super) fn start_of(lumps: &[(f64, f64)], live: &Live, chars: usize) -> f64 {
    let began = Instant::now();
    let mut start = Start::new(began, live, chars);
    let mut have = 0.0;
    for (i, &(when, seconds)) in lumps.iter().enumerate() {
        if i == 0 {
            start.first(began + Duration::from_secs_f64(when.max(0.0)));
        }
        have += seconds;
        let ready = start
            .ready_at(have)
            .saturating_duration_since(began)
            .as_secs_f64()
            .max(when);
        // Let go by its timer before the next arrival, or with the last one.
        match lumps.get(i + 1) {
            Some(next) if ready >= next.0 => {}
            _ => return if i + 1 == lumps.len() { when } else { ready },
        }
    }
    0.0
}

/// The length of the speed check's sentence, in seconds of speech.
const CHECK_SECONDS: f64 = 4.2;
/// Speech per character of text, and the quiet around a sentence, before
/// this server has measured its own voice.
const PER_CHAR: f64 = 0.043;
const AROUND: f64 = 0.6;
/// A live reading older than this says nothing about now.
const FRESH: Duration = Duration::from_secs(600);

/// How fast the natural voice runs right now, from its latest replies.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct Live {
    pub lead: f64,
    pub steady: f64,
    per_char: f64,
    at: Option<std::time::Instant>,
    /// How much more work than measured a sentence's start allows for: 1
    /// normally, more after a sentence fell behind its listener, back
    /// towards 1 with every sentence that kept ahead.
    pub margin: f64,
}

/// What one sentence that fell behind adds to the margin, its most, and
/// the margin above which the voice counts as having fallen behind lately
/// (about ten sentences that kept ahead bring it back under).
const WIDER: f64 = 1.5;
const WIDEST: f64 = 3.0;
const CAUTIOUS: f64 = 1.2;

impl Live {
    /// From the speed check alone: `pace` is the whole time per second of
    /// speech on its four-second sentence, `first_ms` the time to the first
    /// audio.
    pub fn measured(pace: f64, first_ms: u64) -> Self {
        let lead = (first_ms as f64 / 1000.0).min(pace * CHECK_SECONDS / 2.0);
        Self {
            lead,
            steady: ((pace * CHECK_SECONDS - lead) / CHECK_SECONDS).max(0.02),
            per_char: PER_CHAR,
            at: None,
            margin: 1.0,
        }
    }

    /// A sentence fell behind its listener not long ago.
    pub fn cautious(&self) -> bool {
        self.margin > CAUTIOUS
    }

    /// The live reading while it is fresh, else the speed check's.
    pub fn or(self, measured: Live) -> Live {
        match self.at {
            Some(at) if at.elapsed() < FRESH => self,
            // What was learnt about falling behind outlives the reading:
            // the speed check's numbers are from an idle computer.
            _ => Live {
                per_char: self.per_char,
                margin: self.margin,
                ..measured
            },
        }
    }

    /// The same measure as the speed check: seconds of work per second of
    /// speech for a sentence of its length, the first audio included.
    pub fn pace(&self) -> f64 {
        (self.lead + self.steady * CHECK_SECONDS) / CHECK_SECONDS
    }

    pub fn seconds(&self, chars: usize) -> f64 {
        AROUND + self.per_char * chars as f64
    }

    /// Take in one finished reply. The latest counts as much as all before.
    pub fn saw(&mut self, seen: &Seen) {
        if seen.seconds <= 0.0 {
            return;
        }
        self.margin = if seen.behind {
            (self.margin * WIDER).min(WIDEST)
        } else {
            1.0 + (self.margin - 1.0) * 0.9
        };
        let steady = ((seen.spent - seen.first).max(0.0) / seen.seconds).max(0.02);
        let fresh = self.at.is_some_and(|at| at.elapsed() < FRESH);
        let mix = |old: f64, new: f64| if fresh { (old + new) / 2.0 } else { new };
        self.lead = mix(self.lead, seen.first);
        self.steady = mix(self.steady, steady);
        if seen.chars >= 20 && seen.seconds > AROUND {
            let per_char = (seen.seconds - AROUND) / seen.chars as f64;
            self.per_char = (self.per_char + per_char.clamp(0.02, 0.12)) / 2.0;
        }
        self.at = Some(std::time::Instant::now());
    }
}

impl Default for Live {
    fn default() -> Self {
        Self {
            lead: 0.0,
            steady: 0.0,
            per_char: PER_CHAR,
            at: None,
            margin: 1.0,
        }
    }
}

/// How long the standard voice needs for a sentence of `chars` characters,
/// about: the longest a natural voice may keep its listener waiting for a
/// worker that is starting, or for its first sound.
pub(super) fn soon(live: &Live, chars: usize) -> Duration {
    Duration::from_secs_f64(1.0 + pocket::WHOLE_PACE * live.seconds(chars))
}

/// The longest quiet between two arrivals of a sentence expected to last
/// `expect` seconds: the engine hands over up to half a sentence at once.
fn quiet(expect: f64) -> Duration {
    Duration::from_secs_f64(2.0 + 0.5 * expect)
}

/// What one streamed reply of the natural voice measured.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(super) struct Seen {
    pub chars: usize,
    /// Seconds of speech made.
    pub seconds: f64,
    /// Seconds until the first audio, and until the last.
    pub first: f64,
    pub spent: f64,
    /// The listener ran out of audio before more arrived (had they started
    /// when the sentence was sent on, or when the audio before it ended).
    pub behind: bool,
    /// When the sentence could begin to play at the earliest.
    pub from: Instant,
}

/// Audio shorter than this waits for more before it is sent (40 ms), so
/// an engine that hands over a few samples at a time can't flood a device
/// with pieces: at most 25 a second of speech, plus one per pause.
const LEAST_MS: usize = 40;

/// Where the pieces of one reply go: the connection that asked for it.
pub(super) struct Out<'a> {
    tx: &'a mpsc::Sender<Piece>,
    cutter: Option<Cutter>,
    small: Vec<i16>,
    pieces: u32,
    seconds: f64,
    /// Time spent waiting for the device to take pieces.
    waited: Duration,
    /// The device didn't take a piece in time, or went away.
    pub stalled: bool,
}

impl<'a> Out<'a> {
    pub fn new(tx: &'a mpsc::Sender<Piece>) -> Self {
        Self {
            tx,
            cutter: None,
            small: Vec::new(),
            pieces: 0,
            seconds: 0.0,
            waited: Duration::ZERO,
            stalled: false,
        }
    }

    /// The listener has (or will have) heard some of it.
    pub fn sent(&self) -> bool {
        self.pieces > 0
    }

    pub fn seconds(&self) -> f64 {
        self.seconds
    }

    /// Time spent waiting for the device to take pieces.
    pub fn waited(&self) -> Duration {
        self.waited
    }

    pub fn spoken(&self) -> Spoken {
        Spoken {
            pieces: self.pieces,
            ms: (self.seconds * 1000.0).round() as u64,
        }
    }

    /// Cut `samples` into pieces and hand them over, waiting while the
    /// device's queue is full: that holds the engine back too. `last`: the
    /// sentence ends here, nothing is kept for a next call.
    ///
    /// The waiting is the device's: once it adds up to more than [`STALL`]
    /// plus the audio sent so far (a listener at real time never gets
    /// there), the device has stopped taking the speech, however it
    /// spaces its reads. The voice's worker is then free again after
    /// about real time, and nothing is held against the voice.
    pub async fn send(&mut self, rate: u32, samples: &[i16], last: bool) -> Result<(), Failure> {
        if self.cutter.as_ref().is_none_or(|c| c.rate != rate) {
            self.cutter = Some(Cutter::new(rate));
        }
        self.small.extend_from_slice(samples);
        if self.small.is_empty() || (!last && self.small.len() < rate as usize * LEAST_MS / 1000) {
            return Ok(());
        }
        let samples = std::mem::take(&mut self.small);
        let pieces = self.cutter.as_mut().expect("set above").cut(&samples);
        for piece in pieces {
            let seconds = piece.pcm.len() as f64 / rate.max(1) as f64;
            let asked = Instant::now();
            let allowed =
                (STALL + Duration::from_secs_f64(self.seconds)).saturating_sub(self.waited);
            let taken = timeout(allowed, self.tx.send(piece)).await;
            self.waited += asked.elapsed();
            if !matches!(taken, Ok(Ok(()))) {
                self.stalled = true;
                return Err(Failure::Failed(
                    "This device stopped taking the speech.".into(),
                ));
            }
            self.pieces += 1;
            self.seconds += seconds;
        }
        Ok(())
    }
}

/// The listener may be this far past the audio sent before it counts as
/// having run out (a timer's and a packet's worth).
const GRACE: f64 = 0.05;

/// One sentence from the natural voice's worker, held until [`Start`]
/// allows it, then sent on as it arrives. `playing`: until when the
/// listener is busy with the sentences before this one.
///
/// A worker that hasn't made a sound by the time the standard voice would
/// have the whole sentence ([`soon`]), or goes quiet half way, has failed:
/// the listener must not sit in silence for the sentence's whole limit.
pub(super) async fn natural(
    worker: &mut pocket::Worker,
    text: &str,
    live: &Live,
    playing: Option<Instant>,
    out: &mut Out<'_>,
) -> Result<Seen, Failure> {
    let began = Instant::now();
    let chars = text.chars().count();
    let mut start = Start::new(began, live, chars);
    let expect = live.seconds(chars);
    let first_by = began + soon(live, chars);
    let silent = || Failure::Failed("The natural voice went quiet.".into());
    let mut reply = timeout_at(first_by, worker.open(text))
        .await
        .map_err(|_| silent())??;
    let rate = pocket::Reply::RATE;
    let mut held: Vec<i16> = Vec::new();
    let mut first = None;
    let mut made = 0usize;
    // When the sentence went on to the listener (when it could begin to
    // play), and the waiting on the device up to then.
    let mut released: Option<(Instant, Duration)> = None;
    let mut behind = false;
    loop {
        // The first sound in time, then never quiet for long.
        let by = match first {
            None => first_by,
            Some(_) => Instant::now() + quiet(expect.max(made as f64 / rate as f64)),
        };
        let next = match released {
            Some(_) => timeout_at(by, reply.next()).await.map_err(|_| silent())??,
            None => {
                let have = held.len() as f64 / rate as f64;
                let ready = start.ready_at(have);
                match timeout_at(ready.min(by), reply.next()).await {
                    Ok(next) => next?,
                    Err(_) if ready > by => return Err(silent()),
                    // What is in hand now covers the rest.
                    Err(_) => {
                        // A sentence asked for ahead of time starts to play
                        // when the one before it ends.
                        let now = Instant::now();
                        let from = playing.map_or(now, |until| until.max(now));
                        released = Some((from, out.waited));
                        out.send(rate, &std::mem::take(&mut held), false).await?;
                        continue;
                    }
                }
            }
        };
        let Some(samples) = next else { break };
        if first.is_none() {
            first = Some(began.elapsed().as_secs_f64());
            start.first(Instant::now());
        }
        made += samples.len();
        match released {
            None => held.extend_from_slice(&samples),
            Some((from, waited)) => {
                // Time the device kept the engine waiting isn't the engine's.
                let playing = Instant::now()
                    .saturating_duration_since(from)
                    .saturating_sub(out.waited.saturating_sub(waited));
                if playing.as_secs_f64() > out.seconds() + GRACE {
                    behind = true;
                }
                out.send(rate, &samples, false).await?;
            }
        }
    }
    let spent = began.elapsed().saturating_sub(out.waited).as_secs_f64();
    // Never ahead enough to start early: the whole sentence at once.
    let from = match released {
        Some((from, _)) => from,
        None => {
            let now = Instant::now();
            playing.map_or(now, |until| until.max(now))
        }
    };
    out.send(rate, &held, true).await?;
    worker.touch();
    Ok(Seen {
        chars,
        seconds: out.seconds(),
        first: first.unwrap_or(spent),
        spent,
        behind,
        from,
    })
}

impl super::Voice {
    /// Speak `text` into `tx` piece by piece. The natural voice streams
    /// where its speed check allows it; Piper can't stream inside a
    /// sentence, so its whole sentence goes out at once, in pieces too.
    pub(crate) async fn speak_streamed(
        &self,
        text: &str,
        voice_id: &str,
        generation: u64,
        listener: &pocket::Listener,
        tx: &mpsc::Sender<Piece>,
    ) -> Result<Spoken, Failure> {
        let mut out = Out::new(tx);
        let mut standard = voice_id;
        if pocket::voice(voice_id).is_some() {
            if let Some((spec, fit)) = self.pocket_turn(voice_id, false, listener) {
                let line = pocket::one_line(text);
                if line.is_empty() {
                    return Err(Failure::Bad("nothing to say".into()));
                }
                let limit = Duration::from_secs((20 + line.len() as u64 / 8).min(300));
                let scratch = self.dir.join("tmp");
                let spoken = if self.pocket.too_long(&fit, &line) {
                    // More than one reply of the natural voice may hold.
                    Err(Failure::Bad(
                        "That sentence is too long for the natural voice.".into(),
                    ))
                } else {
                    self.pocket
                        .stream(&scratch, &spec, &fit, &line, limit, listener, &mut out)
                        .await
                };
                match spoken {
                    Ok(()) => return Ok(out.spoken()),
                    // The device's doing, not the voice's.
                    Err(e) if out.stalled => return Err(e),
                    Err(e) => {
                        // The standard voice has the sentence, and the rest
                        // of this reply with it: one change of voice at
                        // most, and only when the natural one can't go on.
                        self.pocket.gave_up(listener, &e);
                        // The listener has its start already: the app asks
                        // for the sentence again, and Piper speaks it whole.
                        if out.sent() {
                            return Err(e);
                        }
                    }
                }
            }
            standard = pocket::fallback();
            out.small.clear();
        }
        let wav = self.speak_piper(text, standard, generation, false).await?;
        let (info, pcm) = super::wav::pcm16(&wav)
            .filter(|(info, _)| info.channels == 1)
            .ok_or_else(|| {
                Failure::Failed("The server's voice made audio Tessera can't stream.".into())
            })?;
        let samples: Vec<i16> = pcm
            .as_chunks::<2>()
            .0
            .iter()
            .map(|b| i16::from_le_bytes(*b))
            .collect();
        out.send(info.rate, &samples, true).await?;
        Ok(out.spoken())
    }
}

#[cfg(test)]
#[path = "stream_tests.rs"]
mod tests;
