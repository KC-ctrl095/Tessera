//! A scheduled reminder: its words reach the person at the time, word for word,
//! without a model and without a chat. Once, late when the server was off, and
//! never twice.

mod common;

use std::time::Duration;

use common::*;
use serde_json::{Value, json};
use tessera_core::{Engine, EngineOptions, config::Paths, jobs};
use tessera_proto::*;

const HOUR: u64 = 3_600_000;

fn now() -> u64 {
    let since = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH);
    since.unwrap().as_millis() as u64
}

async fn call<T: serde::de::DeserializeOwned>(e: &Engine, req: Request) -> T {
    serde_json::from_value(e.handle(req, None).await.unwrap()).unwrap()
}

async fn save(e: &Engine, job: Job) -> Result<Job, String> {
    let saved = e.handle(Request::SaveJob { job }, None).await;
    saved
        .map(|v| serde_json::from_value(v).unwrap())
        .map_err(|e| e.message)
}

/// What the bell lists about reminders and schedules, newest first.
async fn told(e: &Engine) -> Vec<UserNotification> {
    call(e, Request::ListNotificationInbox).await
}

fn water(schedule: &str) -> Job {
    Job {
        name: "Water the plants".into(),
        schedule: schedule.into(),
        prompt: "Water the plants".into(),
        enabled: true,
        reminder: Some(true),
        ..Default::default()
    }
}

/// `date` as `@once` has it, by this computer's clock.
fn once(at: u64) -> String {
    format!("@once {}", jobs::fmt_time(at))
}

async fn until(e: &Engine, id: &str, what: impl Fn(&Job) -> bool) -> Job {
    for _ in 0..200 {
        let job = (e.store().jobs().unwrap().into_iter())
            .find(|j| j.id == id)
            .unwrap();
        if what(&job) {
            return job;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("{:?}", e.store().jobs().unwrap());
}

#[tokio::test]
async fn its_words_arrive_as_they_are_without_a_model_or_a_chat() {
    let h = harness(vec![], 20_000).await;
    let e = &h.engine;
    let job = save(e, water("0 8 * * *")).await.unwrap();
    assert_eq!(job.reminder, Some(true));
    let preview = Request::PreviewJob {
        job: job.clone(),
        draft_bot: None,
    };
    assert!(e.handle(preview, None).await.unwrap().is_null(), "no model");

    // By hand, twice in a row: each is told, never counted as a repeat.
    for runs in 1..=2 {
        let started = e.handle(Request::RunJob { id: job.id.clone() }, None).await;
        assert!(started.unwrap().is_null(), "no chat");
        let job = until(e, &job.id, |j| j.runs == runs).await;
        assert_eq!(job.last_status.as_deref(), Some("notified"));
        assert!(job.enabled && job.next_run.is_some_and(|t| t > now()));
        assert_eq!(told(e).await.len() as u32, runs);
    }
    let n = &told(e).await[0];
    assert_eq!(
        (n.who.as_str(), n.says.as_str(), n.kind.as_str()),
        ("Water the plants", "Reminder", "reminder")
    );
    assert!(n.sent && !n.quiet, "it alerts the devices");
    assert!(h.mock.state.requests.lock().is_empty());
    assert!(e.store().list_sessions(false).unwrap().is_empty());
    let runs: Vec<JobRun> = call(e, Request::ListJobRuns { id: job.id.clone() }).await;
    assert!(runs.len() == 2 && runs[0].outcome == "notified" && runs[0].session_id.is_empty());

    // What it says beside its name stands under it.
    let mut more = job.clone();
    more.prompt = "Water the plants\nThe big ones need two cans.".into();
    save(e, more).await.unwrap();
    let _: Value = call(e, Request::RunJob { id: job.id.clone() }).await;
    until(e, &job.id, |j| j.runs == 3).await;
    assert_eq!(told(e).await[0].says, "The big ones need two cans.");
}

#[tokio::test]
async fn an_app_that_does_not_know_reminders_changes_one_without_losing_that_it_is() {
    let h = harness(vec![], 20_000).await;
    let e = &h.engine;
    let job = save(e, water("0 8 * * *")).await.unwrap();
    // Such an app leaves the field out, and keeps the rest.
    let mut old = serde_json::to_value(&job).unwrap();
    old.as_object_mut().unwrap().remove("reminder");
    old["enabled"] = json!(false);
    old["prompt"] = json!("Water the plants outside");
    let saved = save(e, serde_json::from_value(old).unwrap()).await.unwrap();
    assert!(!saved.enabled);
    assert_eq!(saved.prompt, "Water the plants outside");
    assert_eq!(saved.reminder, Some(true));
    // On purpose it becomes work for an agent.
    let mut work = saved;
    work.reminder = Some(false);
    assert_eq!(save(e, work).await.unwrap().reminder, None);
    // A task from before is one still, and says nothing of reminders.
    let plain = save(
        e,
        Job {
            reminder: None,
            ..water("0 9 * * *")
        },
    )
    .await
    .unwrap();
    assert!(
        serde_json::to_value(plain)
            .unwrap()
            .get("reminder")
            .is_none()
    );
}

#[tokio::test]
async fn one_missed_while_the_server_was_off_comes_late_says_for_when_and_only_once() {
    let h = harness(vec![], 20_000).await;
    let due = now() - 2 * HOUR;
    let daily = Job {
        id: "job_daily".into(),
        next_run: Some(due),
        runs: 4,
        last_run: Some(due - 24 * HOUR),
        ..water("0 8 * * *")
    };
    let single = Job {
        id: "job_single".into(),
        name: "Call the nursery".into(),
        prompt: "About the new roses.".into(),
        next_run: Some(due - due % 60_000),
        ..water(&once(due))
    };
    for job in [&daily, &single] {
        h.engine.store().put_job(job).unwrap();
    }
    let dir = h.dir;
    drop(h.engine);
    // Twice: what was told at the first start is not told at the second.
    for start in 1..=2 {
        let e = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: true })
            .await
            .unwrap();
        let job = until(&e, "job_daily", |j| j.runs == 5).await;
        assert!(job.enabled && job.next_run.is_some_and(|t| t > now()));
        let job = until(&e, "job_single", |j| !j.enabled).await;
        assert_eq!(job.runs, 1);
        assert_eq!(job.last_status.as_deref(), Some("notified"));
        assert_eq!(job.ended.as_deref(), Some("it ran once, as set"));
        assert_eq!(job.next_run, None);
        if start == 2 {
            tokio::time::sleep(Duration::from_millis(600)).await;
        }
        let list = told(&e).await;
        // (That the single one is over is no news of its own.)
        assert_eq!(list.len(), 2, "{list:?}");
        let says = |who: &str| list.iter().find(|n| n.who == who).unwrap().says.clone();
        assert!(says("Water the plants").starts_with("Reminder for "));
        assert!(!says("Water the plants").contains("Reminder for Reminder"));
        let nursery = says("Call the nursery");
        assert!(
            nursery.starts_with("Reminder for ") && nursery.ends_with("M. About the new roses."),
            "{nursery}"
        );
        e.shutdown().await;
    }
}

