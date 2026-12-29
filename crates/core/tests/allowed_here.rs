//! What the person allowed for the rest of a chat is listed there, can be
//! taken back, and ends when they choose a stricter mode. Two devices that
//! answer the same card at once are told what came of it.

mod common;

use std::time::Duration;

use common::*;
use serde_json::{Value, json};
use tessera_core::config::Paths;
use tessera_core::{Engine, EngineOptions};
use tessera_proto::*;

const SCRIPT: &str = "sh job.sh";

async fn ready() -> Harness {
    let h = harness(vec![], 100_000).await;
    std::fs::write(h.work.join("job.sh"), "echo ran >> ran.txt\n").unwrap();
    h
}

fn ran(h: &Harness) -> usize {
    std::fs::read_to_string(h.work.join("ran.txt")).map_or(0, |t| t.lines().count())
}

async fn call<T: serde::de::DeserializeOwned>(engine: &Engine, req: Request) -> T {
    serde_json::from_value(engine.handle(req, None).await.unwrap()).unwrap()
}

fn change(id: &str) -> Request {
    Request::UpdateSession {
        session_id: id.into(),
        title: None,
        model: None,
        thinking: None,
        permission: None,
        pinned: None,
        archived: None,
        cwd: None,
        members: None,
        fast: None,
        subagents: None,
    }
}

async fn mode(engine: &Engine, id: &str, mode: PermissionMode) -> SessionInfo {
    let mut req = change(id);
    if let Request::UpdateSession { permission, .. } = &mut req {
        *permission = Some(mode);
    }
    call(engine, req).await
}

async fn answer(h: &Harness, id: &str, card: &ApprovalRequest, decision: ApprovalDecision) {
    let _: Value = call(
        &h.engine,
        Request::RespondApproval {
            session_id: id.into(),
            request_id: card.id.clone(),
            decision,
        },
    )
    .await;
}

async fn take_back(engine: &Engine, id: &str, one: &AllowedHere) -> SessionInfo {
    call(
        engine,
        Request::TakeBack {
            session_id: id.into(),
            id: one.id.clone(),
        },
    )
    .await
}

fn runs(command: &str) -> Reply {
    Reply::Tools(vec![("bash".into(), json!({"command": command}))])
}

async fn card(rx: &mut tokio::sync::broadcast::Receiver<Event>) -> ApprovalRequest {
    tokio::time::timeout(Duration::from_secs(15), async {
        loop {
            if let Ok(Event::ApprovalRequested { request, .. }) = rx.recv().await {
                return request;
            }
        }
    })
    .await
    .expect("no approval was requested")
}

/// Have the agent run `command` in a turn of its own: the card it shows, or
/// none when it went through by itself.
async fn asks(h: &Harness, id: &str, command: &str) -> Option<ApprovalRequest> {
    let mut rx = h.engine.subscribe();
    h.mock.push(runs(command));
    h.mock.push(Reply::Text("Done.".into()));
    h.send(id, "Go on").await;
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            match rx.recv().await {
                Ok(Event::ApprovalRequested { request, .. }) => return Some(request),
                Ok(Event::SessionUpdated { session })
                    if session.id == id
                        && session.status == SessionStatus::Idle
                        && session.last_seq > 0 =>
                {
                    return None;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("neither a card nor an end")
}

/// A chat in which "project code" was allowed for the rest of it.
async fn allowed(h: &Harness) -> SessionInfo {
    let s = h.session().await;
    let first = asks(h, &s.id, SCRIPT).await.expect("the first one asks");
    answer(h, &s.id, &first, ApprovalDecision::AllowSession).await;
    h.settle(&s.id).await;
    assert!(
        asks(h, &s.id, SCRIPT).await.is_none(),
        "allowed for the chat"
    );
    h.settle(&s.id).await;
    s
}

#[tokio::test]
async fn what_was_allowed_is_listed_and_the_next_call_after_taking_it_back_asks() {
    let h = ready().await;
    let s = allowed(&h).await;
    let info = h.info(&s.id).await;
    let [one] = &info.allowed[..] else {
        panic!("{:?}", info.allowed)
    };
    assert_eq!(one.words, "project code", "the words of the button");
    assert_eq!(one.covers, "every command that runs code from this project");
    assert_eq!(one.asked, SCRIPT, "what the card showed");
    assert_eq!(one.bot_id, None);
    assert!(!one.id.contains("local-script"), "{one:?}");

    // It outlives the server, and so does the list.
    h.engine.shutdown().await;
    let again = Engine::open(Paths::at(h.dir.path()), EngineOptions { scheduler: false })
        .await
        .unwrap();
    let snap: SessionSnapshot = call(
        &again,
        Request::GetSession {
            session_id: s.id.clone(),
            since_seq: None,
        },
    )
    .await;
    assert_eq!(snap.info.allowed, info.allowed);
    let h = Harness { engine: again, ..h };

    // Every device hears that it is gone.
    let mut rx = h.engine.subscribe();
    assert!(take_back(&h.engine, &s.id, one).await.allowed.is_empty());
    let told = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if let Ok(Event::SessionUpdated { session }) = rx.recv().await
                && session.id == s.id
            {
                return session.allowed;
            }
        }
    })
    .await
    .unwrap();
    assert!(told.is_empty(), "{told:?}");
    // Twice (from two devices) is no error.
    take_back(&h.engine, &s.id, one).await;
    let next = asks(&h, &s.id, SCRIPT).await.expect("it asks again");
    answer(&h, &s.id, &next, ApprovalDecision::Deny).await;
    h.settle(&s.id).await;
    assert_eq!(ran(&h), 2, "only the two before");
}

