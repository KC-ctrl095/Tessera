//! A start and the chats an older Tessera left behind (`settle.rs`).
use std::sync::atomic::Ordering::{Relaxed, SeqCst};
use std::time::{Duration, Instant};

use super::settle::awake;
use super::*;
use crate::store::{Attempt, AttemptOutcome, RunningCommand};
use crate::tools::bash::{JobCondition, JobWake};

/// The name of a kept password, which older versions left in a chat's name.
const KEPT: &str = "$GARDEN";

/// A chat like the fixture's, at rest.
fn chat(rt: &Rt, id: String, used: u64) -> (SessionInfo, SessionInternal) {
    let st = rt.st.lock();
    let info = SessionInfo {
        id,
        updated_at: used,
        created_at: used,
        ..st.info.clone()
    };
    (info, st.internal.clone())
}

/// As an older version leaves them: it writes nothing of what a start asks for.
fn written_by_an_older_one(home: &Path) {
    let db = rusqlite::Connection::open(Paths::at(home).db_file()).unwrap();
    db.execute_batch(
        "UPDATE sessions SET info = info; DELETE FROM meta WHERE key = 'names_veiled';",
    )
    .unwrap();
}

fn known(home: &Path, id: &str) -> Option<bool> {
    let db = rusqlite::Connection::open(Paths::at(home).db_file()).unwrap();
    db.query_row("SELECT awake FROM sessions WHERE id = ?1", [id], |r| {
        r.get(0)
    })
    .unwrap()
}

/// A long-used server: `runs` of a schedule, all named with their date, and one
/// chat of the person that is older than all of them.
async fn long_used(home: &Path, runs: usize) {
    let (engine, rt) = test_support::engine_in(home).await;
    engine
        .0
        .auth
        .set_secret("GARDEN", "blue-harbor-1949-lantern")
        .unwrap();
    let store = &engine.0.store;
    for n in 0..runs {
        let (mut run, state) = chat(&rt, format!("run{n:04}"), 1_000 + n as u64);
        run.kind = SessionKind::Job;
        run.title = "Water the beds · 2026-10-12 18:05".into();
        store.put_session(&run, &state).unwrap();
    }
    let (mut own, state) = chat(&rt, "own".into(), 1);
    own.title = format!("Is {KEPT} long enough?");
    own.preview = "## Why the lower bed\n\nIt is **wet**.".into();
    store.put_session(&own, &state).unwrap();
    let (mut told, state) = chat(&rt, "told".into(), 1);
    told.title = "Garage code password is Purple-Otter-1188, do".into();
    store.put_session(&told, &state).unwrap();
    engine.0.sessions.lock().clear();
    drop((engine, rt));
    written_by_an_older_one(home);
}

async fn open(home: &Path, scheduler: bool) -> Engine {
    Engine::open(Paths::at(home), EngineOptions { scheduler })
        .await
        .unwrap()
}

fn reads(engine: &Engine) -> usize {
    engine.0.store.request_reads.session_reads.load(Relaxed)
}

/// Its title and preview as they stand in the database, settled or not.
fn stands(engine: &Engine, id: &str) -> (String, String) {
    let (info, ..) = engine.0.store.stored(id).unwrap().unwrap();
    (info.title, info.preview)
}

