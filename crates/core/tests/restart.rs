//! A planned restart (an update) continues the chats it cut off, whatever
//! `resume_on_restart` says; a crash leaves interactive chats waiting, or
//! continues them all (`"all"`). Winding down first lets what runs finish and
//! starts nothing new. Nothing that began is done a second time.

mod common;

use std::time::Duration;

use common::*;
use serde_json::json;
use tessera_core::config::Paths;
use tessera_core::{Engine, EngineOptions};
use tessera_proto::*;

#[tokio::test]
async fn chats_cut_off_by_a_planned_restart_continue_by_themselves() {
    let h = harness(
        vec![
            Reply::Slow(Duration::from_secs(4), "late".into()),
            Reply::Text("Picked up again and finished.".into()),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    assert_eq!(s.permission, PermissionMode::Default, "an interactive chat");
    h.send(&s.id, "Reorganise the photo library").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    h.engine.shutdown().await;
    let file = Paths::at(h.dir.path())
        .data_dir
        .join("resume-after-restart.json");
    let listed = std::fs::read_to_string(&file).unwrap();
    assert!(listed.contains(&s.id), "{listed}");

    let engine = Engine::open(Paths::at(h.dir.path()), EngineOptions { scheduler: true })
        .await
        .unwrap();
    assert!(!file.exists(), "read once, then gone");
    let mut done = false;
    for _ in 0..200 {
        let v = engine
            .handle(
                Request::GetSession {
                    session_id: s.id.clone(),
                    since_seq: None,
                },
                None,
            )
            .await
            .unwrap();
        let snap: SessionSnapshot = serde_json::from_value(v).unwrap();
        let answered = snap.entries.iter().any(|e| {
            matches!(&e.body, EntryBody::Assistant { content, .. } if content.iter().any(|p| matches!(p, AssistantPart::Text { text } if text.contains("Picked up again"))))
        });
        if answered && snap.info.status == SessionStatus::Idle {
            done = true;
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    assert!(
        done,
        "the chat continued by itself after the planned restart"
    );
}

/// A command line used while the server is down marks what was cut off; the
/// server still goes on with it.
#[tokio::test]
async fn a_look_between_the_stop_and_the_start_changes_nothing() {
    let h = harness(
        vec![
            Reply::Slow(Duration::from_secs(4), "late".into()),
            text("Picked up again."),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "Reorganise the photo library").await;
    until("the request", async || h.mock.agent_requests().len() == 1).await;
    h.engine.shutdown().await;
    drop(
        Engine::open(Paths::at(h.dir.path()), EngineOptions { scheduler: false })
            .await
            .unwrap(),
    );
    let engine = Engine::open(Paths::at(h.dir.path()), EngineOptions { scheduler: true })
        .await
        .unwrap();
    says(&engine, &s.id, "Picked up again.").await;
}

/// The next start after the server was killed at this very moment: a second
/// engine on a copy of the data as it is now. The first one is stopped.
struct After {
    engine: Engine,
    _dir: tempfile::TempDir,
}

async fn killed(h: &Harness, prepare: impl FnOnce(&std::path::Path)) -> After {
    gone(&h.engine, h.dir.path(), prepare).await
}

async fn gone(
    engine: &Engine,
    from: &std::path::Path,
    prepare: impl FnOnce(&std::path::Path),
) -> After {
    let dir = tempfile::tempdir().unwrap();
    copy(from, dir.path());
    let sessions = serde_json::from_value::<Vec<SessionInfo>>(
        engine
            .handle(Request::ListSessions { archived: false }, None)
            .await
            .unwrap(),
    )
    .unwrap();
    wind(engine, 3600).await;
    for s in sessions {
        let _ = engine
            .handle(Request::Abort { session_id: s.id }, None)
            .await;
    }
    // The engine of the harness doesn't serve, so it never wrote this.
    #[cfg(target_os = "linux")]
    booted(
        dir.path(),
        std::fs::read_to_string("/proc/sys/kernel/random/boot_id")
            .unwrap()
            .trim(),
    );
    prepare(dir.path());
    let engine = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: true })
        .await
        .unwrap();
    After { engine, _dir: dir }
}

/// The start of the computer the last server ran in.
fn booted(dir: &std::path::Path, id: &str) {
    rusqlite::Connection::open(Paths::at(dir).db_file())
        .unwrap()
        .execute(
            "INSERT OR REPLACE INTO meta(key, value) VALUES ('boot', ?1)",
            [id],
        )
        .unwrap();
}

fn in_db(dir: &std::path::Path, count: &str) -> u32 {
    rusqlite::Connection::open(Paths::at(dir).db_file())
        .unwrap()
        .query_row(count, [], |r| r.get(0))
        .unwrap()
}

fn copy(from: &std::path::Path, to: &std::path::Path) {
    std::fs::create_dir_all(to).unwrap();
    for e in std::fs::read_dir(from).unwrap() {
        let e = e.unwrap();
        let (kind, to) = (e.file_type().unwrap(), to.join(e.file_name()));
        if kind.is_dir() {
            copy(&e.path(), &to);
        } else if kind.is_file() {
            let _ = std::fs::copy(e.path(), to);
        }
    }
}

async fn wind(engine: &Engine, hold_secs: u32) -> WindDown {
    let v = engine
        .handle(
            Request::WindDown {
                hold_secs,
                job: None,
            },
            None,
        )
        .await
        .unwrap();
    serde_json::from_value(v).unwrap()
}

/// The same from a command: one an agent runs, or one in a terminal.
async fn wind_from(engine: &Engine, job: &str, hold_secs: u32) -> WindDown {
    let ask = Request::WindDown {
        hold_secs,
        job: Some(job.into()),
    };
    serde_json::from_value(engine.handle(ask, None).await.unwrap()).unwrap()
}

/// Look every 100 ms, renewing the hold, until nothing works.
async fn at_rest(engine: &Engine) {
    for _ in 0..150 {
        if wind(engine, 60).await.running.is_empty() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("still working: {:?}", wind(engine, 60).await);
}

async fn snapshot(engine: &Engine, id: &str) -> SessionSnapshot {
    let v = engine
        .handle(
            Request::GetSession {
                session_id: id.into(),
                since_seq: None,
            },
            None,
        )
        .await
        .unwrap();
    serde_json::from_value(v).unwrap()
}

fn transcript(snap: &SessionSnapshot) -> String {
    snap.entries
        .iter()
        .map(|e| serde_json::to_string(&e.body).unwrap() + "\n")
        .collect()
}

/// Until the chat is idle and its history has `words`.
async fn says(engine: &Engine, id: &str, words: &str) -> SessionSnapshot {
    for _ in 0..300 {
        let snap = snapshot(engine, id).await;
        if snap.info.status == SessionStatus::Idle && transcript(&snap).contains(words) {
            return snap;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let snap = snapshot(engine, id).await;
    panic!(
        "`{words}` never came ({:?}):\n{}",
        snap.info.status,
        transcript(&snap)
    );
}

async fn say_to(engine: &Engine, id: &str, words: &str) {
    say(engine, id, words, Delivery::Auto).await;
}

async fn say(engine: &Engine, id: &str, words: &str, delivery: Delivery) {
    let send = Request::Send {
        client_id: None,
        voice: None,
        session_id: id.into(),
        content: vec![ContentPart::text(words)],
        delivery,
        attachments: Vec::new(),
    };
    engine.handle(send, None).await.unwrap();
}

/// The questions open on this chat's cards: board and ask.
async fn open_asks(engine: &Engine, id: &str) -> Vec<(String, String)> {
    let list = Request::ListBoards {
        session_id: Some(id.into()),
    };
    let boards = engine.handle(list, None).await.unwrap();
    serde_json::from_value::<Vec<tessera_proto::Whiteboard>>(boards)
        .unwrap()
        .into_iter()
        .filter_map(|b| b.ask.map(|a| (b.id, a.id)))
        .collect()
}

async fn until(what: &str, mut is: impl AsyncFnMut() -> bool) {
    for _ in 0..200 {
        if is().await {
            return;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    panic!("never: {what}");
}

fn lines(h: &Harness, file: &str) -> usize {
    std::fs::read_to_string(h.work.join(file)).map_or(0, |t| t.lines().count())
}

fn bash(command: &str) -> (String, serde_json::Value) {
    ("bash".into(), json!({ "command": command }))
}

fn text(t: &str) -> Reply {
    Reply::Text(t.into())
}

/// Asks in the default mode, and does nothing outside its folder.
const ASKED: &str = "echo sent >> sent.txt; git push --force nowhere main";

#[tokio::test]
async fn winding_down_lets_the_running_command_finish_and_starts_nothing_new() {
    let h = harness(
        vec![
            Reply::Tools(vec![
                bash("echo one >> ran.txt; sleep 1; echo end >> ended.txt"),
                bash("echo two >> second.txt"),
            ]),
            text("Both are done."),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "Run both").await;
    until("the first command runs", async || lines(&h, "ran.txt") == 1).await;
    let state = wind(&h.engine, 60).await;
    assert!(state.on);
    assert_eq!(state.running.len(), 1, "{state:?}");
    assert_eq!(state.running[0].session_id, s.id);
    assert!(!format!("{state:?}").contains("sleep"), "titles only");
    at_rest(&h.engine).await;
    assert_eq!(lines(&h, "ended.txt"), 1, "it ran to its end");
    let other = h.session().await;
    h.send(&other.id, "Something new").await;
    tokio::time::sleep(Duration::from_millis(700)).await;
    assert_eq!(lines(&h, "second.txt"), 0, "the next one waits");
    assert_eq!(h.mock.agent_requests().len(), 1, "and so does a new chat");
    let info = h.info(&s.id).await;
    assert_eq!(info.waiting.as_deref(), Some("Waiting for a restart"));

    // No restart after all.
    h.mock.push(text("And the new one."));
    assert!(!wind(&h.engine, 0).await.on);
    h.settle(&s.id).await;
    h.settle(&other.id).await;
    assert_eq!((lines(&h, "ran.txt"), lines(&h, "second.txt")), (1, 1));
    assert_eq!(h.info(&s.id).await.waiting, None);
}

#[tokio::test]
async fn a_hold_nobody_renews_lets_everything_go_on() {
    let h = harness(vec![text("Here I am.")], 100_000).await;
    let s = h.session().await;
    wind(&h.engine, 1).await;
    h.send(&s.id, "Are you there?").await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert_eq!(h.mock.agent_requests().len(), 0);
    says(&h.engine, &s.id, "Here I am.").await;
}

#[tokio::test]
async fn a_held_call_runs_once_after_the_restart_and_the_finished_one_not_again() {
    let h = harness(
        vec![
            Reply::Tools(vec![
                bash("echo one >> ran.txt; sleep 1"),
                bash("echo two >> second.txt"),
            ]),
            text("Both are done."),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "Run both").await;
    until("the first command runs", async || lines(&h, "ran.txt") == 1).await;
    at_rest(&h.engine).await;
    h.engine.shutdown().await;
    assert_eq!(lines(&h, "second.txt"), 0);
    let engine = Engine::open(Paths::at(h.dir.path()), EngineOptions { scheduler: true })
        .await
        .unwrap();
    let snap = says(&engine, &s.id, "Both are done.").await;
    assert_eq!((lines(&h, "ran.txt"), lines(&h, "second.txt")), (1, 1));
    let t = transcript(&snap);
    assert!(t.contains("completed: `bash`"), "{t}");
    assert!(
        t.contains("had not started; its result is from after the restart"),
        "{t}"
    );
    assert!(!t.contains("UNCERTAIN"), "{t}");
}

/// After a restart of the computer the network often comes later than Tessera:
/// also a chat somebody usually watches waits for its model then.
#[tokio::test]
async fn a_chat_that_goes_on_waits_for_a_model_that_comes_later() {
    let h = harness_agent(
        vec![Reply::Tools(vec![bash("echo one >> ran.txt; sleep 20")])],
        100_000,
        ALL,
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "Run it").await;
    until("the command runs", async || lines(&h, "ran.txt") == 1).await;
    assert_eq!(h.info(&s.id).await.permission, PermissionMode::Default);
    let free = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let later = free.local_addr().unwrap().to_string();
    drop(free);
    let after = killed(&h, |dir| {
        let config = dir.join("config.toml");
        let text = std::fs::read_to_string(&config).unwrap();
        let now = format!("http://{later}/v1");
        std::fs::write(&config, text.replace(&h.mock.url, &now)).unwrap();
    })
    .await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    let _model = Mock::start_at(vec![text("I looked first.")], &later).await;
    says(&after.engine, &s.id, "I looked first.").await;
}

#[tokio::test]
async fn a_command_cut_off_by_a_crash_is_uncertain_and_never_repeated() {
    let h = harness_agent(
        vec![Reply::Tools(vec![
            bash("echo one >> ran.txt; sleep 20; echo end >> ended.txt"),
            bash("echo two >> second.txt"),
        ])],
        100_000,
        "resume_on_restart = \"all\"",
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "Run both").await;
    until("the first command runs", async || lines(&h, "ran.txt") == 1).await;
    let after = killed(&h, |_| {}).await;
    h.mock.push(text("I looked first."));
    let snap = says(&after.engine, &s.id, "I looked first.").await;
    let t = transcript(&snap);
    assert!(
        t.contains("UNCERTAIN, it was running when the server stopped"),
        "{t}"
    );
    assert!(t.contains("was not started, nothing of it happened"), "{t}");
    assert!(t.contains("Not started: Tessera restarted"), "{t}");
    assert_eq!((lines(&h, "ran.txt"), lines(&h, "second.txt")), (1, 0));
}

/// When the power goes the last writes go with it, also that a step was done:
/// the agent hears that it may have done more than it can read.
#[tokio::test]
async fn after_a_power_cut_an_agent_hears_that_the_last_moments_may_be_missing() {
    for (boot, missing) in [(Some("another"), true), (None, false)] {
        let step = Reply::Tools(vec![bash("echo one >> ran.txt; sleep 20")]);
        let h = harness_agent(vec![step], 100_000, ALL).await;
        let s = h.session().await;
        h.send(&s.id, "Run it").await;
        until("the command runs", async || lines(&h, "ran.txt") == 1).await;
        let after = killed(&h, |dir| boot.into_iter().for_each(|id| booted(dir, id))).await;
        h.mock.push(text("I looked first."));
        let t = transcript(&says(&after.engine, &s.id, "I looked first.").await);
        let told = t.contains("you may have done more than this conversation shows");
        assert_eq!(told, missing, "{t}");
    }
}

#[tokio::test]
async fn after_a_power_cut_a_waiting_call_is_not_called_not_started() {
    let h = harness_agent(
        vec![Reply::Tools(vec![bash(ASKED)])],
        100_000,
        "resume_on_restart = \"all\"",
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "Send it").await;
    open_approval(&h.engine, &s.id).await;
    let after = killed(&h, |dir| booted(dir, "another")).await;
    h.mock.push(text("I looked first."));
    let t = transcript(&says(&after.engine, &s.id, "I looked first.").await);
    assert!(t.contains("UNCERTAIN"), "{t}");
    assert!(!t.contains("not started"), "{t}");
    assert_eq!(lines(&h, "sent.txt"), 0);
}

/// The second restart comes before the model has answered (an update that goes
/// back by itself, a crash right after the start).
#[tokio::test]
async fn a_second_restart_doesnt_turn_uncertain_into_completed() {
    for planned in [true, false] {
        let h = harness_agent(
            vec![Reply::Tools(vec![
                bash("echo one >> ran.txt; sleep 20"),
                bash("echo two >> second.txt"),
            ])],
            100_000,
            if planned { "" } else { ALL },
        )
        .await;
        let s = h.session().await;
        h.send(&s.id, "Run both").await;
        until("the first command runs", async || lines(&h, "ran.txt") == 1).await;
        let asked = h.mock.agent_requests().len();
        h.mock
            .push(Reply::Slow(Duration::from_secs(30), "late".into()));
        if planned {
            h.engine.shutdown().await;
        }
        let first = killed(&h, |_| {}).await;
        until("the model is asked again", async || {
            h.mock.agent_requests().len() > asked
        })
        .await;
        h.mock.push(text("I looked first."));
        if planned {
            first.engine.shutdown().await;
        }
        let after = gone(&first.engine, first._dir.path(), |_| {}).await;
        let t = transcript(&says(&after.engine, &s.id, "I looked first.").await);
        let last = &t[t.rfind("[Harness restarted]").unwrap()..];
        let cut = "cut off by an earlier restart, see its result: `bash`";
        assert_eq!(last.matches(cut).count(), 2, "{planned}: {last}");
        assert!(last.contains("Check the real state"), "{planned}: {last}");
        assert!(!last.contains("completed"), "{planned}: {last}");
    }
}

/// A chat in line for a local model that answers one at a time has not
/// started either.
#[tokio::test]
async fn a_chat_in_line_for_a_local_model_is_not_waited_for() {
    let mut h = harness(
        vec![
            Reply::Slow(Duration::from_secs(2), "First.".into()),
            text("Second."),
        ],
        100_000,
    )
    .await;
    let file = h.dir.path().join("config.toml");
    let config = std::fs::read_to_string(&file).unwrap();
    std::fs::write(&file, config.replace("parallel = 4", "parallel = 1")).unwrap();
    h.engine = Engine::open(Paths::at(h.dir.path()), EngineOptions { scheduler: false })
        .await
        .unwrap();
    let (first, second) = (h.session().await, h.session().await);
    h.send(&first.id, "One").await;
    until("the first asks", async || {
        h.mock.agent_requests().len() == 1
    })
    .await;
    h.send(&second.id, "Two").await;
    until("the second is in line", async || {
        h.info(&second.id).await.local_model_wait.is_some()
    })
    .await;
    at_rest(&h.engine).await;
    says(&h.engine, &first.id, "First.").await;
    assert_eq!(h.mock.agent_requests().len(), 1, "the second one waits");
    wind(&h.engine, 0).await;
    says(&h.engine, &second.id, "Second.").await;
}

/// Nor one whose plan's usage limit resets in an hour.
#[tokio::test]
async fn a_chat_that_waits_for_its_usage_limit_is_not_waited_for() {
    let limit = json!({"error": {"type": "usage_limit_reached", "message": "Limit reached", "resets_in_seconds": 3600}});
    let h = harness(vec![Reply::HttpJsonError(429, limit)], 100_000).await;
    let s = h.session().await;
    h.send(&s.id, "Go").await;
    until("it waits for the reset", async || {
        transcript(&snapshot(&h.engine, &s.id).await).contains("The usage limit is reached")
    })
    .await;
    at_rest(&h.engine).await;
}

async fn open_approval(engine: &Engine, id: &str) -> ApprovalRequest {
    let mut found = None;
    until("an approval", async || {
        found = snapshot(engine, id).await.approvals.first().cloned();
        found.is_some()
    })
    .await;
    found.unwrap()
}

/// Since when the chat waits for the person, as the lists say it.
async fn waits_since(engine: &Engine, id: &str) -> u64 {
    let mut since = None;
    until("its line to say that it waits", async || {
        let needs = snapshot(engine, id).await.info.now.needs;
        since = needs.first().map(|n| n.since);
        since.is_some()
    })
    .await;
    since.unwrap()
}

/// How long the results say that the person was waited for (ms).
fn waited(snap: &SessionSnapshot) -> u64 {
    let details = snap.entries.iter().filter_map(|e| match &e.body {
        EntryBody::ToolResult { details, .. } => details.as_ref(),
        _ => None,
    });
    details.filter_map(|d| d["waited_ms"].as_u64()).sum()
}

/// The running turn's clock, as the apps were told of it last.
fn clock(events: &mut tokio::sync::broadcast::Receiver<Event>) -> SessionInfo {
    let mut last = None;
    while let Ok(event) = events.try_recv() {
        if let Event::SessionUpdated { session } = event
            && session.waited_ms > 0
        {
            last = Some(session);
        }
    }
    last.expect("it waited")
}

async fn allow(engine: &Engine, id: &str, request: &str) {
    engine
        .handle(
            Request::RespondApproval {
                session_id: id.into(),
                request_id: request.into(),
                decision: ApprovalDecision::Allow,
            },
            None,
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn an_approval_waits_on_under_the_same_card_and_its_answer_counts_once() {
    let h = harness_agent(
        vec![Reply::Tools(vec![bash(ASKED)])],
        100_000,
        "resume_on_restart = \"all\"",
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "Send it").await;
    let card = open_approval(&h.engine, &s.id).await;
    let asked = waits_since(&h.engine, &s.id).await;
    let since = h.info(&s.id).await.now.since.unwrap();
    assert!(
        wind(&h.engine, 60).await.running.is_empty(),
        "waiting for the user is no work"
    );
    // Asked fifty minutes ago, as far as the next start can tell.
    let after = killed(&h, |dir| {
        let long_ago =
            "UPDATE session_state SET internal = json_set(internal, '$.asks[0].asked_at',
             json_extract(internal, '$.asks[0].asked_at') - 3000000);
             UPDATE entries SET ts = ts - 3000000;";
        let db = rusqlite::Connection::open(Paths::at(dir).db_file()).unwrap();
        db.execute_batch(long_ago).unwrap();
    })
    .await;
    let mut events = after.engine.subscribe();
    let again = open_approval(&after.engine, &s.id).await;
    assert_eq!(again.id, card.id);
    assert_eq!(waits_since(&after.engine, &s.id).await, asked);
    tokio::time::sleep(Duration::from_millis(300)).await;
    let mut shown = 0;
    while let Ok(event) = events.try_recv() {
        shown += u32::from(matches!(event, Event::ApprovalRequested { .. }));
    }
    assert_eq!(shown, 1, "its age is news once a minute, not all at once");
    assert_eq!(again.summary, card.summary);
    assert_eq!(lines(&h, "sent.txt"), 0);
    h.mock.push(text("Sent."));
    allow(&after.engine, &s.id, &card.id).await;
    let snap = says(&after.engine, &s.id, "Sent.").await;
    assert_eq!(lines(&h, "sent.txt"), 1);
    assert!(snap.approvals.is_empty());
    // All that time was the person's: the turn's clock stood still, and the
    // result says for how long.
    let person = 3_000_000..3_060_000;
    assert!(person.contains(&waited(&snap)), "{}", waited(&snap));
    let info = clock(&mut events);
    assert!(person.contains(&info.waited_ms), "{}", info.waited_ms);
    assert_eq!(info.now.since, Some(since + info.waited_ms), "one clock");
}

/// What a chat asks, in the list of notifications.
async fn asked_in_the_list(engine: &Engine) -> Vec<UserNotification> {
    let list = Request::ListNotificationInbox;
    let list = engine.handle(list, None).await.unwrap();
    let mut list: Vec<UserNotification> = serde_json::from_value(list).unwrap();
    list.retain(|n| n.kind == "approval");
    list
}

/// One question is one entry and rings once, also when it is asked again after
/// the restart. A chat that doesn't go on asks nothing any more.
#[tokio::test]
async fn a_question_over_a_restart_rings_once_and_goes_when_it_is_answered() {
    let board = json!({"action": "ask", "prompt": "Which colour?", "input": "choice", "options": ["Red", "Blue"]});
    for (call, goes_on) in [
        (bash(ASKED), true),
        (("whiteboard".into(), board), true),
        (bash(ASKED), false),
    ] {
        let resume = if goes_on { ALL } else { "" };
        let h = harness_agent(vec![Reply::Tools(vec![call.clone()])], 100_000, resume).await;
        let s = h.session().await;
        h.send(&s.id, "Go ahead").await;
        until("its entry", async || {
            asked_in_the_list(&h.engine).await.len() == 1
        })
        .await;
        let entry = asked_in_the_list(&h.engine).await.remove(0);
        // Looked at, not answered.
        let ids = vec![entry.id];
        let read = Request::SeenNotifications {
            ids,
            session_id: None,
        };
        h.engine.handle(read, None).await.unwrap();
        let after = killed(&h, |_| {}).await;
        let mut events = after.engine.subscribe();
        if !goes_on {
            assert_eq!(asked_in_the_list(&after.engine).await, []);
            continue;
        }
        // Longer than a question waits until it is told of.
        tokio::time::sleep(Duration::from_millis(3500)).await;
        let list = asked_in_the_list(&after.engine).await;
        let same: Vec<_> = list
            .iter()
            .map(|n| (n.id, n.seen, n.repeat_count))
            .collect();
        assert_eq!(same, [(entry.id, true, entry.repeat_count)], "{list:?}");
        while let Ok(event) = events.try_recv() {
            assert!(!matches!(event, Event::Notification { .. }), "{event:?}");
        }
        h.mock.push(text("Done."));
        if call.0 == "whiteboard" {
            let (id, ask_id) = open_asks(&after.engine, &s.id).await.remove(0);
            let answer = AskAnswer::Choice { index: 1 };
            let answer = Request::AnswerBoard { id, ask_id, answer };
            after.engine.handle(answer, None).await.unwrap();
        } else {
            let card = open_approval(&after.engine, &s.id).await;
            allow(&after.engine, &s.id, &card.id).await;
        }
        until(&format!("the entry of {} is gone", call.0), async || {
            asked_in_the_list(&after.engine).await.is_empty()
        })
        .await;
    }
}

/// An update stops the server on purpose, and its process drops what still
/// waits: that answers nothing. The next start asks since when it was asked
/// first, under the same entry.
#[tokio::test]
async fn a_question_over_a_planned_stop_keeps_its_time_and_its_entry() {
    let h = harness_agent(vec![Reply::Tools(vec![bash(ASKED)])], 100_000, "").await;
    let s = h.session().await;
    h.engine.shutdown().await;
    let (dir, id) = (h.dir.path().to_path_buf(), s.id.clone());
    let open = async |dir: &std::path::Path| {
        Engine::open(Paths::at(dir), EngineOptions { scheduler: true })
            .await
            .unwrap()
    };
    let (asked, entry) = tokio::task::spawn_blocking(move || {
        let server = tokio::runtime::Runtime::new().unwrap();
        let before = server.block_on(async {
            let engine = open(&dir).await;
            say_to(&engine, &id, "Send it").await;
            let asked = waits_since(&engine, &id).await;
            until("its entry", async || {
                asked_in_the_list(&engine).await.len() == 1
            })
            .await;
            let entry = asked_in_the_list(&engine).await.remove(0).id;
            engine.shutdown().await;
            (asked, entry)
        });
        server.shutdown_timeout(Duration::from_secs(5));
        before
    })
    .await
    .unwrap();
    let engine = open(h.dir.path()).await;
    open_approval(&engine, &s.id).await;
    assert_eq!(waits_since(&engine, &s.id).await, asked);
    // Longer than a question waits until it is told of.
    tokio::time::sleep(Duration::from_millis(3500)).await;
    let list = asked_in_the_list(&engine).await;
    assert_eq!(list.iter().map(|n| n.id).collect::<Vec<_>>(), [entry]);
}

#[tokio::test]
async fn a_yes_given_while_winding_down_still_counts_after_the_restart() {
    let h = harness_agent(
        vec![Reply::Tools(vec![bash(ASKED)])],
        100_000,
        "resume_on_restart = \"all\"",
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "Send it").await;
    let card = open_approval(&h.engine, &s.id).await;
    wind(&h.engine, 60).await;
    allow(&h.engine, &s.id, &card.id).await;
    until("the card is gone", async || {
        let now = snapshot(&h.engine, &s.id).await;
        now.approvals.is_empty() && now.info.status == SessionStatus::Running
    })
    .await;
    at_rest(&h.engine).await;
    assert_eq!(lines(&h, "sent.txt"), 0, "allowed, not begun");
    let after = killed(&h, |_| {}).await;
    h.mock.push(text("Sent."));
    let mut cards = after.engine.subscribe();
    says(&after.engine, &s.id, "Sent.").await;
    assert_eq!(lines(&h, "sent.txt"), 1);
    while let Ok(e) = cards.try_recv() {
        assert!(!matches!(e, Event::ApprovalRequested { .. }), "asked twice");
    }
}

#[tokio::test]
async fn a_question_stays_on_its_card_over_a_restart() {
    let h = harness_agent(
        vec![Reply::Tools(vec![(
            "whiteboard".into(),
            json!({"action": "ask", "prompt": "Which colour?", "input": "choice", "options": ["Red", "Blue"]}),
        )])],
        100_000,
        "resume_on_restart = \"all\"",
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "Ask me").await;
    let open = async |engine: &Engine| open_asks(engine, &s.id).await;
    until("the question", async || open(&h.engine).await.len() == 1).await;
    let before = open(&h.engine).await;
    let asked = waits_since(&h.engine, &s.id).await;
    let first = std::time::Instant::now();
    let mut after = killed(&h, |_| {}).await;
    // However often: a chat that waits doesn't bring the server down.
    // (Every other time before it has asked again.)
    let mut open_for = 0;
    for n in 0..5 {
        tokio::time::sleep(Duration::from_millis(400 * (n % 2))).await;
        if n % 2 == 1 {
            assert_eq!(waits_since(&after.engine, &s.id).await, asked);
        }
        open_for = first.elapsed().as_millis() as u64;
        after = gone(&after.engine, after._dir.path(), |_| {}).await;
    }
    h.mock.push(text("Blue it is."));
    assert_eq!(open(&after.engine).await, before);
    let mut events = after.engine.subscribe();
    // At once, maybe before the chat has asked again.
    after
        .engine
        .handle(
            Request::AnswerBoard {
                id: before[0].0.clone(),
                ask_id: before[0].1.clone(),
                answer: AskAnswer::Choice { index: 1 },
            },
            None,
        )
        .await
        .unwrap();
    let snap = says(&after.engine, &s.id, "Blue it is.").await;
    let out = &tool_results(&snap.entries)[0];
    assert!(out.2.contains("Blue") && !out.1, "{out:?}");
    assert!(open(&after.engine).await.is_empty());
    // Waiting is no work, over however many starts, and it is counted once.
    let open = open_for..=first.elapsed().as_millis() as u64 + 1_000;
    for waited in [waited(&snap), clock(&mut events).waited_ms] {
        assert!(open.contains(&waited), "{waited} of {open:?}");
    }
}

/// The server may end between the two: the answer is written down first, only
/// then its card is taken away.
#[tokio::test]
async fn an_answer_nobody_waits_for_is_kept_before_its_card_goes() {
    let ask = json!({"action": "ask", "prompt": "Which colour?", "input": "choice", "options": ["Red", "Blue"]});
    let h = harness(
        vec![Reply::Tools(vec![("whiteboard".into(), ask)])],
        100_000,
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "Ask me").await;
    until("the question", async || {
        open_asks(&h.engine, &s.id).await.len() == 1
    })
    .await;
    let after = killed(&h, |dir| {
        rusqlite::Connection::open(Paths::at(dir).db_file())
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER answer_first BEFORE DELETE ON boards
                 WHEN NOT EXISTS (SELECT 1 FROM session_queues WHERE data LIKE '%My answer: Blue%')
                   AND NOT EXISTS (SELECT 1 FROM entries WHERE body LIKE '%My answer: Blue%')
                 BEGIN SELECT RAISE(ABORT, 'the answer is not written yet'); END",
            )
            .unwrap();
    })
    .await;
    h.mock.push(text("Blue it is."));
    let (board, ask) = open_asks(&after.engine, &s.id).await.remove(0);
    let answer = Request::AnswerBoard {
        id: board,
        ask_id: ask,
        answer: AskAnswer::Choice { index: 1 },
    };
    after.engine.handle(answer.clone(), None).await.unwrap();
    let twice = after.engine.handle(answer, None).await;
    assert!(twice.is_err(), "it counts once: {twice:?}");
    let t = transcript(&says(&after.engine, &s.id, "Blue it is.").await);
    assert_eq!(t.matches("My answer: Blue").count(), 1, "{t}");
    assert!(open_asks(&after.engine, &s.id).await.is_empty());
}

/// A message in the chat closes a question that waits, so also one whose turn
/// is gone, be it one that had waited for the turn's end and is sent now; and
/// one sent in the last moment is read before the question comes back.
#[tokio::test]
async fn words_answer_a_question_from_before_the_restart() {
    for (sent, resume) in [("after it", ""), ("from the queue", ""), ("in time", ALL)] {
        let words = "The blue one, please";
        let ask = json!({"action": "ask", "prompt": "Which colour?", "input": "choice", "options": ["Red", "Blue"]});
        let ask = Reply::Tools(vec![("whiteboard".into(), ask)]);
        let h = harness_agent(vec![ask], 100_000, resume).await;
        let s = h.session().await;
        h.send(&s.id, "Ask me").await;
        until("the question", async || {
            open_asks(&h.engine, &s.id).await.len() == 1
        })
        .await;
        match sent {
            "in time" => h.steer(&s.id, words).await,
            "from the queue" => say(&h.engine, &s.id, words, Delivery::FollowUp).await,
            _ => {}
        }
        let after = killed(&h, |_| {}).await;
        h.mock.clear();
        h.mock.push(text("Blue it is."));
        if sent != "in time" {
            assert_eq!(open_asks(&after.engine, &s.id).await.len(), 1);
        }
        match sent {
            "after it" => say_to(&after.engine, &s.id, words).await,
            "from the queue" => {
                let now = Request::InterruptQueued {
                    session_id: s.id.clone(),
                    index: 0,
                    id: None,
                };
                after.engine.handle(now, None).await.unwrap();
            }
            _ => {}
        }
        let t = transcript(&says(&after.engine, &s.id, "Blue it is.").await);
        assert_eq!(t.matches(words).count(), 1, "{t}");
        let open = open_asks(&after.engine, &s.id).await;
        assert!(open.is_empty(), "sent {sent}: {open:?}\n{t}");
    }
}

#[tokio::test]
async fn helpers_go_on_after_a_crash_and_report_once() {
    let h = harness_agent(
        vec![
            Reply::Tools(vec![(
                "agent".into(),
                json!({"tasks": [{"name": "count", "prompt": "<COUNT>"}]}),
            )]),
            text("A helper is on it."),
        ],
        100_000,
        "resume_on_restart = \"all\"",
    )
    .await;
    h.mock.route(
        "<COUNT>",
        Reply::Tools(vec![bash("echo x >> helper.txt; sleep 20")]),
    );
    let s = h.session().await;
    h.send(&s.id, "Have it counted").await;
    until("the helper's command", async || {
        lines(&h, "helper.txt") == 1
    })
    .await;
    let after = killed(&h, |_| {}).await;
    h.mock.route("<COUNT>", text("There are seven."));
    h.mock.push(text("Seven, says the helper."));
    let snap = says(&after.engine, &s.id, "Seven, says the helper.").await;
    let t = transcript(&snap);
    assert_eq!(t.matches("[Report from subagent").count(), 1, "{t}");
    assert_eq!(lines(&h, "helper.txt"), 1);
}

const ALL: &str = "resume_on_restart = \"all\"";

#[tokio::test]
async fn a_call_that_waited_for_two_helpers_gets_both_reports() {
    let h = harness_agent(
        vec![Reply::Tools(vec![(
            "agent".into(),
            json!({"wait": true, "tasks": [
                {"name": "quick", "prompt": "<QUICK>"},
                {"name": "slow", "prompt": "<SLOW>"},
            ]}),
        )])],
        100_000,
        ALL,
    )
    .await;
    h.mock.route("<QUICK>", text("Quick found seven."));
    h.mock.route(
        "<SLOW>",
        Reply::Tools(vec![bash("echo x >> slow.txt; sleep 20")]),
    );
    let s = h.session().await;
    h.send(&s.id, "Have both looked at").await;
    until("the slow one's command", async || {
        lines(&h, "slow.txt") == 1
    })
    .await;
    until("the quick one's end", async || {
        in_db(
            h.dir.path(),
            "SELECT count(*) FROM session_state WHERE json_extract(internal, '$.subagent.name') = 'quick'
             AND json_extract(internal, '$.attempts[0].outcome') = 'Completed'",
        ) == 1
    })
    .await;
    let asked = h.mock.agent_requests().len();
    // Twice: the wait itself is cut off too.
    let first = killed(&h, |_| {}).await;
    h.mock.route(
        "<SLOW>",
        Reply::Tools(vec![bash("echo y >> slow.txt; sleep 20")]),
    );
    until("the slow one's next command", async || {
        lines(&h, "slow.txt") == 2
    })
    .await;
    let after = gone(&first.engine, first._dir.path(), |_| {}).await;
    h.mock.route(
        "<SLOW>",
        Reply::Slow(Duration::from_millis(700), "Slow found eight.".into()),
    );
    h.mock.push(text("Seven and eight."));
    let snap = says(&after.engine, &s.id, "Seven and eight.").await;
    let t = transcript(&snap);
    let results = tool_results(&snap.entries);
    assert_eq!(results.len(), 1, "{t}");
    assert!(results[0].2.contains("Quick found seven."), "{t}");
    assert_eq!(t.matches("Quick found seven.").count(), 1, "{t}");
    assert_eq!(t.matches("Slow found eight.").count(), 1, "{t}");
    assert_eq!(lines(&h, "slow.txt"), 2);
    // The slow one's steps and one of the chat's, with both reports in it.
    let since = h.mock.agent_requests().split_off(asked);
    assert_eq!(since.len(), 3, "{since:?}");
    assert!(since[2].to_string().contains("Slow found eight."));
}

/// The user's words come before a wait for helpers, whichever comes first:
/// they or the restart. The helper goes on, and its report arrives once.
#[tokio::test]
async fn words_end_a_wait_for_a_helper_over_a_restart() {
    for before in [true, false] {
        let h = harness_agent(
            vec![Reply::Tools(vec![(
                "agent".into(),
                json!({"wait": true, "tasks": [{"name": "slow", "prompt": "<SLOW>"}]}),
            )])],
            100_000,
            ALL,
        )
        .await;
        let works = "echo x >> slow.txt; until [ -e go ]; do sleep 0.1; done";
        h.mock.route("<SLOW>", Reply::Tools(vec![bash(works)]));
        let s = h.session().await;
        h.send(&s.id, "Have it looked at").await;
        until("the helper's command", async || lines(&h, "slow.txt") == 1).await;
        let answered = async |engine: &Engine| {
            h.mock.push(text("Still looking."));
            say(engine, &s.id, "How far is it?", Delivery::Steer).await;
            until("an answer before the report", async || {
                transcript(&snapshot(engine, &s.id).await).contains("Still looking.")
            })
            .await;
        };
        if before {
            answered(&h.engine).await;
        }
        let after = killed(&h, |_| {}).await;
        h.mock.route("<SLOW>", Reply::Tools(vec![bash(works)]));
        until("it goes on", async || lines(&h, "slow.txt") == 2).await;
        if !before {
            answered(&after.engine).await;
        }
        h.mock.route("<SLOW>", text("Slow found eight."));
        h.mock.push(text("Eight, then."));
        std::fs::write(h.work.join("go"), "").unwrap();
        let t = transcript(&says(&after.engine, &s.id, "Eight, then.").await);
        assert_eq!(t.matches("Slow found eight.").count(), 1, "{before}: {t}");
        assert_eq!(t.matches("How far is it?").count(), 1, "{before}: {t}");
        assert_eq!(lines(&h, "slow.txt"), 2, "{before}");
    }
}

async fn forge(h: &Harness) -> Bot {
    let bot = json!({
        "id": "", "name": "Forge", "handle": "", "avatar": "", "color": "",
        "role": "builds", "personality": "", "instructions": "", "model": null,
        "thinking": null, "permission": "auto", "tools": "coding", "allowed_tools": [],
        "cwd": h.work.display().to_string(), "own_memory": true, "share_user_profile": true,
        "can_message": [], "created_at": 0, "updated_at": 0,
    });
    let bot = serde_json::from_value(bot).unwrap();
    let v = h.engine.handle(Request::SaveBot { bot }, None).await;
    serde_json::from_value(v.unwrap()).unwrap()
}

async fn never_asks(engine: &Engine, id: &str) {
    let auto = Request::UpdateSession {
        session_id: id.into(),
        title: None,
        model: None,
        thinking: None,
        permission: Some(PermissionMode::Auto),
        pinned: None,
        archived: None,
        cwd: None,
        members: None,
        fast: None,
        subagents: None,
    };
    engine.handle(auto, None).await.unwrap();
}

#[tokio::test]
async fn a_bot_at_work_for_a_chat_goes_on_and_its_answer_arrives_once() {
    for wait in [true, false] {
        let h = harness_agent(vec![], 100_000, ALL).await;
        forge(&h).await;
        let s = h.session().await;
        never_asks(&h.engine, &s.id).await;
        h.mock.route(
            "is main green",
            Reply::Tools(vec![(
                "message_bot".into(),
                json!({"bot": "@forge", "message": "FORGE check main.", "wait": wait}),
            )]),
        );
        if !wait {
            h.mock.route("is main green", text("Asked."));
        }
        h.mock.route(
            "FORGE check",
            Reply::Tools(vec![bash("echo x >> forge.txt; sleep 20")]),
        );
        h.send(&s.id, "is main green?").await;
        until("the bot's command", async || lines(&h, "forge.txt") == 1).await;
        let after = killed(&h, |_| {}).await;
        h.mock.route(
            "FORGE check",
            Reply::Slow(
                Duration::from_millis(500),
                "Main is green: 21 passed.".into(),
            ),
        );
        h.mock.route("is main green", text("Forge says green."));
        let snap = says(&after.engine, &s.id, "Forge says green.").await;
        let t = transcript(&snap);
        assert_eq!(
            t.matches("Main is green: 21 passed.").count(),
            1,
            "{wait}: {t}"
        );
        assert_eq!(t.matches("[Reply from @forge").count(), 1, "{wait}: {t}");
        assert_eq!(lines(&h, "forge.txt"), 1);
    }
}

/// The same after the user's words ended the wait for it.
#[tokio::test]
async fn a_bot_nobody_waits_for_any_more_answers_once_after_a_restart() {
    let h = harness_agent(vec![], 100_000, ALL).await;
    forge(&h).await;
    let s = h.session().await;
    never_asks(&h.engine, &s.id).await;
    let ask = json!({"bot": "@forge", "message": "FORGE check main.", "wait": true});
    let ask = Reply::Tools(vec![("message_bot".into(), ask)]);
    h.mock.route("is main green", ask);
    let runs = Reply::Tools(vec![bash("echo x >> forge.txt; sleep 20")]);
    h.mock.route("FORGE check", runs);
    h.send(&s.id, "is main green?").await;
    until("the bot's command", async || lines(&h, "forge.txt") == 1).await;
    h.mock.route("is main green", text("Forge still looks."));
    h.steer(&s.id, "How far is it?").await;
    says(&h.engine, &s.id, "Forge still looks.").await;
    let after = killed(&h, |_| {}).await;
    h.mock
        .route("FORGE check", text("Main is green: 21 passed."));
    h.mock.route("is main green", text("Forge says green."));
    let t = transcript(&says(&after.engine, &s.id, "Forge says green.").await);
    let answers = t.matches("Main is green: 21 passed.").count();
    assert_eq!(answers, 1, "{t}");
    assert_eq!(lines(&h, "forge.txt"), 1);
}

/// The chat's state was changed by hand here: a start has to look at it, as
/// after an older version.
fn nobody_knows_of(db: &rusqlite::Connection, chat: &str) {
    let changed = db.execute("UPDATE sessions SET awake = NULL WHERE id = ?1", [chat]);
    assert_eq!(changed.unwrap(), 1);
}

/// The bots whose turn for a chat is over, as far as the disk knows.
const ANSWERED: &str = "SELECT count(*) FROM session_state t JOIN sessions s ON s.id = t.id
    WHERE json_extract(t.internal, '$.asked_by.done') AND json_extract(s.info, '$.status') = 'idle'";

/// From the moment the bot's turn is over nothing more reaches the disk, as if
/// the server had been killed right then, before the answer was in the chat.
fn goes_after_the_bots_turn(dir: &std::path::Path) {
    let mut all = String::new();
    for table in ["sessions", "session_state", "session_queues", "entries"] {
        for change in ["INSERT", "UPDATE", "DELETE"] {
            all.push_str(&format!(
                "CREATE TRIGGER gone_{table}_{change} BEFORE {change} ON {table}
                 WHEN ({ANSWERED}) > 0 BEGIN SELECT RAISE(IGNORE); END;"
            ));
        }
    }
    let db = rusqlite::Connection::open(Paths::at(dir).db_file()).unwrap();
    db.execute_batch(&all).unwrap();
}

fn writes_again(dir: &std::path::Path) {
    let db = rusqlite::Connection::open(Paths::at(dir).db_file()).unwrap();
    let drops: Vec<String> = db
        .prepare("SELECT 'DROP TRIGGER ' || name FROM sqlite_master WHERE name LIKE 'gone_%'")
        .unwrap()
        .query_map([], |r| r.get(0))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(drops.len(), 12);
    db.execute_batch(&drops.join(";")).unwrap();
}

/// The second stop comes between the end of the bot's turn and its answer's
/// arrival in the chat, which has long gone on waiting for a message.
#[tokio::test]
async fn a_bots_answer_arrives_after_two_restarts() {
    let h = harness_agent(vec![], 100_000, ALL).await;
    forge(&h).await;
    let s = h.session().await;
    never_asks(&h.engine, &s.id).await;
    let ask = json!({"bot": "@forge", "message": "FORGE check main.", "wait": true});
    let ask = Reply::Tools(vec![("message_bot".into(), ask)]);
    h.mock.route("is main green", ask);
    let runs = Reply::Tools(vec![bash("echo x >> forge.txt; sleep 20")]);
    h.mock.route("FORGE check", runs);
    h.send(&s.id, "is main green?").await;
    until("the bot's command", async || lines(&h, "forge.txt") == 1).await;
    let first = killed(&h, |dir| {
        goes_after_the_bots_turn(dir);
        h.mock
            .route("FORGE check", text("Main is green: 21 passed."));
    })
    .await;
    let dir = first._dir.path();
    until("the bot's turn is over", async || in_db(dir, ANSWERED) == 1).await;
    let after = gone(&first.engine, dir, |dir| {
        writes_again(dir);
        h.mock.route("is main green", text("Forge says green."));
        h.mock.route("is main green", text("Forge says green."));
    })
    .await;
    says(&after.engine, &s.id, "Forge says green.").await;
    let t = transcript(&says(&after.engine, &s.id, "Main is green: 21 passed.").await);
    let answers = t.matches("Main is green: 21 passed.").count();
    assert_eq!(answers, 1, "{t}");
    assert_eq!(lines(&h, "forge.txt"), 1);
}

/// A branch of the bot's chat, made while it works for another one, is a chat
/// of its own: what is said in it goes to nobody else.
#[tokio::test]
async fn a_branch_of_a_bots_chat_doesnt_answer_for_it_after_a_restart() {
    let h = harness_agent(vec![], 100_000, ALL).await;
    forge(&h).await;
    let s = h.session().await;
    never_asks(&h.engine, &s.id).await;
    let ask = json!({"bot": "@forge", "message": "FORGE check main."});
    let ask = Reply::Tools(vec![("message_bot".into(), ask)]);
    h.mock.route("is main green", ask);
    h.mock.route("is main green", text("Asked."));
    let done = std::sync::Arc::new(tokio::sync::Notify::new());
    let green = Reply::Gate("Main is green: 21 passed.".into(), done.clone());
    h.mock.route("FORGE check", green);
    h.send(&s.id, "is main green?").await;
    let asked = says(&h.engine, &s.id, "Asked.").await;
    let bots_chat = (asked.entries.iter())
        .find_map(|e| match &e.body {
            EntryBody::ToolResult { details, .. } => details.as_ref()?["session_id"].as_str(),
            _ => None,
        })
        .unwrap()
        .to_string();
    let branch = Request::ForkSession {
        session_id: bots_chat,
        at_seq: None,
    };
    let branch = h.engine.handle(branch, None).await.unwrap();
    let branch: SessionInfo = serde_json::from_value(branch).unwrap();
    h.mock.route("is main green", text("Forge says green."));
    done.notify_one();
    says(&h.engine, &s.id, "Forge says green.").await;
    h.mock.route("FORGE check", text("Nobody else hears it."));
    say_to(&h.engine, &branch.id, "between us").await;
    says(&h.engine, &branch.id, "Nobody else hears it.").await;
    // One an older version made still says for whom the bot was at work then.
    let work = json!({"session_id": s.id, "call_id": "call", "since": 1, "from_seq": 0});
    let copied =
        json!({"work": work, "depth": 1, "approvals_on": s.id, "waits": false, "done": true});
    for older in [false, true] {
        let after = killed(&h, |dir| {
            if older {
                let db = rusqlite::Connection::open(Paths::at(dir).db_file()).unwrap();
                let set = "UPDATE session_state SET internal = json_set(internal, '$.asked_by', json(?1)) WHERE id = ?2";
                let changed = db.execute(set, [copied.to_string(), branch.id.clone()]);
                assert_eq!(changed.unwrap(), 1);
                nobody_knows_of(&db, &branch.id);
            }
        })
        .await;
        tokio::time::sleep(Duration::from_secs(1)).await;
        let t = transcript(&snapshot(&after.engine, &s.id).await);
        assert!(!t.contains("Nobody else hears it."), "{older}: {t}");
        assert_eq!(t.matches("[Reply from @forge").count(), 1, "{older}: {t}");
    }
}

/// Its bot was removed just before the server stopped: the chat says so, and
/// doesn't look at work for ever.
#[tokio::test]
async fn a_chat_whose_bot_is_gone_comes_to_rest() {
    let h = harness_agent(
        vec![Reply::Tools(vec![bash("echo one >> ran.txt; sleep 20")])],
        100_000,
        ALL,
    )
    .await;
    let bot = forge(&h).await;
    let new = Request::CreateSession {
        cwd: Some(h.work.display().to_string()),
        model: None,
        title: None,
        bot_id: Some(bot.id),
        private: false,
        lean: false,
    };
    let v = h.engine.handle(new, None).await.unwrap();
    let s: SessionInfo = serde_json::from_value(v).unwrap();
    h.send(&s.id, "Run it").await;
    until("the command runs", async || lines(&h, "ran.txt") == 1).await;
    let after = killed(&h, |dir| {
        rusqlite::Connection::open(Paths::at(dir).db_file())
            .unwrap()
            .execute("DELETE FROM bots", [])
            .unwrap();
    })
    .await;
    until("it says why", async || {
        let snap = snapshot(&after.engine, &s.id).await;
        snap.info.status != SessionStatus::Running
            && transcript(&snap).contains("a bot that was removed")
    })
    .await;
}

#[tokio::test]
async fn a_report_that_was_done_but_not_delivered_is_delivered_once() {
    let h = harness_agent(
        vec![
            Reply::Tools(vec![(
                "agent".into(),
                json!({"tasks": [{"name": "count", "prompt": "<COUNT>"}]}),
            )]),
            text("A helper is on it."),
            text("Seven, says the helper."),
        ],
        100_000,
        ALL,
    )
    .await;
    h.mock.route(
        "<COUNT>",
        Reply::Slow(Duration::from_millis(500), "There are seven.".into()),
    );
    let s = h.session().await;
    h.send(&s.id, "Have it counted").await;
    says(&h.engine, &s.id, "Seven, says the helper.").await;
    // As if the server had gone just before (or, with the report kept, just
    // after) it was handed over.
    for arrived in [false, true] {
        let after = killed(&h, |dir| {
            let db = rusqlite::Connection::open(Paths::at(dir).db_file()).unwrap();
            let changed = db
                .execute(
                    "UPDATE session_state SET internal = json_set(internal, '$.subagent.report_due', json('true'))
                     WHERE json_extract(internal, '$.subagent.name') = 'count'",
                    [],
                )
                .unwrap();
            assert_eq!(changed, 1);
            let helper = "SELECT id FROM session_state WHERE internal LIKE '%report_due%'";
            let helper: String = db.query_row(helper, [], |r| r.get(0)).unwrap();
            nobody_knows_of(&db, &helper);
            if !arrived {
                let from: u64 = db
                    .query_row(
                        "SELECT seq FROM entries WHERE session_id = ?1 AND body LIKE '%[Report from%'",
                        [&s.id],
                        |r| r.get(0),
                    )
                    .unwrap();
                db.execute(
                    "DELETE FROM entries WHERE session_id = ?1 AND seq >= ?2",
                    rusqlite::params![s.id, from],
                )
                .unwrap();
                db.execute(
                    "UPDATE sessions SET info = json_set(info, '$.last_seq', ?2) WHERE id = ?1",
                    rusqlite::params![s.id, from - 1],
                )
                .unwrap();
            }
        })
        .await;
        if !arrived {
            h.mock.push(text("Seven, says the helper."));
        }
        let snap = says(&after.engine, &s.id, "Seven, says the helper.").await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        let t = transcript(&snap);
        assert_eq!(t.matches("There are seven.").count(), 1, "{arrived}: {t}");
        let due = in_db(
            after._dir.path(),
            "SELECT count(*) FROM session_state WHERE internal LIKE '%report_due%'",
        );
        assert_eq!(due, 0, "{arrived}");
    }
}

#[tokio::test]
async fn a_schedule_that_comes_due_while_winding_down_runs_once_after_the_restart() {
    let h = harness(vec![], 100_000).await;
    h.engine.shutdown().await;
    // One that keeps the schedules itself.
    let server = Engine::open(Paths::at(h.dir.path()), EngineOptions { scheduler: true })
        .await
        .unwrap();
    let job = Job {
        name: "Tick".into(),
        schedule: "@every 1m".into(),
        max_runs: Some(1),
        prompt: "Tick".into(),
        cwd: h.work.display().to_string(),
        enabled: true,
        permission: PermissionMode::Auto,
        ..Default::default()
    };
    let other = Job {
        name: "Later".into(),
        schedule: "@every 24h".into(),
        ..job.clone()
    };
    wind(&server, 60).await;
    server.handle(Request::SaveJob { job }, None).await.unwrap();
    rusqlite::Connection::open(Paths::at(h.dir.path()).db_file())
        .unwrap()
        .execute("UPDATE jobs SET data = json_set(data, '$.next_run', 1)", [])
        .unwrap();
    // A new schedule makes the server look at all of them.
    server
        .handle(Request::SaveJob { job: other }, None)
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(h.mock.agent_requests().len(), 0, "due, and held");
    server.shutdown().await;
    h.mock.push(text("Ticked."));
    let engine = Engine::open(Paths::at(h.dir.path()), EngineOptions { scheduler: true })
        .await
        .unwrap();
    until("its run", async || h.mock.agent_requests().len() == 1).await;
    tokio::time::sleep(Duration::from_millis(1500)).await;
    let v = engine.handle(Request::ListJobs, None).await.unwrap();
    let jobs: Vec<Job> = serde_json::from_value(v).unwrap();
    assert_eq!(jobs.iter().map(|j| j.runs).sum::<u32>(), 1);
    assert_eq!(h.mock.agent_requests().len(), 1);
}

const WERE_RUNNING: &str = "were running when the server stopped";

#[tokio::test]
async fn the_agent_hears_which_background_commands_ended() {
    let h = harness_agent(
        vec![
            Reply::Tools(vec![(
                "bash".into(),
                json!({"command": "echo up; sleep 60 # my server", "background": true,
                    "description": "Serve the page"}),
            )]),
            text("It runs."),
        ],
        100_000,
        "resume_on_restart = \"all\"",
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "Start my server").await;
    says(&h.engine, &s.id, "It runs.").await;
    let state = wind(&h.engine, 60).await;
    assert_eq!(
        state.running.len() as u32 + state.standing_by,
        1,
        "{state:?}"
    );
    // The chat's own agent asks: it isn't waited for, and "safe" names it.
    let state = wind_from(&h.engine, &format!("chat-{}", s.id), 60).await;
    assert!(state.running.is_empty(), "{state:?}");
    assert_eq!((state.standing_by, state.ends.len()), (1, 1), "{state:?}");
    assert_eq!(state.ends[0].session_id, s.id);
    let after = killed(&h, |_| {}).await;
    let snap = snapshot(&after.engine, &s.id).await;
    let t = transcript(&snap);
    assert_eq!(snap.info.status, SessionStatus::Idle);
    assert!(
        t.contains("may or may not have taken effect: check before") && t.contains("my server"),
        "{t}"
    );
    // The person sees it too, at its step and in the chat's line.
    assert_eq!(
        snap.info.now.stopped,
        "Serve the page was cut off by a restart"
    );
    let step = snap.entries.iter().find_map(|e| match &e.body {
        EntryBody::ToolResult { details, .. } => details.clone(),
        _ => None,
    });
    let step = step.unwrap();
    assert_eq!(step["background"], false);
    assert_eq!(
        (&step["stopped"], &step["by"]),
        (&json!(true), &json!("restart"))
    );
}

#[tokio::test]
async fn a_message_accepted_just_before_a_crash_is_answered() {
    let h = harness_agent(vec![], 100_000, "resume_on_restart = \"all\"").await;
    let s = h.session().await;
    wind(&h.engine, 60).await;
    h.send(&s.id, "Did this arrive?").await;
    until("it is in the history", async || {
        transcript(&snapshot(&h.engine, &s.id).await).contains("Did this arrive?")
    })
    .await;
    let after = killed(&h, |_| {}).await;
    h.mock.push(text("It did."));
    let t = transcript(&says(&after.engine, &s.id, "It did.").await);
    assert_eq!(t.matches("Did this arrive?").count(), 1, "{t}");
}

/// Between the stop signal and the end of the server, after the list of those
/// at work was written.
#[tokio::test]
async fn a_message_accepted_after_the_stop_signal_is_answered() {
    let h = harness(vec![], 100_000).await;
    let s = h.session().await;
    h.engine.begin_shutdown();
    say_to(&h.engine, &s.id, "Are you still there?").await;
    until("it is in the history", async || {
        transcript(&snapshot(&h.engine, &s.id).await).contains("Are you still there?")
    })
    .await;
    h.engine.shutdown().await;
    h.mock.push(text("Yes, here."));
    let after = killed(&h, |_| {}).await;
    let t = transcript(&says(&after.engine, &s.id, "Yes, here.").await);
    assert_eq!(t.matches("Are you still there?").count(), 1, "{t}");
}

/// Its turn has no time left to end.
#[tokio::test]
async fn a_stop_in_the_last_moment_counts() {
    for planned in [true, false] {
        let h = harness_agent(
            vec![Reply::Tools(vec![
                bash("echo one >> ran.txt; sleep 1"),
                bash("echo two >> second.txt"),
            ])],
            100_000,
            ALL,
        )
        .await;
        let s = h.session().await;
        h.send(&s.id, "Run both").await;
        until("the first command runs", async || lines(&h, "ran.txt") == 1).await;
        at_rest(&h.engine).await;
        if planned {
            h.engine.begin_shutdown();
        }
        let stop = Request::Abort {
            session_id: s.id.clone(),
        };
        h.engine.handle(stop, None).await.unwrap();
        let after = killed(&h, |_| {}).await;
        tokio::time::sleep(Duration::from_secs(1)).await;
        let status = snapshot(&after.engine, &s.id).await.info.status;
        assert_ne!(status, SessionStatus::Running, "{planned}");
        assert_eq!(lines(&h, "second.txt"), 0, "{planned}");
        assert_eq!(h.mock.agent_requests().len(), 1, "{planned}");
    }
}

#[tokio::test]
async fn a_stop_in_the_last_moment_reaches_helpers_too() {
    let h = harness_agent(
        vec![
            Reply::Tools(vec![(
                "agent".into(),
                json!({"tasks": [{"name": "count", "prompt": "<COUNT>"}]}),
            )]),
            text("A helper is on it."),
        ],
        100_000,
        ALL,
    )
    .await;
    let count = Reply::Tools(vec![bash("echo x >> helper.txt; sleep 20")]);
    h.mock.route("<COUNT>", count);
    let s = h.session().await;
    h.send(&s.id, "Have it counted").await;
    until("the helper's command", async || {
        lines(&h, "helper.txt") == 1
    })
    .await;
    h.settle(&s.id).await;
    let asked = h.mock.agent_requests().len();
    let stop = Request::AbortAll {
        session_id: s.id.clone(),
    };
    h.engine.handle(stop, None).await.unwrap();
    let _after = killed(&h, |_| {}).await;
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(h.mock.agent_requests().len(), asked, "nobody goes on");
}

/// On a computer where no processor is free, a command that waits in the background.
#[cfg(debug_assertions)]
async fn a_command_in_line(agent: &str, command: &str) -> (Harness, SessionInfo) {
    let h = harness_agent(
        vec![
            Reply::Tools(vec![(
                "bash".into(),
                json!({"command": command, "background": true}),
            )]),
            text("It waits."),
        ],
        100_000,
        agent,
    )
    .await;
    h.engine.no_free_processor_for_test(true);
    let s = h.session().await;
    h.send(&s.id, "Start it").await;
    says(&h.engine, &s.id, "It waits.").await;
    assert_eq!(lines(&h, "ran.txt"), 0);
    (h, s)
}

#[cfg(debug_assertions)]
#[tokio::test]
async fn a_command_in_line_keeps_its_place_over_a_restart_and_runs_once() {
    for planned in [true, false] {
        let (h, s) = a_command_in_line("", "echo one >> ran.txt").await;
        let first = tool_results(&h.entries(&s.id).await).remove(0).2;
        let name = first.split('`').nth(1).unwrap();
        at_rest(&h.engine).await;
        let (engine, _dir) = if planned {
            h.engine.shutdown().await;
            let paths = Paths::at(h.dir.path());
            let engine = Engine::open(paths, EngineOptions { scheduler: true }).await;
            (engine.unwrap(), None)
        } else {
            let after = killed(&h, |_| {}).await;
            (after.engine, Some(after._dir))
        };
        until("it runs", async || lines(&h, "ran.txt") == 1).await;
        // As the job the agent knows, and the chat was never told that it ended with the server.
        h.mock.push(Reply::Tools(vec![(
            "job".into(),
            json!({"action": "wait", "id": name}),
        )]));
        h.mock.push(text("It ran."));
        let content = vec![ContentPart::text("And?")];
        engine
            .handle(
                Request::Send {
                    client_id: None,
                    voice: None,
                    session_id: s.id.clone(),
                    content,
                    delivery: Delivery::Auto,
                    attachments: Vec::new(),
                },
                None,
            )
            .await
            .unwrap();
        let snap = says(&engine, &s.id, "It ran.").await;
        let out = tool_results(&snap.entries).pop().unwrap();
        assert!(out.2.contains("[exit 0"), "{planned}: {out:?}");
        assert!(!transcript(&snap).contains(WERE_RUNNING), "{planned}");
        assert_eq!(lines(&h, "ran.txt"), 1, "{planned}");
    }
}

/// What had its turn is no longer in line, whatever was written down while it waited.
#[cfg(debug_assertions)]
#[tokio::test]
async fn a_command_that_had_its_turn_is_not_started_again() {
    let (h, s) = a_command_in_line("", "echo one >> ran.txt; sleep 30").await;
    h.engine.no_free_processor_for_test(false);
    until("it runs", async || lines(&h, "ran.txt") == 1).await;
    let after = killed(&h, |_| {}).await;
    let snap = snapshot(&after.engine, &s.id).await;
    assert!(transcript(&snap).contains(WERE_RUNNING));
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(lines(&h, "ran.txt"), 1);
}

/// After a power cut nothing proves that it hadn't begun, and with `off` nothing goes on by itself.
#[cfg(debug_assertions)]
#[tokio::test]
async fn a_command_in_line_is_told_as_ended_where_it_may_not_go_on() {
    for off in [false, true] {
        let agent = if off {
            "resume_on_restart = \"off\""
        } else {
            ALL
        };
        let (h, s) = a_command_in_line(agent, "echo one >> ran.txt").await;
        let after = killed(&h, |dir| {
            if !off {
                booted(dir, "another");
            }
        })
        .await;
        let t = transcript(&snapshot(&after.engine, &s.id).await);
        assert!(t.contains(WERE_RUNNING), "off: {off}: {t}");
        assert_eq!(t.contains("(this one had not begun)"), off, "{t}");
        tokio::time::sleep(Duration::from_millis(1500)).await;
        assert_eq!(lines(&h, "ran.txt"), 0, "off: {off}");
    }
}

#[cfg(debug_assertions)]
#[tokio::test]
async fn a_call_in_line_at_a_crash_is_made_once_after_it() {
    let h = harness_agent(
        vec![Reply::Tools(vec![bash("echo one >> ran.txt")])],
        100_000,
        ALL,
    )
    .await;
    h.engine.no_free_processor_for_test(true);
    let s = h.session().await;
    h.send(&s.id, "Run it").await;
    until("it waits", async || {
        h.info(&s.id).await.waiting.as_deref() == Some("Waiting for a free processor")
    })
    .await;
    let after = killed(&h, |_| {}).await;
    h.mock.push(text("It ran."));
    let t = transcript(&says(&after.engine, &s.id, "It ran.").await);
    assert!(
        t.contains("had not started; its result is from after the restart"),
        "{t}"
    );
    assert_eq!(lines(&h, "ran.txt"), 1);
}

#[cfg(debug_assertions)]
#[tokio::test]
async fn winding_down_keeps_commands_in_line_and_doesnt_wait_for_them() {
    let (h, s) = a_command_in_line("", "echo one >> ran.txt").await;
    at_rest(&h.engine).await;
    // A processor is free now, but nothing new begins before a restart.
    h.engine.no_free_processor_for_test(false);
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(lines(&h, "ran.txt"), 0);
    assert_eq!(h.info(&s.id).await.background_jobs, Some(1));
    // No restart after all.
    wind(&h.engine, 0).await;
    until("it runs", async || lines(&h, "ran.txt") == 1).await;
}

/// Two commands in a chat; the server stops when the first is done and the
/// second has not begun. Then a new server, which has not taken the chat up yet.
async fn before_its_turn() -> (Harness, SessionInfo, Engine) {
    before_its_turn_with(bash("echo two >> second.txt")).await
}

/// The same with another call as the second.
async fn before_its_turn_with(
    second: (String, serde_json::Value),
) -> (Harness, SessionInfo, Engine) {
    let h = harness(
        vec![Reply::Tools(vec![
            bash("echo one >> ran.txt; sleep 1"),
            second,
        ])],
        100_000,
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "Run both").await;
    until("the first command runs", async || lines(&h, "ran.txt") == 1).await;
    at_rest(&h.engine).await;
    h.engine.shutdown().await;
    let engine = Engine::open(Paths::at(h.dir.path()), EngineOptions { scheduler: true })
        .await
        .unwrap();
    (h, s, engine)
}

/// Its status says that it works, so a Stop there counts like any other.
#[tokio::test]
async fn a_stop_before_the_chats_turn_has_come_counts() {
    let (h, s, engine) = before_its_turn().await;
    let stop = Request::Abort {
        session_id: s.id.clone(),
    };
    engine.handle(stop, None).await.unwrap();
    let t = transcript(&says(&engine, &s.id, "The user stopped that turn.").await);
    assert!(!t.contains("continues on its own"), "{t}");
    // What comes next is a turn of its own, without what was stopped.
    h.mock.push(text("Something else, then."));
    let next = Request::Send {
        client_id: None,
        voice: None,
        session_id: s.id.clone(),
        content: vec![ContentPart::text("Do something else")],
        delivery: Delivery::Auto,
        attachments: Vec::new(),
    };
    engine.handle(next, None).await.unwrap();
    let snap = says(&engine, &s.id, "Something else, then.").await;
    assert_eq!(lines(&h, "second.txt"), 0);
    assert_eq!(tool_results(&snap.entries).len(), 2);
}

/// What the user says while the chat still waits for its turn is read before
/// the call the restart held back is made.
#[tokio::test]
async fn a_message_sent_before_the_chats_turn_comes_first() {
    for delivery in [Delivery::Interrupt, Delivery::Steer] {
        let (h, s, engine) = before_its_turn().await;
        h.mock.push(text("The other thing it is."));
        say(&engine, &s.id, "No, the other thing", delivery).await;
        let t = transcript(&says(&engine, &s.id, "The other thing it is.").await);
        assert_eq!(t.matches("No, the other thing").count(), 1, "{t}");
        assert_eq!(lines(&h, "second.txt"), 0, "{delivery:?}: {t}");
    }
}

/// What the lists and its own window say of a chat: whom it waits for, else
/// what it does.
async fn its_line(engine: &Engine, id: &str) -> String {
    let now = snapshot(engine, id).await.info.now;
    if now.waits.is_empty() {
        now.doing
    } else {
        now.waits
    }
}

/// A chat that goes on after a restart says so as it did before: the call it
/// makes now, or whom it waits for again.
#[tokio::test]
async fn a_chat_that_goes_on_says_what_it_does_and_whom_it_waits_for() {
    let works = "echo x >> works.txt; until [ -e go ]; do sleep 0.1; done";
    let (h, s, engine) = before_its_turn_with(bash(works)).await;
    h.mock.push(text("Both ran."));
    until("it names its command", async || {
        its_line(&engine, &s.id).await == "Running a command"
    })
    .await;
    std::fs::write(h.work.join("go"), "").unwrap();
    says(&engine, &s.id, "Both ran.").await;

    let helper = json!({"wait": true, "tasks": [{"name": "look", "prompt": "<AWAITED>"}]});
    let bot = json!({"bot": "@forge", "message": "<AWAITED>", "wait": true});
    for (tool, args, words) in [
        ("agent", helper, "1 helper working"),
        ("message_bot", bot, "Waiting for another bot"),
    ] {
        let h = harness_agent(vec![], 100_000, ALL).await;
        forge(&h).await;
        let s = h.session().await;
        never_asks(&h.engine, &s.id).await;
        let asks = Reply::Tools(vec![(tool.into(), args)]);
        h.mock.route("Have it looked at", asks);
        h.mock.route("<AWAITED>", Reply::Tools(vec![bash(works)]));
        h.send(&s.id, "Have it looked at").await;
        until("the work", async || lines(&h, "works.txt") == 1).await;
        assert_eq!(its_line(&h.engine, &s.id).await, words);
        let after = killed(&h, |_| {
            h.mock.route("<AWAITED>", Reply::Tools(vec![bash(works)]));
        })
        .await;
        until(words, async || {
            its_line(&after.engine, &s.id).await == words
        })
        .await;
        h.mock.route("<AWAITED>", text("It is fine."));
        h.mock.route("Have it looked at", text("All is fine."));
        std::fs::write(h.work.join("go"), "").unwrap();
        says(&after.engine, &s.id, "All is fine.").await;
    }
}

/// Nobody is sent off either: a call that starts helpers has started none.
#[tokio::test]
async fn a_message_sent_before_the_chats_turn_comes_before_its_helpers_too() {
    let count = json!({"tasks": [{"name": "count", "prompt": "<COUNT>"}]});
    let (h, s, engine) = before_its_turn_with(("agent".into(), count)).await;
    h.mock.route("<COUNT>", text("Counted."));
    h.mock.push(text("Nobody counts, then."));
    say(&engine, &s.id, "No, nobody needs to count", Delivery::Steer).await;
    let t = transcript(&says(&engine, &s.id, "Nobody counts, then.").await);
    assert!(t.contains("Not executed: the user sent a message"), "{t}");
    tokio::time::sleep(Duration::from_secs(1)).await;
    assert_eq!(h.mock.state.routes.lock().len(), 1, "a helper started");
}

/// The same where no restart comes: what the hold kept from starting waits for
/// what the model says to a message sent meanwhile.
#[tokio::test]
async fn a_message_sent_while_a_call_is_held_back_comes_first() {
    let h = harness(
        vec![
            Reply::Tools(vec![
                bash("echo one >> ran.txt; sleep 1"),
                bash("echo two >> second.txt"),
                bash("echo three >> second.txt"),
            ]),
            text("The other thing it is."),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "Run them").await;
    until("the first command runs", async || lines(&h, "ran.txt") == 1).await;
    at_rest(&h.engine).await;
    until("the second one is held", async || {
        h.info(&s.id).await.waiting.as_deref() == Some("Waiting for a restart")
    })
    .await;
    h.steer(&s.id, "No, the other thing").await;
    wind(&h.engine, 0).await;
    let t = transcript(&says(&h.engine, &s.id, "The other thing it is.").await);
    assert_eq!(lines(&h, "second.txt"), 0, "{t}");
    assert_eq!(
        t.matches("Not executed: the user sent a message").count(),
        2,
        "{t}"
    );
}

/// Nor does it start unasked if it would have to ask by then: here the folder
/// it deletes has come meanwhile.
#[tokio::test]
async fn a_command_held_back_that_would_have_to_ask_by_then_says_so() {
    let h = harness(
        vec![
            Reply::Tools(vec![
                bash("echo one >> ran.txt; sleep 1"),
                bash("rm -rf notes; echo two >> second.txt"),
            ]),
            text("It has to ask."),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "Run them").await;
    until("the first command runs", async || lines(&h, "ran.txt") == 1).await;
    at_rest(&h.engine).await;
    until("the second one is held", async || {
        h.info(&s.id).await.waiting.as_deref() == Some("Waiting for a restart")
    })
    .await;
    std::fs::create_dir(h.work.join("notes")).unwrap();
    wind(&h.engine, 0).await;
    let t = transcript(&says(&h.engine, &s.id, "It has to ask.").await);
    assert!(h.work.join("notes").exists(), "{t}");
    assert_eq!(lines(&h, "second.txt"), 0, "{t}");
    assert!(
        t.contains("Not started: it needs the user's permission now"),
        "{t}"
    );
}

#[tokio::test]
async fn a_chat_deleted_before_its_turn_does_nothing_more() {
    let (h, s, engine) = before_its_turn().await;
    let asked = h.mock.agent_requests().len();
    let delete = Request::DeleteSession { session_id: s.id };
    engine.handle(delete, None).await.unwrap();
    tokio::time::sleep(Duration::from_secs(2)).await;
    assert_eq!(lines(&h, "second.txt"), 0);
    assert_eq!(h.mock.agent_requests().len(), asked);
}

/// Stopping all work of a chat reaches a helper whose turn has not come yet.
#[tokio::test]
async fn a_stop_of_all_work_reaches_helpers_before_their_turn() {
    let h = harness_agent(
        vec![
            Reply::Tools(vec![(
                "agent".into(),
                json!({"tasks": [{"name": "count", "prompt": "<COUNT>"}]}),
            )]),
            text("A helper is on it."),
        ],
        100_000,
        ALL,
    )
    .await;
    let count = Reply::Tools(vec![bash("echo x >> helper.txt; sleep 20")]);
    h.mock.route("<COUNT>", count);
    let s = h.session().await;
    h.send(&s.id, "Have it counted").await;
    until("the helper's command", async || {
        lines(&h, "helper.txt") == 1
    })
    .await;
    let after = killed(&h, |_| {}).await;
    let asked = h.mock.agent_requests().len();
    let stop = Request::AbortAll {
        session_id: s.id.clone(),
    };
    after.engine.handle(stop, None).await.unwrap();
    tokio::time::sleep(Duration::from_secs(3)).await;
    assert_eq!(h.mock.agent_requests().len(), asked, "nobody goes on");
    let snap = snapshot(&after.engine, &s.id).await;
    assert_eq!(snap.info.status, SessionStatus::Idle);
}

/// Two agents wind down at the same time, each with a command of its own:
/// neither waits for the other, nor is it held.
#[tokio::test]
async fn two_who_wind_down_dont_wait_for_each_other() {
    let h = harness(
        vec![
            Reply::Tools(vec![bash("echo $TESSERA_JOB > a.txt; sleep 40")]),
            Reply::Tools(vec![bash("echo $TESSERA_JOB > b.txt; sleep 40")]),
        ],
        100_000,
    )
    .await;
    let (a, b) = (h.session().await, h.session().await);
    h.send(&a.id, "One").await;
    until("a runs", async || lines(&h, "a.txt") == 1).await;
    h.send(&b.id, "Two").await;
    until("b runs", async || lines(&h, "b.txt") == 1).await;
    let job = |file: &str| std::fs::read_to_string(h.work.join(file)).unwrap();
    let (one, two) = (job("a.txt"), job("b.txt"));
    let first = wind_from(&h.engine, one.trim(), 60).await;
    assert_eq!(first.running.len(), 1, "b has not asked yet: {first:?}");
    for job in [&two, &one] {
        let state = wind_from(&h.engine, job.trim(), 60).await;
        assert!(state.running.is_empty(), "{state:?}");
    }
}

/// Two terminals: one was told that a restart is safe (it has ten minutes for
/// it), the other gives up waiting.
#[tokio::test]
async fn who_gives_up_waiting_ends_no_other_hold() {
    let h = harness(vec![text("Hello.")], 100_000).await;
    let s = h.session().await;
    for (terminal, hold_secs) in [("one", 600), ("two", 60), ("two", 0)] {
        assert!(wind_from(&h.engine, terminal, hold_secs).await.on);
    }
    h.send(&s.id, "Are you there?").await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    assert_eq!(h.mock.agent_requests().len(), 0, "nothing begins yet");
    assert!(!wind_from(&h.engine, "one", 0).await.on);
    says(&h.engine, &s.id, "Hello.").await;
}

/// The first start after a planned stop fails (the disk is full); the next
/// one still knows whom that stop cut off.
#[tokio::test]
async fn a_start_that_fails_doesnt_forget_who_goes_on() {
    let h = harness(
        vec![
            Reply::Slow(Duration::from_secs(4), "late".into()),
            text("Picked up again."),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "Reorganise the photo library").await;
    until("the request", async || h.mock.agent_requests().len() == 1).await;
    h.engine.shutdown().await;
    let db = |sql: &str| {
        let file = Paths::at(h.dir.path()).db_file();
        let db = rusqlite::Connection::open(file).unwrap();
        db.execute_batch(sql).unwrap();
    };
    db("CREATE TRIGGER full BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT, 'disk full'); END;
        CREATE TRIGGER full2 BEFORE UPDATE ON sessions BEGIN SELECT RAISE(ABORT, 'disk full'); END;");
    let open = || Engine::open(Paths::at(h.dir.path()), EngineOptions { scheduler: true });
    assert!(open().await.is_err());
    db("DROP TRIGGER full; DROP TRIGGER full2;");
    let engine = open().await.unwrap();
    says(&engine, &s.id, "Picked up again.").await;
}

/// A chat the user has compacted, whose summary takes this long.
async fn compacting(summary_ms: u64) -> (Harness, SessionInfo) {
    let big = "word ".repeat(6000);
    let h = harness_agent(vec![], 100_000, "resume_on_restart = \"off\"").await;
    let s = h.session().await;
    for i in 0..6 {
        h.mock.push(text(&format!("answer {i} {big}")));
        h.send(&s.id, &format!("question {i} {big}")).await;
        h.settle(&s.id).await;
    }
    let delay = &h.mock.state.summary_delay_ms;
    delay.store(summary_ms, std::sync::atomic::Ordering::Relaxed);
    let before = h.mock.summary_requests();
    let compact = Request::Compact {
        session_id: s.id.clone(),
        instructions: None,
    };
    h.engine.handle(compact, None).await.unwrap();
    until("the summary is asked for", async || {
        h.mock.summary_requests() > before
    })
    .await;
    (h, s)
}

/// It works, although no turn runs.
#[tokio::test]
async fn winding_down_waits_for_a_compaction() {
    let (h, _) = compacting(3000).await;
    let state = wind(&h.engine, 60).await;
    assert_eq!(state.running.len(), 1, "{state:?}");
    at_rest(&h.engine).await;
}

/// It waited for the compaction, which the restart ended. (A planned one goes
/// on whatever the setting says.)
#[tokio::test]
async fn a_message_sent_during_a_compaction_is_answered_after_the_restart() {
    let (h, s) = compacting(6000).await;
    say_to(&h.engine, &s.id, "And now the next thing").await;
    h.engine.shutdown().await;
    h.mock.push(text("The next thing is done."));
    let after = killed(&h, |_| {}).await;
    let t = transcript(&says(&after.engine, &s.id, "The next thing is done.").await);
    assert_eq!(t.matches("And now the next thing").count(), 1, "{t}");
}

/// What a power cut may have taken with it doesn't come back with the next
/// start of the server: the chat hears of its call only then.
#[tokio::test]
async fn a_power_cut_counts_at_later_starts_too() {
    let off = "resume_on_restart = \"off\"";
    let h = harness_agent(vec![Reply::Tools(vec![bash(ASKED)])], 100_000, off).await;
    let s = h.session().await;
    h.send(&s.id, "Send it").await;
    open_approval(&h.engine, &s.id).await;
    let first = killed(&h, |dir| booted(dir, "another")).await;
    let after = gone(&first.engine, first._dir.path(), |_| {}).await;
    h.mock.push(text("I looked first."));
    let next = Request::Send {
        client_id: None,
        voice: None,
        session_id: s.id.clone(),
        content: vec![ContentPart::text("And?")],
        delivery: Delivery::Auto,
        attachments: Vec::new(),
    };
    after.engine.handle(next, None).await.unwrap();
    let t = transcript(&says(&after.engine, &s.id, "I looked first.").await);
    assert!(t.contains("could not confirm whether this call ran"), "{t}");
    assert!(!t.contains("Not started"), "{t}");
}
