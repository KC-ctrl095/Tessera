//! The final hearing's worker, with a stand-in that speaks its wire format.
#![cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
use super::*;
use std::os::unix::fs::PermissionsExt;

/// A stand-in for the worker. A phrase's first sample says how many
/// milliseconds its hearing takes, its second names the phrase.
const FAKE: &str = r#"
import os, pathlib, struct, sys, time
root = pathlib.Path(__file__).parent
with (root / 'starts').open('a') as f:
    print(os.getpid(), file=f)
mode = (root / 'mode').read_text() if (root / 'mode').exists() else ''
if mode.startswith('open '):
    time.sleep(float(mode.split()[1]) / 1000)
out = sys.stdout.buffer
out.write(b'\x01')
out.flush()
while True:
    size = sys.stdin.buffer.read(4)
    if len(size) < 4:
        break
    pcm = sys.stdin.buffer.read(struct.unpack('<I', size)[0])
    ms, name = struct.unpack('<hh', pcm[:4])
    time.sleep(ms / 1000)
    text = ('phrase %d' % name).encode()
    # A device change may stop the worker as soon as it answers.
    # Record what it heard before acknowledging the phrase.
    with (root / 'heard').open('a') as f:
        print(name, file=f)
    out.write(struct.pack('<I', len(text)) + text)
    out.flush()
"#;

impl Voice {
    pub(crate) fn install_test_worker(&self, mode: &str) -> PathBuf {
        let python = crate::voice::which("python3").expect("python3 for the speech fixture");
        let exe = self.dir.join("final-worker");
        std::fs::create_dir_all(&self.dir).unwrap();
        std::fs::write(&exe, format!("#!{}\n{FAKE}", python.display())).unwrap();
        std::fs::set_permissions(&exe, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(self.dir.join("mode"), mode).unwrap();
        exe
    }
}

struct Fake {
    voice: Arc<Voice>,
    exe: PathBuf,
    _home: tempfile::TempDir,
}

impl Fake {
    fn new(mode: &str) -> Self {
        let home = tempfile::tempdir().unwrap();
        let voice = Arc::new(Voice::new(home.path()));
        let exe = voice.install_test_worker(mode);
        Self {
            voice,
            exe,
            _home: home,
        }
    }

    async fn open(&self) {
        let worker = self.voice.open_final_with(&self.exe, &[]).await;
        assert!(worker.is_some(), "the stand-in worker did not open");
        *self.voice.final_worker.lock().await = worker;
    }

    fn lines(&self, name: &str) -> Vec<String> {
        std::fs::read_to_string(self.exe.with_file_name(name))
            .unwrap_or_default()
            .lines()
            .map(str::to_string)
            .collect()
    }

    async fn until_heard(&self, count: usize) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while self.lines("heard").len() < count {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("the stand-in worker did not finish its phrase");
    }
}

/// One second of sound that takes `ms` to hear and is called `name`.
fn phrase(ms: i16, name: i16) -> Vec<u8> {
    let mut pcm = Vec::with_capacity(32_000);
    pcm.extend_from_slice(&ms.to_le_bytes());
    pcm.extend_from_slice(&name.to_le_bytes());
    pcm.resize(32_000, 1);
    pcm
}

const LONG: Duration = Duration::from_secs(5);

#[tokio::test]
async fn each_phrase_gets_its_own_words_from_one_open_worker() {
    let f = Fake::new("");
    f.open().await;
    for name in 1..=3 {
        let heard = f.voice.hear_final("phone", &phrase(10, name), LONG).await;
        assert_eq!(heard, Hearing::Words(format!("phrase {name}")));
    }
    assert_eq!(f.lines("starts").len(), 1);
}

/// One worker serves one device: another device's phrase finds it closed
/// and waits for a fresh one to hear that very phrase, so nothing
/// one person said can ever come back as another's message.
#[tokio::test]
async fn another_device_gets_a_freshly_opened_worker() {
    let f = Fake::new("");
    f.open().await;
    let hear = |device: &'static str, name: i16| {
        let voice = f.voice.clone();
        async move { voice.hear_final(device, &phrase(10, name), LONG).await }
    };
    for name in 1..=2 {
        assert_eq!(
            hear("phone", name).await,
            Hearing::Words(format!("phrase {name}"))
        );
    }
    assert_eq!(hear("tablet", 3).await, Hearing::Words("phrase 3".into()));
    assert_eq!(hear("tablet", 4).await, Hearing::Words("phrase 4".into()));
    f.until_heard(4).await;
    assert_eq!(f.lines("starts").len(), 2);
    assert_eq!(f.lines("heard"), ["1", "2", "3", "4"]);
}

#[tokio::test]
async fn another_device_can_be_heard_when_the_old_worker_never_exits() {
    let f = Fake::new("");
    f.open().await;
    let exit = {
        let mut slot = f.voice.final_worker.lock().await;
        let old = slot.as_mut().unwrap();
        old.device = Some("first".into());
        old.child.hold_exit()
    };
    let heard = f.voice.hear_final("other", &phrase(0, 2), LONG).await;
    assert_eq!(heard, Hearing::Words("phrase 2".into()));
    assert_eq!(f.lines("starts").len(), 2);
    assert_eq!(f.lines("heard"), ["2"]);
    exit.send(()).expect("the reaper lost the old worker");
}

