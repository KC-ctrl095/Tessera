//! Streamed speech: where pieces are cut, when a sentence may start, and
//! what a device that stops reading does to it.
use super::*;

fn tone(ms: usize) -> Vec<i16> {
    (0..24 * ms)
        .map(|i| if i % 2 == 0 { 6_000 } else { -6_000 })
        .collect()
}

fn hush(ms: usize) -> Vec<i16> {
    vec![12; 24 * ms]
}

#[test]
fn pieces_are_cut_at_pauses_and_never_longer_than_half_a_second() {
    let mut cutter = Cutter::new(24_000);
    // 1.3 s of speech, a 300 ms pause, 0.2 s of speech.
    let mut said = tone(1_300);
    said.extend(hush(300));
    said.extend(tone(200));
    let pieces = cutter.cut(&said);
    let lengths: Vec<usize> = pieces.iter().map(|p| p.pcm.len() / 24).collect();
    // Two full pieces, the rest of the phrase with 120 ms of its pause, then
    // what follows.
    assert_eq!(lengths, [500, 500, 420, 380]);
    assert_eq!(
        pieces.iter().map(|p| p.pause).collect::<Vec<_>>(),
        [false, false, true, false]
    );
    // Nothing is lost or reordered.
    let joined: Vec<i16> = pieces.iter().flat_map(|p| p.pcm.clone()).collect();
    assert_eq!(joined, said);
    assert!(pieces.iter().all(|p| p.rate == 24_000));
}

#[test]
fn a_short_closure_inside_a_word_is_no_pause_and_a_pause_may_span_two_arrivals() {
    let mut cutter = Cutter::new(24_000);
    // 80 ms of quiet: the closure of a "t".
    let mut word = tone(100);
    word.extend(hush(80));
    word.extend(tone(100));
    assert!(cutter.cut(&word).iter().all(|p| !p.pause));
    // 70 ms of quiet at the end of one arrival, 70 ms at the start of the next.
    let mut first = tone(100);
    first.extend(hush(70));
    assert!(cutter.cut(&first).iter().all(|p| !p.pause));
    let mut second = hush(70);
    second.extend(tone(100));
    let pieces = cutter.cut(&second);
    assert_eq!(pieces[0].pcm.len(), 24 * 50);
    assert!(pieces[0].pause && !pieces[1].pause);
    // One mark per pause, however long it lasts.
    let pieces = cutter.cut(&hush(900));
    assert_eq!(pieces.iter().filter(|p| p.pause).count(), 1);
}

/// The audio this server's natural voice handed over, as measured: the
/// seconds after the request and the seconds of speech in each lump.
const IDLE_SHORT: &[(f64, f64)] = &[(0.32, 0.08), (0.66, 0.32), (1.08, 1.08)];
const BUSY_MEDIUM: &[(f64, f64)] = &[(0.42, 0.08), (0.96, 0.32), (2.37, 1.04), (3.46, 2.76)];
const BUSY_LONG: &[(f64, f64)] = &[
    (0.50, 0.08),
    (0.71, 0.16),
    (1.17, 0.32),
    (1.80, 0.80),
    (3.41, 0.96),
    (5.20, 3.16),
];

/// Play `lumps` through the start rule: when the sentence starts, and the
/// longest time the listener would be left without audio after that.
fn play(lumps: &[(f64, f64)], live: &Live, chars: usize) -> (f64, f64) {
    let released = start_of(lumps, live, chars);
    let mut gap: f64 = 0.0;
    let mut before = 0.0;
    for &(when, seconds) in lumps {
        if when > released {
            gap = gap.max(when - (released + before));
        }
        before += seconds;
    }
    (released, gap)
}

#[test]
fn a_sentence_starts_before_its_end_and_the_listener_never_runs_out() {
    // A small server when idle: 0.70 s of work per second of speech, the first
    // audio after 0.42 s.
    let idle = Live::measured(0.70, 420);
    let (start, gap) = play(IDLE_SHORT, &idle, 20);
    assert!(
        start < 1.08,
        "a short sentence starts before its end: {start}"
    );
    assert!(gap <= 0.0, "{gap}");

    // The same server while something else runs: each lump later than the
    // audio before it lasts. Starting at the first sound would leave the
    // listener without audio for more than a second, twice.
    for (lumps, chars) in [(BUSY_MEDIUM, 78), (BUSY_LONG, 114)] {
        let whole = lumps.last().unwrap().0;
        let naive = {
            let mut before = 0.0;
            let mut worst: f64 = 0.0;
            for &(when, seconds) in lumps {
                worst = worst.max(when - (lumps[0].0 + before));
                before += seconds;
            }
            worst
        };
        assert!(naive > 1.0, "{naive}");
        let (start, gap) = play(lumps, &idle, chars);
        assert!(gap <= 0.0, "the listener ran out for {gap} s");
        assert!(start <= whole);
    }
}