#[tokio::test]
async fn one_for_a_single_date_comes_then_is_done_and_can_be_set_again() {
    let h = harness(vec![], 20_000).await;
    let e = &h.engine;
    let passed = save(e, water("@once 2020-01-01 09:00")).await;
    assert_eq!(
        passed.unwrap_err(),
        "That time has passed. Choose a later one."
    );
    let job = save(e, water("@once in 3d")).await.unwrap();
    let at = jobs::once_at(&job.schedule).expect("its date is written out");
    assert_eq!(job.next_run, Some(at));
    assert!(at > now() + 70 * HOUR && at < now() + 74 * HOUR);
    // Tried by hand before: it still comes on its day.
    let _: Value = call(e, Request::RunJob { id: job.id.clone() }).await;
    let tried = until(e, &job.id, |j| j.runs == 1).await;
    assert!(tried.enabled && tried.next_run == Some(at) && tried.ended.is_none());

    // Done: it can be renamed as it is, and another date turns it on again.
    let mut done = Job {
        schedule: once(now() - 30 * HOUR),
        last_run: Some(now() - 29 * HOUR),
        enabled: false,
        next_run: None,
        ended: Some("it ran once, as set".into()),
        ..tried
    };
    e.store().put_job(&done).unwrap();
    done.name = "Water all the plants".into();
    let named = save(e, done).await.unwrap();
    assert_eq!(named.ended.as_deref(), Some("it ran once, as set"));
    let again = Job {
        schedule: once(now() + 30 * HOUR),
        enabled: true,
        ..named
    };
    let again = save(e, again).await.unwrap();
    assert!(again.enabled && again.ended.is_none() && again.next_run.is_some());
}

#[tokio::test]
async fn one_that_was_deleted_does_not_come_back_by_saving_it() {
    let h = harness(vec![], 20_000).await;
    let e = &h.engine;
    let job = save(e, water("0 8 * * *")).await.unwrap();
    let _: Value = call(e, Request::RunJob { id: job.id.clone() }).await;
    let ran = until(e, &job.id, |j| j.runs == 1 && j.last_end.is_some()).await;
    let _: Value = call(e, Request::DeleteJob { id: job.id.clone() }).await;
    // Its form is still open on another device.
    let late = Request::SaveJob { job: ran.clone() };
    let late = e.handle(late, None).await.unwrap_err();
    assert_eq!(late.code, ErrorCode::NotFound);
    assert_eq!(late.message, "This task was deleted.");
    assert!(e.store().jobs().unwrap().is_empty());
    // Made again on purpose it is a new one, which hasn't run yet.
    let again = Job {
        id: String::new(),
        ..ran
    };
    let again = save(e, again).await.unwrap();
    assert!(again.id != job.id && again.enabled && again.runs == 0);
    assert_eq!((again.last_run, again.last_end), (None, None));
    assert_eq!((again.last_status, again.last_session), (None, None));
}