async fn all_settled(engine: &Engine) {
    let began = Instant::now();
    // (The last thing it does.)
    while (engine.0.store.kv_get("names_veiled").unwrap()).is_none() {
        assert!(began.elapsed() < Duration::from_secs(60), "never through");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    assert!(!engine.0.store.unsettled.any());
}

#[tokio::test]
async fn whatever_a_start_sees_to_keeps_a_chat_awake() {
    let (_engine, _dir, rt) = test_support::engine().await;
    let (info, internal) = chat(&rt, "one".into(), 1);
    assert!(!awake(&info, &internal), "or the test proves nothing");
    type Change = fn(&mut SessionInfo, &mut SessionInternal);
    fn helper(s: &mut SessionInternal) -> &mut crate::agents::SubagentSpec {
        s.subagent.get_or_insert_default()
    }
    fn worktree(s: &mut SessionInternal) -> &mut crate::worktree::WorktreeState {
        helper(s).worktree.get_or_insert_with(|| {
            // One that is over with.
            crate::worktree::WorktreeState {
                status: crate::worktree::WorktreeStatus::Empty,
                ..Default::default()
            }
        })
    }
    fn needs(kind: &str) -> ChatNeed {
        ChatNeed {
            kind: kind.into(),
            what: "Which bed?".into(),
            since: 1,
        }
    }
    let open = |outcome| Attempt {
        id: "one".into(),
        safe_cause: None,
        from_seq: 0,
        to_seq: None,
        outcome,
    };
    let sees_to: [(&str, Change); 27] = [
        ("works", |i, _| i.status = SessionStatus::Running),
        ("asks", |i, _| i.status = SessionStatus::AwaitingApproval),
        ("sums up", |i, _| i.status = SessionStatus::Compacting),
        ("helper in line", |i, _| i.helper_queued = true),
        ("waits for a model", |i, _| {
            i.local_model_wait = Some("It loads".into())
        }),
        ("waits", |i, _| i.waiting = Some("A limit".into())),
        ("needs the person", |i, _| {
            i.now.needs = vec![needs("question")]
        }),
        ("a step", |i, _| i.now.doing = "Reads".into()),
        ("since", |i, _| i.now.step_since = Some(1)),
        ("over", |i, _| i.now.step_over = Some(1)),
        ("its plan", |i, _| i.now.far = Some((1, 2))),
        ("waits for nobody", |i, _| i.now.waits = "1 helper".into()),
        ("waits for noon", |i, s| {
            i.now.waits = "Noon".into();
            i.now.until = Some(5);
            s.wake = Some(("Noon".into(), Some(5)));
        }),
        ("waits, and works or tells something else", |_, s| {
            s.wake = Some(("Noon".into(), Some(5)))
        }),
        ("asked by a chat", |_, s| {
            s.asked_by = Some(crate::store::AskedBy {
                work: WorkingFor {
                    session_id: "lead".into(),
                    call_id: "call".into(),
                    since: 1,
                    from_seq: 0,
                },
                depth: 1,
                approvals_on: "lead".into(),
                waits: false,
                done: true,
            })
        }),
        ("a helper in line", |_, s| helper(s).queued = true),
        ("a report", |_, s| helper(s).report_due = true),
        ("kept work", |_, s| worktree(s).result = Some("abc".into())),
        ("a checkout", |_, s| {
            worktree(s).status = crate::worktree::WorktreeStatus::Active
        }),
        ("commands", |_, s| {
            s.commands = vec![RunningCommand::default()]
        }),
        ("reports come in", |_, s| {
            s.report_wake = Some((1, StopMarks::default()))
        }),
        ("work of Claude Code", |_, s| s.claude_dependencies = true),
        ("no name", |_, s| s.titled = false),
        ("called after a report", |i, _| {
            i.title = "[Report from beds]".into()
        }),
        ("a room somebody asked in", |i, s| {
            i.kind = SessionKind::Channel;
            s.asked_by = None;
            s.report_wake = Some((1, StopMarks::default()));
        }),
        ("a run named with its date", |i, _| {
            i.kind = SessionKind::Job;
            i.title = "Water the beds · 2026-10-12 18:05".into();
        }),
        ("a run that asks", |i, _| {
            i.kind = SessionKind::Job;
            i.status = SessionStatus::AwaitingApproval;
        }),
    ];
    for (what, change) in sees_to {
        let (mut info, mut internal) = (info.clone(), internal.clone());
        change(&mut info, &mut internal);
        assert!(awake(&info, &internal), "{what}");
    }
    let mut one = internal.clone();
    one.attempts = vec![open(None)];
    assert!(awake(&info, &one), "an open attempt");
    let rests: [(&str, Change); 6] = [
        ("it was cut off", |i, _| {
            i.status = SessionStatus::Interrupted
        }),
        ("it failed", |i, _| i.status = SessionStatus::Error),
        ("a password card is open", |i, _| {
            i.now.needs = vec![needs("login")]
        }),
        ("a run has no first message's name", |i, s| {
            i.kind = SessionKind::Job;
            s.titled = false;
        }),
        ("a helper is done", |i, s| {
            i.kind = SessionKind::Subagent;
            helper(s);
        }),
        ("its work was thrown away", |_, s| _ = worktree(s)),
    ];
    for (what, change) in rests {
        let (mut info, mut internal) = (info.clone(), internal.clone());
        change(&mut info, &mut internal);
        assert!(!awake(&info, &internal), "{what}");
    }
    one.attempts = vec![open(Some(AttemptOutcome::Completed))];
    assert!(!awake(&info, &one), "an attempt that came to its end");
}

/// A chat says that it waits for as long as something brings it back. The power
/// may go just as its wait is over: then nothing does.
#[tokio::test]
async fn a_chat_that_nothing_brings_back_does_not_say_that_it_waits() {
    let dir = tempfile::tempdir().unwrap();
    let (engine, rt) = test_support::engine_in(dir.path()).await;
    let store = &engine.0.store;
    let noon = 5_000_000_000_000;
    for id in ["waits", "lost"] {
        let (mut info, mut state) = chat(&rt, id.into(), 1);
        info.now.waits = "Waiting for noon".into();
        info.now.until = Some(noon);
        state.wake = Some((info.now.waits.clone(), info.now.until));
        store.put_session(&info, &state).unwrap();
    }
    let wake = JobWake {
        id: "noon".into(),
        actor: None,
        condition: JobCondition::After { at: noon },
        what: None,
    };
    (store.put_job_wake("waits", &wake, &StopMarks::default())).unwrap();
    engine.0.sessions.lock().clear();
    drop((engine, rt));
    let engine = open(dir.path(), false).await;
    let says = |id| {
        let (info, state, ..) = engine.0.store.stored(id).unwrap().unwrap();
        (info.now.waits, info.now.until, state.wake.is_some())
    };
    assert_eq!(says("waits"), ("Waiting for noon".into(), Some(noon), true));
    assert_eq!(says("lost"), (String::new(), None, false));
}

/// The server opens after the same work, however many chats there are, and the
/// next time it has none.
#[tokio::test]
async fn a_start_reads_only_what_was_in_the_middle_of_something() {
    let mut first = Vec::new();
    for runs in [400, 700] {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path();
        long_used(home, runs).await;
        let engine = open(home, false).await;
        first.push(reads(&engine));
        let newest = format!("run{:04}", runs - 1);
        assert_eq!(stands(&engine, &newest).0, "Water the beds");
        assert_eq!(known(home, &newest), Some(false));
        assert!(stands(&engine, "run0000").0.ends_with("18:05"));
        assert_eq!(known(home, "run0000"), None);
        // (The lists show it as soon as the server is there.)
        assert_eq!(stands(&engine, "told").0, "Garage code password is •••, do");
        drop(engine);
        // All are known, one is at work: it alone is looked at.
        let db = rusqlite::Connection::open(Paths::at(home).db_file()).unwrap();
        db.execute_batch(
            "UPDATE sessions SET info = replace(info, ' · 2026-10-12 18:05', ''),
               summary = replace(summary, ' · 2026-10-12 18:05', '');
             UPDATE sessions SET awake = id = 'run0007';
             DELETE FROM sessions WHERE id = 'own';
             INSERT OR REPLACE INTO meta(key, value) VALUES ('names_veiled', '1');",
        )
        .unwrap();
        drop(db);
        let engine = open(home, false).await;
        assert_eq!(reads(&engine), 1, "of {runs}");
        assert_eq!(known(home, "run0007"), Some(false));
        drop(engine);
        assert_eq!(reads(&open(home, false).await), 0, "of {runs}");
    }
    assert_eq!(first[0], first[1]);
    assert!(first[0] <= 310, "{first:?}");
}

/// Names, marks and passwords in names, in the end all as if the start had gone
/// over every chat. One that is stopped in the middle goes on with the next.
#[tokio::test]
async fn the_other_chats_are_settled_behind_the_open_port() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    long_used(home, 700).await;
    let unknown = || {
        let db = rusqlite::Connection::open(Paths::at(home).db_file()).unwrap();
        db.query_row(
            "SELECT count(*) FROM sessions WHERE awake IS NULL",
            [],
            |r| r.get::<_, usize>(0),
        )
        .unwrap()
    };
    let states = |home: &Path| {
        let db = rusqlite::Connection::open(Paths::at(home).db_file()).unwrap();
        db.query_row(
            "SELECT group_concat(internal, char(10)) FROM (SELECT internal FROM session_state ORDER BY id)",
            [],
            |r| r.get::<_, String>(0),
        )
        .unwrap()
    };
    let before = states(home);
    // This one is stopped before it is through.
    let engine = open(home, true).await;
    let began = Instant::now();
    while known(home, "own").is_none() {
        assert!(began.elapsed() < Duration::from_secs(30), "never began");
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    engine.0.stopping.store(true, SeqCst);
    tokio::time::sleep(Duration::from_millis(500)).await;
    let left = unknown();
    assert!((1..400).contains(&left), "{left}");
    assert_eq!(engine.0.store.kv_get("names_veiled").unwrap(), None);
    drop(engine);
    let engine = open(home, true).await;
    // It was listening before it was through.
    assert!(engine.0.store.unsettled.any());
    all_settled(&engine).await;
    for n in 0..700 {
        let id = format!("run{n:04}");
        assert_eq!(stands(&engine, &id).0, "Water the beds", "{id}");
        assert_eq!(known(home, &id), Some(false), "{id}");
    }
    let (title, preview) = stands(&engine, "own");
    assert_eq!(title, "Is ••• long enough?");
    assert_eq!(preview, "Why the lower bed. It is wet.");
    // The lists have it too, and nothing long was written again.
    let listed = engine.0.store.list_chat_summaries(false).unwrap();
    assert!(listed.iter().any(|i| i.title == title));
    assert!(states(home) == before, "the states were written");
}

/// Whoever asks for a chat gets it settled, once, however many ask.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chat_is_settled_before_anybody_reads_it() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    long_used(home, 330).await;
    let db = rusqlite::Connection::open(Paths::at(home).db_file()).unwrap();
    // It had a command in the background when the server stopped.
    let command = json!({"id": "bg_1", "what": "make beds"}).to_string();
    let set =
        "UPDATE session_state SET internal = json_set(internal, '$.commands', json_array(json(?1)))
               WHERE id = 'own'";
    assert_eq!(db.execute(set, [&command]).unwrap(), 1);
    drop(db);
    let engine = open(home, true).await;
    let readers: Vec<_> = (0..6)
        .map(|n| {
            let me = engine.0.clone();
            std::thread::spawn(move || match n % 2 {
                0 => me.rt("own").unwrap().st.lock().info.title.clone(),
                _ => me.store.get_session("own").unwrap().unwrap().0.title,
            })
        })
        .collect();
    for reader in readers {
        assert_eq!(reader.join().unwrap(), "Is ••• long enough?");
    }
    all_settled(&engine).await;
    let told = |engine: &Engine| {
        let said = serde_json::to_string(&engine.0.store.entries("own", 0).unwrap()).unwrap();
        said.matches("make beds").count()
    };
    assert_eq!(told(&engine), 1);
    let (_, internal) = engine.0.store.get_session("own").unwrap().unwrap();
    assert!(internal.commands.is_empty());
    assert_eq!(known(home, "own"), Some(false));
}

