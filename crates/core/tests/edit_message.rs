//! A message the user sent, changed: the chat goes back to before it and the
//! new one goes out, as one step.

mod common;
use std::time::Duration;

use common::*;
use tessera_proto::*;

async fn edit(
    h: &Harness,
    id: &str,
    of: &Entry,
    text: &str,
    client_id: Option<&str>,
    files: bool,
) -> Result<RewindResult, ApiError> {
    h.engine
        .handle(
            Request::EditMessage {
                session_id: id.into(),
                seq: of.seq,
                ts: of.ts,
                content: vec![ContentPart::text(text)],
                attachments: Vec::new(),
                client_id: client_id.map(str::to_owned),
                voice: None,
                files,
            },
            None,
        )
        .await
        .map(|v| serde_json::from_value(v).unwrap())
}

fn said(entries: &[Entry]) -> Vec<String> {
    entries
        .iter()
        .filter_map(|e| match &e.body {
            EntryBody::User {
                content,
                author: None,
            } => Some(plain_text(content)),
            _ => None,
        })
        .collect()
}

async fn message(h: &Harness, id: &str, text: &str) -> Entry {
    let all = h.entries(id).await;
    all.iter()
        .find(|e| {
            matches!(&e.body, EntryBody::User { content, author: None } if plain_text(content) == text)
        })
        .cloned()
        .unwrap_or_else(|| panic!("no message {text:?}"))
}

async fn archived(h: &Harness) -> Vec<SessionInfo> {
    let list = Request::ListSessions { archived: true };
    serde_json::from_value(h.engine.handle(list, None).await.unwrap()).unwrap()
}

#[tokio::test]
async fn a_changed_message_takes_the_place_of_the_old_one() {
    let h = harness(
        ["one", "two", "three"]
            .map(|t| Reply::Text(t.into()))
            .to_vec(),
        100_000,
    )
    .await;
    let s = h.session().await;
    for text in ["plant tomatoes", "and beans"] {
        h.send(&s.id, text).await;
        h.settle(&s.id).await;
    }
    let first = message(&h, &s.id, "plant tomatoes").await;
    let res = edit(&h, &s.id, &first, "plant peas", Some("ab12"), false)
        .await
        .unwrap();
    assert_eq!((res.to_seq, res.removed_entries), (first.seq - 1, 4));
    h.settle(&s.id).await;
    let now = h.entries(&s.id).await;
    assert_eq!(said(&now), ["plant peas"]);
    let sent = message(&h, &s.id, "plant peas").await;
    assert_eq!(sent.seq, first.seq);
    // The model was asked without what is gone.
    let asked = h.mock.state.requests.lock().last().unwrap().to_string();
    assert!(asked.contains("plant peas") && !asked.contains("beans"));
    // The chat as it was is in the archive, once.
    let kept = archived(&h).await;
    assert_eq!(kept.len(), 1);
    assert_eq!(kept[0].id, res.branch.unwrap().id);
    assert_eq!(
        said(&h.entries(&kept[0].id).await),
        ["plant tomatoes", "and beans"]
    );

    // No answer reached the app, and it asks again: nothing happens twice.
    let again = edit(&h, &s.id, &first, "plant peas", Some("ab12"), false)
        .await
        .unwrap();
    assert!(again.branch.is_none() && again.removed_entries == 0);
    // Another device still shows the old message: the new one is left alone.
    let late = edit(&h, &s.id, &first, "plant corn", Some("cd34"), false).await;
    if sent.ts != first.ts {
        assert_eq!(late.unwrap_err().code, ErrorCode::Conflict);
    }
    h.settle(&s.id).await;
    assert_eq!(h.entries(&s.id).await.len(), now.len());
    assert_eq!(archived(&h).await.len(), 1);
}