#[tokio::test]
async fn a_closed_phone_wakes_up_for_the_daily_one_too() {
    let h = harness(vec![], 20_000).await;
    let e = &h.engine;
    let (phone, _) = e.store().add_device("Pixel").unwrap();
    let pending = async || -> PendingNotifications {
        let asked = e.handle(Request::PendingNotificationsV2, Some(&phone));
        serde_json::from_value(asked.await.unwrap()).unwrap()
    };
    assert_eq!(pending().await.next_due, None);
    let mut job = save(e, water("0 8 * * *")).await.unwrap();
    let at = job.next_run.unwrap();
    let wakes = pending().await.next_due.unwrap();
    assert!(wakes > at && wakes < at + 10_000, "right after it was told");
    job.enabled = false;
    save(e, job).await.unwrap();
    assert_eq!(pending().await.next_due, None);
}

#[tokio::test]
async fn an_agent_sets_one_with_its_words_and_the_card_says_nothing_of_agents() {
    let h = harness(
        vec![
            Reply::Tools(vec![(
                "schedule".into(),
                json!({"action": "create", "schedule": "0 8 * * *", "message": "Water the plants"}),
            )]),
            Reply::Tools(vec![(
                "schedule".into(),
                json!({"action": "create", "name": "Frost check", "schedule": "0 18 * * *", "prompt": "Look at the forecast"}),
            )]),
            Reply::Tools(vec![(
                "schedule".into(),
                json!({"action": "create", "schedule": "0 8 * * *", "message": "a", "prompt": "b"}),
            )]),
            Reply::Text("Done.".into()),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    let mut events = h.engine.subscribe();
    h.send(&s.id, "remind me every day at 8 to water the plants")
        .await;
    let mut reasons = Vec::new();
    while reasons.len() < 3 {
        let event = tokio::time::timeout(Duration::from_secs(20), events.recv());
        if let Event::ApprovalRequested { request, .. } = event.await.unwrap().unwrap() {
            reasons.push(request.reason.clone());
            let answer = Request::RespondApproval {
                session_id: s.id.clone(),
                request_id: request.id,
                decision: ApprovalDecision::Allow,
            };
            h.engine.handle(answer, None).await.unwrap();
        }
    }
    h.settle(&s.id).await;
    assert_eq!(reasons[0], "", "a reminder does nothing but tell its words");
    assert_eq!(
        reasons[1],
        "An AI does it each time, and asks you before anything risky"
    );
    let results = tool_results(&h.entries(&s.id).await);
    assert!(results[0].2.contains("no AI runs"), "{results:?}");
    assert!(results[2].1 && results[2].2.contains("not both"));
    let jobs = h.engine.store().jobs().unwrap();
    assert_eq!(jobs.len(), 2);
    let water = jobs.iter().find(|j| j.reminder.is_some()).unwrap();
    assert_eq!(
        (water.name.as_str(), water.prompt.as_str()),
        ("Water the plants", "Water the plants")
    );
}

#[tokio::test]
async fn a_change_to_a_task_says_what_its_agent_may_do() {
    let change = |id: &str, what: Value| {
        let mut args = json!({"action": "update", "id": id});
        args.as_object_mut()
            .unwrap()
            .extend(what.as_object().unwrap().clone());
        Reply::Tools(vec![("schedule".into(), args)])
    };
    let h = harness(vec![], 100_000).await;
    let e = &h.engine;
    let told = save(e, water("0 8 * * *")).await.unwrap();
    let work = Job {
        name: "Frost check".into(),
        prompt: "Look at the forecast".into(),
        reminder: None,
        permission: PermissionMode::ReadOnly,
        ..water("0 18 * * *")
    };
    let work = save(e, work).await.unwrap();
    let replies = [
        (change(&told.id, json!({"schedule": "0 9 * * *"})), ""),
        (
            change(&work.id, json!({"schedule": "0 19 * * *"})),
            "An AI does it each time, and can only read",
        ),
        (
            change(&work.id, json!({"unattended": true})),
            "An AI does it each time, and asks you before anything risky",
        ),
        (
            change(&told.id, json!({"prompt": "Look for dry soil"})),
            "An AI does it each time, and asks you before anything risky",
        ),
    ];
    let s = h.session().await;
    let mut events = e.subscribe();
    for (reply, says) in replies {
        h.mock.push(reply);
        h.mock.push(Reply::Text("Done.".into()));
        h.send(&s.id, "change it").await;
        let request = loop {
            let event = tokio::time::timeout(Duration::from_secs(20), events.recv());
            if let Event::ApprovalRequested { request, .. } = event.await.unwrap().unwrap() {
                break request;
            }
        };
        assert_eq!(request.reason, says);
        let answer = Request::RespondApproval {
            session_id: s.id.clone(),
            request_id: request.id,
            decision: ApprovalDecision::Allow,
        };
        e.handle(answer, None).await.unwrap();
        h.settle(&s.id).await;
    }
}