/// The same server with nothing else running, three sentences: the lumps
/// differ from run to run.
const IDLE_FINE: &[(f64, f64)] = &[
    (0.49, 0.08),
    (0.55, 0.08),
    (0.63, 0.08),
    (0.71, 0.08),
    (0.78, 0.08),
    (0.86, 0.08),
    (0.92, 0.08),
    (1.13, 0.16),
    (1.44, 0.48),
    (1.83, 0.56),
    (2.61, 1.04),
    (3.50, 2.16),
    (3.62, 0.52),
];
const IDLE_COARSE: &[(f64, f64)] = &[(0.47, 0.08), (0.95, 0.48), (2.39, 1.52), (3.89, 3.24)];
const IDLE_CHECK: &[(f64, f64)] = &[
    (0.36, 0.08),
    (0.55, 0.16),
    (1.18, 0.56),
    (2.39, 1.44),
    (2.97, 1.80),
];

#[test]
fn the_wait_for_a_streamed_start_is_measured_and_never_leaves_the_listener_short() {
    let mut waits = Vec::new();
    for (lumps, chars) in [(IDLE_FINE, 114), (IDLE_COARSE, 114), (IDLE_CHECK, 78)] {
        let seconds: f64 = lumps.iter().map(|l| l.1).sum();
        let whole = lumps.last().unwrap().0;
        let first_ms = (lumps[0].0 * 1000.0) as u64;
        let live = Live::measured(whole / seconds, first_ms);
        let (start, gap) = play(lumps, &live, chars);
        assert!(gap <= 0.0, "the listener ran out for {gap} s");
        assert!(start < whole, "{start} of {whole}");
        waits.push(start / seconds);
    }
    // Seconds of waiting per second of speech. The same computer, the same
    // voice: 0.36, 0.45 and 0.57. Piper has a sentence whole after 0.40 there,
    // which is why the speed check takes the slower of two runs.
    assert!((waits[0] - 0.36).abs() < 0.02, "{waits:?}");
    assert!((waits[1] - 0.45).abs() < 0.02, "{waits:?}");
    assert!((waits[2] - 0.57).abs() < 0.02, "{waits:?}");
    // A fast computer hands over every 80 ms frame as it is made, ten times
    // faster than it plays: the sentence starts within a quarter second.
    let fast: Vec<(f64, f64)> = (0..60).map(|i| (0.05 + 0.008 * i as f64, 0.08)).collect();
    let (start, gap) = play(&fast, &Live::measured(0.11, 50), 100);
    assert!(start < 0.25 && gap <= 0.0, "{start} {gap}");
}

#[test]
fn a_fast_computer_starts_at_once_and_a_slow_moment_moves_the_start_back() {
    let began = Instant::now();
    let secs = |at: Instant| at.saturating_duration_since(began).as_secs_f64();
    // A fast PC: 0.10 s of work per second of speech.
    let mut fast = Start::new(began, &Live::measured(0.10, 60), 110);
    fast.first(began + Duration::from_millis(60));
    // Less than two frames in hand: never.
    assert!(secs(fast.ready_at(0.08)) > 1_000.0);
    assert!(
        secs(fast.ready_at(0.6)) < 0.2,
        "{}",
        secs(fast.ready_at(0.6))
    );

    // The same sentence on the slow server: more in hand, later.
    let mut slow = Start::new(began, &Live::measured(0.70, 420), 110);
    slow.first(began + Duration::from_millis(420));
    let usual = secs(slow.ready_at(1.0));
    assert!(usual > 1.5, "{usual}");
    // Its first audio three times later than usual: the rest is expected
    // to be as slow, so the same audio in hand is not enough for longer.
    let mut busy = Start::new(began, &Live::measured(0.70, 420), 110);
    busy.first(began + Duration::from_millis(1_260));
    assert!(secs(busy.ready_at(1.0)) > usual + 3.0);
}

#[test]
fn the_live_speed_follows_the_latest_replies_and_reads_like_the_speed_check() {
    let measured = Live::measured(0.70, 420);
    assert!((measured.pace() - 0.70).abs() < 0.01, "{}", measured.pace());
    let mut live = Live::default().or(measured);
    assert_eq!(live.lead, measured.lead);
    // A short reply at the usual speed doesn't read as slow, though most of
    // its time is the wait for the first audio.
    live.saw(&Seen {
        chars: 20,
        seconds: 1.48,
        first: 0.32,
        spent: 1.08,
        behind: false,
        from: Instant::now(),
    });
    assert!(live.pace() < 0.75, "{}", live.pace());
    // A busy moment does.
    live.saw(&Seen {
        chars: 114,
        seconds: 5.48,
        first: 0.50,
        spent: 6.6,
        behind: false,
        from: Instant::now(),
    });
    assert!(live.pace() > 0.75, "{}", live.pace());
    // It learns how long this voice takes per character.
    assert!(live.seconds(114) > 4.5 && live.seconds(114) < 6.5);
}

