//! How credentials typed into a chat are saved (`[security] secret_saving`):
//! Passwords & keys at once, kept for that chat until the user answers its
//! card ("Ask me first"), or kept for that chat only ("Don't save"). The
//! model never sees a value in any of them, and an agent's `save_secret`
//! asks first when the user wants to be asked.

mod common;

use std::time::Duration;

use common::*;
use serde_json::{Value, json};
use tessera_core::auth::{SecretPlace, SecretUser};
use tessera_proto::*;

const ANTHROPIC: &str = "sk-ant-api03-Zq7d9Kx2Lm4Np6Rs8Tv0Wx3Yz5Ab7Cd9Ef1Gh3Ij5Kl7Mn9Op";
const GITHUB: &str = "ghp_Zq7d9Kx2Lm4Np6Rs8Tv0Wx3Yz5Ab7Cd9Ef1G";
const STAGING: &str = "sk-ant-api03-Different0Key1With2Enough3Characters4Here5";

/// A request from its JSON (so these tests don't list every field).
async fn call(h: &Harness, req: Value) -> Result<Value, ApiError> {
    h.engine
        .handle(serde_json::from_value(req).unwrap(), None)
        .await
}

async fn saving(h: &Harness, mode: &str) {
    let v = call(
        h,
        json!({"method": "set_security", "params": {"secret_saving": mode}}),
    )
    .await
    .unwrap();
    let info: SecurityInfo = serde_json::from_value(v).unwrap();
    assert_eq!(serde_json::to_value(info.secret_saving).unwrap(), mode);
}

fn secrets(h: &Harness) -> Vec<SecretInfo> {
    h.engine.auth().list_secrets()
}

fn kept(h: &Harness, name: &str) -> Option<SecretInfo> {
    secrets(h).into_iter().find(|s| s.name == name)
}

fn notices(entries: &[Entry]) -> Vec<String> {
    entries
        .iter()
        .filter_map(|e| match &e.body {
            EntryBody::Notice { text, .. } => Some(text.clone()),
            _ => None,
        })
        .collect()
}

fn last_user_text(entries: &[Entry]) -> String {
    entries
        .iter()
        .rev()
        .find_map(|e| match &e.body {
            EntryBody::User { content, .. } => Some(
                content
                    .iter()
                    .filter_map(|p| match p {
                        ContentPart::Text { text } => Some(text.as_str()),
                        _ => None,
                    })
                    .collect::<String>(),
            ),
            _ => None,
        })
        .unwrap()
}

/// What a command in the chat `chat` gets for `cmd` (an ordinary chat).
fn env_in(h: &Harness, chat: &str, cmd: &str) -> Vec<(String, String)> {
    let user = SecretUser::InChat {
        chat: chat.into(),
        user: Box::new(SecretUser::Chat),
    };
    h.engine
        .auth()
        .secrets_for(cmd, &user, SecretPlace::Server, &[])
        .env
}

/// No value anywhere the model, a client or the database could have it.
fn nowhere(h: &Harness, values: &[&str]) {
    let sent = serde_json::to_string(&h.mock.agent_requests()).unwrap();
    let db = std::fs::read(h.dir.path().join("tessera.db")).unwrap();
    for v in values {
        assert!(!sent.contains(v), "the model saw {v}");
        assert!(
            !db.windows(v.len()).any(|w| w == v.as_bytes()),
            "{v} in the database"
        );
    }
}

/// Sends `text` and answers every approval with `decision` until the run
/// ends; the approvals asked.
async fn run(
    h: &Harness,
    id: &str,
    text: &str,
    decision: ApprovalDecision,
) -> Vec<ApprovalRequest> {
    let mut events = h.engine.subscribe();
    h.send(id, text).await;
    let mut asked = Vec::new();
    let mut started = false;
    let done = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            match events.recv().await {
                Ok(Event::ApprovalRequested { request, .. }) => {
                    asked.push(request.clone());
                    h.engine
                        .handle(
                            Request::RespondApproval {
                                session_id: id.into(),
                                request_id: request.id,
                                decision,
                            },
                            None,
                        )
                        .await
                        .unwrap();
                }
                Ok(Event::SessionUpdated { session }) if session.id == id => {
                    if session.status != SessionStatus::Idle {
                        started = true;
                    } else if started {
                        return;
                    }
                }
                Ok(_) => {}
                Err(e) => panic!("events: {e}"),
            }
        }
    })
    .await;
    assert!(done.is_ok(), "the run did not finish");
    h.settle(id).await;
    asked
}

#[tokio::test]
async fn by_default_keys_are_saved_at_once() {
    let h = harness(vec![Reply::Text("noted".into())], 100_000).await;
    let info: SecurityInfo =
        serde_json::from_value(call(&h, json!({"method": "get_security"})).await.unwrap()).unwrap();
    assert_eq!(info.secret_saving, SecretSaving::Auto);
    let s = h.session().await;
    h.send(&s.id, &format!("use {GITHUB} please")).await;
    h.settle(&s.id).await;
    let gh = kept(&h, "GITHUB_TOKEN").expect("saved");
    assert_eq!(gh.chat, None, "saved for every chat");
    let entries = h.entries(&s.id).await;
    assert_eq!(last_user_text(&entries), "use $GITHUB_TOKEN please");
    assert!(
        notices(&entries)
            .iter()
            .any(|n| n.starts_with("Saved to Passwords & keys: GITHUB_TOKEN")),
        "{:?}",
        notices(&entries)
    );
    assert_eq!(env_in(&h, "another chat", "x $GITHUB_TOKEN").len(), 1);
    nowhere(&h, &[GITHUB]);
}