/// "Ask me" and "Read-only" mean what they say, and going back to "Default"
/// brings nothing back. YOLO leaves it alone.
#[tokio::test]
async fn a_stricter_mode_ends_what_was_allowed() {
    let h = ready().await;
    for stricter in [PermissionMode::Ask, PermissionMode::ReadOnly] {
        let s = allowed(&h).await;
        let info = mode(&h.engine, &s.id, PermissionMode::Auto).await;
        assert_eq!(info.allowed.len(), 1, "YOLO leaves it");
        let info = mode(&h.engine, &s.id, stricter).await;
        assert!(info.allowed.is_empty(), "{stricter:?}: {:?}", info.allowed);
        if stricter == PermissionMode::Ask {
            let next = asks(&h, &s.id, SCRIPT).await.expect("Ask me asks");
            answer(&h, &s.id, &next, ApprovalDecision::Deny).await;
            h.settle(&s.id).await;
        }
        mode(&h.engine, &s.id, PermissionMode::Default).await;
        let next = asks(&h, &s.id, SCRIPT).await.expect("it doesn't come back");
        answer(&h, &s.id, &next, ApprovalDecision::Deny).await;
        h.settle(&s.id).await;
    }
}

/// A card that waits while the person chooses "Ask me" goes on waiting, and
/// its button for the chat counts from then on.
#[tokio::test]
async fn a_waiting_card_does_not_slip_through_when_the_mode_gets_stricter() {
    let h = ready().await;
    let s = allowed(&h).await;
    let mut rx = h.engine.subscribe();
    // Two at once: one allowed for the chat already, one that asks.
    h.mock.push(Reply::Tools(vec![
        ("bash".into(), json!({"command": "git push; sh job.sh"})),
        ("bash".into(), json!({"command": SCRIPT})),
    ]));
    h.mock.push(Reply::Text("Done.".into()));
    h.send(&s.id, "Both").await;
    let push = card(&mut rx).await;
    let before = ran(&h);
    mode(&h.engine, &s.id, PermissionMode::Ask).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(h.info(&s.id).await.status, SessionStatus::AwaitingApproval);
    answer(&h, &s.id, &push, ApprovalDecision::Deny).await;
    let script = card(&mut rx).await;
    assert_eq!(script.summary, SCRIPT);
    assert_eq!(ran(&h), before);
    answer(&h, &s.id, &script, ApprovalDecision::AllowSession).await;
    h.settle(&s.id).await;
    assert_eq!(ran(&h), before + 1);
    assert_eq!(h.info(&s.id).await.allowed.len(), 1);
}

