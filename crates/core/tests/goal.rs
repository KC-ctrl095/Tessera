//! `/goal`: the agent begins at once, what the person typed stands in the chat
//! like a message of theirs, and the chat says how the goal stands.

mod common;

use std::time::Duration;

use common::*;
use serde_json::json;
use tessera_proto::*;

async fn goal(h: &Harness, id: &str, goal: &str) -> SessionInfo {
    let req = Request::SetGoal {
        session_id: id.into(),
        goal: goal.into(),
        start: true,
        client_id: Some(format!("{:x}", goal.len())),
    };
    serde_json::from_value(h.engine.handle(req, None).await.unwrap()).unwrap()
}

fn plan(second: &str) -> Reply {
    Reply::Tools(vec![(
        "task".into(),
        json!({"plan": [{"text": "Fix the seeds", "status": "done"}, {"text": "Run the tests", "status": second}]}),
    )])
}

#[tokio::test]
async fn a_goal_starts_work_and_says_how_it_stands() {
    let h = harness(
        vec![plan("pending"), Reply::Text("Half way.".into())],
        100_000,
    )
    .await;
    let s = h.session().await;
    let info = goal(&h, &s.id, "Get the planner green").await;
    assert_eq!(info.now.goal, None, "at work its plan says how far it is");
    // Its answer got lost, so the app sends it again.
    goal(&h, &s.id, "Get the planner green").await;
    h.settle(&s.id).await;
    assert_eq!(h.mock.agent_requests().len(), 2, "nobody had to say go");
    let entries = h.entries(&s.id).await;
    let EntryBody::User { content, author } = &entries[0].body else {
        panic!("{entries:?}")
    };
    assert_eq!(*author, None, "a message of the person's own");
    assert!(plain_text(content).ends_with("Get the planner green"));
    let info = h.info(&s.id).await;
    assert_eq!(
        info.now.goal,
        Some(GoalNow {
            reached: false,
            steps: Some((1, 2))
        })
    );

    h.mock.push(plan("done"));
    h.mock.push(Reply::Text("Green.".into()));
    h.send(&s.id, "go on").await;
    h.settle(&s.id).await;
    let now = h.info(&s.id).await.now.goal.unwrap();
    assert!(now.reached && now.steps == Some((2, 2)), "{now:?}");

    // Ended, it starts nothing and leaves nothing.
    let asked = h.mock.agent_requests().len();
    assert_eq!(goal(&h, &s.id, "").await.now.goal, None);
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(h.info(&s.id).await.status, SessionStatus::Idle);
    assert_eq!(h.mock.agent_requests().len(), asked);
}

/// Set while the agent works it is told at its next step, without a turn of
/// its own. A goal the agent wrote down for itself is not the person's.
#[tokio::test]
async fn at_work_it_is_told_and_the_agents_own_goal_says_nothing() {
    let h = harness(
        vec![
            Reply::Tools(vec![("bash".into(), json!({"command": "sleep 1"}))]),
            Reply::Text("Noted.".into()),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "start").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    goal(&h, &s.id, "Ship it").await;
    h.settle(&s.id).await;
    let asked = h.mock.agent_requests();
    assert_eq!(asked.len(), 2);
    assert!(asked[1].to_string().contains("Ship it"));
    assert_eq!(
        h.info(&s.id).await.now.goal,
        Some(GoalNow {
            reached: false,
            steps: None
        })
    );

    let other = h.session().await;
    h.mock.push(Reply::Tools(vec![(
        "task".into(),
        json!({"goal": "Tidy up", "plan": [{"text": "Look", "status": "pending"}]}),
    )]));
    h.mock.push(Reply::Text("Later.".into()));
    h.send(&other.id, "tidy").await;
    h.settle(&other.id).await;
    assert_eq!(h.info(&other.id).await.now.goal, None);
}

/// Taken back before the agent read it: then it is no goal either.
#[tokio::test]
async fn a_goal_taken_back_unread_is_gone() {
    let h = harness(
        vec![
            Reply::Tools(vec![("bash".into(), json!({"command": "sleep 1"}))]),
            Reply::Text("Done.".into()),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "start").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let info = goal(&h, &s.id, "Ship it").await;
    assert_eq!(info.task.unwrap().goal, "Ship it");
    let req = Request::Dequeue {
        session_id: s.id.clone(),
        index: 0,
        id: None,
    };
    h.engine.handle(req, None).await.unwrap();
    h.settle(&s.id).await;
    let info = h.info(&s.id).await;
    assert_eq!(
        (info.task.unwrap().goal.as_str(), info.now.goal),
        ("", None)
    );
    assert!(!h.mock.agent_requests()[1].to_string().contains("Ship it"));
}
