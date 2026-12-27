//! Pocket TTS: choice rules, pins, and the worker protocol with a stand-in
//! program (the real one is measured by the server's `voice_latency.rs`).
use super::*;
use crate::voice::Voice;

#[test]
fn every_pin_is_a_full_sha256_from_the_projects_own_hosts() {
    let mut all: Vec<Download> = vec![MODEL, TOKENIZER];
    all.extend(VOICES.iter().map(|v| v.file));
    for os in ["linux", "windows", "macos"] {
        for arch in ["x86_64", "aarch64"] {
            for level in [Level::V3, Level::V2, Level::Older] {
                all.extend(program_for(os, arch, level).map(|p| p.archive));
            }
        }
    }
    // Linux x86_64, Linux arm64 (any level) and Windows x86_64.
    assert_eq!(all.len(), 2 + VOICES.len() + 1 + 3 + 1);
    for d in all {
        assert!(
            d.url
                .starts_with("https://github.com/kyutai-labs/pocket-tts/releases/download/v4.0.1/")
                || d.url.starts_with(
                    "https://huggingface.co/kyutai/pocket-tts-without-voice-cloning/resolve/a7056f505a4a8ca72d8b5fb1440071d6f1a35739/languages/english/"
                ),
            "{}",
            d.url
        );
        assert_eq!(d.sha256.len(), 64, "{}", d.url);
        assert!(
            d.sha256
                .bytes()
                .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
        );
        assert!(d.size > 1_000, "{}", d.url);
    }
}

#[test]
fn the_build_follows_the_processor_and_never_guesses() {
    let x86 = program_for("linux", "x86_64", Level::V3).unwrap();
    assert!(x86.archive.url.ends_with("x86_64-unknown-linux-gnu.tar.gz"));
    // No release carries the SSE4.2 build yet: those computers keep Piper.
    assert!(program_for("linux", "x86_64", Level::V2).is_none());
    assert!(program_for("linux", "x86_64", Level::Older).is_none());
    assert!(program_for("linux", "aarch64", Level::V3).is_some());
    let win = program_for("windows", "x86_64", Level::V3).unwrap();
    assert_eq!(win.bin, "pocket-tts.exe");
    assert!(program_for("windows", "x86_64", Level::V2).is_none());
    assert!(program_for("windows", "aarch64", Level::V3).is_none());
    // No guarantee there that a resident worker stops with Tessera.
    assert!(program_for("macos", "aarch64", Level::V3).is_none());
    #[cfg(target_arch = "x86_64")]
    if !std::is_x86_feature_detected!("avx2") {
        assert_ne!(level(), Level::V3);
    }
}

#[test]
fn english_by_language_gets_the_natural_voice_and_choices_are_kept() {
    assert_eq!(wanted("", "", true), DEFAULT_VOICE);
    assert_eq!(wanted("", "en-GB", true), DEFAULT_VOICE);
    assert_eq!(wanted("", "EN_us", true), DEFAULT_VOICE);
    assert_eq!(wanted("", "nl", true), "nl_NL-mls-medium");
    assert_eq!(wanted("", "de-AT", true), "de_DE-thorsten-medium");
    // A Piper voice the user picked stays Piper.
    assert_eq!(wanted("en_US-joe-medium", "en", true), "en_US-joe-medium");
    assert_eq!(wanted("en_GB-alba-medium", "", true), "en_GB-alba-medium");
    assert_eq!(wanted("pocket-marius", "en", true), "pocket-marius");
    // No build here: by language stays Piper, as before.
    assert_eq!(wanted("", "en", false), "en_US-joe-medium");
    assert_eq!(wanted("../voices", "en", true), DEFAULT_VOICE);
    assert_eq!(fallback(), "en_US-joe-medium");
}

#[test]
fn a_natural_voice_always_brings_its_stand_in() {
    let names: Vec<String> = parts(DEFAULT_VOICE)
        .iter()
        .map(|p| match p {
            Part::File(name, _) => name.clone(),
            Part::Program(p) => p.dir.into(),
        })
        .collect();
    assert!(names.contains(&"voices/en_US-joe-medium.onnx".to_string()));
    assert!(names.contains(&"voices/en_US-joe-medium.onnx.json".to_string()));
    if program().is_some() {
        assert!(names.contains(&"pocket/model.safetensors".to_string()));
        assert!(names.contains(&"pocket/voices/alba.safetensors".to_string()));
    }
    assert!(parts("en_US-joe-medium").is_empty());
}

#[test]
fn the_natural_voice_speaks_only_when_built_installed_and_fast_enough() {
    assert_eq!(standby(false, true, Some(true), false), Standby::NoBuild);
    assert_eq!(standby(true, false, Some(true), false), Standby::NotReady);
    assert_eq!(standby(true, true, None, false), Standby::NotReady);
    assert_eq!(standby(true, true, Some(false), false), Standby::TooSlow);
    assert_eq!(standby(true, true, Some(true), true), Standby::Resting);
    assert_eq!(standby(true, true, Some(true), false), Standby::Speaks);
    assert!(Standby::TooSlow.note().unwrap().contains("too slow"));
    assert!(Standby::NotReady.note().is_none());
}

#[test]
fn threads_leave_room_for_the_server() {
    assert_eq!(threads_for(1), 1);
    assert_eq!(threads_for(2), 1);
    assert_eq!(threads_for(4), 2);
    assert_eq!(threads_for(10), 8);
    assert_eq!(threads_for(64), 8);
}

#[test]
fn only_voices_anyone_may_use_and_no_cloning_weights() {
    assert!(voice(DEFAULT_VOICE).is_some());
    for v in VOICES {
        assert!(!["cosette", "jean"].contains(&v.name), "{}", v.name);
        assert_eq!(v.id, format!("pocket-{}", v.name));
    }
    let cfg = config(
        Path::new("/data/voice/pocket/model.safetensors"),
        Path::new("/t\"k.json"),
    );
    assert!(cfg.starts_with("weights_path: \"/data/voice/pocket/model.safetensors\"\n"));
    assert!(cfg.contains("tokenizer_path: \"/t\\\"k.json\"\n"));
    assert!(!cfg.contains("hf://") && !cfg.contains("voice_cloning"));
}

#[test]
fn the_start_line_is_the_only_thing_read_from_the_program() {
    let port = |s: &str| start_line_port(s.as_bytes());
    assert_eq!(
        port("INFO: Server running on http://127.0.0.1:4321 (Press CTRL+C to quit)\n"),
        Some(4321)
    );
    assert_eq!(
        port("INFO: Server running on http://127.0.0.1:4321"),
        Some(4321)
    );
    assert_eq!(port("INFO: Server running on http://0.0.0.0:4321"), None);
    assert_eq!(
        port("WARNING: Server running on http://127.0.0.1:4321"),
        None
    );
    assert_eq!(port("INFO: Server running on http://127.0.0.1:0"), None);
    assert_eq!(port("INFO: Server running on http://127.0.0.1:43x1"), None);
    assert_eq!(port("INFO: Server running on http://127.0.0.1:99999"), None);
    let mut header = b"RIFF\0\0\0\0WAVEfmt ".to_vec();
    header.extend(16u32.to_le_bytes());
    header.extend([1, 0, 1, 0]);
    header.extend(24_000u32.to_le_bytes());
    header.extend(48_000u32.to_le_bytes());
    header.extend([2, 0, 16, 0]);
    header.extend(b"data\0\0\0\0");
    assert!(plain_header(&header));
    header[24..28].copy_from_slice(&22_050u32.to_le_bytes());
    assert!(!plain_header(&header));
}