#[tokio::test(start_paused = true)]
async fn a_device_that_stops_reading_holds_the_voice_then_loses_the_reply() {
    let (tx, mut rx) = mpsc::channel(QUEUE);
    let mut out = Out::new(&tx);
    // Sixteen seconds of speech at once: the queue takes eight pieces and
    // the rest waits. Nothing is read: after ten seconds the reply is lost.
    let failed = out.send(24_000, &tone(16_000), true).await.unwrap_err();
    assert!(failed.to_string().contains("stopped taking"), "{failed}");
    assert!(out.stalled && out.sent());
    assert_eq!(rx.len(), QUEUE);
    assert_eq!(out.spoken().pieces as usize, QUEUE);
    // What did go out is in order, and no piece is over the bound.
    while let Ok(piece) = rx.try_recv() {
        assert_eq!(piece.pcm.len(), 12_000);
    }
}

/// A device that takes a piece only every nine seconds (a link slower than
/// the audio) never lets one piece wait ten seconds. It still loses the
/// sentence soon, as its own doing: its waiting passed the stall time plus
/// the audio it was sent. A listener at real time is never cut off.
#[tokio::test(start_paused = true)]
async fn a_device_slower_than_the_audio_loses_the_reply_soon() {
    let reader = |every: Duration| {
        let (tx, mut rx) = mpsc::channel::<Piece>(QUEUE);
        let task = tokio::spawn(async move {
            loop {
                tokio::time::sleep(every).await;
                if rx.recv().await.is_none() {
                    return;
                }
            }
        });
        (tx, task)
    };
    let (tx, task) = reader(Duration::from_secs(9));
    let mut out = Out::new(&tx);
    let began = Instant::now();
    let failed = out.send(24_000, &tone(60_000), true).await.unwrap_err();
    assert!(failed.to_string().contains("stopped taking"), "{failed}");
    assert!(out.stalled);
    let took = began.elapsed();
    assert!(
        took < Duration::from_secs(30),
        "held the voice for {took:?}"
    );
    task.abort();
    // Real time: half a second of audio taken every half second.
    let (tx, task) = reader(Duration::from_millis(500));
    let mut out = Out::new(&tx);
    out.send(24_000, &tone(60_000), true).await.unwrap();
    assert!(!out.stalled);
    task.abort();
}

#[tokio::test]
async fn tiny_arrivals_are_gathered_so_an_engine_cannot_flood_a_device() {
    let (tx, mut rx) = mpsc::channel(64);
    let mut out = Out::new(&tx);
    // 100 arrivals of 4 ms each.
    for _ in 0..100 {
        out.send(24_000, &tone(4), false).await.unwrap();
    }
    out.send(24_000, &[], true).await.unwrap();
    let mut pieces = Vec::new();
    while let Ok(piece) = rx.try_recv() {
        pieces.push(piece.pcm.len());
    }
    assert_eq!(pieces.iter().sum::<usize>(), 24 * 400);
    assert_eq!(pieces.len(), 10, "{pieces:?}");
    assert_eq!(
        out.spoken(),
        Spoken {
            pieces: 10,
            ms: 400
        }
    );
}

/// A sentence that ran longer than its text suggested was let go too early
/// once. The next ones start with more in hand; the margin comes back as
/// sentences keep ahead, and it outlives a stale reading.
#[test]
fn a_sentence_that_fell_behind_makes_the_next_ones_start_later() {
    let measured = Live::measured(0.50, 300);
    let seen = |behind| Seen {
        chars: 40,
        seconds: 2.4,
        first: 0.3,
        spent: 1.2,
        behind,
        from: Instant::now(),
    };
    let mut live = Live::default().or(measured);
    assert!(!live.cautious());
    let began = Instant::now();
    let usual = Start::new(began, &live, 60).ready_at(1.0);
    live.saw(&seen(true));
    assert!(live.cautious());
    // The same speed, but more of the sentence in hand before it starts.
    let careful = Start::new(began, &live, 60).ready_at(1.0);
    assert!(careful > usual, "{:?} {:?}", careful - began, usual - began);
    assert!(
        live.pace() < 0.75,
        "being behind once is not being slow: {}",
        live.pace()
    );
    // Stale readings fall back to the speed check's, not the lesson.
    assert!(live.or(measured).cautious());
    for _ in 0..12 {
        live.saw(&seen(false));
    }
    assert!(!live.cautious());
    // Never past three times the measured work.
    for _ in 0..10 {
        live.saw(&seen(true));
    }
    assert!(live.margin <= 3.0);
}

#[test]
fn the_wait_for_a_busy_or_quiet_voice_is_about_what_piper_needs() {
    let live = Live::measured(0.50, 300);
    // A short sentence: a second and a half; a long one: a few seconds.
    let short = soon(&live, 20).as_secs_f64();
    let long = soon(&live, 200).as_secs_f64();
    assert!((1.2..2.0).contains(&short), "{short}");
    assert!((3.0..6.0).contains(&long), "{long}");
}