#[tokio::test]
async fn ask_me_first_keeps_a_key_for_its_chat_until_the_user_answers() {
    let h = harness(vec![], 100_000).await;
    for _ in 0..6 {
        h.mock.push(Reply::Text("noted".into()));
    }
    saving(&h, "ask").await;
    let s = h.session().await;
    let other = h.session().await;
    let mut events = h.engine.subscribe();
    h.send(
        &s.id,
        &format!("here is my anthropic key {ANTHROPIC} for the deploy"),
    )
    .await;
    h.settle(&s.id).await;

    // Out of the message, kept for this chat alone, and a card asks.
    let entries = h.entries(&s.id).await;
    assert_eq!(
        last_user_text(&entries),
        "here is my anthropic key $ANTHROPIC_API_KEY for the deploy"
    );
    let a = kept(&h, "ANTHROPIC_API_KEY").expect("kept");
    assert_eq!(a.chat.as_deref(), Some(s.id.as_str()));
    let card = notices(&entries);
    assert!(
        card.iter().any(|n| n
            == "Save to Passwords & keys? ANTHROPIC_API_KEY (Anthropic API key) was taken out of your message and is kept for this chat only until you decide; the agent uses it as $ANTHROPIC_API_KEY without seeing the value."),
        "{card:?}"
    );
    // This chat's commands can use it; no other chat can, nor knows it.
    assert_eq!(
        env_in(&h, &s.id, "x $ANTHROPIC_API_KEY"),
        [("ANTHROPIC_API_KEY".to_string(), ANTHROPIC.to_string())]
    );
    assert!(env_in(&h, &other.id, "x $ANTHROPIC_API_KEY").is_empty());
    assert!(
        h.engine
            .auth()
            .secrets_for(
                "x $ANTHROPIC_API_KEY",
                &SecretUser::Chat,
                SecretPlace::Server,
                &[]
            )
            .env
            .is_empty()
    );
    // Its agent is told it may use it (by name).
    let sent = serde_json::to_string(&h.mock.agent_requests()).unwrap();
    assert!(sent.contains("$ANTHROPIC_API_KEY"));
    // Typed in the other chat, it is that chat's own (not "a stored secret").
    h.send(&other.id, &format!("and here {ANTHROPIC}")).await;
    h.settle(&other.id).await;
    let theirs = secrets(&h)
        .into_iter()
        .find(|x| x.chat.as_deref() == Some(other.id.as_str()))
        .expect("kept for the other chat");
    assert_eq!(theirs.name, "ANTHROPIC_API_KEY_2");
    assert_eq!(
        last_user_text(&h.entries(&other.id).await),
        "and here $ANTHROPIC_API_KEY_2"
    );

    // Save: in Passwords & keys for every chat, and the card says so.
    call(
        &h,
        json!({"method": "decide_chat_secret", "params": {"session_id": s.id, "name": "ANTHROPIC_API_KEY", "choice": "save"}}),
    )
    .await
    .unwrap();
    assert_eq!(kept(&h, "ANTHROPIC_API_KEY").unwrap().chat, None);
    assert_eq!(env_in(&h, "a third chat", "x $ANTHROPIC_API_KEY").len(), 1);
    let card = notices(&h.entries(&s.id).await);
    assert!(
        card.iter().any(|n| n
            == "Saved to Passwords & keys: ANTHROPIC_API_KEY (Anthropic API key). It was taken out of your message; the agent uses it as $ANTHROPIC_API_KEY without seeing the value."),
        "{card:?}"
    );
    assert!(
        !card
            .iter()
            .any(|n| n.starts_with("Save to Passwords & keys? "))
    );
    // Clients were told to redraw it.
    let mut redrawn = false;
    while let Ok(e) = events.try_recv() {
        if let Event::EntriesChanged {
            session_id,
            entries,
        } = e
            && session_id == s.id
            && serde_json::to_string(&entries)
                .unwrap()
                .contains("Saved to Passwords & keys: ANTHROPIC_API_KEY")
        {
            redrawn = true;
        }
    }
    assert!(redrawn, "entries_changed with the new card");
    // Answered already: nothing left to decide.
    assert!(
        call(
            &h,
            json!({"method": "decide_chat_secret", "params": {"session_id": s.id, "name": "ANTHROPIC_API_KEY", "choice": "forget"}}),
        )
        .await
        .is_err()
    );
    // Another chat can't answer for this one.
    assert!(
        call(
            &h,
            json!({"method": "decide_chat_secret", "params": {"session_id": s.id, "name": "ANTHROPIC_API_KEY_2", "choice": "save"}}),
        )
        .await
        .is_err()
    );

    // Don't save: it stays this chat's own.
    h.send(&s.id, &format!("the staging one {STAGING}")).await;
    h.settle(&s.id).await;
    call(
        &h,
        json!({"method": "decide_chat_secret", "params": {"session_id": s.id, "name": "ANTHROPIC_API_KEY_3", "choice": "chat_only"}}),
    )
    .await
    .unwrap();
    assert_eq!(
        kept(&h, "ANTHROPIC_API_KEY_3").unwrap().chat.as_deref(),
        Some(s.id.as_str())
    );
    let card = notices(&h.entries(&s.id).await);
    assert!(
        card.iter().any(|n| n
            .starts_with("Kept for this chat only: ANTHROPIC_API_KEY_3 (Anthropic API key 3).")),
        "{card:?}"
    );

    // Forget (or delete it in Passwords & keys): gone, and the card says so.
    h.send(&s.id, &format!("gh {GITHUB}")).await;
    h.settle(&s.id).await;
    call(
        &h,
        json!({"method": "delete_secret", "params": {"name": "GITHUB_TOKEN"}}),
    )
    .await
    .unwrap();
    assert!(kept(&h, "GITHUB_TOKEN").is_none());
    let card = notices(&h.entries(&s.id).await);
    assert!(
        card.iter().any(|n| n
            == "Forgot GITHUB_TOKEN (GitHub token): it was taken out of your message and isn't kept anywhere."),
        "{card:?}"
    );
    // A kept one keeps its name until it is saved.
    assert!(
        call(
            &h,
            json!({"method": "save_secret", "params": {"name": "ANTHROPIC_API_KEY_3", "kind": "token", "new_name": "STAGING_KEY"}}),
        )
        .await
        .is_err()
    );

    // Deleting the chat deletes what it kept; the saved one stays.
    call(
        &h,
        json!({"method": "delete_session", "params": {"session_id": s.id}}),
    )
    .await
    .unwrap();
    let names: Vec<String> = secrets(&h).into_iter().map(|x| x.name).collect();
    assert_eq!(names, ["ANTHROPIC_API_KEY", "ANTHROPIC_API_KEY_2"]);

    // The model never saw a value, nor did the database keep one.
    nowhere(&h, &[ANTHROPIC, GITHUB, STAGING]);
}

