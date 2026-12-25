//! A bot's chats use the model set for the bot: its long-lived hand-off
//! conversations follow a change in its profile at their next turn, a model a
//! person picked for one chat stays, and a turn never changes model midway.

mod common;

use std::sync::Arc;
use std::time::Duration;

use common::*;
use serde_json::json;
use tessera_proto::*;

fn model(id: &str) -> ModelRef {
    ModelRef {
        provider: "mock".into(),
        model: id.into(),
    }
}

async fn save_forge(h: &Harness, id: &str, model_id: &str) -> Bot {
    let bot = Bot {
        id: id.into(),
        name: "Forge".into(),
        handle: "forge".into(),
        avatar: String::new(),
        color: String::new(),
        role: "dev bot".into(),
        personality: "Forge is concise.".into(),
        instructions: "Forge checks builds.".into(),
        model: Some(model(model_id)),
        thinking: None,
        permission: PermissionMode::Default,
        tools: ToolPreset::Coding,
        allowed_tools: vec![],
        cwd: None,
        own_memory: true,
        read_other_chats: None,
        knows_personal: None,
        share_user_profile: true,
        can_message: vec![],
        askable: None,
        knowledge: Vec::new(),
        starters: Vec::new(),
        machines: None,
        secrets: None,
        created_at: 0,
        updated_at: 0,
    };
    serde_json::from_value(
        h.engine
            .handle(Request::SaveBot { bot }, None)
            .await
            .unwrap(),
    )
    .unwrap()
}

/// Two models, `m` and `m-vision`; hand-offs without the kernel's automatic
/// sandbox fallback (as in `bots.rs`), so no approval waits in between.
async fn setup() -> Harness {
    let h = text_only_harness(vec![], 100_000).await;
    h.engine
        .handle(
            Request::SetSecurity {
                sandbox: Some(SandboxMode::Off),
                folders: None,
                ask_outside: None,
                redact_patterns: None,
                save_secrets_from_chat: None,
                secret_saving: None,
                secret_machines: None,
                secret_machines_picked: None,
                bot_handoff: None,
                default_permission: None,
            },
            None,
        )
        .await
        .unwrap();
    h
}

async fn create(h: &Harness, bot: Option<&Bot>, model: Option<ModelRef>) -> SessionInfo {
    let req = Request::CreateSession {
        cwd: Some(h.work.display().to_string()),
        model,
        title: None,
        bot_id: bot.map(|b| b.id.clone()),
        private: false,
        lean: false,
    };
    serde_json::from_value(h.engine.handle(req, None).await.unwrap()).unwrap()
}

async fn pick_model(h: &Harness, id: &str, m: ModelRef) {
    h.engine
        .handle(
            Request::UpdateSession {
                session_id: id.into(),
                title: None,
                model: Some(m),
                thinking: None,
                permission: None,
                pinned: None,
                archived: None,
                cwd: None,
                members: None,
                fast: None,
                subagents: None,
            },
            None,
        )
        .await
        .unwrap();
}

async fn handoff_chat(h: &Harness, bot: &Bot) -> SessionInfo {
    let list: Vec<SessionInfo> = serde_json::from_value(
        h.engine
            .handle(Request::ListSessions { archived: false }, None)
            .await
            .unwrap(),
    )
    .unwrap();
    list.into_iter()
        .find(|s| s.kind == SessionKind::Channel && s.bot_id.as_deref() == Some(bot.id.as_str()))
        .expect("the bot's hand-off conversation")
}