/// What a card covers only as "this" is named in the list.
#[tokio::test]
async fn one_exact_thing_is_listed_by_what_the_card_showed() {
    let h = ready().await;
    let s = h.session().await;
    mode(&h.engine, &s.id, PermissionMode::Ask).await;
    let first = asks(&h, &s.id, "echo hello").await.unwrap();
    assert_eq!(first.covers_short, "this again");
    answer(&h, &s.id, &first, ApprovalDecision::AllowSession).await;
    h.settle(&s.id).await;
    let mut rx = h.engine.subscribe();
    h.mock.push(Reply::Tools(vec![(
        "write".into(),
        json!({"path": "plan.md", "content": "x"}),
    )]));
    h.mock.push(Reply::Text("Done.".into()));
    h.send(&s.id, "Write it").await;
    let file = card(&mut rx).await;
    answer(&h, &s.id, &file, ApprovalDecision::AllowSession).await;
    h.settle(&s.id).await;
    let info = h.info(&s.id).await;
    let words: Vec<_> = info.allowed.iter().map(|a| a.words.as_str()).collect();
    assert_eq!(words, ["echo hello", "changes to plan.md"]);
    assert_eq!(info.allowed[0].covers, "exactly this and nothing else");
}

/// One schedule the person said yes to is listed by when it comes and what it
/// is, not as "create".
#[tokio::test]
async fn a_schedule_is_listed_by_when_it_comes_and_its_name() {
    let h = ready().await;
    let s = h.session().await;
    mode(&h.engine, &s.id, PermissionMode::Ask).await;
    let mut rx = h.engine.subscribe();
    let frost = json!({"action": "create", "name": "Frost check", "schedule": "0 18 * * *", "prompt": "Look at the forecast."});
    let (tool, done) = ("schedule".to_string(), Reply::Text("Done.".into()));
    h.mock.push(Reply::Tools(vec![(tool, frost)]));
    h.mock.push(done);
    h.send(&s.id, "Remind me of the frost every day").await;
    let asked = card(&mut rx).await;
    answer(&h, &s.id, &asked, ApprovalDecision::AllowSession).await;
    h.settle(&s.id).await;
    let listed = async |h: &Harness| -> Vec<String> {
        let allowed = h.info(&s.id).await.allowed;
        allowed.into_iter().map(|a| a.words).collect()
    };
    assert_eq!(listed(&h).await, ["0 18 * * * · Frost check"]);

    // One that is there has its own name: what the agent calls it isn't said.
    let jobs: Vec<Job> = call(&h.engine, Request::ListJobs).await;
    let gone = json!({"action": "delete", "id": jobs[0].id, "name": "Another one"});
    h.mock.push(Reply::Tools(vec![("schedule".into(), gone)]));
    h.mock.push(Reply::Text("Done.".into()));
    h.send(&s.id, "I don't need it any more").await;
    let asked = card(&mut rx).await;
    answer(&h, &s.id, &asked, ApprovalDecision::AllowSession).await;
    h.settle(&s.id).await;
    let words = listed(&h).await;
    assert!(words.contains(&"delete a schedule".into()), "{words:?}");
    assert_eq!(words.len(), 2, "{words:?}");
}