#[tokio::test]
async fn dont_save_keeps_keys_and_codes_for_the_chat_alone() {
    let h = harness(vec![], 100_000).await;
    for _ in 0..4 {
        h.mock.push(Reply::Text("noted".into()));
    }
    saving(&h, "chat_only").await;
    let s = h.session().await;
    let other = h.session().await;
    h.send(
        &s.id,
        &format!("deploy with {GITHUB}; my verification code is 482 913"),
    )
    .await;
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    assert_eq!(
        last_user_text(&entries),
        "deploy with $GITHUB_TOKEN; my verification code is $ONE_TIME_CODE"
    );
    // No question: one calm line, and nothing in Passwords & keys for other chats.
    let n = notices(&entries);
    assert!(
        n.iter().any(|t| t
            == "Kept for this chat only: GITHUB_TOKEN (GitHub token), ONE_TIME_CODE (one-time code). They were taken out of your message; the agent uses them as $GITHUB_TOKEN, $ONE_TIME_CODE without seeing the value."),
        "{n:?}"
    );
    assert!(
        !n.iter()
            .any(|t| t.starts_with("Save to Passwords & keys? "))
    );
    assert!(
        secrets(&h)
            .iter()
            .all(|x| x.chat.as_deref() == Some(s.id.as_str()))
    );
    assert_eq!(
        env_in(&h, &s.id, "x $ONE_TIME_CODE"),
        [("ONE_TIME_CODE".to_string(), "482913".to_string())]
    );
    // Another chat's code is its own; this chat's next one replaces its old one.
    h.send(&other.id, "the login code is 551204").await;
    h.settle(&other.id).await;
    assert_eq!(
        last_user_text(&h.entries(&other.id).await),
        "the login code is $ONE_TIME_CODE_2"
    );
    h.send(&s.id, "new one: 2FA: 700100").await;
    h.settle(&s.id).await;
    assert_eq!(
        env_in(&h, &s.id, "x $ONE_TIME_CODE"),
        [("ONE_TIME_CODE".to_string(), "700100".to_string())]
    );
    assert!(env_in(&h, &other.id, "x $ONE_TIME_CODE $GITHUB_TOKEN").is_empty());
    assert_eq!(secrets(&h).len(), 3);
    nowhere(&h, &[GITHUB, "482913", "482 913", "551204", "700100"]);
}

/// The agent needs a login: its card says in words what for and why, and the
/// chat waits for the person until it is given or they write something else.
#[tokio::test]
async fn a_login_the_agent_asks_for_says_what_for_and_waits_for_the_person() {
    let h = harness(vec![], 100_000).await;
    let s = h.session().await;
    let ask = |args: Value| {
        h.mock
            .push(Reply::Tools(vec![("save_secret".into(), args)]));
        h.mock
            .push(Reply::Text("You can type it on the card.".into()));
    };
    let cards = |entries: &[Entry]| -> Vec<(String, Value)> {
        entries
            .iter()
            .filter_map(|e| match &e.body {
                EntryBody::ToolResult {
                    call_id,
                    is_error: false,
                    details: Some(d),
                    ..
                } => d
                    .get("secret_entry")
                    .map(|card| (call_id.clone(), card.clone())),
                _ => None,
            })
            .collect()
    };
    ask(json!({
        "name": "WEATHER_STATION", "title": "Login of the weather station", "kind": "login",
        "reason": "To read\n the soil sensors", "url": "https://station.example/login"
    }));
    run(&h, &s.id, "read the sensors", ApprovalDecision::Deny).await;
    let (call_id, card) = cards(&h.entries(&s.id).await).remove(0);
    assert_eq!(card["title"], "Login of the weather station");
    assert_eq!(card["reason"], "To read the soil sensors");
    let waits = |info: &SessionInfo| -> Vec<String> {
        assert!(info.now.needs.iter().all(|n| n.kind == "login"));
        info.now.needs.iter().map(|n| n.what.clone()).collect()
    };
    assert_eq!(
        waits(&h.info(&s.id).await),
        ["Sign in to the weather station"]
    );

    // Given on the card: nothing waits any more.
    call(
        &h,
        json!({"method": "save_chat_secret", "params": {"session_id": s.id, "call_id": call_id,
            "fields": {"username": "ann", "password": "Tulip-88-garden"}}}),
    )
    .await
    .unwrap();
    assert!(waits(&h.info(&s.id).await).is_empty());
    assert_eq!(cards(&h.entries(&s.id).await)[0].1["saved"], true);

    // Asked with a name alone, or with the words elsewhere: still in words.
    ask(json!({"name": "SOIL_SENSOR_HUB", "kind": "login"}));
    run(&h, &s.id, "and the hub", ApprovalDecision::Deny).await;
    let card = cards(&h.entries(&s.id).await).remove(1).1;
    assert_eq!(card["title"], "Soil sensor hub login");
    let before = h.info(&s.id).await;
    assert_eq!(waits(&before), ["Sign in to Soil sensor hub"]);
    ask(json!({"name": "GATE", "kind": "login", "description": "Login of the garden gate"}));
    run(&h, &s.id, "and the gate", ApprovalDecision::Deny).await;
    let card = cards(&h.entries(&s.id).await).remove(2).1;
    assert_eq!(card["title"], "Login of the garden gate");

    // A copy of the chat has the card too.
    let copy = call(
        &h,
        json!({"method": "fork_session", "params": {"session_id": s.id}}),
    )
    .await
    .unwrap();
    let copy: SessionInfo = serde_json::from_value(copy).unwrap();
    assert_eq!(waits(&copy), ["Sign in to the garden gate"]);

    // Written past, it no longer waits. Back before that message, it does.
    h.mock.push(Reply::Text("Fine.".into()));
    run(&h, &s.id, "not now", ApprovalDecision::Deny).await;
    assert!(waits(&h.info(&s.id).await).is_empty());
    call(
        &h,
        json!({"method": "rewind", "params": {"session_id": s.id, "to_seq": before.last_seq, "conversation": true}}),
    )
    .await
    .unwrap();
    assert_eq!(waits(&h.info(&s.id).await), ["Sign in to Soil sensor hub"]);
}

