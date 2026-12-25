//! A chat says that it is done until the person was in it: reading the bell's
//! list or clearing it is not the same as looking at the chat.

mod common;

use std::time::Duration;

use common::*;
use serde_json::{Value, json};
use tessera_proto::*;

async fn done(h: &Harness, id: &str) -> Option<ChatDone> {
    // Kept with the save right after the turn.
    for _ in 0..500 {
        let done = h.info(id).await.now.done;
        if done.is_some() {
            return done;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    None
}

async fn seen(h: &Harness, ids: Vec<u64>, chat: Option<&str>) {
    let session_id = chat.map(str::to_string);
    let seen = Request::SeenNotifications { ids, session_id };
    h.engine.handle(seen, None).await.unwrap();
}

#[tokio::test]
async fn a_finished_chat_says_so_until_the_person_was_in_it() {
    let h = harness(
        vec![
            Reply::Slow(Duration::from_millis(1200), "The beds are sorted.".into()),
            Reply::Slow(Duration::from_secs(2), "So are the paths.".into()),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "Sort the beds").await;
    h.settle(&s.id).await;
    let end = done(&h, &s.id).await.expect("it says that it is done");
    assert!((1200..6000).contains(&end.took), "{end:?}");
    assert!(end.at >= h.entries(&s.id).await.last().unwrap().ts);
    assert_eq!(end.far, None);
    // "Mark all read" and "Clear read" are about the bell.
    let listed = h.engine.store().notifications(100).unwrap();
    let ids: Vec<u64> = listed.iter().map(|n| n.id).collect();
    assert!(!ids.is_empty(), "the bell has it too");
    seen(&h, ids.clone(), None).await;
    h.engine
        .handle(Request::ClearNotifications { ids }, None)
        .await
        .unwrap();
    assert_eq!(h.info(&s.id).await.now.done, Some(end));
    // Being in the chat is what counts.
    seen(&h, vec![], Some(&s.id)).await;
    assert_eq!(h.info(&s.id).await.now.done, None);
    // The next turn begins and ends anew.
    h.send(&s.id, "And the paths?").await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let info = h.info(&s.id).await;
    assert_eq!((info.status, info.now.done), (SessionStatus::Running, None));
    h.settle(&s.id).await;
    assert!(done(&h, &s.id).await.is_some());
}

/// A turn that leaves its plan open says how far it got. One that was only
/// proposed, or is finished, has nothing to add.
#[tokio::test]
async fn a_plan_that_was_left_open_says_how_far_it_got() {
    let plan = |steps: &[&str]| {
        let steps: Vec<Value> = (steps.iter().enumerate())
            .map(|(i, status)| json!({"text": format!("Step {i}"), "status": status}))
            .collect();
        Reply::Tools(vec![("task".into(), json!({ "plan": steps }))])
    };
    for (steps, far) in [
        (
            &["done", "done", "in_progress", "pending", "pending"][..],
            Some((2, 5)),
        ),
        (&["done", "skipped", "done"], None),
        (&["pending", "pending"], None),
    ] {
        let h = harness(vec![plan(steps), Reply::Text("That's it.".into())], 100_000).await;
        let s = h.session().await;
        h.send(&s.id, "Do all of it").await;
        h.settle(&s.id).await;
        let end = done(&h, &s.id).await.expect("it says that it is done");
        assert_eq!(end.far, far, "{steps:?}");
    }
}

/// The person's own Stop is no news to them.
#[tokio::test]
async fn a_stopped_turn_is_not_done() {
    let slow = Reply::Slow(Duration::from_secs(20), "Too late.".into());
    let h = harness(vec![slow], 100_000).await;
    let s = h.session().await;
    h.send(&s.id, "Sort the beds").await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let stop = Request::Abort {
        session_id: s.id.clone(),
    };
    h.engine.handle(stop, None).await.unwrap();
    h.settle(&s.id).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(h.info(&s.id).await.now.done, None);
}