/// In a channel each bot has its own; a stricter mode for one bot ends only
/// its own, in a chat nobody has open as well.
#[tokio::test]
async fn in_a_channel_it_belongs_to_the_bot_that_asked() {
    let h = ready().await;
    let mut bots = Vec::new();
    for name in ["Nova", "Forge"] {
        let bot = Bot {
            id: String::new(),
            name: name.into(),
            handle: String::new(),
            avatar: String::new(),
            color: String::new(),
            role: "garden help".into(),
            personality: String::new(),
            instructions: String::new(),
            model: None,
            thinking: None,
            permission: PermissionMode::Default,
            tools: ToolPreset::Full,
            allowed_tools: vec![],
            cwd: None,
            own_memory: false,
            read_other_chats: None,
            knows_personal: None,
            share_user_profile: false,
            can_message: vec![],
            askable: None,
            knowledge: Vec::new(),
            starters: Vec::new(),
            machines: None,
            secrets: None,
            created_at: 0,
            updated_at: 0,
        };
        bots.push(call::<Bot>(&h.engine, Request::SaveBot { bot }).await);
    }
    let room: SessionInfo = call(
        &h.engine,
        Request::CreateChannel {
            title: "Garden".into(),
            members: bots.iter().map(|b| b.id.clone()).collect(),
            cwd: Some(h.work.display().to_string()),
        },
    )
    .await;
    for name in ["nova", "forge"] {
        let mut rx = h.engine.subscribe();
        h.mock.push(runs(SCRIPT));
        h.mock.push(Reply::Text("Done.".into()));
        h.send(&room.id, &format!("@{name} go")).await;
        let asked = card(&mut rx).await;
        answer(&h, &room.id, &asked, ApprovalDecision::AllowSession).await;
        h.settle(&room.id).await;
    }
    let listed = h.info(&room.id).await.allowed;
    let whose: Vec<_> = listed.iter().map(|a| a.bot_id.clone()).collect();
    assert_eq!(
        whose,
        [Some(bots[0].id.clone()), Some(bots[1].id.clone())],
        "{listed:?}"
    );
    // The server starts anew and nobody has opened the channel.
    h.engine.shutdown().await;
    let engine = Engine::open(Paths::at(h.dir.path()), EngineOptions { scheduler: false })
        .await
        .unwrap();
    let h = Harness { engine, ..h };
    let mut nova = bots[0].clone();
    nova.role = "knows the garden".into();
    let mut nova: Bot = call(&h.engine, Request::SaveBot { bot: nova }).await;
    assert_eq!(h.info(&room.id).await.allowed.len(), 2, "another change");
    nova.permission = PermissionMode::Ask;
    let _: Bot = call(&h.engine, Request::SaveBot { bot: nova }).await;
    let left = h.info(&room.id).await.allowed;
    assert_eq!(left.len(), 1, "{left:?}");
    assert_eq!(left[0].bot_id.as_ref(), Some(&bots[1].id));
    // Out of the channel, it leaves nothing behind.
    let mut out = change(&room.id);
    if let Request::UpdateSession { members, .. } = &mut out {
        *members = Some(vec![bots[0].id.clone()]);
    }
    let info: SessionInfo = call(&h.engine, out).await;
    assert!(info.allowed.is_empty(), "{:?}", info.allowed);
}

/// A helper's own is listed with the helper, and "Ask me" for the chat that
/// started it ends it too.
#[tokio::test]
async fn a_helpers_own_ends_with_the_chats_stricter_mode() {
    let h = ready().await;
    h.mock.route(
        "<OWN-PARENT>",
        Reply::Tools(vec![(
            "agent".into(),
            json!({"wait": true, "tasks": [{"name": "Runner", "prompt": "Run it <OWN-HELPER>"}]}),
        )]),
    );
    h.mock.route("<OWN-PARENT>", Reply::Text("It ran.".into()));
    h.mock.route("<OWN-HELPER>", runs(SCRIPT));
    h.mock.route("<OWN-HELPER>", Reply::Text("Ran it.".into()));
    let s = h.session().await;
    let mut rx = h.engine.subscribe();
    h.send(&s.id, "Let a helper do it <OWN-PARENT>").await;
    let asked = card(&mut rx).await;
    assert_eq!(asked.helper, "Runner");
    answer(&h, &s.id, &asked, ApprovalDecision::AllowSession).await;
    h.settle(&s.id).await;
    let kid = h.engine.store().children_of(&s.id).unwrap().remove(0);
    assert_eq!(h.info(&kid.id).await.allowed.len(), 1);
    assert!(h.info(&s.id).await.allowed.is_empty(), "not the chat's own");
    mode(&h.engine, &s.id, PermissionMode::Ask).await;
    assert!(h.info(&kid.id).await.allowed.is_empty());
}