#[tokio::test]
async fn the_agents_save_secret_asks_first_when_the_user_wants_to_be_asked() {
    let h = harness(vec![], 100_000).await;
    let password = "Gr33n-Tea!Pot";
    // (A value kept already is replaced when typed again: each login has its own.)
    let (work, old) = ("W0rk-Tea!Pot", "Old-Tea!Pot9");
    let save = |name: &str, password: &str| {
        Reply::Tools(vec![(
            "save_secret".into(),
            json!({"name": name, "username": "ann.k", "password": password, "url": "https://bank.example/login"}),
        )])
    };
    saving(&h, "ask").await;
    let s = h.session().await;
    // Even in auto mode, where nothing else asks.
    call(
        &h,
        json!({"method": "update_session", "params": {"session_id": s.id, "permission": "auto"}}),
    )
    .await
    .unwrap();

    // Denied: not in Passwords & keys, but out of the conversation, this chat's own.
    h.mock.push(save("BANK", password));
    h.mock.push(Reply::Text("Kept here only.".into()));
    let asked = run(
        &h,
        &s.id,
        // (No word here says that it is a password: only the agent sees it.)
        &format!("for the bank I am ann.k / {password}"),
        ApprovalDecision::Deny,
    )
    .await;
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert_eq!(asked[0].tool, "save_secret");
    assert!(
        asked[0]
            .summary
            .contains("Save “Bank login” to Passwords & keys"),
        "{:?}",
        asked[0]
    );
    let shown = serde_json::to_string(&asked[0]).unwrap();
    assert!(
        !shown.contains(password) && !shown.contains("ann.k"),
        "{shown}"
    );
    let bank = kept(&h, "BANK").expect("kept");
    assert_eq!(bank.chat.as_deref(), Some(s.id.as_str()));
    let entries = h.entries(&s.id).await;
    let results = tool_results(&entries);
    assert!(
        !results[0].1 && results[0].2.contains("Kept for this chat only"),
        "{:?}",
        results[0]
    );
    let stored = serde_json::to_string(&entries).unwrap();
    assert!(!stored.contains(password), "{stored}");
    assert!(
        notices(&entries)
            .iter()
            .any(|n| n.starts_with("Kept for this chat only: BANK (login).")),
        "{:?}",
        notices(&entries)
    );
    assert_eq!(
        env_in(&h, &s.id, "login $BANK_PASSWORD"),
        [("BANK_PASSWORD".to_string(), password.to_string())]
    );
    // Saved later from Passwords & keys: its line in the chat says so.
    call(
        &h,
        json!({"method": "decide_chat_secret", "params": {"session_id": s.id, "name": "BANK", "choice": "save"}}),
    )
    .await
    .unwrap();
    assert_eq!(kept(&h, "BANK").unwrap().chat, None);
    assert!(
        notices(&h.entries(&s.id).await)
            .iter()
            .any(|n| n.starts_with(
                "Saved to Passwords & keys: BANK (login). It was taken out of the conversation;"
            )),
        "{:?}",
        notices(&h.entries(&s.id).await)
    );

    // Allowed: in Passwords & keys.
    h.mock.push(save("BANK_WORK", work));
    h.mock.push(Reply::Text("Saved.".into()));
    let asked = run(
        &h,
        &s.id,
        &format!("and the work one is ann.k / {work} too"),
        ApprovalDecision::Allow,
    )
    .await;
    assert_eq!(asked.len(), 1);
    assert_eq!(kept(&h, "BANK_WORK").unwrap().chat, None);

    // "Don't save": no question, this chat's own.
    saving(&h, "chat_only").await;
    h.mock.push(save("BANK_OLD", old));
    h.mock.push(Reply::Text("Kept.".into()));
    let asked = run(
        &h,
        &s.id,
        &format!("the old one: ann.k / {old}"),
        ApprovalDecision::Deny,
    )
    .await;
    assert!(asked.is_empty(), "{asked:?}");
    assert_eq!(
        kept(&h, "BANK_OLD").unwrap().chat.as_deref(),
        Some(s.id.as_str())
    );
}