#[test]
fn a_slow_verdict_is_checked_again_and_a_new_program_needs_a_new_check() {
    let dir = tempfile::tempdir().unwrap();
    let p = program_for("linux", "x86_64", Level::V3).unwrap();
    let f = |pace, start, age: u64| Fitness {
        start,
        program: p.archive.sha256.into(),
        threads: threads(),
        pace,
        first_ms: 400,
        at: now() - age,
        piper: None,
        broken: false,
    };
    save_fitness(dir.path(), &f(0.6, Some(0.3), 400 * 86_400)).unwrap();
    assert!(fitness(dir.path(), &p).unwrap().able());
    save_fitness(dir.path(), &f(0.9, Some(0.5), 3_600)).unwrap();
    assert!(!fitness(dir.path(), &p).unwrap().able());
    save_fitness(dir.path(), &f(0.9, Some(0.5), 2 * 86_400)).unwrap();
    assert!(fitness(dir.path(), &p).is_none());
    let other = program_for("linux", "aarch64", Level::V3).unwrap();
    save_fitness(dir.path(), &f(0.6, Some(0.3), 0)).unwrap();
    assert!(fitness(dir.path(), &other).is_none());
    // A verdict from before the start was measured can't say whether the
    // voice starts in time: it is no verdict, and the voice is measured again.
    save_fitness(dir.path(), &f(0.6, None, 60)).unwrap();
    assert!(fitness(dir.path(), &p).is_none());
    // A check that failed stands for a day.
    save_fitness(dir.path(), &f(99.0, None, 3_600)).unwrap();
    assert!(!fitness(dir.path(), &p).unwrap().able());
    save_fitness(dir.path(), &f(99.0, None, 2 * 86_400)).unwrap();
    assert!(fitness(dir.path(), &p).is_none());
    // A program this processor can't run stays that way: never again.
    let broken = Fitness {
        broken: true,
        ..f(99.0, None, 400 * 86_400)
    };
    save_fitness(dir.path(), &broken).unwrap();
    assert!(!fitness(dir.path(), &p).unwrap().able());
    // Old verdict files read as before.
    let saved: Fitness =
        serde_json::from_str(r#"{"program":"p","threads":8,"pace":0.5,"first_ms":300,"at":1}"#)
            .unwrap();
    assert_eq!(
        (saved.start, saved.piper, saved.broken),
        (None, None, false)
    );
}

#[test]
fn small_computers_are_not_offered_the_natural_voice() {
    let gb = |n: u64| Some(n * 1024 * 1024);
    assert!(roomy(4, gb(4)));
    assert!(roomy(16, None));
    // A board sold as 3 GB reports a little less.
    assert!(roomy(4, Some(3 * 1024 * 1024 - 200 * 1024)));
    assert!(!roomy(4, gb(2)));
    assert!(!roomy(4, gb(1)));
    assert!(!roomy(2, gb(8)));
}

#[test]
fn the_reapers_look_at_a_worker() {
    let s = Duration::from_secs;
    assert_eq!(fate(s(5), 10.0, 3.0, true), Fate::Keep);
    assert_eq!(fate(IDLE, 10.0, 0.0, true), Fate::Stop);
    assert_eq!(fate(s(1), 10.0, 0.0, false), Fate::Stop);
    // It worked for someone else: twenty seconds after Tessera's last
    // request it has no reason to use the processor.
    assert_eq!(fate(s(25), 300.0, 40.0, true), Fate::Foreign);
    // Right after one of Tessera's own sentences it may still be busy.
    assert_eq!(fate(s(12), 300.0, 40.0, true), Fate::Keep);
    assert_eq!(fate(s(25), 300.0, 1.0, true), Fate::Keep);
    // Much of its processor time used: a fresh one, between replies only.
    assert_eq!(fate(s(25), CPU_RECYCLE + 1.0, 0.0, true), Fate::Renew);
    assert_eq!(fate(s(5), CPU_RECYCLE + 1.0, 0.0, true), Fate::Keep);
    assert!(CPU_RECYCLE < CPU_LIFE.as_secs_f64() / 2.0);
    // This process's own processor time reads as a number.
    #[cfg(target_os = "linux")]
    assert!(process::cpu_seconds(std::process::id()).is_some_and(|used| used >= 0.0));
}

/// What counts as someone else's use of the worker lies between two looks
/// taken while Tessera asked it nothing: a long sentence of Tessera's own
/// (the reaper skips its looks while a reply holds the worker) is never
/// counted, however much processor time it took.
#[test]
fn only_time_between_two_idle_looks_counts_as_someone_elses() {
    let t = std::time::Instant::now();
    let s = Duration::from_secs;
    // Looked at t (30 s used), then Tessera spoke a long sentence until
    // t+25, then the next look at t+30 finds 60 s used: Tessera's own.
    assert_eq!(foreign_cpu(Some((30.0, t)), t + s(25), 60.0), 0.0);
    // The look after that, nothing of Tessera's in between: counted.
    assert_eq!(foreign_cpu(Some((60.0, t + s(30))), t + s(25), 66.0), 6.0);
    assert!(foreign_cpu(Some((60.0, t + s(30))), t + s(25), 66.0) > FOREIGN_CPU);
    // No look yet: nothing to compare with.
    assert_eq!(foreign_cpu(None, t, 500.0), 0.0);
}

/// The pause between two replies, without the wait: every device's latest
/// reply is over.
fn between_replies(speaker: &Speaker) {
    speaker.inner.runs.lock().clear();
}

/// The `n`th reply of one phone, as its app names them.
fn reply(n: usize) -> Listener {
    Listener::new(Some("phone"), Some(&format!("chat:{n}")))
}

#[test]
fn the_voice_of_a_reply_is_decided_once_and_rests_grow() {
    let speaker = Speaker::default();
    // The first sentence decides; the rest of the reply follows it.
    assert!(speaker.takes(&reply(1), true));
    assert!(
        speaker.takes(&reply(1), false),
        "the reply began with the natural voice"
    );
    speaker.yields(&reply(1));
    assert!(
        !speaker.takes(&reply(1), true),
        "one change of voice in a reply, never back"
    );
    assert!(!speaker.takes(&reply(2), false));
    assert!(
        !speaker.takes(&reply(2), true),
        "the reply began with the standard voice"
    );
    assert!(speaker.takes(&reply(3), true));
    // Busy, starting or too long a sentence: the standard voice has the
    // reply, and nothing rests.
    for (n, why) in [
        Failure::Busy,
        Failure::NotReady("starting".into()),
        Failure::Bad("too long".into()),
    ]
    .into_iter()
    .enumerate()
    {
        assert!(speaker.takes(&reply(10 + n), true));
        speaker.gave_up(&reply(10 + n), &why);
        assert!(!speaker.takes(&reply(10 + n), true));
        assert!(!speaker.resting(), "{why}");
    }
    // A failure rests: ten minutes, then twice as long each time it has
    // to rest again soon, eight hours at most.
    let minutes = |rest: Duration| rest.as_secs() / 60;
    assert_eq!(minutes(speaker.inner.rest(false)), 10);
    assert!(speaker.resting() && !speaker.behind());
    assert_eq!(minutes(speaker.inner.rest(true)), 20);
    assert!(speaker.behind());
    assert_eq!(minutes(speaker.inner.rest(true)), 40);
    for _ in 0..8 {
        speaker.inner.rest(true);
    }
    assert_eq!(speaker.inner.rest(true), LONGEST_REST);
    // Long after the last rest ended, it starts over.
    speaker.inner.strikes.lock().1 = std::time::Instant::now().checked_sub(FORGET * 2);
    assert_eq!(minutes(speaker.inner.rest(false)), 10);
}

/// Two people on two devices within seconds of each other: neither one's
/// reply decides the other's voice, when its audio plays, or whether a
/// busy worker hands it to the standard voice.
#[test]
fn one_listeners_reply_never_decides_anothers() {
    let speaker = Speaker::default();
    let a = Listener::new(Some("phone"), Some("chat:4"));
    let b = Listener::new(Some("tablet"), Some("chat:9"));
    // A: a reply begins with the natural voice; its audio plays 5 s.
    assert!(speaker.takes(&a, true));
    speaker.sent(&a, Instant::now(), 5.0);
    // B, a second later, whose app takes whole sentences (Piper for it).
    assert!(!speaker.takes(&b, false), "B's new reply took A's voice");
    assert!(
        speaker.playing(&b).is_none(),
        "B waits for A's audio to end"
    );
    // A request of B's finds the worker busy.
    speaker.gave_up(&b, &Failure::Busy);
    assert!(
        speaker.takes(&a, false),
        "B's busy request turned A's reply to the standard voice"
    );
    assert!(speaker.playing(&a).is_some());
    // A third device, an old app that names no replies: decided fresh too.
    let c = Listener::new(Some("laptop"), None);
    assert!(speaker.takes(&c, true));
    // The same old app's reply holds while its sentences come close
    // together, and B's late busy request of an earlier reply changes
    // nothing of B's current one.
    assert!(speaker.takes(&c, false));
    let b_next = Listener::new(Some("tablet"), Some("chat:11"));
    assert!(speaker.takes(&b_next, true));
    speaker.gave_up(&b, &Failure::Busy);
    assert!(
        speaker.takes(&b_next, false),
        "a reply that was over decided"
    );
}

/// One answer: a lead-in, a long tool run, then the rest. The app names it
/// one reply, so it keeps its voice through a rest that began meanwhile;
/// an old app's sentences that far apart are two replies, as before.
#[test]
fn an_answer_split_by_a_long_tool_run_stays_one_reply() {
    let speaker = Speaker::default();
    let named = reply(1);
    let old = Listener::new(Some("laptop"), None);
    assert!(speaker.takes(&named, true));
    assert!(speaker.takes(&old, true));
    // The agent works with tools for half a minute.
    for run in speaker.inner.runs.lock().values_mut() {
        run.last = std::time::Instant::now() - Duration::from_secs(30);
    }
    // Meanwhile the voice began to rest: a new reply would be Piper's.
    assert!(
        speaker.takes(&named, false),
        "the answer after the tools changed voice"
    );
    assert!(!speaker.takes(&old, false));
    // The next answer is a new reply.
    assert!(!speaker.takes(&reply(2), false));
}

#[test]
fn falling_behind_once_widens_the_margin_and_twice_rests() {
    let speaker = Speaker::default();
    let fit = Fitness {
        program: "p".into(),
        threads: 4,
        pace: 0.3,
        first_ms: 200,
        at: now(),
        start: Some(0.1),
        piper: None,
        broken: false,
    };
    // Made quickly (0.25 s of work per second of speech), but its start
    // was misjudged: a sentence longer than its text suggested.
    let seen = |behind| stream::Seen {
        chars: 30,
        seconds: 4.0,
        first: 0.2,
        spent: 1.0,
        behind,
        from: Instant::now(),
    };
    speaker.saw(&fit, &seen(true));
    assert!(!speaker.resting(), "once is no reason to rest");
    assert!(speaker.live(&fit).cautious());
    speaker.saw(&fit, &seen(false));
    assert!(!speaker.resting());
    speaker.saw(&fit, &seen(true));
    assert!(speaker.resting() && speaker.behind());
}

#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
mod worker {
    use super::*;
    use std::os::unix::fs::PermissionsExt;

    /// A listener whose app names no replies.
    static ANYONE: std::sync::LazyLock<Listener> = std::sync::LazyLock::new(Listener::default);

    /// A stand-in for the program: the same command line, start line and
    /// streamed WAV reply. It records what it was asked and whether it
    /// could open an outgoing connection.
    const FAKE: &str = r#"
import os, pathlib, signal, socket, struct, sys, time, urllib.parse
root = pathlib.Path(__file__).parent
mode = (root / 'mode').read_text() if (root / 'mode').exists() else ''
args = sys.argv[1:]
with (root / 'starts').open('a') as f:
    print(os.getpid(), file=f)
assert args[:5] == ['serve', '--host', '127.0.0.1', '--port', '0'], args
cfg = open(args[args.index('--config') + 1]).read()
assert cfg.startswith('weights_path: "') and 'cloning' not in cfg
assert args[args.index('--default-voice') + 1].endswith('/pocket/voices/alba.safetensors')
assert os.environ['HF_HUB_OFFLINE'] == '1' and os.environ['HOME'] == os.getcwd()
assert int(os.environ['RAYON_NUM_THREADS']) >= 1
assert os.getpriority(os.PRIO_PROCESS, 0) >= 10
try:
    socket.create_connection(('127.0.0.1', 9), timeout=1)
    out = 'connected'
except PermissionError:
    out = 'blocked'
except OSError as e:
    out = 'other %s' % e.errno
(root / 'outgoing').write_text(out)
# What the worker must not be able to do, and what it must.
bad = []
try:
    socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    bad.append('a datagram socket')
except PermissionError:
    pass
# A stream socket of another protocol (SCTP can send without connecting)
# is refused by the filter itself, before the system looks at it.
for proto in (132, 262):
    try:
        socket.socket(socket.AF_INET, socket.SOCK_STREAM, proto).close()
        bad.append('a stream socket of protocol %d' % proto)
    except PermissionError:
        pass
    except OSError as e:
        bad.append('a stream socket of protocol %d reached the system (%d)' % (proto, e.errno))
for proto in (0, 6):
    try:
        socket.socket(socket.AF_INET, socket.SOCK_STREAM, proto).close()
    except OSError as e:
        bad.append('no TCP socket with protocol %d (%d)' % (proto, e.errno))
# Signals to itself only: its parent (the same user's) is out of reach.
try:
    os.kill(os.getppid(), 0)
    bad.append('a signal to another process')
except PermissionError:
    pass
try:
    os.kill(os.getpid(), 0)
except OSError as e:
    bad.append('no signal to itself (%d)' % e.errno)
try:
    socket.socket(socket.AF_INET, socket.SOCK_STREAM, 132)
    bad.append('a stream socket that is not TCP')
except PermissionError:
    pass
except OSError as e:
    bad.append('a stream socket that is not TCP was tried: %s' % e.errno)
try:
    socket.socket().sendto(b'x', 0x20000000, ('127.0.0.1', 9))
    bad.append('fast open')
except PermissionError:
    pass
except OSError as e:
    bad.append('fast open was tried: %s' % e.errno)
voice_dir = root.parent
for name in ('outside.txt', 'pocket/fitness.json'):
    try:
        open(voice_dir / name).read()
        bad.append('read ' + name)
    except PermissionError:
        pass
    except FileNotFoundError:
        bad.append('no ' + name)
try:
    open(voice_dir / 'made-outside', 'w').write('x')
    bad.append('wrote outside its folders')
except PermissionError:
    pass
try:
    os.listdir(voice_dir)
    bad.append('listed the voice folder')
except PermissionError:
    pass
for name in ('pocket/model.safetensors', 'pocket/tokenizer.json', 'pocket/voices/alba.safetensors'):
    try:
        open(voice_dir / name, 'rb').read()
    except OSError as e:
        bad.append('could not read %s: %s' % (name, e.errno))
open('scratch-note', 'w').write('x')
(root / 'confined').write_text('\n'.join(bad) or 'ok')
if mode == 'no start':
    print('private fixture diagnostic', file=sys.stderr, flush=True)
    sys.exit(3)
if mode == 'hang start':
    time.sleep(600)
if mode == 'illegal':
    # What a build for a newer processor does on this one.
    os.kill(os.getpid(), signal.SIGILL)
s = socket.socket()
s.bind(('127.0.0.1', 0))
s.listen(4)
print('INFO: Loading the model from a private place', file=sys.stderr, flush=True)
print('INFO: Server running on http://127.0.0.1:%d (Press CTRL+C to quit)' % s.getsockname()[1], file=sys.stderr, flush=True)
while True:
    c, _ = s.accept()
    f = c.makefile('rb')
    first = f.readline()
    headers = {}
    while True:
        h = f.readline()
        if h in (b'\r\n', b'\n', b''):
            break
        k, v = h.decode().split(':', 1)
        headers[k.strip().lower()] = v.strip()
    form = urllib.parse.parse_qs(f.read(int(headers.get('content-length', 0))).decode())
    assert first.startswith(b'POST /tts '), first
    assert set(form) == {'text'}, form
    said = form['text'][0]
    with (root / 'requests').open('a') as r:
        print(said, file=r)
    if mode == 'crash' and said != 'Ready.':
        os._exit(1)
    if mode.endswith(' crash') and 'crash' in said:
        os._exit(1)
    if mode == 'stall' and said != 'Ready.':
        # Takes the sentence and never answers.
        time.sleep(600)
    c.sendall(b'HTTP/1.1 200 OK\r\ncontent-type: audio/wav\r\ntransfer-encoding: chunked\r\nconnection: close\r\n\r\n')
    def chunk(b):
        c.sendall(b'%x\r\n' % len(b) + b + b'\r\n')
    pcm = struct.pack('<h', len(said)) * 24000
    head = b'RIFF' + struct.pack('<I', 36 + len(pcm)) + b'WAVEfmt ' + struct.pack('<IHHIIHH', 16, 1, 1, 24000, 48000, 2, 16) + b'data' + struct.pack('<I', len(pcm))
    if mode.startswith('paced') and said != 'Ready.':
        # A second of speech, a tenth at a time, as a real voice makes it.
        # A listener that left is noticed at the next tenth.
        gap = float(mode.split()[1]) / 1000
        if 'slowly' in said:
            gap = 0.15
        try:
            chunk(head)
            for i in range(10):
                chunk(pcm[i * 4800:(i + 1) * 4800])
                with (root / 'made').open('a') as m:
                    print(i, file=m)
                if 'limit' in said and i == 4:
                    # What the system does at the processor-time limit.
                    os.kill(os.getpid(), signal.SIGXCPU)
                time.sleep(gap)
            c.sendall(b'0\r\n\r\n')
        except OSError:
            (root / 'left').write_text('the listener left')
        c.close()
        continue
    # Pieces that split the header and a sample, as a network may.
    chunk(head[:20])
    chunk(head[20:] + pcm[:3])
    chunk(pcm[3:20001])
    chunk(pcm[20001:])
    c.sendall(b'0\r\n\r\n')
    c.close()
"#;

    struct Fake {
        voice: Voice,
        files: PathBuf,
        _home: tempfile::TempDir,
    }

    fn script(path: &Path, body: &str) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, body).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    impl Fake {
        fn new(mode: &str) -> Self {
            USE_TEST_PROGRAM.set(true);
            let home = tempfile::tempdir().unwrap();
            let voice = Voice::new(home.path());
            let root = voice.dir.clone();
            let python = crate::voice::which("python3").expect("python3 for the speech fixture");
            let files = root.join(TEST_PROGRAM.dir);
            script(
                &files.join(TEST_PROGRAM.bin),
                &format!("#!{}\n{FAKE}", python.display()),
            );
            std::fs::write(files.join("mode"), mode).unwrap();
            for (rel, bytes) in [
                ("outside.txt", &b"someone's notes"[..]),
                ("pocket/model.safetensors", b"model"),
                ("pocket/tokenizer.json", b"{}"),
                ("pocket/voices/alba.safetensors", b"voice"),
                ("voices/en_US-joe-medium.onnx", b"voice"),
                ("voices/en_US-joe-medium.onnx.json", b"{}"),
            ] {
                std::fs::create_dir_all(root.join(rel).parent().unwrap()).unwrap();
                std::fs::write(root.join(rel), bytes).unwrap();
            }
            // Piper, the stand-in voice: a 22,050 Hz second of a fixed sample.
            let piper = catalog::piper().unwrap();
            let pdir = root.join(piper.dir).join("piper");
            script(
                &pdir.join(piper.bin),
                "#!/bin/sh\nread line\nout=''\nwhile [ $# -gt 0 ]; do [ \"$1\" = --output_file ] && out=\"$2\"; shift; done\n[ -n \"$out\" ] || exit 1\ncp \"$(dirname \"$0\")/sample.wav\" \"$out\"\n",
            );
            std::fs::write(
                pdir.join("sample.wav"),
                crate::voice::wav::encode_pcm16(22_050, &[7; 22_050]),
            )
            .unwrap();
            Self {
                voice,
                files,
                _home: home,
            }
        }

        fn fit(&self, pace: f64) {
            save_fitness(
                &self.voice.dir,
                &Fitness {
                    program: TEST_PROGRAM.archive.sha256.into(),
                    threads: threads(),
                    pace,
                    first_ms: 300,
                    at: now(),
                    // As measured: the start of a streamed sentence.
                    start: Some(pace / 2.0),
                    piper: None,
                    broken: false,
                },
            )
            .unwrap();
        }

        fn lines(&self, name: &str) -> Vec<String> {
            std::fs::read_to_string(self.files.join(name))
                .unwrap_or_default()
                .lines()
                .map(str::to_string)
                .collect()
        }
    }

    #[tokio::test(start_paused = true)]
    async fn speed_and_file_changes_update_only_the_offer() {
        use crate::{Engine, EngineOptions, config::Paths};
        use tessera_proto::Event;
        let f = Fake::new("ok");
        let paths = Paths::at(f._home.path());
        std::fs::write(
            paths.config_file(),
            "provider = []\n[voice]\nlanguage = 'en'\nprepare_in_background = false\n",
        )
        .unwrap();
        f.fit(2.0);
        let engine = Engine::open(paths, EngineOptions { scheduler: false })
            .await
            .unwrap();
        let mut events = engine.subscribe();
        engine.start_voice_preparation();
        let mut check = async |expected: Vec<(Option<bool>, bool)>| {
            tokio::time::sleep(Duration::from_secs(31)).await;
            let changes: Vec<_> = std::iter::from_fn(|| events.try_recv().ok())
                .filter_map(|event| match event {
                    Event::VoiceChanged {
                        talk,
                        route_changed,
                        ..
                    } => Some((talk, route_changed)),
                    _ => None,
                })
                .collect();
            assert_eq!(changes, expected);
        };
        f.fit(0.3);
        check(vec![(Some(true), false)]).await;
        check(vec![]).await;
        f.fit(2.0);
        check(vec![(Some(false), false)]).await;
        f.fit(0.3);
        check(vec![(Some(true), false)]).await;
        std::fs::remove_file(f.voice.dir.join("pocket/model.safetensors")).unwrap();
        check(vec![(Some(false), false)]).await;
        check(vec![]).await;
        engine.shutdown().await;
    }

    fn rate_and_first(wav: &[u8]) -> (u32, i16) {
        let (info, pcm) = crate::voice::wav::pcm16(wav).unwrap();
        (info.rate, i16::from_le_bytes([pcm[0], pcm[1]]))
    }

    #[tokio::test]
    async fn the_worker_gets_text_only_streams_whole_samples_and_stays_loaded() {
        let f = Fake::new("");
        f.fit(0.3);
        assert_eq!(f.voice.pocket_standby(DEFAULT_VOICE), Standby::Speaks);
        warmed(&f).await;
        let wav = f.voice.speak("Hello\tthere.", DEFAULT_VOICE).await.unwrap();
        // The sample value is the length of the text the program got.
        assert_eq!(rate_and_first(&wav), (24_000, "Hello there.".len() as i16));
        let (_, pcm) = crate::voice::wav::pcm16(&wav).unwrap();
        assert_eq!(pcm.len(), 48_000);
        assert!(
            pcm.as_chunks::<2>()
                .0
                .iter()
                .all(|s| i16::from_le_bytes(*s) == 12)
        );
        let again = f.voice.speak("Second.", DEFAULT_VOICE).await.unwrap();
        assert_eq!(rate_and_first(&again).1, "Second.".len() as i16);
        assert_eq!(f.lines("starts").len(), 1);
        assert_eq!(f.lines("requests"), ["Ready.", "Hello there.", "Second."]);
        assert_eq!(f.lines("outgoing"), ["blocked"]);
        // A settings change starts a fresh worker, off the listener's
        // path: the standard voice speaks that sentence.
        f.voice.reset_piper();
        let wav = f.voice.speak("Third.", DEFAULT_VOICE).await.unwrap();
        assert_eq!(rate_and_first(&wav).0, 22_050);
        assert!(!f.voice.pocket.resting());
        tokio::time::timeout(Duration::from_secs(20), async {
            while f.lines("starts").len() < 2 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("no fresh worker after the settings changed");
    }

    /// The worker answers on a local port, so it is shut in: it opens its
    /// program, model, tokenizer and voice and its own scratch folder,
    /// nothing else of Tessera's, and nothing leaves through it.
    #[tokio::test]
    async fn the_worker_opens_only_its_own_files_and_nothing_leaves_it() {
        let f = Fake::new("");
        f.fit(0.3);
        std::fs::create_dir_all(f.voice.dir.join("pocket")).unwrap();
        warmed(&f).await;
        assert_eq!(f.lines("confined"), ["ok"]);
        assert_eq!(f.lines("outgoing"), ["blocked"]);
        assert!(!f.voice.dir.join("made-outside").exists());
    }

    #[tokio::test]
    async fn a_worker_that_fails_hands_the_reply_to_piper_and_rests() {
        let f = Fake::new("crash");
        f.fit(0.3);
        warmed(&f).await;
        let wav = f.voice.speak("Hello.", DEFAULT_VOICE).await.unwrap();
        assert_eq!(rate_and_first(&wav), (22_050, 7));
        assert!(f.voice.pocket.resting());
        assert_eq!(f.voice.pocket_standby(DEFAULT_VOICE), Standby::Resting);
        let status = f.voice.status_for("tiny", DEFAULT_VOICE, "en");
        assert_eq!(status.voice, "en_US-joe-medium");
        assert!(status.speak);
        let alba = status
            .voices
            .iter()
            .find(|v| v.id == DEFAULT_VOICE)
            .unwrap();
        assert!(alba.label.contains("stopped working"), "{}", alba.label);
        // While it rests, Piper speaks without trying the worker again.
        f.voice.speak("Again.", DEFAULT_VOICE).await.unwrap();
        assert_eq!(f.lines("starts").len(), 1);
    }

    #[tokio::test]
    async fn a_program_that_never_starts_is_a_plain_failure() {
        let f = Fake::new("no start");
        f.fit(0.3);
        let spec = f.voice.pocket_spec(DEFAULT_VOICE).unwrap();
        let err = Worker::start(
            &f.voice.dir.join("tmp"),
            &spec,
            0,
            false,
            Instant::now() + Duration::from_secs(20),
        )
        .await
        .err()
        .unwrap();
        assert_eq!(err.to_string(), "The natural voice didn't start.");
        let wav = f.voice.speak("Hello.", DEFAULT_VOICE).await.unwrap();
        assert_eq!(rate_and_first(&wav).0, 22_050);
        // The start in the background fails too: that is the voice
        // failing, and it rests instead of trying at every reply.
        tokio::time::timeout(Duration::from_secs(20), async {
            while !f.voice.pocket.resting() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("a voice that can't start was not rested");
        let starts = f.lines("starts").len();
        between_replies(&f.voice.pocket);
        f.voice.speak("Again.", DEFAULT_VOICE).await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(f.lines("starts").len(), starts);
    }

    #[tokio::test]
    async fn too_slow_or_unchecked_keeps_piper_and_the_settings_say_so() {
        let f = Fake::new("");
        // Installed, not measured yet: Piper speaks while the speed check
        // runs in the background, once.
        assert_eq!(f.voice.pocket_standby(DEFAULT_VOICE), Standby::NotReady);
        let wav = f.voice.speak("Hello.", DEFAULT_VOICE).await.unwrap();
        assert_eq!(rate_and_first(&wav).0, 22_050);
        tokio::time::timeout(Duration::from_secs(10), async {
            while fitness(&f.voice.dir, &TEST_PROGRAM).is_none() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the speed check did not finish");
        // The check speaks its sentence twice; the slower run counts.
        assert_eq!(f.lines("requests"), ["Ready.", CHECK_TEXT, CHECK_TEXT]);
        assert_eq!(f.lines("starts").len(), 1);
        f.fit(0.9);
        let wav = f.voice.speak("Hello.", DEFAULT_VOICE).await.unwrap();
        assert_eq!(rate_and_first(&wav).0, 22_050);
        assert_eq!(f.lines("starts").len(), 1);
        let status = f.voice.status_for("tiny", DEFAULT_VOICE, "en");
        assert_eq!(status.voice, "en_US-joe-medium");
        let alba = status
            .voices
            .iter()
            .find(|v| v.id == DEFAULT_VOICE)
            .unwrap();
        assert!(alba.installed);
        assert!(
            alba.label.contains("too slow on this computer"),
            "{}",
            alba.label
        );
        // A Piper voice picked by the user never starts the worker.
        f.fit(0.5);
        f.voice.speak("Hello.", "en_US-joe-medium").await.unwrap();
        assert_eq!(f.lines("starts").len(), 1);
    }

    #[tokio::test]
    async fn the_speed_check_runs_once_and_keeps_its_verdict() {
        let f = Fake::new("");
        checked(&f).await;
        let saved = fitness(&f.voice.dir, &TEST_PROGRAM).unwrap();
        assert!(saved.able(), "{saved:?}");
        // The check speaks its sentence twice; the slower run counts.
        assert_eq!(f.lines("requests"), ["Ready.", CHECK_TEXT, CHECK_TEXT]);
        checked(&f).await;
        assert_eq!(f.lines("starts").len(), 1);
        assert_eq!(f.voice.pocket_standby(DEFAULT_VOICE), Standby::Speaks);
        let status = f.voice.status_for("tiny", DEFAULT_VOICE, "en");
        assert_eq!(status.voice, DEFAULT_VOICE);
        assert!(status.speak);
    }

    /// The speed check an install asks for, to its end: nobody used the
    /// voice, so it runs at once.
    async fn checked(f: &Fake) {
        f.voice.check_pocket(DEFAULT_VOICE);
        tokio::time::timeout(Duration::from_secs(30), async {
            while f.voice.pocket.inner.checking.load(Ordering::Relaxed) {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the speed check did not end");
    }

    /// A speed check that ends half way (here its runtime goes, as when
    /// the server stops) leaves the voice free to be measured again.
    #[test]
    fn a_speed_check_ended_half_way_can_run_again() {
        let f = Fake::new("paced 100");
        let first = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        first.block_on(async {
            f.voice.check_pocket(DEFAULT_VOICE);
            tokio::time::timeout(Duration::from_secs(20), async {
                while f.lines("requests").len() < 2 {
                    tokio::time::sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .expect("the check never reached its sentence");
        });
        assert!(f.voice.pocket.inner.checking.load(Ordering::Relaxed));
        drop(first);
        assert!(
            !f.voice.pocket.inner.checking.load(Ordering::Relaxed),
            "a check that ended half way left the voice marked as being checked"
        );
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(async {
                checked(&f).await;
                assert!(fitness(&f.voice.dir, &TEST_PROGRAM).is_some());
            });
    }

    /// The check an install asks for waits for a quiet moment like every
    /// other: measured beside a conversation the voice reads slow.
    #[tokio::test]
    async fn the_check_after_an_install_waits_until_the_voice_is_left_alone() {
        let f = Fake::new("");
        f.voice.pocket.heard();
        f.voice.check_pocket(DEFAULT_VOICE);
        tokio::time::sleep(Duration::from_millis(800)).await;
        assert!(
            f.lines("starts").is_empty(),
            "measured beside a conversation"
        );
        assert!(f.voice.pocket.inner.checking.load(Ordering::Relaxed));
    }

    /// Everything a streamed sentence sent, and what the reply said of it.
    async fn streamed(f: &Fake, text: &str) -> (Vec<stream::Piece>, stream::Spoken) {
        streamed_for(f, text, &ANYONE).await
    }

    async fn streamed_for(
        f: &Fake,
        text: &str,
        listener: &Listener,
    ) -> (Vec<stream::Piece>, stream::Spoken) {
        let (tx, mut rx) = tokio::sync::mpsc::channel(64);
        let generation = f.voice.piper_generation();
        let spoken = f
            .voice
            .speak_streamed(text, DEFAULT_VOICE, generation, listener, &tx)
            .await
            .unwrap();
        let mut pieces = Vec::new();
        while let Ok(piece) = rx.try_recv() {
            pieces.push(piece);
        }
        (pieces, spoken)
    }

    #[tokio::test]
    async fn a_streamed_sentence_starts_before_its_end_and_arrives_whole_and_in_order() {
        // 60 ms of work for each tenth of a second of speech.
        let f = Fake::new("paced 60");
        f.fit(0.5);
        warmed(&f).await;
        let (tx, mut rx) = tokio::sync::mpsc::channel(64);
        let generation = f.voice.piper_generation();
        let (spoken, first) = tokio::join!(
            f.voice
                .speak_streamed("Hello there.", DEFAULT_VOICE, generation, &ANYONE, &tx),
            async {
                let piece = rx.recv().await.unwrap();
                (piece, f.lines("made").len())
            }
        );
        let spoken = spoken.unwrap();
        // The first piece was with the listener while the voice was still
        // making the sentence, and already more than two frames long.
        let (first, made) = first;
        assert!((2..10).contains(&made), "{made}");
        let mut pieces = vec![first];
        while let Ok(piece) = rx.try_recv() {
            pieces.push(piece);
        }
        assert_eq!(spoken.pieces as usize, pieces.len());
        assert_eq!(spoken.ms, 1_000);
        assert!(
            pieces
                .iter()
                .all(|p| p.rate == 24_000 && p.pcm.len() <= 12_000)
        );
        let all: Vec<i16> = pieces.iter().flat_map(|p| p.pcm.clone()).collect();
        assert_eq!(all, vec!["Hello there.".len() as i16; 24_000]);
        // The same cleaned text as an unstreamed request, and nothing else.
        assert_eq!(f.lines("requests"), ["Ready.", "Hello there."]);
        assert_eq!(f.lines("outgoing"), ["blocked"]);
        // It kept ahead of the listener: the voice goes on speaking.
        assert!(!f.voice.pocket.resting());
        let (again, spoken) = streamed(&f, "Once more.").await;
        assert!(!again.is_empty());
        assert_eq!(spoken.ms, 1_000);
        assert_eq!(again.iter().map(|p| p.pcm.len()).sum::<usize>(), 24_000);
        assert!(again.iter().all(|p| p.rate == 24_000));
        assert_eq!(f.lines("starts").len(), 1);
    }

    #[tokio::test]
    async fn stopping_a_streamed_sentence_stops_the_worker_making_the_rest() {
        // A second of work in all.
        let f = Fake::new("paced 100");
        f.fit(0.5);
        warmed(&f).await;
        let (tx, mut rx) = tokio::sync::mpsc::channel(64);
        let generation = f.voice.piper_generation();
        {
            let speaking =
                f.voice
                    .speak_streamed("Stop me.", DEFAULT_VOICE, generation, &ANYONE, &tx);
            tokio::pin!(speaking);
            // The listener hears its start, then stops it (a take-over, Stop).
            tokio::select! {
                _ = &mut speaking => panic!("the sentence ended before it was stopped"),
                piece = rx.recv() => assert!(piece.is_some()),
            }
        }
        // The worker noticed and made no more: not the whole second.
        tokio::time::timeout(Duration::from_secs(5), async {
            while f.lines("left").is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the worker went on making the sentence");
        let made = f.lines("made").len();
        assert!(made < 10, "{made}");
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(f.lines("made").len(), made);
        // Stopping is no failure: the same worker speaks the next sentence.
        assert!(!f.voice.pocket.resting());
        let (next, spoken) = streamed(&f, "And on.").await;
        assert!(!next.is_empty());
        assert_eq!(spoken.ms, 1_000);
        assert_eq!(next.iter().map(|p| p.pcm.len()).sum::<usize>(), 24_000);
        assert!(next.iter().all(|p| p.rate == 24_000));
        assert_eq!(f.lines("starts").len(), 1);
    }

    #[tokio::test]
    async fn a_voice_that_cannot_keep_up_rests_after_the_reply_and_piper_speaks_whole() {
        // Measured fast, but 150 ms of work for each tenth of a second now.
        let f = Fake::new("paced 150");
        f.fit(0.5);
        warmed(&f).await;
        let (pieces, spoken) = streamed(&f, "Too slow today.").await;
        // The sentence itself still arrives whole and in order.
        assert_eq!(spoken.ms, 1_000);
        assert_eq!(pieces.iter().map(|p| p.pcm.len()).sum::<usize>(), 24_000);
        assert!(f.voice.pocket.resting() && f.voice.pocket.behind());
        assert_eq!(f.voice.pocket_standby(DEFAULT_VOICE), Standby::Resting);
        let status = f.voice.status_for("tiny", DEFAULT_VOICE, "en");
        let alba = status
            .voices
            .iter()
            .find(|v| v.id == DEFAULT_VOICE)
            .unwrap();
        assert!(alba.label.contains("busy just now"), "{}", alba.label);
        // The reply it began is still its own: no other voice half way.
        let (same, _) = streamed(&f, "Same reply.").await;
        assert_eq!(rates(&same), [24_000]);
        // The next reply is Piper's, whole, without asking the worker.
        between_replies(&f.voice.pocket);
        let (next, spoken) = streamed(&f, "Next one.").await;
        assert_eq!(rates(&next), [22_050]);
        assert_eq!(spoken.ms, 1_000);
        assert_eq!(
            f.lines("requests"),
            ["Ready.", "Too slow today.", "Same reply."]
        );
    }

    /// One answer of three sentences; the natural voice fails on the
    /// second. The standard voice takes over there and keeps the reply:
    /// one change of voice, at the failure, and none back.
    #[tokio::test]
    async fn a_failure_inside_a_reply_changes_the_voice_once_and_not_back() {
        let f = Fake::new("paced 40 crash");
        f.fit(0.5);
        warmed(&f).await;
        let (first, _) = streamed(&f, "First one.").await;
        assert_eq!(rates(&first), [24_000]);
        let (second, _) = streamed(&f, "This one will crash.").await;
        assert_eq!(rates(&second), [22_050]);
        let (third, _) = streamed(&f, "Third one.").await;
        assert_eq!(rates(&third), [22_050]);
        assert!(f.voice.pocket.resting() && !f.voice.pocket.behind());
        assert_eq!(f.lines("starts").len(), 1, "no new start while it rests");
    }

    #[tokio::test]
    async fn a_voice_that_fails_before_its_first_piece_hands_the_sentence_to_piper() {
        let f = Fake::new("crash");
        f.fit(0.5);
        warmed(&f).await;
        let (pieces, spoken) = streamed(&f, "Hello.").await;
        assert!(!pieces.is_empty());
        assert!(pieces.iter().all(|p| p.rate == 22_050));
        assert_eq!(spoken.pieces as usize, pieces.len());
        assert!(f.voice.pocket.resting() && !f.voice.pocket.behind());
    }

    #[tokio::test]
    async fn whole_sentences_keep_piper_unless_the_natural_voice_is_as_quick() {
        // Fast enough to stream (0.75), not to deliver whole sentences as
        // soon as Piper (0.40): an app that doesn't stream hears Piper, as
        // before, and one that does hears the natural voice.
        let f = Fake::new("");
        f.fit(0.5);
        warmed(&f).await;
        assert!(!f.voice.pocket_whole());
        let wav = f.voice.speak("Hello.", DEFAULT_VOICE).await.unwrap();
        assert_eq!(rate_and_first(&wav).0, 22_050);
        // (Each of these is a reply of its own.)
        between_replies(&f.voice.pocket);
        let (pieces, _) = streamed(&f, "Hello.").await;
        assert!(pieces.iter().all(|p| p.rate == 24_000));
        f.fit(0.4);
        assert!(f.voice.pocket_whole());
        between_replies(&f.voice.pocket);
        let wav = f.voice.speak("Hello.", DEFAULT_VOICE).await.unwrap();
        assert_eq!(rate_and_first(&wav).0, 24_000);
        // Too slow for either.
        f.fit(0.8);
        between_replies(&f.voice.pocket);
        let (pieces, _) = streamed(&f, "Hello.").await;
        assert!(pieces.iter().all(|p| p.rate == 22_050));
    }

    #[test]
    fn a_voice_whose_sentences_would_start_later_than_pipers_does_not_speak() {
        let verdict = |pace, start, piper| Fitness {
            program: TEST_PROGRAM.archive.sha256.into(),
            threads: threads(),
            pace,
            first_ms: 400,
            at: now(),
            start,
            piper,
            broken: false,
        };
        // Faster than it plays, but its audio arrives too late for an early
        // start (the slow server measured: 0.72 and 0.57): Piper is sooner.
        assert!(!verdict(0.72, Some(0.57), None).able());
        assert!(verdict(0.72, Some(0.36), None).able());
        assert!(verdict(0.30, Some(0.12), None).able());
        assert!(!verdict(0.80, Some(0.20), None).able());
        // Without a measured start there is nothing to go by.
        assert!(!verdict(0.72, None, None).able());
        // Beside this computer's own Piper: on a fast one Piper has the
        // check's sentence in 0.4 s (0.10 per second of speech). The
        // natural voice may start half a second later than that, not 1.3 s
        // later as the slow server's figure alone would allow.
        assert!(verdict(0.30, Some(0.20), Some(0.10)).able());
        assert!(!verdict(0.30, Some(0.30), Some(0.10)).able());
        // A slow Piper never loosens the rule.
        assert!(!verdict(0.72, Some(0.50), Some(0.60)).able());
        assert!(verdict(0.72, Some(0.38), Some(0.60)).able());
        assert!(
            !Fitness {
                broken: true,
                ..verdict(0.30, Some(0.12), None)
            }
            .able()
        );
    }

    /// Start the worker as the server does when a phrase ends, and wait
    /// until it is ready to speak.
    async fn warmed(f: &Fake) {
        assert!(f.voice.warm_pocket(DEFAULT_VOICE));
        tokio::time::timeout(Duration::from_secs(20), async {
            while !f
                .voice
                .pocket
                .inner
                .worker
                .try_lock()
                .is_ok_and(|slot| slot.is_some())
            {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the worker did not start");
    }

    #[tokio::test]
    async fn the_natural_voice_slot_recovers_when_the_old_worker_never_exits() {
        let f = Fake::new("");
        f.fit(0.5);
        warmed(&f).await;
        let speaker = &f.voice.pocket;
        let spec = f.voice.pocket_spec(DEFAULT_VOICE).unwrap();
        let root = f.voice.dir.join("tmp");
        let exit = {
            let mut slot = speaker.inner.worker.lock().await;
            let old = slot.as_mut().unwrap();
            old.generation = old.generation.wrapping_add(1);
            old.child.hold_exit()
        };
        let limit = Duration::from_secs(2);
        let ready = tokio::time::timeout(
            limit,
            speaker.ready(&root, &spec, limit, Instant::now() + limit),
        )
        .await
        .expect("the old natural voice worker held the slot");
        assert!(matches!(ready, Err(Failure::NotReady(_))));
        drop(ready);
        warmed(&f).await;
        assert_eq!(f.lines("starts").len(), 2);
        exit.send(()).expect("the reaper lost the old worker");
    }

    #[tokio::test]
    async fn a_cancelled_start_clears_the_starting_flag() {
        let f = Fake::new("");
        let spec = f.voice.pocket_spec(DEFAULT_VOICE).unwrap();
        let root = f.voice.dir.join("tmp");
        let inner = &f.voice.pocket.inner;
        let mut slot = inner.worker.lock().await;
        {
            let start = inner.start(&mut slot, &root, &spec);
            tokio::pin!(start);
            assert!(futures::poll!(&mut start).is_pending());
            assert!(inner.starting.load(Ordering::Relaxed));
        }
        assert!(slot.is_none());
        assert!(
            !inner.starting.load(Ordering::Relaxed),
            "a cancelled start still shortens the next caller's wait"
        );
    }

    fn rates(pieces: &[stream::Piece]) -> Vec<u32> {
        let mut rates: Vec<u32> = pieces.iter().map(|p| p.rate).collect();
        rates.dedup();
        rates
    }

    /// One answer of three sentences; the second takes longer to make than
    /// to play, and the voice begins to rest because of it. The listener
    /// must hear one voice from start to end; the next answer is the
    /// standard voice's.
    #[tokio::test]
    async fn within_one_reply_the_voice_never_changes_for_falling_behind() {
        let f = Fake::new("paced 40");
        f.fit(0.5);
        warmed(&f).await;
        let answer = Listener::new(Some("phone"), Some("chat:1"));
        for text in ["First one.", "This one comes slowly.", "Third one."] {
            let (pieces, spoken) = streamed_for(&f, text, &answer).await;
            assert_eq!(rates(&pieces), [24_000], "{text}");
            assert_eq!(spoken.ms, 1_000, "{text}");
        }
        assert!(
            f.voice.pocket.resting() && f.voice.pocket.behind(),
            "the slow sentence never made the voice rest: this proves nothing"
        );
        let next = Listener::new(Some("phone"), Some("chat:3"));
        let (pieces, _) = streamed_for(&f, "Next answer.", &next).await;
        assert_eq!(rates(&pieces), [22_050]);
        assert_eq!(f.lines("starts").len(), 1);
    }

    /// A start that hangs (a swapping computer) while the first sentence
    /// arrives: Piper speaks it soon, and nothing is held against the voice.
    #[tokio::test]
    async fn a_start_that_hangs_gives_the_sentence_to_piper_soon_and_is_no_failure() {
        let f = Fake::new("hang start");
        f.fit(0.5);
        assert!(f.voice.warm_pocket(DEFAULT_VOICE));
        tokio::time::sleep(Duration::from_millis(100)).await;
        let began = Instant::now();
        let (pieces, _) = streamed(&f, "Hello there.").await;
        assert_eq!(rates(&pieces), [22_050]);
        assert!(
            began.elapsed() < Duration::from_secs(6),
            "{:?}",
            began.elapsed()
        );
        assert!(!f.voice.pocket.resting(), "busy is not a failure");
    }

    /// A worker that takes the sentence and then goes quiet.
    #[tokio::test]
    async fn a_worker_that_goes_quiet_loses_the_sentence_to_piper_soon() {
        let f = Fake::new("stall");
        f.fit(0.5);
        warmed(&f).await;
        let began = Instant::now();
        let (pieces, _) = streamed(&f, "Hello there.").await;
        assert_eq!(rates(&pieces), [22_050]);
        assert!(
            began.elapsed() < Duration::from_secs(6),
            "{:?}",
            began.elapsed()
        );
    }

    /// Not started yet (it was unloaded during a long wait): the listener
    /// doesn't wait for the model to load. Piper speaks, the worker starts
    /// for the next reply.
    #[tokio::test]
    async fn a_voice_that_is_not_loaded_lets_piper_speak_and_loads_for_the_next_reply() {
        let f = Fake::new("");
        f.fit(0.5);
        let (pieces, _) = streamed(&f, "Hello there.").await;
        assert_eq!(rates(&pieces), [22_050]);
        assert!(!f.voice.pocket.resting());
        tokio::time::timeout(Duration::from_secs(20), async {
            while f.lines("requests").is_empty() {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("the worker was not started for the next reply");
        assert_eq!(f.lines("requests"), ["Ready."]);
    }

    /// The system stops a worker that used up its processor time. That is
    /// a reason to start a fresh one, not to rest the voice.
    #[tokio::test]
    async fn a_worker_stopped_at_its_processor_limit_is_restarted_not_rested() {
        let f = Fake::new("paced 40");
        f.fit(0.5);
        warmed(&f).await;
        let (tx, mut rx) = tokio::sync::mpsc::channel(64);
        let generation = f.voice.piper_generation();
        let spoken = f
            .voice
            .speak_streamed("Up to the limit.", DEFAULT_VOICE, generation, &ANYONE, &tx)
            .await;
        // Its start was heard already (the app asks for the sentence
        // again), or the standard voice spoke it whole.
        let mut pieces = Vec::new();
        while let Ok(piece) = rx.try_recv() {
            pieces.push(piece);
        }
        match spoken {
            Err(_) => assert_eq!(rates(&pieces), [24_000]),
            Ok(_) => assert_eq!(rates(&pieces), [22_050]),
        }
        assert!(!f.voice.pocket.resting(), "a restart is not a rest");
        // A fresh worker starts at once, for the next reply.
        tokio::time::timeout(Duration::from_secs(20), async {
            while f.lines("starts").len() < 2 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        })
        .await
        .expect("no fresh worker after the processor limit");
    }

    /// A sentence asked for ahead of time (the app does, while the one
    /// before it plays) waits for the worker and is spoken by the same
    /// voice: being busy with this reply's own sentence is no reason to
    /// change it.
    #[tokio::test]
    async fn a_sentence_asked_for_ahead_waits_for_the_one_before_it() {
        let f = Fake::new("paced 60");
        f.fit(0.5);
        warmed(&f).await;
        let generation = f.voice.piper_generation();
        let (tx1, mut rx1) = tokio::sync::mpsc::channel(64);
        let (tx2, mut rx2) = tokio::sync::mpsc::channel(64);
        let (one, two) = tokio::join!(
            f.voice
                .speak_streamed("First one.", DEFAULT_VOICE, generation, &ANYONE, &tx1),
            f.voice
                .speak_streamed("Second one.", DEFAULT_VOICE, generation, &ANYONE, &tx2),
        );
        one.unwrap();
        two.unwrap();
        for rx in [&mut rx1, &mut rx2] {
            let mut pieces = Vec::new();
            while let Ok(piece) = rx.try_recv() {
                pieces.push(piece);
            }
            assert_eq!(rates(&pieces), [24_000]);
        }
        assert!(!f.voice.pocket.resting());
    }

    /// A sentence far too long for one reply of the natural voice (two
    /// minutes of audio) goes to the standard voice at once, and nothing
    /// rests: the natural voice didn't fail.
    #[tokio::test]
    async fn a_sentence_too_long_for_the_natural_voice_is_pipers_and_no_failure() {
        let f = Fake::new("");
        f.fit(0.5);
        warmed(&f).await;
        let long = "word ".repeat(700);
        let (pieces, _) = streamed(&f, &long).await;
        assert_eq!(rates(&pieces), [22_050]);
        assert!(!f.voice.pocket.resting());
        assert_eq!(f.lines("requests"), ["Ready."]);
    }

    /// The real program (a build for this processor), started the way the
    /// server starts it: shut in to its files and its listening socket. It
    /// must still load, speak, and stop making a sentence when the listener
    /// leaves, which no stand-in can show. Run by hand with
    /// `TESSERA_REAL_POCKET` (the program) and `TESSERA_REAL_POCKET_FILES`
    /// (a folder with `model.safetensors`, `tokenizer.json` and
    /// `voices/alba.safetensors`).
    #[tokio::test]
    #[ignore = "needs a pocket-tts build for this processor and Kyutai's model files"]
    async fn the_real_program_runs_shut_in_and_stops_a_sentence_nobody_hears() {
        let bin = PathBuf::from(std::env::var_os("TESSERA_REAL_POCKET").unwrap());
        let files = PathBuf::from(std::env::var_os("TESSERA_REAL_POCKET_FILES").unwrap());
        USE_TEST_PROGRAM.set(true);
        let home = tempfile::tempdir().unwrap();
        let voice = Voice::new(home.path());
        let root = voice.dir.clone();
        for (from, to) in [
            (bin.clone(), "pocket-test/pocket-tts"),
            (files.join("model.safetensors"), "pocket/model.safetensors"),
            (files.join("tokenizer.json"), "pocket/tokenizer.json"),
            (
                files.join("voices/alba.safetensors"),
                "pocket/voices/alba.safetensors",
            ),
        ] {
            std::fs::create_dir_all(root.join(to).parent().unwrap()).unwrap();
            std::fs::copy(from, root.join(to)).unwrap();
        }
        let spec = voice.pocket_spec(DEFAULT_VOICE).unwrap();
        let began = Instant::now();
        let mut worker = Worker::start(
            &root.join("tmp"),
            &spec,
            0,
            false,
            Instant::now() + Duration::from_secs(120),
        )
        .await
        .unwrap();
        eprintln!("started and warmed in {:?}", began.elapsed());
        let wav = worker
            .speak("Hello there, this is a test.", |_| {})
            .await
            .unwrap();
        let seconds = crate::voice::wav::info(&wav).unwrap().seconds();
        assert!(seconds > 0.8, "{seconds}");
        let pid = worker.child.process.id().unwrap();
        let used = || process::cpu_seconds(pid).unwrap();
        // A long sentence; the listener leaves at its first sound.
        let long = [CHECK_TEXT; 4].join(" ");
        let before = used();
        let mut reply = worker.open(&long).await.unwrap();
        assert!(reply.next().await.unwrap().is_some());
        drop(reply);
        tokio::time::sleep(Duration::from_secs(3)).await;
        let settled = used();
        tokio::time::sleep(Duration::from_secs(2)).await;
        let later = used();
        eprintln!(
            "the abandoned sentence cost {:.1} processor seconds, then {:.2} in two seconds",
            settled - before,
            later - settled
        );
        assert!(
            later - settled < 0.5,
            "still making a sentence nobody hears"
        );
        // It is free for the next sentence at once.
        let next = Instant::now();
        worker.speak("And on.", |_| {}).await.unwrap();
        eprintln!("the next sentence took {:?}", next.elapsed());
        assert_eq!(fate(worker.idle(), used(), 0.0, true), Fate::Keep);
        worker.stop().await;
    }

    /// A day-old "too slow" is measured again, but not while the voice is
    /// in use: beside a conversation the check reads slow, and that would
    /// stand for another day.
    #[tokio::test]
    async fn the_speed_check_waits_until_the_voice_is_left_alone() {
        let f = Fake::new("");
        // A phrase just ended (the server warms the voice then).
        assert!(!f.voice.warm_pocket(DEFAULT_VOICE));
        assert_eq!(f.voice.pocket_standby(DEFAULT_VOICE), Standby::NotReady);
        let wav = f.voice.speak("Hello.", DEFAULT_VOICE).await.unwrap();
        assert_eq!(rate_and_first(&wav).0, 22_050);
        tokio::time::sleep(Duration::from_millis(800)).await;
        assert!(
            f.lines("starts").is_empty(),
            "measured beside a conversation"
        );
        assert!(fitness(&f.voice.dir, &TEST_PROGRAM).is_none());
    }

    /// A program this processor can't run fails the same way every day:
    /// it is recorded once and never started again.
    #[tokio::test]
    async fn a_program_the_processor_cannot_run_is_never_measured_again() {
        let f = Fake::new("illegal");
        checked(&f).await;
        let saved = fitness(&f.voice.dir, &TEST_PROGRAM).unwrap();
        assert!(saved.broken && !saved.able(), "{saved:?}");
        // Also when the verdict is old.
        save_fitness(
            &f.voice.dir,
            &Fitness {
                at: now() - 30 * 86_400,
                ..saved
            },
        )
        .unwrap();
        assert_eq!(f.voice.pocket_standby(DEFAULT_VOICE), Standby::TooSlow);
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(f.lines("starts").len(), 1);
    }

    #[tokio::test]
    async fn a_failed_speed_check_counts_as_too_slow() {
        let f = Fake::new("crash");
        checked(&f).await;
        assert!(!fitness(&f.voice.dir, &TEST_PROGRAM).unwrap().able());
        assert_eq!(f.voice.pocket_standby(DEFAULT_VOICE), Standby::TooSlow);
    }
}