#[tokio::test]
async fn it_stops_the_agent_first_and_keeps_what_waits() {
    let h = harness(
        vec![
            Reply::Text("one".into()),
            Reply::Hang("thinking about it".into()),
            Reply::Text("peas, then".into()),
            Reply::Text("and that".into()),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "hello").await;
    h.settle(&s.id).await;
    h.send(&s.id, "plant tomatoes").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    // It may be looked at while the agent works.
    let of = message(&h, &s.id, "plant tomatoes").await;
    let look = Request::Rewind {
        session_id: s.id.clone(),
        to_seq: of.seq - 1,
        files: true,
        conversation: true,
        dry_run: true,
    };
    h.engine.handle(look, None).await.unwrap();
    h.steer(&s.id, "and water them").await;
    assert_eq!(h.info(&s.id).await.status, SessionStatus::Running);

    edit(&h, &s.id, &of, "plant peas", None, false)
        .await
        .unwrap();
    h.settle(&s.id).await;
    // What was said to it meanwhile is not lost: it comes after.
    assert_eq!(
        said(&h.entries(&s.id).await),
        ["hello", "plant peas", "and water them"]
    );
}

#[tokio::test]
async fn a_message_that_is_gone_changes_and_stops_nothing() {
    let h = harness(
        vec![Reply::Text("one".into()), Reply::Hang("two".into())],
        100_000,
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "hello").await;
    h.settle(&s.id).await;
    h.send(&s.id, "plant tomatoes").await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    let mut of = message(&h, &s.id, "hello").await;
    for change in ["", "plant peas"] {
        if !change.is_empty() {
            of.ts += 1;
        }
        let refused = edit(&h, &s.id, &of, change, None, true).await.unwrap_err();
        let expected = if change.is_empty() {
            ErrorCode::BadRequest
        } else {
            ErrorCode::Conflict
        };
        assert_eq!(refused.code, expected, "{refused:?}");
        assert_eq!(h.info(&s.id).await.status, SessionStatus::Running);
    }
    assert_eq!(said(&h.entries(&s.id).await), ["hello", "plant tomatoes"]);
    assert!(archived(&h).await.is_empty());
}

#[tokio::test]
async fn the_files_come_back_with_it_only_when_asked() {
    for files in [false, true] {
        let h = harness(
            vec![
                Reply::Tools(vec![(
                    "write".into(),
                    serde_json::json!({"path": "beds.txt", "content": "tomatoes\n"}),
                )]),
                Reply::Text("written".into()),
                Reply::Text("again".into()),
            ],
            100_000,
        )
        .await;
        let s = h.session().await;
        h.send(&s.id, "plant tomatoes").await;
        h.settle(&s.id).await;
        let file = h.work.join("beds.txt");
        assert!(file.exists());
        let of = message(&h, &s.id, "plant tomatoes").await;
        let res = edit(&h, &s.id, &of, "plant peas", None, files)
            .await
            .unwrap();
        assert_eq!(res.deleted.len(), usize::from(files));
        assert_eq!(file.exists(), !files);
        h.settle(&s.id).await;
        // The agent is told that they are still there.
        let asked = h.mock.state.requests.lock().last().unwrap().to_string();
        assert_eq!(asked.contains("[Rewind]"), !files, "{asked}");
        assert_eq!(said(&h.entries(&s.id).await), ["plant peas"]);
    }
}

/// Files may be changed by hand while the question stands there whether the
/// agent's changes are undone. Only what was shown is overwritten.
#[tokio::test]
async fn what_was_written_after_the_question_stays() {
    let write = |path: &str, content: &str| {
        let args = serde_json::json!({"path": path, "content": content});
        ("write".to_string(), args)
    };
    let read = |path: &str| ("read".to_string(), serde_json::json!({"path": path}));
    let h = harness(
        vec![
            Reply::Tools(vec![
                read("beds.txt"),
                read("pots.txt"),
                read("roof.txt"),
                write("beds.txt", "tomatoes\n"),
                write("pots.txt", "tomatoes\n"),
                write("roof.txt", "tomatoes\n"),
                write("new.txt", "tomatoes\n"),
            ]),
            Reply::Text("written".into()),
            Reply::Text("again".into()),
        ],
        100_000,
    )
    .await;
    let file = |name: &str| h.work.join(name);
    let add = |name: &str, line: &str| {
        let text = std::fs::read_to_string(file(name)).unwrap() + line;
        std::fs::write(file(name), text).unwrap();
    };
    for name in ["beds.txt", "pots.txt", "roof.txt"] {
        std::fs::write(file(name), "beans\n").unwrap();
    }
    let s = h.session().await;
    h.send(&s.id, "plant tomatoes").await;
    h.settle(&s.id).await;
    let of = message(&h, &s.id, "plant tomatoes").await;
    // Changed before the question: that is what it says.
    add("pots.txt", "basil\n");
    let look = Request::Rewind {
        session_id: s.id.clone(),
        to_seq: of.seq - 1,
        files: true,
        conversation: true,
        dry_run: true,
    };
    let shown: RewindResult =
        serde_json::from_value(h.engine.handle(look, None).await.unwrap()).unwrap();
    assert_eq!(shown.restored, ["beds.txt", "pots.txt", "roof.txt"]);
    assert_eq!(shown.deleted, ["new.txt"]);
    assert!(shown.notes.len() == 1 && shown.notes[0].starts_with("pots.txt"));
    assert!(shown.skipped.is_empty());
    // And while it stands there.
    add("beds.txt", "my own line\n");
    add("new.txt", "my own line\n");

    let res = edit(&h, &s.id, &of, "plant peas", None, true)
        .await
        .unwrap();
    let now = |name: &str| std::fs::read_to_string(file(name)).unwrap();
    assert_eq!(now("beds.txt"), "tomatoes\nmy own line\n");
    assert_eq!(now("new.txt"), "tomatoes\nmy own line\n");
    assert_eq!(
        (now("pots.txt"), now("roof.txt")),
        (now("roof.txt"), "beans\n".into())
    );
    assert_eq!(res.restored, ["pots.txt", "roof.txt"]);
    assert!(res.deleted.is_empty());
    let left: Vec<(&str, &str)> = res
        .skipped
        .iter()
        .map(|s| (s.path.as_str(), s.reason.as_str()))
        .collect();
    let why = "changed meanwhile, by a command or by hand";
    assert_eq!(left, [("beds.txt", why), ("new.txt", why)]);
    h.settle(&s.id).await;
    assert_eq!(said(&h.entries(&s.id).await), ["plant peas"]);
}

#[tokio::test]
async fn writing_in_an_archived_chat_brings_it_back() {
    let h = harness(
        vec![Reply::Text("one".into()), Reply::Text("two".into())],
        100_000,
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "hello").await;
    h.settle(&s.id).await;
    let archive = serde_json::from_value(serde_json::json!({
        "method": "update_session",
        "params": { "session_id": s.id, "archived": true }
    }))
    .unwrap();
    h.engine.handle(archive, None).await.unwrap();
    assert_eq!(archived(&h).await.len(), 1);
    h.send(&s.id, "still there?").await;
    h.settle(&s.id).await;
    assert!(archived(&h).await.is_empty());
    assert!(!h.info(&s.id).await.archived);
}