// ---- passwords in ordinary sentences --------------------------------------

/// A made-up password, put together so no line here holds it.
fn made_up(word: &str, n: u32) -> String {
    format!("{word}-{n}x")
}

async fn new_chat(h: &Harness, private: bool) -> String {
    let v = call(
        h,
        json!({"method": "create_session", "params": {"cwd": h.work.display().to_string(), "private": private}}),
    )
    .await
    .unwrap();
    v["id"].as_str().unwrap().to_string()
}

/// The fields of a login or key in the vault of `h` (its file, as saved).
fn value_of(h: &Harness, chat: &str, var: &str) -> Option<String> {
    env_in(h, chat, &format!("x ${var}")).pop().map(|(_, v)| v)
}

#[tokio::test]
async fn a_password_in_a_sentence_is_saved_and_leaves_only_its_name() {
    let h = harness(vec![], 100_000).await;
    for _ in 0..3 {
        h.mock.push(Reply::Text("noted".into()));
    }
    let router = made_up("Blue", 42);
    let camera = made_up("Harbor", 77);
    let s = h.session().await;
    h.send(
        &s.id,
        &format!("The router password is {router}, keep it for later. I tried {router} twice."),
    )
    .await;
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    assert_eq!(
        last_user_text(&entries),
        "The router password is $ROUTER_PASSWORD, keep it for later. I tried $ROUTER_PASSWORD twice."
    );
    assert_eq!(
        notices(&entries),
        [
            "Saved to Passwords & keys: ROUTER (Router password). It was taken out of your message; the agent uses it as $ROUTER_PASSWORD without seeing the value."
        ]
    );
    let saved = kept(&h, "ROUTER").expect("saved");
    assert_eq!(saved.description, "Router password");
    assert_eq!(saved.kind, SecretKind::Login);
    assert_eq!(saved.chat, None, "saved for every chat");
    assert!(saved.ask, "its first use asks");
    assert_eq!(value_of(&h, &s.id, "ROUTER_PASSWORD"), Some(router.clone()));
    // The chat's name and its line in the list show dots, not a variable.
    let info = h.info(&s.id).await;
    assert!(!info.title.contains("$ROUTER"), "{}", info.title);
    let named = serde_json::to_string(&h.mock.state.requests.lock().clone()).unwrap();
    assert!(named.contains("The router password is •••"), "{named}");

    // With a username the login holds both; the username stays readable.
    h.send(&s.id, &format!("camera login is anna / {camera}"))
        .await;
    h.settle(&s.id).await;
    assert_eq!(
        last_user_text(&h.entries(&s.id).await),
        "camera login is anna / $CAMERA_PASSWORD"
    );
    assert_eq!(
        value_of(&h, &s.id, "CAMERA_USERNAME").as_deref(),
        Some("anna")
    );
    // PINs and codes are kept alone.
    h.send(&s.id, "My alarm PIN is 7409 and the gate code is 6153.")
        .await;
    h.settle(&s.id).await;
    assert_eq!(
        last_user_text(&h.entries(&s.id).await),
        "My alarm PIN is $ALARM_PIN and the gate code is $GATE_CODE."
    );
    assert_eq!(kept(&h, "ALARM_PIN").unwrap().description, "Alarm PIN");
    nowhere(&h, &[&router, &camera, "7409", "6153"]);
}

/// A key has the same name in the chat and in the list, also the second of its
/// kind and one that was called something else since.
#[tokio::test]
async fn a_key_is_called_in_the_chat_what_the_list_calls_it() {
    let h = harness(vec![], 100_000).await;
    for _ in 0..4 {
        h.mock.push(Reply::Text("noted".into()));
    }
    let key = |n: u32| format!("sk-{}{n}", "Q7v2Lm9Xc4".repeat(3));
    let s = h.session().await;
    let say = async |text: String| {
        h.send(&s.id, &text).await;
        h.settle(&s.id).await;
        notices(&h.entries(&s.id).await).pop().unwrap()
    };
    say(format!("the backup key is {}", key(1))).await;
    let second = say(format!("the weather key is {}", key(2))).await;
    assert!(
        second.starts_with("Saved to Passwords & keys: API_KEY_2 (API key 2). "),
        "{second}"
    );
    assert_eq!(kept(&h, "API_KEY_2").unwrap().description, "API key 2");
    let rename = json!({"method": "save_secret", "params": {"name": "API_KEY_2", "new_name": "FORECAST",
        "kind": "token", "description": "Forecast", "fields": {}, "ask": true, "hosts": []}});
    call(&h, rename).await.unwrap();
    // The chat still says the old name: the list knows which one that was.
    let now = kept(&h, "FORECAST").unwrap();
    assert_eq!(now.was, ["API_KEY_2"]);
    assert_eq!(now.from.as_deref(), Some(s.id.as_str()));
    let known = say(format!("once more: {}", key(2))).await;
    assert_eq!(
        known,
        "Your message held the stored secret $FORECAST (Forecast); the agent got the name instead."
    );
    // One that never was in a chat came from none.
    let by_hand = json!({"method": "save_secret", "params": {"name": "NAS", "kind": "login",
        "description": "NAS", "fields": {"password": made_up("Blue", 7)}, "ask": true, "hosts": []}});
    let info: SecretInfo = serde_json::from_value(call(&h, by_hand).await.unwrap()).unwrap();
    assert!(info.from.is_none() && info.was.is_empty());
    nowhere(&h, &[&key(1), &key(2)]);
}