/// The person taps Interrupt (or the phone drops its connection) while the
/// first phrase is still being heard: its answer must never be read as the
/// next phrase's words.
#[tokio::test]
async fn a_cancelled_hearing_never_gives_its_words_to_the_next_phrase() {
    let f = Fake::new("");
    f.open().await;
    let first = phrase(400, 1);
    let cancelled = tokio::time::timeout(
        Duration::from_millis(100),
        f.voice.hear_final("phone", &first, LONG),
    )
    .await;
    assert!(
        cancelled.is_err(),
        "the first hearing ended before the cancel"
    );
    for name in 2..=3 {
        let heard = f.voice.hear_final("phone", &phrase(10, name), LONG).await;
        assert_eq!(heard, Hearing::Words(format!("phrase {name}")));
    }
    // The worker was not thrown away for it.
    assert_eq!(f.lines("starts").len(), 1);
}

/// A hearing that misses its budget leaves the live words standing, and
/// the worker stays for the next phrase: reopening the model costs seconds.
#[tokio::test]
async fn a_hearing_that_misses_its_budget_keeps_the_worker_for_the_next_phrase() {
    let f = Fake::new("");
    f.open().await;
    let started = Instant::now();
    let late = f
        .voice
        .hear_final("phone", &phrase(600, 1), Duration::from_millis(200))
        .await;
    assert_eq!(late, Hearing::Nothing);
    assert!(
        started.elapsed() < Duration::from_millis(450),
        "{:?}",
        started.elapsed()
    );
    f.until_heard(1).await;
    let heard = f.voice.hear_final("phone", &phrase(10, 2), LONG).await;
    assert_eq!(heard, Hearing::Words("phrase 2".into()));
    assert_eq!(f.lines("starts").len(), 1);
}

/// A busy worker and a cold one both respect the caller's remaining time.
#[tokio::test]
async fn waiting_for_a_busy_worker_never_outlives_the_budget() {
    let f = Fake::new("");
    f.open().await;
    let slow = phrase(500, 1);
    let cancelled = tokio::time::timeout(
        Duration::from_millis(100),
        f.voice.hear_final("phone", &slow, LONG),
    )
    .await;
    assert!(cancelled.is_err());
    let started = Instant::now();
    let heard = f
        .voice
        .hear_final("phone", &phrase(10, 2), Duration::from_millis(40))
        .await;
    assert_eq!(heard, Hearing::Nothing);
    assert!(started.elapsed() < Duration::from_millis(100));
    f.until_heard(1).await;
    assert_eq!(f.lines("heard"), ["1"], "the second phrase was never sent");
}

/// What the worker needed lately decides whether a phrase is sent at all:
/// one that can't make its budget leaves the worker free and the live
/// words standing at once.
#[tokio::test]
async fn a_phrase_the_worker_cannot_make_in_time_is_not_started() {
    let f = Fake::new("");
    f.open().await;
    // Half a second of work for a second of sound, twice.
    for name in 1..=2 {
        let heard = f.voice.hear_final("phone", &phrase(500, name), LONG).await;
        assert_eq!(heard, Hearing::Words(format!("phrase {name}")));
    }
    let started = Instant::now();
    let heard = f
        .voice
        .hear_final("phone", &phrase(500, 3), Duration::from_millis(200))
        .await;
    assert_eq!(heard, Hearing::Unavailable);
    assert!(started.elapsed() < Duration::from_millis(100));
    f.until_heard(2).await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert_eq!(f.lines("heard"), ["1", "2"], "the third phrase was sent");
    // With time enough it is heard.
    let heard = f.voice.hear_final("phone", &phrase(500, 4), LONG).await;
    assert_eq!(heard, Hearing::Words("phrase 4".into()));
}

/// A worker that never answers is stuck: it is stopped, some time after
/// its listener stopped waiting, and the next phrase opens a fresh one.
#[tokio::test]
async fn a_worker_that_never_answers_is_stopped() {
    let f = Fake::new("");
    f.open().await;
    let heard = f
        .voice
        .hear_final("phone", &phrase(30_000, 1), Duration::from_millis(100))
        .await;
    assert_eq!(heard, Hearing::Nothing);
    tokio::time::timeout(STUCK + Duration::from_secs(4), async {
        loop {
            if f.voice
                .final_worker
                .try_lock()
                .is_ok_and(|slot| slot.is_none())
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    })
    .await
    .expect("the stuck worker was kept");
}

/// A phrase is on its way: a worker last used almost five minutes ago
/// must not close under it.
#[tokio::test]
async fn a_phrase_that_starts_keeps_an_open_worker_from_closing() {
    let f = Fake::new("");
    f.open().await;
    let long_ago = Instant::now() - Duration::from_secs(299);
    f.voice.final_worker.lock().await.as_mut().unwrap().used = long_ago;
    f.voice
        .prepare_final(&mut *f.voice.final_worker.lock().await, "phone")
        .await;
    let used = f.voice.final_worker.lock().await.as_ref().unwrap().used;
    assert!(used.elapsed() < Duration::from_secs(5));
}

#[test]
fn the_final_hearing_leaves_two_processors_to_the_rest() {
    assert_eq!(threads_for(1), 1);
    assert_eq!(threads_for(4), 2);
    assert_eq!(threads_for(8), 6);
    assert_eq!(threads_for(10), 8);
    assert_eq!(threads_for(32), 8);
}