fn ask_forge() -> Reply {
    Reply::Tools(vec![(
        "message_bot".into(),
        json!({"bot": "@forge", "message": "Please check the build.", "wait": true}),
    )])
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

/// The models of Forge's requests (its persona opens the prompt).
fn forge_models(h: &Harness) -> Vec<String> {
    h.mock
        .agent_requests()
        .into_iter()
        .filter(|r| {
            r["messages"][0]["content"]
                .as_str()
                .is_some_and(|s| s.starts_with("You are Forge"))
        })
        .map(|r| r["model"].as_str().unwrap_or_default().to_string())
        .collect()
}

/// A chat hands work to a bot, the bot's model is changed
/// in its profile, and the long-lived "Your chats → @forge" conversation
/// answers with the new model at once, saying so once.
#[tokio::test]
async fn a_handoff_answers_with_the_bots_new_model_and_says_so_once() {
    let h = setup().await;
    let forge = save_forge(&h, "", "m").await;
    let chat = create(&h, None, None).await;

    h.mock.push(ask_forge());
    h.mock.push(Reply::Text("Build is green.".into()));
    h.mock.push(Reply::Text("done".into()));
    h.send(&chat.id, "is the build ok?").await;
    h.settle(&chat.id).await;
    let dm = handoff_chat(&h, &forge).await;
    assert_eq!(dm.title, "Your chats → @forge");
    assert_eq!(dm.model, model("m"));
    assert_eq!(forge_models(&h), ["m"]);

    // The owner sets Forge to another model in its profile.
    save_forge(&h, &forge.id, "m-vision").await;
    for round in ["again?", "and now?"] {
        h.mock.push(ask_forge());
        h.mock.push(Reply::Text("Still green.".into()));
        h.mock.push(Reply::Text("done".into()));
        h.send(&chat.id, round).await;
        h.settle(&chat.id).await;
    }
    assert_eq!(forge_models(&h), ["m", "m-vision", "m-vision"]);
    assert_eq!(h.info(&dm.id).await.model, model("m-vision"));
    assert_eq!(
        notices(&h.entries(&dm.id).await),
        ["Now using m-vision, as set for Forge."]
    );
    // The chat that asked is not the bot's: it keeps its own model.
    assert_eq!(h.info(&chat.id).await.model, model("m"));
}

/// A model a person picks for one chat of a bot stays, whatever the bot's
/// profile says; picking the bot's own model there makes it follow again.
#[tokio::test]
async fn a_model_picked_in_a_bot_chat_stays_until_the_bots_own_is_picked() {
    let h = setup().await;
    let forge = save_forge(&h, "", "m").await;
    // Picked when the chat was made, and picked later in another.
    let made = create(&h, Some(&forge), Some(model("m-vision"))).await;
    let later = create(&h, Some(&forge), None).await;
    assert_eq!(later.model, model("m"));
    pick_model(&h, &later.id, model("m-vision")).await;
    for id in [&made.id, &later.id] {
        h.mock.push(Reply::Text("hello".into()));
        h.send(id, "hi").await;
        h.settle(id).await;
        assert_eq!(h.info(id).await.model, model("m-vision"));
        assert!(notices(&h.entries(id).await).is_empty());
    }
    assert_eq!(forge_models(&h), ["m-vision", "m-vision"]);

    // Back to the bot's own model in the chat: it follows the bot again.
    pick_model(&h, &later.id, model("m")).await;
    save_forge(&h, &forge.id, "m-vision").await;
    h.mock.push(Reply::Text("hello again".into()));
    h.send(&later.id, "hi again").await;
    h.settle(&later.id).await;
    assert_eq!(h.info(&later.id).await.model, model("m-vision"));
    assert_eq!(
        notices(&h.entries(&later.id).await),
        ["Now using m-vision, as set for Forge."]
    );
}

/// A change to the bot while it works applies from its next turn: every
/// request of the running turn keeps the model the turn started with.
#[tokio::test]
async fn a_bot_turn_never_changes_model_midway() {
    let h = setup().await;
    std::fs::write(h.work.join("build.txt"), "green").unwrap();
    let forge = save_forge(&h, "", "m").await;
    let chat = create(&h, None, None).await;
    let gate = Arc::new(tokio::sync::Notify::new());
    h.mock.push(ask_forge());
    h.mock.push(Reply::GatedTools(
        vec![("read".into(), json!({"path": "build.txt"}))],
        gate.clone(),
    ));
    h.mock.push(Reply::Text("Build is green.".into()));
    h.mock.push(Reply::Text("done".into()));
    h.send(&chat.id, "is the build ok?").await;
    // Forge's first request is in; change its model before it goes on.
    tokio::time::timeout(Duration::from_secs(20), async {
        while forge_models(&h).is_empty() {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("Forge started its turn");
    save_forge(&h, &forge.id, "m-vision").await;
    gate.notify_one();
    h.settle(&chat.id).await;
    assert_eq!(forge_models(&h), ["m", "m"]);
    let dm = handoff_chat(&h, &forge).await;
    assert_eq!(h.info(&dm.id).await.model, model("m"));
    assert!(notices(&h.entries(&dm.id).await).is_empty());

    // Its next turn starts on the new model.
    h.mock.push(ask_forge());
    h.mock.push(Reply::Text("Still green.".into()));
    h.mock.push(Reply::Text("done".into()));
    h.send(&chat.id, "and now?").await;
    h.settle(&chat.id).await;
    assert_eq!(forge_models(&h), ["m", "m", "m-vision"]);
    assert_eq!(
        notices(&h.entries(&dm.id).await),
        ["Now using m-vision, as set for Forge."]
    );
}