/// "Leave them in the chat" is about what the person writes. The card is the
/// safe way in, and stays.
#[tokio::test]
async fn the_card_for_a_login_is_there_also_when_typed_passwords_stay_in_the_chat() {
    let h = harness(vec![], 100_000).await;
    let leave = json!({"method": "set_security", "params": {"save_secrets_from_chat": false}});
    call(&h, leave).await.unwrap();
    let s = h.session().await;
    let (typed, given) = (made_up("Blue", 42), made_up("Green", 81));
    h.mock.push(Reply::Tools(vec![(
        "save_secret".into(),
        json!({"name": "WEATHER_STATION", "title": "Weather station", "kind": "login"}),
    )]));
    h.mock.push(Reply::Text("Type it on the card.".into()));
    h.send(
        &s.id,
        &format!("the shed password is {typed}, now the sensors"),
    )
    .await;
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    assert!(last_user_text(&entries).contains(&typed));
    let (card, failed, _) = tool_results(&entries).remove(0);
    assert_eq!((card.as_str(), failed), ("save_secret", false));
    let call_id = entries
        .iter()
        .find_map(|e| match &e.body {
            EntryBody::ToolResult { call_id, .. } => Some(call_id.clone()),
            _ => None,
        })
        .unwrap();
    let give = json!({"method": "save_chat_secret", "params": {"session_id": s.id, "call_id": call_id,
        "fields": {"username": "ann", "password": given}}});
    call(&h, give).await.unwrap();
    let login = kept(&h, "WEATHER_STATION").unwrap();
    assert_eq!(login.from.as_deref(), Some(s.id.as_str()));
    assert_eq!(
        value_of(&h, &s.id, "WEATHER_STATION_PASSWORD").as_ref(),
        Some(&given)
    );
    nowhere(&h, &[&given]);
    // What was typed isn't moved out of the chat behind the person's back.
    h.mock.push(Reply::Tools(vec![(
        "save_secret".into(),
        json!({"name": "SHED", "username": "ann", "password": typed}),
    )]));
    h.mock.push(Reply::Text("Then on a card.".into()));
    h.send(&s.id, "keep the shed's too").await;
    h.settle(&s.id).await;
    let (_, failed, why) = tool_results(&h.entries(&s.id).await).pop().unwrap();
    assert!(
        failed && why.contains("call this without its values"),
        "{why}"
    );
    assert!(kept(&h, "SHED").is_none());
}

/// The person leaves passwords in chats. A chat's name is read over their
/// shoulder all the same.
#[tokio::test]
async fn no_chat_is_named_after_a_password_whatever_is_done_with_typed_ones() {
    let h = harness(vec![Reply::Text("noted".into())], 100_000).await;
    let leave = json!({"method": "set_security", "params": {"save_secrets_from_chat": false}});
    call(&h, leave).await.unwrap();
    let value = made_up("Purple", 11);
    *h.mock.state.title.lock() = Some(format!("Garage password: {value}"));
    let s = h.session().await;
    let mut events = h.engine.subscribe();
    let said = format!("the garage code password is {value}, don't lose {value}");
    h.send(&s.id, &said).await;
    h.settle(&s.id).await;
    let names = async |events: &mut tokio::sync::broadcast::Receiver<Event>, end: &str| {
        let mut names = Vec::new();
        while names.last().is_none_or(|n: &String| n != end) {
            let next = tokio::time::timeout(Duration::from_secs(20), events.recv());
            if let Event::SessionUpdated { session } = next.await.expect("a name").unwrap()
                && names.last() != Some(&session.title)
            {
                names.push(session.title);
            }
        }
        names
    };
    let seen = names(&mut events, "Garage password: •••").await;
    // First the words themselves, then what the model makes of them.
    assert!(
        seen.iter().any(|n| n.contains("code password is •••")),
        "{seen:?}"
    );
    assert!(!seen.iter().any(|n| n.contains(&value)), "{seen:?}");
    // What stands in the chat stays as it was typed, that was the wish.
    assert_eq!(last_user_text(&h.entries(&s.id).await), said);
    // A name given by hand has dots too.
    let by_hand = json!({"method": "update_session", "params": {"session_id": s.id, "title": format!("garage password is {value}")}});
    call(&h, by_hand).await.unwrap();
    assert_eq!(h.info(&s.id).await.title, "garage password is •••");
}