/// A helper had finished, and its report hadn't reached its chat, long before
/// the chats used last.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn what_an_old_chat_still_owes_is_done_behind_the_open_port() {
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    long_used(home, 330).await;
    let (engine, rt) = test_support::engine_in(home).await;
    let (lead, state) = chat(&rt, "lead".into(), 3);
    engine.0.store.put_session(&lead, &state).unwrap();
    let (mut helper, mut state) = chat(&rt, "helper".into(), 2);
    helper.kind = SessionKind::Subagent;
    helper.parent_id = Some("lead".into());
    helper.parent_call = Some("call".into());
    helper.helper_owner = Some(HelperOwner::Tessera);
    state.subagent = Some(crate::agents::SubagentSpec {
        name: "beds".into(),
        report_due: true,
        ..Default::default()
    });
    engine.0.store.put_session(&helper, &state).unwrap();
    drop((engine, rt));
    written_by_an_older_one(home);
    let engine = open(home, true).await;
    assert_eq!(known(home, "helper"), None, "or it was one of the first");
    let began = Instant::now();
    loop {
        let (_, state) = engine.0.store.get_session("helper").unwrap().unwrap();
        if !state.subagent.unwrap().report_due {
            break;
        }
        assert!(began.elapsed() < Duration::from_secs(30), "never reported");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    all_settled(&engine).await;
}