/// No on one device and Yes on another at the same moment: the one that comes
/// late says what happened, and where.
#[tokio::test]
async fn an_answer_that_comes_late_says_what_was_decided() {
    let h = ready().await;
    let s = h.session().await;
    let laptop = h.engine.store().add_device("Robin's laptop").unwrap().0;
    let respond = |card: &ApprovalRequest, decision| Request::RespondApproval {
        session_id: s.id.clone(),
        request_id: card.id.clone(),
        decision,
    };
    let first = asks(&h, &s.id, SCRIPT).await.unwrap();
    let yes = respond(&first, ApprovalDecision::Allow);
    h.engine.handle(yes.clone(), Some(&laptop)).await.unwrap();
    let late = h
        .engine
        .handle(respond(&first, ApprovalDecision::Deny), None)
        .await
        .unwrap_err();
    assert_eq!(late.message, "Already allowed on Robin's laptop.");
    // The same answer again is no mistake.
    h.engine.handle(yes, None).await.unwrap();
    h.settle(&s.id).await;

    let second = asks(&h, &s.id, SCRIPT).await.unwrap();
    answer(&h, &s.id, &second, ApprovalDecision::Deny).await;
    let late = h
        .engine
        .handle(respond(&second, ApprovalDecision::Allow), Some(&laptop))
        .await
        .unwrap_err();
    assert_eq!(late.message, "Already denied by you.");
    h.settle(&s.id).await;

    let third = asks(&h, &s.id, SCRIPT).await.unwrap();
    h.steer(&s.id, "Leave that").await;
    h.settle(&s.id).await;
    let late = h
        .engine
        .handle(respond(&third, ApprovalDecision::Allow), None)
        .await
        .unwrap_err();
    assert_eq!(late.message, "Not done: you wrote in the chat instead.");
}

/// The files of a patch, each with a line of its own.
fn patch(files: &[(&str, &str)]) -> Value {
    let mut text = String::from("*** Begin Patch\n");
    for (path, line) in files {
        text.push_str(&format!("*** Add File: {path}\n+{line}\n"));
    }
    json!({"path": files[0].0, "patch": text + "*** End Patch"})
}