/// The model that names a chat has read it, and can write a password's variable into the name.
#[tokio::test]
async fn a_chats_name_has_dots_where_the_model_wrote_a_password() {
    let h = harness(vec![Reply::Text("noted".into())], 100_000).await;
    *h.mock.state.title.lock() = Some("Router login with $ROUTER_PASSWORD from $HOME".into());
    let s = h.session().await;
    h.send(
        &s.id,
        &format!("The router password is {}", made_up("Blue", 42)),
    )
    .await;
    h.settle(&s.id).await;
    for _ in 0..200 {
        if h.info(&s.id).await.title.starts_with("Router login") {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    // A variable that is no password's stays what it is.
    assert_eq!(
        h.info(&s.id).await.title,
        "Router login with ••• from $HOME"
    );
}

#[tokio::test]
async fn sentences_about_passwords_reach_the_agent_as_typed() {
    let sentences: Value = serde_json::from_str(include_str!(
        "../../../apps/tessera/ui/tests/fixtures/typed-secrets.json"
    ))
    .unwrap();
    let left: Vec<&str> = sentences["left"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t.as_str().unwrap())
        // Two-factor codes and known key formats have rules of their own.
        .collect();
    let h = harness(vec![Reply::Text("noted".into())], 1_000_000).await;
    let s = h.session().await;
    let all = left.join("\n\n");
    h.send(&s.id, &all).await;
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    assert_eq!(last_user_text(&entries), all);
    assert_eq!(notices(&entries), Vec::<String>::new());
    assert!(secrets(&h).is_empty());
}

#[tokio::test]
async fn a_password_typed_again_keeps_its_name_and_a_new_one_never_replaces_it() {
    let h = harness(vec![], 100_000).await;
    for _ in 0..8 {
        h.mock.push(Reply::Text("noted".into()));
    }
    let (old, new) = (made_up("Blue", 42), made_up("Green", 81));
    let s = h.session().await;
    let say = async |text: String| {
        h.send(&s.id, &text).await;
        h.settle(&s.id).await;
        last_user_text(&h.entries(&s.id).await)
    };
    say(format!("router password: {old}")).await;
    assert_eq!(
        say(format!("the router password is still {old}")).await,
        "the router password is still $ROUTER_PASSWORD"
    );
    // Without a name, the stored one says what it is.
    assert_eq!(
        say(format!("the password is {old}")).await,
        "the password is $ROUTER_PASSWORD"
    );
    assert_eq!(secrets(&h).len(), 1);
    // In other words it is found by its value, and the line about it says what it is.
    assert_eq!(
        say(format!("{old} doesn't work any more")).await,
        "$ROUTER_PASSWORD doesn't work any more"
    );
    assert_eq!(
        notices(&h.entries(&s.id).await).last().unwrap(),
        "Your message held the stored secret $ROUTER_PASSWORD (Router password); the agent got the name instead."
    );
    assert_eq!(
        say(format!("I changed the router password to {new}")).await,
        "I changed the router password to $ROUTER_2_PASSWORD"
    );
    assert_eq!(
        kept(&h, "ROUTER_2").unwrap().description,
        "Router password 2"
    );
    // The line calls it what the list calls it: the two can be told apart.
    assert!(
        notices(&h.entries(&s.id).await)
            .last()
            .unwrap()
            .starts_with("Saved to Passwords & keys: ROUTER_2 (Router password 2). ")
    );
    assert_eq!(value_of(&h, &s.id, "ROUTER_PASSWORD"), Some(old.clone()));
    // The same password for something else is that thing's password.
    assert_eq!(
        say(format!("the printer password is {old}")).await,
        "the printer password is $PRINTER_PASSWORD"
    );
    // A name the shell needs, and a variable that is taken.
    h.engine
        .auth()
        .save_secret(
            "PUMP_PASSWORD",
            SecretKind::Token,
            "Old pump key",
            [("value".to_string(), "pump-key-value".to_string())].into(),
            &[],
            false,
            Vec::new(),
        )
        .unwrap();
    assert_eq!(
        say(format!("home password: {new}\npump password: {new}")).await,
        "home password: $HOME_LOGIN_PASSWORD\npump password: $PUMP_2_PASSWORD"
    );
    // No other is called that: no number in its title.
    assert_eq!(kept(&h, "PUMP_2").unwrap().description, "Pump password");
    nowhere(&h, &[&old, &new]);
}

#[tokio::test]
async fn a_typed_password_follows_the_way_the_user_chose() {
    let h = harness(vec![], 100_000).await;
    for _ in 0..6 {
        h.mock.push(Reply::Text("noted".into()));
    }
    let word = made_up("Blue", 42);
    // Private chats keep nothing.
    let private = new_chat(&h, true).await;
    h.send(&private, &format!("The router password is {word}"))
        .await;
    h.settle(&private).await;
    let entries = h.entries(&private).await;
    assert_eq!(
        last_user_text(&entries),
        "The router password is [removed: Router password]"
    );
    assert!(notices(&entries)[0].starts_with("Took Router password out of your message:"));
    assert!(secrets(&h).is_empty());
    let info = h.info(&private).await;
    assert_eq!(info.title, "The router password is •••");
    // "Ask me first": a card, and kept for this chat until then.
    saving(&h, "ask").await;
    let s = h.session().await;
    h.send(&s.id, &format!("The router password is {word}"))
        .await;
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    assert!(
        notices(&entries)[0]
            .starts_with("Save to Passwords & keys? ROUTER (Router password) was taken out"),
        "{:?}",
        notices(&entries)
    );
    assert_eq!(kept(&h, "ROUTER").unwrap().chat.as_deref(), Some(&*s.id));
    // "Don't save": this chat only, and another chat gets its own.
    saving(&h, "chat_only").await;
    let other = h.session().await;
    h.send(&other.id, &format!("The router password is {word}"))
        .await;
    h.settle(&other.id).await;
    assert_eq!(
        last_user_text(&h.entries(&other.id).await),
        "The router password is $ROUTER_2_PASSWORD"
    );
    nowhere(&h, &[&word]);
    // Switched off: the message is the user's own again.
    call(
        &h,
        json!({"method": "set_security", "params": {"save_secrets_from_chat": false}}),
    )
    .await
    .unwrap();
    let text = format!("The lamp password is {word}");
    h.send(&s.id, &text).await;
    h.settle(&s.id).await;
    assert_eq!(last_user_text(&h.entries(&s.id).await), text);
    let hello = call(
        &h,
        json!({"method": "hello", "params": {"client": "test", "version": "1"}}),
    )
    .await
    .unwrap();
    assert_eq!(hello["takes_typed"], "off");
}

#[tokio::test]
async fn a_goal_and_an_answer_lose_their_passwords_too() {
    let h = harness(
        vec![
            Reply::Tools(vec![(
                "whiteboard".into(),
                json!({"action": "ask", "title": "Printer", "prompt": "What is the printer login?", "input": "text"}),
            )]),
            Reply::Text("Thanks.".into()),
            Reply::Text("On it.".into()),
        ],
        100_000,
    )
    .await;
    let (printer, router) = (made_up("Harbor", 77), made_up("Blue", 42));
    let s = h.session().await;
    let mut events = h.engine.subscribe();
    h.send(&s.id, "set the printer up").await;
    let board = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Ok(Event::BoardUpdated { board }) = events.recv().await
                && board.ask.is_some()
            {
                break board;
            }
        }
    })
    .await
    .expect("asked");
    let answer = format!("the printer login is anna / {printer}");
    call(
        &h,
        json!({"method": "answer_board", "params": {"id": board.id, "ask_id": board.ask.unwrap().id, "answer": {"type": "text", "text": answer}}}),
    )
    .await
    .unwrap();
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    assert!(
        tool_results(&entries)[0]
            .2
            .contains("the printer login is anna / $PRINTER_PASSWORD"),
        "{:?}",
        tool_results(&entries)
    );
    call(
        &h,
        json!({"method": "set_goal", "params": {"session_id": s.id, "goal": format!("Move everything to the new router, its password is {router}")}}),
    )
    .await
    .unwrap();
    h.settle(&s.id).await;
    let goal = h.info(&s.id).await.task.unwrap().goal;
    assert!(!goal.contains(&router), "the goal kept the password");
    assert_eq!(
        notices(&h.entries(&s.id).await)
            .iter()
            .filter(|n| n.starts_with("Saved to Passwords & keys: "))
            .count(),
        2
    );
    nowhere(&h, &[&printer, &router]);
}

