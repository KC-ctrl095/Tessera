//! A new chat is named as soon as its first turn starts, not when it ends.

mod common;

use std::time::Duration;

use common::*;
use tessera_proto::*;

#[tokio::test]
async fn a_chat_is_named_while_its_first_turn_still_runs() {
    let h = harness(
        vec![Reply::Slow(Duration::from_secs(3), "Done at last.".into())],
        100_000,
    )
    .await;
    let s = h.session().await;
    h.send(&s.id, "Plan the move of the NAS backups to the new pool")
        .await;
    // Long before the slow answer: first the message itself, then the model's title.
    let mut titles = Vec::new();
    for _ in 0..40 {
        let info = h.info(&s.id).await;
        if titles.last() != Some(&info.title) {
            titles.push(info.title.clone());
        }
        if info.title == "Test Title" {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    let info = h.info(&s.id).await;
    assert_eq!(info.title, "Test Title", "{titles:?}");
    assert_eq!(
        info.status,
        SessionStatus::Running,
        "named before the turn ends"
    );
    h.settle(&s.id).await;
    assert_eq!(h.info(&s.id).await.title, "Test Title");
}

#[tokio::test]
async fn chats_left_unnamed_by_a_restart_take_their_first_message() {
    let dir;
    let (a, b);
    {
        let h = harness(
            vec![
                Reply::Slow(Duration::from_secs(5), "late".into()),
                Reply::Text("ok".into()),
            ],
            100_000,
        )
        .await;
        let s1 = h.session().await;
        h.send(&s1.id, "Sort the holiday photos by place").await;
        let s2 = h.session().await;
        h.send(&s2.id, "Check the backup logs").await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        (a, b) = (s1.id, s2.id);
        dir = h.dir;
        drop(h.engine);
    }
    // As older versions left them: never named; one still running, one stopped by an earlier restart.
    let store = tessera_core::store::Store::open(&dir.path().join("tessera.db")).unwrap();
    for (id, status) in [
        (&a, SessionStatus::Running),
        (&b, SessionStatus::Interrupted),
    ] {
        let (mut info, mut internal) = store.get_session(id).unwrap().unwrap();
        info.title = String::new();
        info.status = status;
        internal.titled = false;
        store.put_session(&info, &internal).unwrap();
    }
    drop(store);
    let engine = tessera_core::Engine::open(
        tessera_core::config::Paths::at(dir.path()),
        tessera_core::EngineOptions { scheduler: false },
    )
    .await
    .unwrap();
    let (ia, _) = engine.store().get_session(&a).unwrap().unwrap();
    let (ib, _) = engine.store().get_session(&b).unwrap().unwrap();
    assert_eq!(ia.title, "Sort the holiday photos by place");
    assert_eq!(ia.status, SessionStatus::Interrupted);
    assert_eq!(ib.title, "Check the backup logs");
}

fn send_file(id: &str, text: &str, name: &str, data: &[u8]) -> Request {
    use base64::Engine as _;
    Request::Send {
        client_id: None,
        voice: None,
        session_id: id.into(),
        content: vec![ContentPart::text(text)],
        delivery: Delivery::Auto,
        attachments: vec![Attachment {
            name: name.into(),
            mime: match name.ends_with(".png") {
                true => "image/png".into(),
                false => "application/octet-stream".into(),
            },
            data: base64::engine::general_purpose::STANDARD.encode(data),
        }],
    }
}

/// What the model was shown to find a name in, request by request.
fn asked_for_names(h: &Harness) -> Vec<String> {
    let requests = h.mock.state.requests.lock();
    let asked = requests.iter().filter(|r| title_request(r));
    asked
        .map(|r| r["messages"].as_array().unwrap().last().unwrap()["content"].to_string())
        .collect()
}

async fn rename(h: &Harness, id: &str, name: &str) {
    let rename = Request::UpdateSession {
        session_id: id.into(),
        title: Some(name.into()),
        model: None,
        thinking: None,
        permission: None,
        pinned: None,
        archived: None,
        cwd: None,
        members: None,
        fast: None,
        subagents: None,
    };
    h.engine.handle(rename, None).await.unwrap();
}

async fn named(h: &Harness, id: &str, name: &str) {
    for _ in 0..80 {
        if h.info(id).await.title == name {
            break;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    assert_eq!(h.info(id).await.title, name);
}

/// A chat that begins with nothing but a file is called like the file until
/// the answer says what it is about. The server's note about the file is for
/// the model that answers and never makes a name.
#[tokio::test]
async fn a_chat_that_begins_with_a_file_is_named_after_the_answer() {
    let h = harness(
        vec![
            Reply::Slow(
                Duration::from_millis(400),
                "It is about **raised beds**.".into(),
            ),
            Reply::Text("Two kinds.".into()),
        ],
        100_000,
    )
    .await;
    let s = h.session().await;
    let first = send_file(&s.id, "", "report.pdf", b"%PDF-1.7\0binary");
    h.engine.handle(first, None).await.unwrap();
    // While it works, the line under the name is the file too.
    named(&h, &s.id, "report.pdf").await;
    assert_eq!(h.info(&s.id).await.preview, "report.pdf");
    assert!(asked_for_names(&h).is_empty(), "there is nothing to go by");
    h.settle(&s.id).await;
    named(&h, &s.id, "Test Title").await;
    let asked = asked_for_names(&h);
    assert_eq!(asked.len(), 1);
    assert!(
        asked[0].contains("It is about **raised beds**."),
        "{asked:?}"
    );
    // With words of its own the chat is named after those.
    let s = h.session().await;
    let second = send_file(&s.id, "How many kinds?", "seeds.csv", b"basil,2");
    h.engine.handle(second, None).await.unwrap();
    h.settle(&s.id).await;
    named(&h, &s.id, "Test Title").await;
    let asked = asked_for_names(&h);
    assert_eq!(asked.len(), 2);
    assert!(asked[1].contains("How many kinds?"), "{asked:?}");
    assert!(!asked[1].contains("seeds.csv"), "{asked:?}");
}

/// A model that says "New chat" was shown nothing it could name. What the
/// chat is called already stays, and the first words of an answer say more
/// than the name of a file.
#[tokio::test]
async fn no_chat_is_taken_back_to_new_chat() {
    let h = harness(
        vec![
            Reply::Text("The upper bed has room for basil and thyme.".into()),
            Reply::Text("Every second evening.".into()),
        ],
        100_000,
    )
    .await;
    *h.mock.state.title.lock() = Some("New chat".into());
    let s = h.session().await;
    let photo = send_file(&s.id, "", "upper-bed.pdf", b"%PDF-1.7\0binary");
    h.engine.handle(photo, None).await.unwrap();
    h.settle(&s.id).await;
    named(&h, &s.id, "The upper bed has room for basil and thyme").await;
    let s = h.session().await;
    h.send(&s.id, "How often do I water them?").await;
    h.settle(&s.id).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(asked_for_names(&h).len(), 2);
    assert_eq!(h.info(&s.id).await.title, "How often do I water them?");
}

/// A photo without a word: the camera's name for it says nothing.
#[tokio::test]
async fn a_chat_that_begins_with_a_photo_is_called_photo_until_the_answer() {
    let slow = Reply::Slow(Duration::from_millis(400), "That is mildew.".into());
    let h = harness(vec![slow], 100_000).await;
    let s = h.session().await;
    let photo = send_file(&s.id, "", "IMG_2034.png", b"\x89PNG\r\n\x1a\n");
    h.engine.handle(photo, None).await.unwrap();
    named(&h, &s.id, "Photo").await;
    h.settle(&s.id).await;
    named(&h, &s.id, "Test Title").await;
    assert!(asked_for_names(&h)[0].contains("That is mildew."));
}

/// The name a person gives while the first answer is on its way stays.
#[tokio::test]
async fn the_answer_does_not_rename_what_the_person_named() {
    let slow = Reply::Slow(Duration::from_millis(400), "It is about beds.".into());
    let h = harness(vec![slow], 100_000).await;
    let s = h.session().await;
    let first = send_file(&s.id, "", "report.pdf", b"%PDF-1.7\0binary");
    h.engine.handle(first, None).await.unwrap();
    named(&h, &s.id, "report.pdf").await;
    rename(&h, &s.id, "Beds").await;
    h.settle(&s.id).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(h.info(&s.id).await.title, "Beds");
    assert!(asked_for_names(&h).is_empty());
}

/// Older versions called a chat after the report of its first helper, and a
/// scheduled run after its task and the date. Both are put right once.
#[tokio::test]
async fn names_the_app_made_of_its_own_words_are_put_right() {
    let dir;
    let (a, b, c);
    {
        let h = harness(vec![Reply::Text("ok".into()); 3], 100_000).await;
        let mut ids = Vec::new();
        for text in ["Let helpers compare the neighbours", "Beds", "Water"] {
            let s = h.session().await;
            h.send(&s.id, text).await;
            h.settle(&s.id).await;
            ids.push(s.id);
        }
        (a, b, c) = (ids.remove(0), ids.remove(0), ids.remove(0));
        tokio::time::sleep(Duration::from_millis(200)).await;
        dir = h.dir;
        drop(h.engine);
    }
    let store = tessera_core::store::Store::open(&dir.path().join("tessera.db")).unwrap();
    for (id, title, kind) in [
        (
            &a,
            "[Report from subagent Good neighbours ·",
            SessionKind::Chat,
        ),
        (&b, "New chat", SessionKind::Chat),
        (&c, "Water the beds · 2026-10-12 18:05", SessionKind::Job),
    ] {
        let (mut info, internal) = store.get_session(id).unwrap().unwrap();
        (info.title, info.kind) = (title.into(), kind);
        store.put_session(&info, &internal).unwrap();
    }
    drop(store);
    let engine = tessera_core::Engine::open(
        tessera_core::config::Paths::at(dir.path()),
        tessera_core::EngineOptions { scheduler: false },
    )
    .await
    .unwrap();
    let title = |id: &str| engine.store().get_session(id).unwrap().unwrap().0.title;
    assert_eq!(title(&a), "Let helpers compare the neighbours");
    // What only says little may be the person's own name for it.
    assert_eq!(title(&b), "New chat");
    assert_eq!(title(&c), "Water the beds");
}

/// Older versions named a chat after its first words with the password in
/// them. The first start of this one goes through the names.
#[tokio::test]
async fn names_with_a_password_from_before_get_dots() {
    let dir;
    let id;
    {
        let h = harness(vec![Reply::Text("ok".into())], 100_000).await;
        let s = h.session().await;
        h.send(&s.id, "Beds").await;
        h.settle(&s.id).await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        (dir, id) = (h.dir, s.id);
        drop(h.engine);
    }
    let old = "Garage code password is Purple-Otter-1188, do";
    let store = tessera_core::store::Store::open(&dir.path().join("tessera.db")).unwrap();
    let (mut info, internal) = store.get_session(&id).unwrap().unwrap();
    info.title = old.into();
    store.put_session(&info, &internal).unwrap();
    drop(store);
    let db = rusqlite::Connection::open(dir.path().join("tessera.db")).unwrap();
    let gone = db.execute("DELETE FROM meta WHERE key = 'names_veiled'", []);
    assert_eq!(gone.unwrap(), 1);
    // (Nor does an older version say whether a chat rests.)
    db.execute("UPDATE sessions SET awake = NULL", []).unwrap();
    drop(db);
    let engine = tessera_core::Engine::open(
        tessera_core::config::Paths::at(dir.path()),
        tessera_core::EngineOptions { scheduler: false },
    )
    .await
    .unwrap();
    let title = engine.store().get_session(&id).unwrap().unwrap().0.title;
    assert_eq!(title, "Garage code password is •••, do");
}
