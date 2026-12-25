//! "Finished" comes once, when long work has really ended: not while the
//! chat's own helpers are still at work (their reports start its next turn),
//! not before a queued message it takes up next. Against the scripted mock.

mod common;

use std::time::Duration;

use common::*;
use serde_json::json;
use tessera_proto::*;

fn notifications(events: &mut tokio::sync::broadcast::Receiver<Event>) -> Vec<UserNotification> {
    let mut out = Vec::new();
    while let Ok(e) = events.try_recv() {
        if let Event::Notification { notification } = e {
            out.push(notification);
        }
    }
    out
}

async fn finished(h: &Harness) -> Vec<UserNotification> {
    let v = h
        .engine
        .handle(Request::ListNotificationInbox, None)
        .await
        .unwrap();
    let items: Vec<UserNotification> = serde_json::from_value(v).unwrap();
    items.into_iter().filter(|n| n.kind == "finished").collect()
}

fn said(entries: &[Entry]) -> Vec<String> {
    entries
        .iter()
        .filter_map(|e| match &e.body {
            EntryBody::Assistant { content, .. } => Some(
                content
                    .iter()
                    .filter_map(|p| match p {
                        AssistantPart::Text { text } => Some(text.as_str()),
                        _ => None,
                    })
                    .collect::<String>(),
            ),
            _ => None,
        })
        .filter(|t| !t.is_empty())
        .collect()
}

async fn until_said(h: &Harness, id: &str, text: &str) {
    for _ in 0..400 {
        if said(&h.entries(id).await).iter().any(|t| t == text) {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("never said {text:?}: {:?}", said(&h.entries(id).await));
}

#[tokio::test]
async fn long_work_with_helpers_is_finished_once_when_all_of_it_ends() {
    // Every turn counts as long work here.
    let h = harness_agent(vec![], 100_000, "notify_after_minutes = 0.0000001").await;
    h.mock.route(
        "<LONG-PARENT>",
        Reply::Tools(vec![(
            "agent".into(),
            json!({"tasks": [{"name": "Slowpoke", "prompt": "Take your time <LONG-HELPER>"}]}),
        )]),
    );
    h.mock
        .route("<LONG-PARENT>", Reply::Text("The helper is on it.".into()));
    h.mock.route(
        "<LONG-PARENT>",
        Reply::Text("All done after the helper.".into()),
    );
    let release = std::sync::Arc::new(tokio::sync::Notify::new());
    h.mock.route(
        "<LONG-HELPER>",
        Reply::Gate("Helper report.".into(), release.clone()),
    );
    let mut events = h.engine.subscribe();
    let chat = h.session().await;
    h.send(&chat.id, "Work long <LONG-PARENT>").await;
    until_said(&h, &chat.id, "The helper is on it.").await;
    h.settle(&chat.id).await;
    // Its turn ended, but its helper is still at work: not finished.
    assert!(notifications(&mut events).is_empty());
    assert!(finished(&h).await.is_empty());
    release.notify_one();
    // The only helper wakes its lead without waiting for the minute.
    tokio::time::timeout(Duration::from_secs(10), async {
        while !h.entries(&chat.id).await.iter().any(|e| {
            matches!(
                &e.body,
                EntryBody::User { content, .. } if plain_text(content).contains("Helper report.")
            )
        }) {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .unwrap();
    until_said(&h, &chat.id, "All done after the helper.").await;
    h.settle(&chat.id).await;
    assert!(
        notifications(&mut events).is_empty(),
        "long work is not an implicit phone alert request"
    );
    let n = finished(&h).await;
    assert!(
        n.iter()
            .all(|n| n.level == NotificationLevel::Digest && n.quiet)
    );
    assert_eq!(n.len(), 1, "{n:?}");
    assert_eq!(n[0].title, "Finished");
    assert!(n[0].body.ends_with("All done after the helper."), "{n:?}");
    advance_reports().await;
    assert_eq!(
        said(&h.entries(&chat.id).await),
        ["The helper is on it.", "All done after the helper."]
    );
    let first_id = n[0].id;
    // A new message is new work, still only a digest item unless an alert was asked for.
    h.send(&chat.id, "And one more thing").await;
    h.settle(&chat.id).await;
    assert!(
        notifications(&mut events).is_empty(),
        "long work is not an implicit phone alert request"
    );
    let n = finished(&h).await;
    assert!(
        n.iter()
            .all(|n| n.level == NotificationLevel::Digest && n.quiet)
    );
    assert_eq!(
        n.len(),
        1,
        "new work replaces the recent finished item without paging: {n:?}"
    );
    assert_eq!(n[0].title, "Finished");
    assert_ne!(n[0].id, first_id, "new work has its own inbox revision");
    // A stale read of the replaced item cannot consume the new result.
    h.engine
        .handle(
            Request::SeenNotifications {
                ids: vec![first_id],
                session_id: None,
            },
            None,
        )
        .await
        .unwrap();
    assert!(!finished(&h).await[0].seen);
}

#[tokio::test]
async fn a_queued_message_is_part_of_the_same_work() {
    let h = harness_agent(vec![], 100_000, "notify_after_minutes = 0.0000001").await;
    h.mock.route(
        "<QUEUE-FIRST>",
        Reply::Slow(Duration::from_secs(2), "First part done.".into()),
    );
    h.mock
        .route("<QUEUE-FIRST>", Reply::Text("Second part done.".into()));
    let mut events = h.engine.subscribe();
    let chat = h.session().await;
    h.send(&chat.id, "Start <QUEUE-FIRST>").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    // Sent while it works: queued, taken up right after.
    h.send(&chat.id, "and then the second part").await;
    until_said(&h, &chat.id, "Second part done.").await;
    h.settle(&chat.id).await;
    assert!(
        notifications(&mut events).is_empty(),
        "long work is not an implicit phone alert request"
    );
    let n = finished(&h).await;
    assert!(
        n.iter()
            .all(|n| n.level == NotificationLevel::Digest && n.quiet)
    );
    assert_eq!(n.len(), 1, "{n:?}");
    assert!(n[0].body.ends_with("Second part done."), "{n:?}");
}