/// `/compact remember that …` is written in the message box as well.
#[tokio::test]
async fn what_a_compaction_is_told_loses_its_password() {
    let h = harness(vec![], 100_000).await;
    let lamp = made_up("Harbor", 77);
    let s = h.session().await;
    for i in 0..4 {
        h.mock.push(Reply::Text(format!("Noted {i}.")));
        let long = "example ".repeat(5_600);
        h.send(&s.id, &format!("Historical note {i}: {long}")).await;
        h.settle(&s.id).await;
    }
    call(
        &h,
        json!({"method": "compact", "params": {"session_id": s.id, "instructions": format!("remember that the lamp password is {lamp}")}}),
    )
    .await
    .unwrap();
    h.settle(&s.id).await;
    assert_eq!(h.mock.summary_requests(), 1, "it was compacted");
    let told = serde_json::to_string(&h.mock.state.requests.lock().clone()).unwrap();
    assert!(!told.contains(&lamp), "a model saw it");
    assert!(told.contains("remember that the lamp password is $LAMP_PASSWORD"));
    assert_eq!(kept(&h, "LAMP").unwrap().description, "Lamp password");
    nowhere(&h, &[&lamp]);
}

/// A file is not something the user typed, and a message that waits is.
#[tokio::test]
async fn a_waiting_message_loses_its_password_and_a_file_keeps_its_words() {
    let h = harness(vec![], 100_000).await;
    for _ in 0..4 {
        h.mock.push(Reply::Text("noted".into()));
    }
    let word = made_up("Blue", 42);
    let s = h.session().await;
    let file = format!("[Attached file: notes.txt · 1 KB]\nrouter password: {word}");
    call(
        &h,
        json!({"method": "send", "params": {"session_id": s.id, "content": [{"type": "text", "text": "read this"}, {"type": "text", "text": file}]}}),
    )
    .await
    .unwrap();
    h.settle(&s.id).await;
    assert_eq!(
        last_user_text(&h.entries(&s.id).await),
        format!("read this{file}")
    );
    assert!(secrets(&h).is_empty());

    // While the agent works: in the queue it has only its name, also after
    // it was changed there.
    let gate = std::sync::Arc::new(tokio::sync::Notify::new());
    h.mock.clear();
    h.mock.push(Reply::Gate("working".into(), gate.clone()));
    h.mock.push(Reply::Text("noted".into()));
    h.send(&s.id, "water the plants").await;
    let waits = async |text: &str, request: Value| {
        call(&h, request).await.unwrap();
        let v = call(
            &h,
            json!({"method": "get_session", "params": {"session_id": s.id}}),
        )
        .await
        .unwrap();
        assert_eq!(v["queued"][0]["text"], text);
    };
    waits(
        "The pump password is $PUMP_PASSWORD",
        json!({"method": "send", "params": {"session_id": s.id, "delivery": "follow_up", "content": [{"type": "text", "text": format!("The pump password is {word}")}]}}),
    )
    .await;
    waits(
        "The pump password is $PUMP_PASSWORD, the lamp password $LAMP_PASSWORD",
        json!({"method": "edit_queued", "params": {"session_id": s.id, "index": 0, "text": format!("The pump password is $PUMP_PASSWORD, the lamp password {word}")}}),
    )
    .await;
    gate.notify_one();
    h.settle(&s.id).await;
    assert_eq!(
        last_user_text(&h.entries(&s.id).await),
        "The pump password is $PUMP_PASSWORD, the lamp password $LAMP_PASSWORD"
    );
    assert_eq!(value_of(&h, &s.id, "LAMP_PASSWORD"), Some(word));
}