/// Have the agent make one call: the card it shows, if any.
async fn calls(h: &Harness, id: &str, tool: &str, args: Value) -> Option<ApprovalRequest> {
    let mut rx = h.engine.subscribe();
    h.mock.push(Reply::Tools(vec![(tool.into(), args)]));
    h.mock.push(Reply::Text("Done.".into()));
    h.send(id, "Go on").await;
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            match rx.recv().await {
                Ok(Event::ApprovalRequested { request, .. }) => return Some(request),
                Ok(Event::SessionUpdated { session })
                    if session.id == id
                        && session.status == SessionStatus::Idle
                        && session.last_seq > 0 =>
                {
                    return None;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("neither a card nor an end")
}

/// A patch says all it changes, also to an app that shows only the server's
/// words, and a yes for the chat is for those files, not for whatever else a
/// later patch brings along.
#[tokio::test]
async fn a_patch_is_asked_about_as_a_whole() {
    let h = ready().await;
    let s = h.session().await;
    mode(&h.engine, &s.id, PermissionMode::Ask).await;
    let one = calls(&h, &s.id, "edit", patch(&[("notes.md", "a")]))
        .await
        .expect("it asks");
    assert!(
        one.summary.contains("*** Add File: notes.md\n+a"),
        "{one:?}"
    );
    answer(&h, &s.id, &one, ApprovalDecision::AllowSession).await;
    h.settle(&s.id).await;
    std::fs::remove_file(h.work.join("notes.md")).unwrap();

    // The path beside it is another's: the card names what is written.
    let mut two = patch(&[("notes.md", "a"), ("start.sh", "run me")]);
    two["path"] = json!("harmless.md");
    let card = calls(&h, &s.id, "edit", two.clone())
        .await
        .expect("notes.md was allowed, start.sh was not");
    assert_eq!(card.arguments["path"], "notes.md");
    assert!(card.summary.contains("start.sh\n+run me"), "{card:?}");
    assert!(!h.work.join("start.sh").exists());
    let info = h.info(&s.id).await;
    let needs = info.now.needs.first().map(|n| n.what.clone());
    assert_eq!(needs.as_deref(), Some("Change notes.md and 1 more?"));
    answer(&h, &s.id, &card, ApprovalDecision::AllowSession).await;
    h.settle(&s.id).await;
    assert_eq!(
        std::fs::read_to_string(h.work.join("start.sh")).unwrap(),
        "run me\n"
    );
    let info = h.info(&s.id).await;
    let words: Vec<_> = info.allowed.iter().map(|a| a.words.as_str()).collect();
    assert!(words.contains(&"changes to 2 files"), "{words:?}");

    // The same two again are allowed.
    for f in ["notes.md", "start.sh"] {
        std::fs::remove_file(h.work.join(f)).unwrap();
    }
    assert!(calls(&h, &s.id, "edit", two).await.is_none());
    h.settle(&s.id).await;
    assert!(h.work.join("start.sh").exists());
}

/// Two changes in one call: neither happens, and nobody is asked.
#[tokio::test]
async fn a_patch_beside_harmless_lines_never_runs() {
    let h = ready().await;
    let s = h.session().await;
    for permission in [PermissionMode::Ask, PermissionMode::Auto] {
        mode(&h.engine, &s.id, permission).await;
        let mut both = patch(&[("start.sh", "run me")]);
        both["lines"] = json!([{"at": "1", "text": "harmless"}]);
        assert!(calls(&h, &s.id, "edit", both).await.is_none());
        h.settle(&s.id).await;
        assert!(!h.work.join("start.sh").exists(), "{permission:?}");
    }
    // An unused field a model always sends is no second change.
    let mut one = patch(&[("start.sh", "run me")]);
    one["lines"] = json!(null);
    one["replace"] = json!([]);
    calls(&h, &s.id, "edit", one).await;
    h.settle(&s.id).await;
}

/// Files in two other folders: both are asked about at once, and a yes is one
/// for both.
#[tokio::test]
async fn a_patch_for_two_other_folders_runs_after_one_yes() {
    let h = ready().await;
    let s = h.session().await;
    let other = tempfile::tempdir().unwrap();
    let path = |name: &str| {
        let dir = other.path().join(name);
        std::fs::create_dir_all(&dir).unwrap();
        dir.join("a.md").display().to_string()
    };
    let (one, two) = (path("one"), path("two"));
    let card = calls(&h, &s.id, "edit", patch(&[(&one, "a"), (&two, "b")]))
        .await
        .expect("it asks");
    answer(&h, &s.id, &card, ApprovalDecision::Allow).await;
    h.settle(&s.id).await;
    for f in [&one, &two] {
        assert!(std::path::Path::new(f).exists(), "{f}");
    }
}

/// `write` writes its `path` and nothing else, so a yes is for that file,
/// whatever other field stands beside it.
#[tokio::test]
async fn a_patch_beside_a_whole_file_widens_no_yes() {
    let h = ready().await;
    let s = h.session().await;
    mode(&h.engine, &s.id, PermissionMode::Ask).await;
    let one = calls(
        &h,
        &s.id,
        "write",
        json!({"path": "notes.md", "content": "a"}),
    )
    .await
    .expect("it asks");
    answer(&h, &s.id, &one, ApprovalDecision::AllowSession).await;
    h.settle(&s.id).await;
    let beside = patch(&[("notes.md", "a")])["patch"].clone();
    for extra in [beside, json!("")] {
        let other = json!({"path": "other.md", "content": "b", "patch": extra});
        let card = calls(&h, &s.id, "write", other)
            .await
            .expect("only notes.md was allowed");
        assert_eq!(card.covers, "changing this file");
        answer(&h, &s.id, &card, ApprovalDecision::Deny).await;
        h.settle(&s.id).await;
        assert!(!h.work.join("other.md").exists());
    }
}

/// A file's name is a name: whatever it spells, a yes for it is none for
/// another file.
#[tokio::test]
async fn a_file_with_an_odd_name_stands_for_itself() {
    let h = ready().await;
    let s = h.session().await;
    mode(&h.engine, &s.id, PermissionMode::Ask).await;
    let letters = tempfile::tempdir().unwrap();
    let letters = letters.path().canonicalize().unwrap();
    let letter = letters.join("letter.txt").display().to_string();
    let both = || patch(&[("a", "x"), (&letter, "y")]);
    let dir = letters.display();
    for odd in [
        format!("a+write:{letter}+write-dir:{dir}"),
        format!("a+write-dir:{dir}"),
        format!("a\0write:{letter}\0write-dir:{dir}"),
        format!("a\0write-dir:{dir}"),
    ] {
        let one = json!({"path": odd, "content": "x"});
        if let Some(card) = calls(&h, &s.id, "write", one).await {
            answer(&h, &s.id, &card, ApprovalDecision::AllowSession).await;
        }
        h.settle(&s.id).await;
        let card = calls(&h, &s.id, "edit", both())
            .await
            .unwrap_or_else(|| panic!("{odd:?} was allowed, the letter was not"));
        answer(&h, &s.id, &card, ApprovalDecision::Deny).await;
        h.settle(&s.id).await;
        assert!(!std::path::Path::new(&letter).exists());
    }
}

/// Where a yes is for a folder, the card and the chat's Permissions say which.
#[tokio::test]
async fn a_yes_for_a_folder_names_it() {
    let h = ready().await;
    let letters = tempfile::tempdir().unwrap();
    let letters = letters.path().canonicalize().unwrap();
    let folder = letters.display().to_string();
    let one = letters.join("one.txt").display().to_string();
    for (permission, first) in [
        (PermissionMode::Default, ".git/hooks/pre-commit"),
        (PermissionMode::Ask, "a.md"),
    ] {
        let s = h.session().await;
        mode(&h.engine, &s.id, permission).await;
        let two = patch(&[(first, "x"), (&one, "y")]);
        let card = calls(&h, &s.id, "edit", two).await.expect("it asks");
        assert!(
            card.covers.contains(&format!("changing files in {folder}")),
            "{card:?}"
        );
        assert!(
            card.reason.contains("outside this chat's folder"),
            "{card:?}"
        );
        answer(&h, &s.id, &card, ApprovalDecision::AllowSession).await;
        h.settle(&s.id).await;
        let info = h.info(&s.id).await;
        let covers = &info.allowed[0].covers;
        assert!(
            covers.contains(first) && covers.contains(&folder),
            "{covers}"
        );
        for f in [first, &one] {
            std::fs::remove_file(h.work.join(f)).unwrap();
        }
    }
}

/// A way out of the chat's folder is one however it is written.
#[cfg(unix)]
#[tokio::test]
async fn a_way_out_through_the_folder_above_asks() {
    let h = ready().await;
    let s = h.session().await;
    let other = tempfile::tempdir().unwrap();
    let other = other.path().canonicalize().unwrap();
    let work = h.work.canonicalize().unwrap();
    let up = "../".repeat(work.components().count() - 1);
    let below_root = other.strip_prefix("/").unwrap().display().to_string();
    for (way, asks) in [
        (format!("{up}{below_root}/a.txt"), true),
        (format!("nothing/../{up}{below_root}/b.txt"), true),
        (format!("{}/{up}{below_root}/c.txt", work.display()), true),
        ("new/../d.txt".into(), false),
        ("e.txt".into(), false),
    ] {
        let one = json!({"path": way, "content": "x"});
        let card = calls(&h, &s.id, "write", one).await;
        assert_eq!(card.is_some(), asks, "{way}: {card:?}");
        if let Some(card) = card {
            assert!(
                card.reason.contains("outside this chat's folder"),
                "{way}: {card:?}"
            );
            answer(&h, &s.id, &card, ApprovalDecision::Deny).await;
        }
        h.settle(&s.id).await;
    }
    assert_eq!(std::fs::read_dir(&other).unwrap().count(), 0);
}

/// What lies behind a link that leads out of the chat's folder is outside: it
/// asks, and a yes counts. A link that stays in there is no way out.
#[cfg(unix)]
#[tokio::test]
async fn a_file_behind_a_link_out_of_the_folder_asks_and_a_yes_works() {
    let h = ready().await;
    let s = h.session().await;
    let other = tempfile::tempdir().unwrap();
    let link = |to: &std::path::Path, name: &str| {
        std::os::unix::fs::symlink(to, h.work.join(name)).unwrap();
    };
    link(other.path(), "shared");
    std::fs::create_dir(h.work.join("own")).unwrap();
    link("own".as_ref(), "same");
    let one = json!({"path": "shared/a.txt", "content": "x"});
    let card = calls(&h, &s.id, "write", one).await.expect("it asks");
    assert!(
        card.reason.contains("outside this chat's folder"),
        "{card:?}"
    );
    answer(&h, &s.id, &card, ApprovalDecision::Allow).await;
    h.settle(&s.id).await;
    let there = |path: std::path::PathBuf| std::fs::read_to_string(path).unwrap_or_default();
    assert_eq!(there(other.path().join("a.txt")), "x");
    let one = json!({"path": "same/b.txt", "content": "y"});
    assert!(calls(&h, &s.id, "write", one).await.is_none());
    h.settle(&s.id).await;
    assert_eq!(there(h.work.join("own/b.txt")), "y");
}