/// What no helper has any more is thrown away, by a list of all of them. One
/// with only some of them would throw away what the others still have.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn kept_work_is_looked_through_when_every_helper_is_known() {
    use crate::tools::file_object::DirectoryScope;
    let dir = tempfile::tempdir().unwrap();
    let home = dir.path();
    long_used(home, 330).await;
    let repo = tempfile::tempdir().unwrap();
    let top = crate::platform::canonicalize(repo.path()).unwrap();
    let git = |args: &[&str]| {
        let mut git = std::process::Command::new("git");
        git.arg("-C").arg(&top).args(["-c", "user.name=t"]);
        let done = git.args(["-c", "user.email=t@t"]).args(args).status();
        assert!(done.unwrap().success(), "git {args:?}");
    };
    git(&["init", "-q"]);
    git(&["commit", "--allow-empty", "-qm", "base"]);
    let kept = |name: &str| top.join(".git/refs/tessera/results").join(name).exists();
    let common = DirectoryScope::capture(&top.join(".git")).unwrap();
    let (engine, rt) = test_support::engine_in(home).await;
    // One among the chats used last, one long before them.
    for (id, used) in [("new", 9_000), ("old", 2)] {
        let (mut helper, mut state) = chat(&rt, id.into(), used);
        helper.kind = SessionKind::Subagent;
        state.subagent = Some(crate::agents::SubagentSpec {
            worktree: Some(crate::worktree::WorktreeState {
                repo_scope: Some(DirectoryScope::capture(&top).unwrap()),
                git_scope: Some(common.clone()),
                common_scope: Some(common.clone()),
                status: crate::worktree::WorktreeStatus::Pending,
                patch: Some(id.into()),
                result: Some("abc".into()),
                ..Default::default()
            }),
            ..Default::default()
        });
        engine.0.store.put_session(&helper, &state).unwrap();
    }
    for name in ["new", "old", "nobodys"] {
        git(&[
            "update-ref",
            &format!("refs/tessera/results/{name}"),
            "HEAD",
        ]);
    }
    drop((engine, rt));
    written_by_an_older_one(home);
    // One that doesn't get to all of them leaves everything alone.
    let engine = open(home, false).await;
    assert_eq!((known(home, "new"), known(home, "old")), (Some(true), None));
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert!(kept("new") && kept("old") && kept("nobodys"));
    drop(engine);
    // The next has a list of all, and so has every one after it.
    for left_over in ["nobodys", "nobodys either"] {
        let left_over = left_over.replace(' ', "-");
        git(&[
            "update-ref",
            &format!("refs/tessera/results/{left_over}"),
            "HEAD",
        ]);
        let engine = open(home, true).await;
        all_settled(&engine).await;
        let began = Instant::now();
        while kept(&left_over) {
            assert!(began.elapsed() < Duration::from_secs(30), "still there");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(kept("new") && kept("old"));
        engine.0.stopping.store(true, SeqCst);
    }
}

/// `awake` must not forget anything `settle` does: a debug build looks.
#[tokio::test]
#[should_panic(expected = "at rest")]
async fn a_chat_that_only_seems_to_rest_is_noticed() {
    let (engine, dir, rt) = test_support::engine().await;
    let (info, state) = chat(&rt, "one".into(), 1);
    engine.0.store.put_session(&info, &state).unwrap();
    let db = rusqlite::Connection::open(Paths::at(dir.path()).db_file()).unwrap();
    let set = "UPDATE session_state SET internal = json_set(internal, '$.claude_dependencies', json('true'))";
    db.execute(set, []).unwrap();
    let _ = engine.0.mark_interrupted(false);
}
