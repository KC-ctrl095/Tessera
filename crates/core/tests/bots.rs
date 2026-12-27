//! Bots, bot chats, private bot-to-bot messages and multi-bot channels.

mod common;

use std::time::Duration;

use common::*;
use serde_json::json;
use tessera_proto::*;

fn bot(name: &str, role: &str, tools: ToolPreset, can: &[&str]) -> Bot {
    Bot {
        id: String::new(),
        name: name.into(),
        handle: String::new(),
        avatar: String::new(),
        color: String::new(),
        role: role.into(),
        personality: format!("{name} is warm and concise."),
        instructions: format!("{name} takes care of {role}."),
        model: None,
        thinking: None,
        permission: PermissionMode::Default,
        tools,
        allowed_tools: vec![],
        cwd: None,
        own_memory: true,
        read_other_chats: None,
        knows_personal: None,
        share_user_profile: true,
        can_message: can.iter().map(|s| s.to_string()).collect(),
        askable: None,
        knowledge: Vec::new(),
        starters: Vec::new(),
        machines: None,
        secrets: None,
        created_at: 0,
        updated_at: 0,
    }
}

async fn save(h: &Harness, b: Bot) -> Bot {
    serde_json::from_value(
        h.engine
            .handle(Request::SaveBot { bot: b }, None)
            .await
            .unwrap(),
    )
    .unwrap()
}

async fn chat_with(h: &Harness, b: &Bot) -> SessionInfo {
    let req = Request::CreateSession {
        cwd: Some(h.work.display().to_string()),
        model: None,
        title: None,
        bot_id: Some(b.id.clone()),
        private: false,
        lean: false,
    };
    serde_json::from_value(h.engine.handle(req, None).await.unwrap()).unwrap()
}

fn tool_names(req: &serde_json::Value) -> Vec<String> {
    req["tools"]
        .as_array()
        .map(|a| {
            a.iter()
                .map(|t| t["function"]["name"].as_str().unwrap().to_string())
                .collect()
        })
        .unwrap_or_default()
}

#[tokio::test]
async fn bots_are_validated_and_unique() {
    let h = harness(vec![], 100_000).await;
    let nova = save(
        &h,
        bot(
            "Nova Prime",
            "personal assistant",
            ToolPreset::Assistant,
            &[],
        ),
    )
    .await;
    assert_eq!(nova.handle, "nova-prime");
    assert!(nova.id.starts_with("bot_"));
    assert_eq!(nova.avatar, "N");
    assert!(nova.color.starts_with('#'));
    let mut dup = bot("Other", "x", ToolPreset::Full, &[]);
    dup.handle = "@Nova-Prime".into();
    let err = h
        .engine
        .handle(Request::SaveBot { bot: dup }, None)
        .await
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::Conflict);
    let mut reserved = bot("User", "x", ToolPreset::Full, &[]);
    reserved.handle = "user".into();
    assert!(
        h.engine
            .handle(Request::SaveBot { bot: reserved }, None)
            .await
            .is_err()
    );
    // Edits keep the id; list reflects them.
    let mut edited = nova.clone();
    edited.role = "chief of staff".into();
    let edited = save(&h, edited).await;
    assert_eq!(edited.id, nova.id);
    let list: Vec<Bot> =
        serde_json::from_value(h.engine.handle(Request::ListBots, None).await.unwrap()).unwrap();
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].role, "chief of staff");
    // Mosaic portraits are kept whole; anything else is cut to an emoji's length.
    let mut portrait = edited.clone();
    portrait.avatar = "m:laurel-beard".into();
    assert_eq!(save(&h, portrait).await.avatar, "m:laurel-beard");
    let mut odd = edited.clone();
    odd.avatar = "m:../../x<script>".into();
    assert_eq!(save(&h, odd).await.avatar.chars().count(), 4);
}

#[tokio::test]
async fn whoever_may_message_a_bot_still_may_when_its_handle_changes() {
    let h = harness(vec![], 100_000).await;
    let lager = save(&h, bot("Lager", "stock", ToolPreset::Assistant, &[])).await;
    let till = save(&h, bot("Till", "shop", ToolPreset::Assistant, &["lager"])).await;
    let any = save(&h, bot("Any", "all", ToolPreset::Assistant, &["*"])).await;
    let mut renamed = lager.clone();
    renamed.handle = "stockroom".into();
    save(&h, renamed).await;
    let can = |id: &str| {
        let bots = h.engine.store().bots().unwrap();
        bots.into_iter().find(|b| b.id == id).unwrap().can_message
    };
    assert_eq!(
        (can(&till.id), can(&any.id)),
        (vec!["stockroom".into()], vec!["*".into()])
    );
    // The next one with the old name isn't the one it was allowed to message.
    let next = save(&h, bot("Lager", "beer", ToolPreset::Assistant, &[])).await;
    assert_eq!(next.handle, "lager");
    assert_eq!(can(&till.id), ["stockroom"]);
}

#[tokio::test]
async fn one_that_was_deleted_does_not_come_back_by_saving_it() {
    let h = harness(vec![], 100_000).await;
    let nova = save(&h, bot("Nova", "assistant", ToolPreset::Assistant, &[])).await;
    let gone = Request::DeleteBot {
        id: nova.id.clone(),
    };
    h.engine.handle(gone, None).await.unwrap();
    // Its form is still open on another device.
    let late = h.engine.handle(Request::SaveBot { bot: nova }, None).await;
    let late = late.unwrap_err();
    assert_eq!(late.code, ErrorCode::NotFound);
    assert_eq!(late.message, "This bot was deleted.");
    let left = h.engine.handle(Request::ListBots, None).await.unwrap();
    assert_eq!(left, serde_json::json!([]));
}

#[tokio::test]
async fn bot_chat_uses_persona_tools_and_authorship() {
    let h = harness(vec![Reply::Text("Hi, I'm Nova.".into())], 100_000).await;
    let nova = save(
        &h,
        bot("Nova", "personal assistant", ToolPreset::Assistant, &[]),
    )
    .await;
    let s = chat_with(&h, &nova).await;
    assert_eq!(s.bot_id.as_deref(), Some(nova.id.as_str()));
    h.send(&s.id, "hello").await;
    h.settle(&s.id).await;
    let req = h.mock.agent_requests().pop().unwrap();
    let system = req["messages"][0]["content"].as_str().unwrap();
    assert!(
        system.starts_with("You are Nova (@nova), personal assistant"),
        "{}",
        &system[..120]
    );
    assert!(system.contains("Nova is warm and concise."));
    let names = tool_names(&req);
    assert!(
        names.contains(&"web_search".to_string()) && !names.contains(&"bash".to_string()),
        "assistant preset has no shell: {names:?}"
    );
    let entries = h.entries(&s.id).await;
    assert!(
        entries.iter().any(
            |e| matches!(&e.body, EntryBody::Assistant { author: Some(a), .. } if *a == nova.id)
        )
    );
}

#[tokio::test]
async fn bots_keep_their_own_memory_but_share_the_user_profile() {
    let h = harness(
        vec![
            Reply::Tools(vec![
                ("memory".into(), json!({"target": "memory", "action": "add", "content": "The deploy key lives in the vault"})),
                ("memory".into(), json!({"target": "user", "action": "add", "content": "User's name is Alex"})),
            ]),
            Reply::Text("noted".into()),
        ],
        100_000,
    )
    .await;
    let forge = save(&h, bot("Forge", "dev bot", ToolPreset::Coding, &[])).await;
    let s = chat_with(&h, &forge).await;
    h.send(&s.id, "remember these").await;
    h.settle(&s.id).await;
    let shared: MemoryState =
        serde_json::from_value(h.engine.handle(Request::GetMemory, None).await.unwrap()).unwrap();
    assert!(shared.user.contains("Alex"), "user profile is shared");
    assert!(
        !shared.memory.contains("deploy key"),
        "bot notes stay private to the bot"
    );
    let bot_notes = std::fs::read_to_string(
        h.dir
            .path()
            .join("bots")
            .join(&forge.id)
            .join("memory/MEMORY.md"),
    )
    .unwrap();
    assert!(bot_notes.contains("deploy key"));
}

#[tokio::test]
async fn a_bots_consolidation_can_only_use_ids_from_its_target() {
    let shared = "A fact in the shared notes";
    let old = "A fact in the bot notes";
    let merged = "Consolidated bot notes";
    let id = |text: &str| {
        format!(
            "m-{}",
            &tessera_core::util::sha256_hex(text.as_bytes())[..16]
        )
    };
    let tool = |args| Reply::Tools(vec![("memory".into(), args)]);
    let h = harness(vec![
        tool(json!({"target":"memory","action":"add","content":old})),
        tool(json!({"target":"memory","action":"replace","old":[id(old),id(shared)],"content":merged})),
        tool(json!({"target":"memory","action":"replace","old":[id(old)],"content":merged})),
        Reply::Text("Done".into()),
    ], 100_000).await;
    h.engine
        .handle(
            Request::SetMemory {
                target: MemoryTarget::Memory,
                content: shared.into(),
            },
            None,
        )
        .await
        .unwrap();
    let forge = save(&h, bot("Forge", "dev bot", ToolPreset::Coding, &[])).await;
    let s = chat_with(&h, &forge).await;
    h.send(&s.id, "Consolidate your notes").await;
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    assert!(entries.iter().any(|e| matches!(&e.body,
        EntryBody::ToolResult { tool, is_error: true, details: Some(d), content, .. }
        if tool == "memory" && d["cause"] == "stale_id" && !plain_text(content).contains(shared))));
    let state: MemoryState =
        serde_json::from_value(h.engine.handle(Request::GetMemory, None).await.unwrap()).unwrap();
    assert_eq!(state.memory, shared);
    let bot_notes = std::fs::read_to_string(
        h.dir
            .path()
            .join("bots")
            .join(&forge.id)
            .join("memory/MEMORY.md"),
    )
    .unwrap();
    assert_eq!(bot_notes, merged);
}

/// A bot with its own memory is told which memory is whose (its work and
/// what the user wants from it in its own; only what every assistant needs
/// in the shared profile); a plain chat's prompt doesn't change.
#[tokio::test]
async fn a_bot_with_its_own_memory_knows_which_memory_is_whose() {
    let h = harness(
        vec![Reply::Text("ok".into()), Reply::Text("ok".into())],
        100_000,
    )
    .await;
    let scout = save(&h, bot("Scout", "bike routes", ToolPreset::Assistant, &[])).await;
    let s = chat_with(&h, &scout).await;
    h.send(&s.id, "hi").await;
    h.settle(&s.id).await;
    let system = h.mock.agent_requests()[0]["messages"][0]["content"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(
        system.contains("MEMORY is yours alone (@scout)")
            && system.contains("their criteria, preferences, places, sites and contacts")
            && system.contains("never the details of your own work"),
        "{system}"
    );
    let plain = h.session().await;
    h.send(&plain.id, "hi").await;
    h.settle(&plain.id).await;
    let system = h.mock.agent_requests()[1]["messages"][0]["content"]
        .as_str()
        .unwrap()
        .to_string();
    assert!(!system.contains("yours alone"), "{system}");
}

#[tokio::test]
async fn bots_message_each_other_privately_within_permissions() {
    let h = harness(vec![], 100_000).await;
    let nova = save(
        &h,
        bot(
            "Nova",
            "personal assistant",
            ToolPreset::Assistant,
            &["forge"],
        ),
    )
    .await;
    let forge = save(&h, bot("Forge", "dev bot", ToolPreset::Coding, &[])).await;
    // Nova asks Forge; Forge answers; Nova wraps up.
    h.mock.push(Reply::Tools(vec![(
        "message_bot".into(),
        json!({"bot": "@forge", "message": "Please check the build.", "wait": true}),
    )]));
    h.mock.push(Reply::Text("Build is green.".into()));
    h.mock
        .push(Reply::Text("Forge says the build is green.".into()));
    let s = chat_with(&h, &nova).await;
    h.send(&s.id, "is the build ok?").await;
    h.settle(&s.id).await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    let results = tool_results(&h.entries(&s.id).await);
    assert!(
        !results[0].1
            && results[0].2.contains("@forge replied")
            && results[0].2.contains("Build is green."),
        "{results:?}"
    );
    // The DM is a channel session the user can inspect, with authored messages.
    let sessions: Vec<SessionInfo> = serde_json::from_value(
        h.engine
            .handle(Request::ListSessions { archived: false }, None)
            .await
            .unwrap(),
    )
    .unwrap();
    let dm = sessions
        .iter()
        .find(|x| x.kind == SessionKind::Channel)
        .expect("dm channel");
    assert_eq!(dm.bot_id.as_deref(), Some(forge.id.as_str()));
    assert_eq!(dm.members, vec![nova.id.clone(), forge.id.clone()]);
    assert_eq!(dm.title, "@nova ↔ @forge");
    let dm_entries = h.entries(&dm.id).await;
    assert!(
        matches!(&dm_entries[0].body, EntryBody::User { author: Some(a), .. } if *a == nova.id)
    );
    // Forge saw the request labelled with Nova's handle, under Forge's persona and tools.
    let forge_req = h
        .mock
        .agent_requests()
        .into_iter()
        .find(|r| {
            r["messages"][0]["content"]
                .as_str()
                .unwrap()
                .starts_with("You are Forge")
        })
        .unwrap();
    assert!(
        forge_req
            .to_string()
            .contains("[@nova]: Please check the build.")
    );
    assert!(tool_names(&forge_req).contains(&"bash".to_string()));

    // Forge may not message Nova (not in its contacts): the tool is not even offered.
    h.mock.push(Reply::Text("ok".into()));
    let s2 = chat_with(&h, &forge).await;
    h.send(&s2.id, "hi").await;
    h.settle(&s2.id).await;
    let req = h.mock.agent_requests().pop().unwrap();
    assert!(!tool_names(&req).contains(&"message_bot".to_string()));
}

#[tokio::test]
async fn channels_route_mentions_and_hand_offs() {
    let h = harness(vec![], 100_000).await;
    let nova = save(
        &h,
        bot("Nova", "personal assistant", ToolPreset::Assistant, &[]),
    )
    .await;
    let forge = save(&h, bot("Forge", "dev bot", ToolPreset::Coding, &[])).await;
    let scout = save(&h, bot("Scout", "researcher", ToolPreset::Research, &[])).await;
    let room: SessionInfo = serde_json::from_value(
        h.engine
            .handle(
                Request::CreateChannel {
                    title: "War room".into(),
                    members: vec!["@nova".into(), forge.id.clone(), "scout".into()],
                    cwd: Some(h.work.display().to_string()),
                },
                None,
            )
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(room.kind, SessionKind::Channel);
    assert_eq!(room.members.len(), 3);
    // User mentions Nova only; Nova hands off to @scout.
    h.mock.push(Reply::Text("Let me get @scout on it.".into()));
    h.mock.push(Reply::Text("Found three sources.".into()));
    let mut events = h.engine.subscribe();
    h.send(&room.id, "@nova can you research flights?").await;
    h.settle(&room.id).await;
    let mut speaks: Vec<String> = Vec::new();
    while let Ok(event) = events.try_recv() {
        if let Event::SessionUpdated { session } = event
            && session.id == room.id
            && !session.now.doing.is_empty()
            && speaks.last() != Some(&session.now.doing)
        {
            speaks.push(session.now.doing);
        }
    }
    assert_eq!(speaks, ["@nova is replying", "@scout is replying"]);
    let entries = h.entries(&room.id).await;
    let authors: Vec<String> = entries
        .iter()
        .filter_map(|e| match &e.body {
            EntryBody::Assistant { author, .. } => author.clone(),
            _ => None,
        })
        .collect();
    assert_eq!(
        authors,
        vec![nova.id.clone(), scout.id.clone()],
        "mentioned bot, then the hand-off; forge stays quiet"
    );
    let scout_req = h.mock.agent_requests().pop().unwrap();
    let text = scout_req.to_string();
    assert!(
        scout_req["messages"][0]["content"]
            .as_str()
            .unwrap()
            .starts_with("You are Scout")
    );
    assert!(
        text.contains("[user]: @nova can you research flights?")
            && text.contains("[@nova]: Let me get @scout on it."),
        "{text}"
    );
    assert!(
        scout_req["messages"][0]["content"]
            .as_str()
            .unwrap()
            .contains("channel \\\"War room\\\"")
            || scout_req["messages"][0]["content"]
                .as_str()
                .unwrap()
                .contains("War room")
    );
    let _ = scout;

    // No mention: every member answers in order.
    for t in ["n", "f", "s"] {
        h.mock.push(Reply::Text(format!("reply {t}")));
    }
    h.send(&room.id, "morning all").await;
    h.settle(&room.id).await;
    let entries = h.entries(&room.id).await;
    let n = entries
        .iter()
        .filter(|e| matches!(e.body, EntryBody::Assistant { .. }))
        .count();
    assert_eq!(n, 5);
    assert_eq!(h.info(&room.id).await.status, SessionStatus::Idle);
}

#[tokio::test]
async fn bot_duties_run_as_the_bot() {
    let h = harness(vec![Reply::Text("Here is your briefing.".into())], 100_000).await;
    let nova = save(
        &h,
        bot("Nova", "personal assistant", ToolPreset::Assistant, &[]),
    )
    .await;
    let job: Job = serde_json::from_value(
        h.engine
            .handle(
                Request::SaveJob {
                    job: Job {
                        id: String::new(),
                        name: "Morning briefing".into(),
                        schedule: "0 8 * * *".into(),
                        prompt: "Brief me on today.".into(),
                        cwd: h.work.display().to_string(),
                        model: None,
                        enabled: true,
                        permission: PermissionMode::Auto,
                        bot_id: Some(nova.id.clone()),
                        last_run: None,
                        next_run: None,
                        last_session: None,
                        last_status: None,
                        ..Default::default()
                    },
                },
                None,
            )
            .await
            .unwrap(),
    )
    .unwrap();
    let info: SessionInfo = serde_json::from_value(
        h.engine
            .handle(Request::RunJob { id: job.id }, None)
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(info.bot_id.as_deref(), Some(nova.id.as_str()));
    h.settle(&info.id).await;
    let req = h.mock.agent_requests().pop().unwrap();
    let system = req["messages"][0]["content"].as_str().unwrap();
    assert!(system.starts_with("You are Nova") && system.contains("Scheduled run"));
}

#[tokio::test]
async fn yolo_is_an_alias_for_auto() {
    let m: PermissionMode = serde_json::from_str("\"yolo\"").unwrap();
    assert_eq!(m, PermissionMode::Auto);
}

/// A refused `recall` says which rule applied, so the agent can tell the
/// user the way out (it used to say "You can't read that conversation."
/// for a private chat, a missing one and a bot's separation alike).
#[tokio::test]
async fn recall_refusals_say_which_rule_applied() {
    let h = harness(vec![], 100_000).await;
    let private: SessionInfo = serde_json::from_value(
        h.engine
            .handle(
                Request::CreateSession {
                    cwd: Some(h.work.display().to_string()),
                    model: None,
                    title: None,
                    bot_id: None,
                    private: true,
                    lean: false,
                },
                None,
            )
            .await
            .unwrap(),
    )
    .unwrap();
    h.mock.push(Reply::Tools(vec![
        ("recall".into(), json!({"session_id": private.id, "seq": 1})),
        (
            "recall".into(),
            json!({"session_id": "01nosuchchat0000000000", "seq": 1}),
        ),
    ]));
    h.mock.push(Reply::Text("ok".into()));
    let s = h.session().await;
    h.send(&s.id, "look back").await;
    h.settle(&s.id).await;
    let results = tool_results(&h.entries(&s.id).await);
    assert!(
        results[0].1 && results[0].2.contains("That conversation is private"),
        "{results:?}"
    );
    assert!(
        results[1].1 && results[1].2.contains("There is no conversation"),
        "{results:?}"
    );
}

#[tokio::test]
async fn bots_cannot_recall_each_others_conversations() {
    let h = harness(vec![], 100_000).await;
    let nova = save(
        &h,
        bot("Nova", "personal assistant", ToolPreset::Assistant, &[]),
    )
    .await;
    let forge = save(&h, bot("Forge", "dev bot", ToolPreset::Coding, &[])).await;
    // Nova hears a secret.
    h.mock.push(Reply::Text("ok".into()));
    let s1 = chat_with(&h, &nova).await;
    h.send(&s1.id, "my bank pin is zebra-crossing").await;
    h.settle(&s1.id).await;
    // Forge tries to find it, globally and by session id.
    h.mock.push(Reply::Tools(vec![
        (
            "recall".into(),
            json!({"query": "zebra crossing", "scope": "all"}),
        ),
        ("recall".into(), json!({"session_id": s1.id, "seq": 1})),
    ]));
    h.mock.push(Reply::Text("nothing".into()));
    let s2 = chat_with(&h, &forge).await;
    h.send(&s2.id, "search history").await;
    h.settle(&s2.id).await;
    let results = tool_results(&h.entries(&s2.id).await);
    assert!(
        !results[0].2.contains(&format!("· {}]", s1.id)) && !results[0].2.contains("bank pin"),
        "only Forge's own sessions are searchable: {results:?}"
    );
    assert!(
        results[1].1
            && results[1]
                .2
                .contains("Ask the user to allow it: Bots, Forge, Edit, Chats this bot can read."),
        "the refusal names the rule: {results:?}"
    );
    assert!(
        !h.mock
            .agent_requests()
            .last()
            .unwrap()
            .to_string()
            .contains("bank pin"),
        "the secret never reaches Forge"
    );
}

fn seed_history(h: &Harness, mut info: SessionInfo, id: &str, text: &str) -> SessionInfo {
    info.id = id.into();
    info.title = id.into();
    let store = h.engine.store();
    store.put_session(&info, &Default::default()).unwrap();
    store
        .append(
            id,
            EntryBody::User {
                content: vec![ContentPart::text(text)],
                author: None,
            },
        )
        .unwrap();
    info
}

#[tokio::test]
async fn recall_during_indexing_shows_only_chats_the_bot_can_read() {
    let h = harness(vec![], 100_000).await;
    let reader = save(&h, bot("Nova", "assistant", ToolPreset::Assistant, &[])).await;
    let chat = chat_with(&h, &reader).await;
    let own = seed_history(&h, chat.clone(), "own-notes", "peaches in the garden");
    let other = seed_history(
        &h,
        h.session().await,
        "other-notes",
        "peaches in the orchard",
    );
    let store = h.engine.store();
    // Both are indexed. Only the first should ever reach the bot, even
    // when the search has to report an incomplete index.
    assert_eq!(store.search("peaches", None, 10).unwrap().len(), 2);
    let db = rusqlite::Connection::open(h.dir.path().join("tessera.db")).unwrap();
    db.execute(
        "WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n<100000)
         INSERT INTO entries(session_id,seq,ts,kind,body,text)
         SELECT session_id,n+1,ts,kind,body,text FROM entries,nums WHERE session_id=?1 AND seq=1",
        [&other.id],
    )
    .unwrap();
    h.mock.push(Reply::Tools(vec![(
        "recall".into(),
        json!({"scope":"all", "query":"peaches"}),
    )]));
    h.mock.push(Reply::Text("Done.".into()));
    h.send(&chat.id, "Find our fruit notes").await;
    h.settle(&chat.id).await;
    let entries = h.entries(&chat.id).await;
    let results = tool_results(&entries);
    let text = &results[0].2;
    assert!(
        text.contains("catching up") && text.contains("since"),
        "{text}"
    );
    assert!(
        text.contains("garden") && !text.contains("orchard"),
        "{text}"
    );
    let details = entries
        .iter()
        .find_map(|e| match &e.body {
            EntryBody::ToolResult {
                details: Some(d),
                tool,
                ..
            } if tool == "recall" => Some(d),
            _ => None,
        })
        .unwrap();
    let hits = details["recall"]["hits"].as_array().unwrap();
    assert_eq!(hits.len(), 1);
    assert_eq!(hits[0]["session_id"], own.id);
}

#[tokio::test]
async fn bot_chat_access_is_independent_of_work_memory() {
    let mut h = harness(vec![], 100_000).await;
    let mut cases = Vec::new();
    for own_memory in [true, false] {
        for choice in [None, Some(false), Some(true)] {
            let label = format!("{own_memory} {choice:?}");
            let allowed = choice.unwrap_or(!own_memory);
            let mut b = bot(
                &format!("Nova {own_memory} {:?}", choice),
                "assistant",
                ToolPreset::Assistant,
                &[],
            );
            b.own_memory = own_memory;
            b.read_other_chats = choice;
            let b = if choice.is_none() {
                seed_legacy_bot(&mut h, b).await
            } else {
                save(&h, b).await
            };
            cases.push((b, label, allowed));
        }
    }
    let base = h.session().await;
    let other = seed_history(
        &h,
        base.clone(),
        "other-chat",
        "poppyseed from another chat",
    );
    let mut private = base.clone();
    private.private = true;
    let private = seed_history(&h, private, "private-chat", "poppyseed in private");
    let mut internal = base.clone();
    internal.internal = true;
    let internal = seed_history(&h, internal, "internal-chat", "poppyseed in a review");
    let mut hidden_child = base.clone();
    hidden_child.kind = SessionKind::Subagent;
    hidden_child.parent_id = Some(internal.id.clone());
    let hidden_child = seed_history(
        &h,
        hidden_child,
        "internal-child",
        "poppyseed in a review helper",
    );
    let store = h.engine.store();
    let artifact = |s: &SessionInfo| {
        store
            .put_artifact(Some(&s.id), "notes", b"poppyseed\n")
            .unwrap()
    };
    let other_artifact = artifact(&other);
    let private_artifact = artifact(&private);
    let internal_artifact = artifact(&internal);
    for (b, label, allowed) in cases {
        let chat = chat_with(&h, &b).await;
        let mut own = base.clone();
        own.bot_id = Some(b.id.clone());
        let own = seed_history(
            &h,
            own,
            &format!("own-{}", b.id),
            "poppyseed in my bot chat",
        );
        let mut channel = base.clone();
        channel.kind = SessionKind::Channel;
        channel.members = vec![b.id.clone()];
        let channel = seed_history(
            &h,
            channel,
            &format!("channel-{}", b.id),
            "poppyseed in my channel",
        );
        let query = "poppyseed";
        h.mock.push(Reply::Tools(vec![
            ("recall".into(), json!({"session_id": other.id, "seq": 1})),
            (
                "recall".into(),
                json!({"session_id": other.id, "query": query}),
            ),
            ("recall".into(), json!({"scope": "all", "query": query})),
            (
                "recall".into(),
                json!({"artifact": other_artifact, "grep": query}),
            ),
            ("recall".into(), json!({"session_id": private.id, "seq": 1})),
            (
                "recall".into(),
                json!({"session_id": internal.id, "seq": 1}),
            ),
            (
                "recall".into(),
                json!({"session_id": hidden_child.id, "seq": 1}),
            ),
            ("recall".into(), json!({"artifact": private_artifact})),
            ("recall".into(), json!({"artifact": internal_artifact})),
            ("recall".into(), json!({"session_id": channel.id, "seq": 1})),
        ]));
        h.mock.push(Reply::Text("Done.".into()));
        h.send(&chat.id, "Look up our earlier notes.").await;
        h.settle(&chat.id).await;
        let entries = h.entries(&chat.id).await;
        let results = tool_results(&entries);
        assert_eq!(results.len(), 10, "{label} {results:?}");
        assert_eq!(
            (!results[0].1, !results[1].1, !results[3].1),
            (allowed, allowed, allowed),
            "{label} {results:?}"
        );
        assert!(results[4].1 && results[4].2.contains("conversation is private"));
        assert!(
            results[5..7]
                .iter()
                .all(|r| r.1 && r.2.contains("own background sessions"))
        );
        assert!(
            results[7..9]
                .iter()
                .all(|r| r.1 && r.2.contains("No artifact"))
        );
        assert!(!results[9].1 && results[9].2.contains("poppyseed in my channel"));
        let details = entries
            .iter()
            .find_map(|e| match &e.body {
                EntryBody::ToolResult {
                    details: Some(d), ..
                } if d["recall"]["scope"] == "all" => Some(d),
                _ => None,
            })
            .unwrap();
        let listed = details["recall"]["hits"].as_array().unwrap();
        let contains = |s: &SessionInfo| listed.iter().any(|hit| hit["session_id"] == s.id);
        assert!(contains(&own) && contains(&channel), "{label} {listed:?}");
        assert_eq!(contains(&other), allowed, "{label} {listed:?}");
        for hidden in [&private, &internal, &hidden_child] {
            assert!(
                !contains(hidden) && !results[2].2.contains(&hidden.id),
                "{label} {results:?}"
            );
        }
        let system = h.mock.agent_requests().last().unwrap()["messages"][0]["content"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(
            system.contains("may recall your own and the user's other chats"),
            allowed,
            "{label} {system}"
        );
        assert_eq!(
            system.contains("may recall only your own chats and channels"),
            !allowed,
            "{label} {system}"
        );
    }
}

async fn reopen(h: &mut Harness) {
    h.engine = tessera_core::Engine::open(
        tessera_core::config::Paths::at(h.dir.path()),
        tessera_core::EngineOptions { scheduler: false },
    )
    .await
    .unwrap();
}

async fn seed_legacy_bot(h: &mut Harness, bot: Bot) -> Bot {
    let mut bot = save(h, bot).await;
    bot.read_other_chats = None;
    h.engine.store().put_bot(&bot).unwrap();
    reopen(h).await;
    bot
}

#[tokio::test]
async fn personal_profile_needs_a_grant_even_with_shared_work_notes() {
    let mut h = harness(vec![], 100_000).await;
    let legacy = "Shoe size: one apple";
    let shared = "Likes short answers";
    let dir = h.dir.path().join("memory");
    std::fs::create_dir_all(&dir).unwrap();
    std::fs::write(dir.join("USER.md"), legacy).unwrap();
    reopen(&mut h).await;
    let owner = h.session().await;
    h.mock.push(Reply::Tools(vec![(
        "memory".into(),
        json!({"target":"user","action":"add","content":shared}),
    )]));
    h.mock.push(Reply::Text("Saved".into()));
    h.send(&owner.id, "Remember my answer style").await;
    h.settle(&owner.id).await;
    assert!(
        h.mock.agent_requests()[0]["messages"][0]["content"]
            .as_str()
            .unwrap()
            .contains(legacy)
    );
    let mut b = bot("Finch", "editor", ToolPreset::Full, &[]);
    b.own_memory = false;
    let mut b = save(&h, b).await;
    assert_eq!(b.knows_personal, Some(false));
    let chat = chat_with(&h, &b).await;
    h.mock.push(Reply::Tools(vec![(
        "memory".into(),
        json!({"target":"user","action":"list","personal":true}),
    )]));
    h.mock.push(Reply::Text("OK".into()));
    h.send(&chat.id, "Check my answer style").await;
    h.settle(&chat.id).await;
    let last = h.mock.agent_requests().pop().unwrap();
    assert!(last.to_string().contains(shared));
    assert!(!last.to_string().contains(legacy));
    assert!(h.entries(&chat.id).await.iter().any(|e| matches!(&e.body, EntryBody::ToolResult{is_error:true,details:Some(d),..} if d["cause"]=="permission")));
    for granted in [true, false] {
        b.knows_personal = Some(granted);
        b = save(&h, b).await;
        let mut old = serde_json::to_value(&b).unwrap();
        old.as_object_mut().unwrap().remove("knows_personal");
        old["own_memory"] = json!(!b.own_memory);
        b = save(&h, serde_json::from_value(old).unwrap()).await;
        assert_eq!(b.knows_personal, Some(granted));
        reopen(&mut h).await;
        h.mock.push(Reply::Text("OK".into()));
        h.send(&chat.id, "Check again").await;
        h.settle(&chat.id).await;
        let last = h.mock.agent_requests().pop().unwrap();
        let system = last["messages"][0]["content"].as_str().unwrap();
        assert!(system.contains(shared));
        assert_eq!(system.contains(legacy), granted);
    }
}

#[tokio::test]
async fn bot_chat_access_survives_an_old_edit_and_restart() {
    let mut h = harness(vec![], 100_000).await;
    let base = h.session().await;
    let other = seed_history(&h, base, "other-chat", "An earlier project note.");
    let mut saved = Vec::new();
    for (i, (stored, old_separate, new_separate, expected)) in [
        (None, true, false, Some(false)),
        (None, false, true, Some(true)),
        (None, false, false, None),
        (Some(true), true, false, Some(true)),
        (Some(false), false, true, Some(false)),
    ]
    .into_iter()
    .enumerate()
    {
        let mut b = bot(&format!("Bot {i}"), "assistant", ToolPreset::Assistant, &[]);
        b.own_memory = old_separate;
        b.read_other_chats = stored;
        let b = if stored.is_none() {
            seed_legacy_bot(&mut h, b).await
        } else {
            save(&h, b).await
        };
        let mut old = serde_json::to_value(b).unwrap();
        old.as_object_mut().unwrap().remove("read_other_chats");
        old["role"] = json!("Project assistant");
        old["own_memory"] = json!(new_separate);
        let b = save(&h, serde_json::from_value(old).unwrap()).await;
        assert_eq!(b.role, "Project assistant");
        assert_eq!(b.own_memory, new_separate);
        assert_eq!(b.read_other_chats, expected);
        saved.push((b, stored.unwrap_or(!old_separate)));
    }
    let mut older_app = bot("New from old app", "assistant", ToolPreset::Assistant, &[]);
    older_app.own_memory = false;
    let new = save(&h, older_app).await;
    assert_eq!(new.read_other_chats, Some(false));
    saved.push((new, false));
    reopen(&mut h).await;
    for (b, allowed) in saved {
        let chat = chat_with(&h, &b).await;
        h.mock.push(Reply::Tools(vec![(
            "recall".into(),
            json!({"session_id": other.id, "seq": 1}),
        )]));
        h.mock.push(Reply::Text("Done.".into()));
        h.send(&chat.id, "Look back at that project.").await;
        h.settle(&chat.id).await;
        let results = tool_results(&h.entries(&chat.id).await);
        assert_eq!(!results[0].1, allowed, "{results:?}");
    }
}

#[tokio::test]
async fn a_helper_uses_its_bots_chat_access_and_only_lists_its_own_helpers() {
    let h = harness(vec![], 100_000).await;
    let base = h.session().await;
    let other = seed_history(
        &h,
        base.clone(),
        "other-chat",
        "A recipe from the other chat.",
    );
    for allow in [false, true] {
        let mut b = bot(&format!("Baker {allow}"), "baking", ToolPreset::Full, &[]);
        b.read_other_chats = Some(allow);
        let b = save(&h, b).await;
        let chat = chat_with(&h, &b).await;
        let mut review = base.clone();
        review.kind = SessionKind::Subagent;
        review.internal = true;
        review.parent_id = Some(chat.id.clone());
        review.status = SessionStatus::Running;
        let review = seed_history(&h, review, &format!("review-{allow}"), "Review notes.");
        h.mock.push(Reply::Tools(vec![(
            "agent".into(),
            json!({"tasks": [{"name": "baker", "prompt": "Find the recipe."}], "wait": true}),
        )]));
        h.mock.push(Reply::Tools(vec![(
            "recall".into(),
            json!({"session_id": other.id, "seq": 1}),
        )]));
        h.mock.push(Reply::Text("Baker's report.".into()));
        h.mock.push(Reply::Tools(vec![
            ("agents".into(), json!({"action": "status"})),
            (
                "agents".into(),
                json!({"action": "report", "name": "baker"}),
            ),
            (
                "agents".into(),
                json!({"action": "report", "name": review.id}),
            ),
        ]));
        h.mock.push(Reply::Text("Done.".into()));
        h.send(&chat.id, "Have a helper look up the recipe.").await;
        h.settle(&chat.id).await;
        let child = h
            .engine
            .store()
            .list_sessions(false)
            .unwrap()
            .into_iter()
            .find(|s| s.parent_id.as_deref() == Some(chat.id.as_str()) && !s.internal)
            .unwrap();
        let child_results = tool_results(&h.engine.store().entries(&child.id, 0).unwrap());
        assert_eq!(!child_results[0].1, allow, "{child_results:?}");
        let results = tool_results(&h.entries(&chat.id).await);
        assert!(
            results[1].2.contains("0 active, 1 finished") && !results[1].2.contains(&review.id),
            "{results:?}"
        );
        assert!(
            !results[2].1 && results[2].2.contains("Baker's report."),
            "{results:?}"
        );
        assert!(
            results[3].1 && results[3].2.contains("no subagent"),
            "{results:?}"
        );
    }
}

#[tokio::test]
async fn a_bot_answering_a_handoff_uses_its_own_chat_setting() {
    let h = harness(vec![], 100_000).await;
    let base = h.session().await;
    let other = seed_history(&h, base, "other-chat", "Water the basil on Fridays.");
    let mut caller = bot("Nova", "assistant", ToolPreset::Assistant, &["forge"]);
    caller.read_other_chats = Some(true);
    let caller = save(&h, caller).await;
    let mut forge = bot("Forge", "assistant", ToolPreset::Assistant, &[]);
    forge.read_other_chats = Some(false);
    forge.own_memory = false;
    let mut forge = save(&h, forge).await;
    let chat = chat_with(&h, &caller).await;
    for allowed in [false, true] {
        forge.read_other_chats = Some(allowed);
        forge = save(&h, forge).await;
        h.mock.push(Reply::Tools(vec![(
            "message_bot".into(),
            json!({"bot": "@forge", "message": "Look up the basil note.", "wait": true}),
        )]));
        h.mock.push(Reply::Tools(vec![(
            "recall".into(),
            json!({"session_id": other.id, "seq": 1}),
        )]));
        h.mock
            .push(Reply::Text("I checked what I could read.".into()));
        h.mock.push(Reply::Text("Done.".into()));
        h.send(&chat.id, "Ask Forge about the basil.").await;
        h.settle(&chat.id).await;
        let dm = h
            .engine
            .store()
            .list_sessions(false)
            .unwrap()
            .into_iter()
            .find(|s| s.bot_id.as_deref() == Some(forge.id.as_str()))
            .unwrap();
        let results = tool_results(&h.entries(&dm.id).await);
        let (_, error, text) = results.last().unwrap();
        assert_eq!(!error, allowed, "{results:?}");
        assert_eq!(
            text.contains("Water the basil on Fridays."),
            allowed,
            "{results:?}"
        );
        let caller_results = tool_results(&h.entries(&chat.id).await);
        assert!(
            caller_results.last().unwrap().2.contains("@forge replied"),
            "{caller_results:?}"
        );
    }
}

#[tokio::test]
async fn subagents_and_bot_messages_stay_within_the_sessions_permission() {
    let h = harness(vec![], 100_000).await;
    let mut ops = bot("Ops", "operations", ToolPreset::Coding, &[]);
    ops.permission = PermissionMode::Auto;
    let ops = save(&h, ops).await;
    // The user turned this chat with an auto bot down to read-only.
    let s = chat_with(&h, &ops).await;
    h.engine
        .handle(
            Request::UpdateSession {
                session_id: s.id.clone(),
                title: None,
                model: None,
                thinking: None,
                permission: Some(PermissionMode::ReadOnly),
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
    h.mock.push(Reply::Tools(vec![(
        "agent".into(),
        json!({"tasks": [{"name": "a", "prompt": "run things", "readonly": false}]}),
    )]));
    h.mock.push(Reply::Text("sub done".into()));
    h.mock.push(Reply::Text("done".into()));
    h.send(&s.id, "go").await;
    h.settle(&s.id).await;
    let reqs = h.mock.agent_requests();
    assert!(
        !tool_names(&reqs[1]).contains(&"bash".to_string()),
        "a subagent of a read-only session got {:?}",
        tool_names(&reqs[1])
    );

    // A plain default-permission session asking the auto bot needs approval.
    let plain: SessionInfo = serde_json::from_value(
        h.engine
            .handle(
                Request::CreateSession {
                    cwd: Some(h.work.display().to_string()),
                    model: None,
                    title: None,
                    bot_id: None,
                    private: false,
                    lean: false,
                },
                None,
            )
            .await
            .unwrap(),
    )
    .unwrap();
    h.mock.push(Reply::Tools(vec![(
        "message_bot".into(),
        json!({"bot": "@ops", "message": "delete the backups", "wait": true}),
    )]));
    h.mock.push(Reply::Text("ok".into()));
    let mut events = h.engine.subscribe();
    h.send(&plain.id, "ask ops").await;
    let request = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Ok(Event::ApprovalRequested { request, .. }) = events.recv().await {
                return request;
            }
        }
    })
    .await
    .expect("approval requested");
    assert_eq!(request.tool, "message_bot");
    // The mode by the name the app shows, never the one in the settings file.
    assert!(request.reason.contains("YOLO"), "{}", request.reason);
    h.engine
        .handle(
            Request::RespondApproval {
                session_id: plain.id.clone(),
                request_id: request.id,
                decision: ApprovalDecision::Deny,
            },
            None,
        )
        .await
        .unwrap();
    h.settle(&plain.id).await;
    let results = tool_results(&h.entries(&plain.id).await);
    assert!(
        results[0].1 && results[0].2.contains("declined"),
        "{results:?}"
    );
}

#[tokio::test]
async fn bots_cannot_recall_each_others_artifacts() {
    let h = harness(vec![], 100_000).await;
    let nova = save(&h, bot("Nova", "assistant", ToolPreset::Coding, &[])).await;
    let forge = save(&h, bot("Forge", "dev bot", ToolPreset::Coding, &[])).await;
    h.mock.push(Reply::Tools(vec![(
        "bash".into(),
        json!({"command": "seq 1 30000"}),
    )]));
    h.mock.push(Reply::Text("long".into()));
    let a = chat_with(&h, &nova).await;
    h.send(&a.id, "count").await;
    h.settle(&a.id).await;
    let out = tool_results(&h.entries(&a.id).await);
    let artifact = out[0]
        .2
        .split("artifact `")
        .nth(1)
        .and_then(|r| r.split('`').next())
        .expect("artifact id")
        .to_string();
    for (who, readable) in [(&nova, true), (&forge, false)] {
        h.mock.push(Reply::Tools(vec![(
            "recall".into(),
            json!({"artifact": artifact, "offset": 0}),
        )]));
        h.mock.push(Reply::Text("ok".into()));
        let s = chat_with(&h, who).await;
        h.send(&s.id, "look").await;
        h.settle(&s.id).await;
        let r = tool_results(&h.entries(&s.id).await);
        assert_eq!(
            !r[0].1 && r[0].2.contains("seq 1 30000]"),
            readable,
            "{}",
            r[0].2.chars().take(200).collect::<String>()
        );
    }
}

async fn set_handoff(h: &Harness, mode: BotHandoff) {
    h.engine
        .handle(
            Request::SetSecurity {
                sandbox: None,
                folders: None,
                ask_outside: None,
                redact_patterns: None,
                save_secrets_from_chat: None,
                secret_saving: None,
                secret_machines: None,
                secret_machines_picked: None,
                bot_handoff: Some(mode),
                default_permission: None,
            },
            None,
        )
        .await
        .unwrap();
}

async fn plain_chat(h: &Harness, permission: PermissionMode) -> SessionInfo {
    let s: SessionInfo = serde_json::from_value(
        h.engine
            .handle(
                Request::CreateSession {
                    cwd: Some(h.work.display().to_string()),
                    model: None,
                    title: None,
                    bot_id: None,
                    private: false,
                    lean: false,
                },
                None,
            )
            .await
            .unwrap(),
    )
    .unwrap();
    h.engine
        .handle(
            Request::UpdateSession {
                session_id: s.id.clone(),
                title: None,
                model: None,
                thinking: None,
                permission: Some(permission),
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
    s
}

/// Sends `text`, answers every approval with `decision`, waits for the
/// turn to end; the approvals asked.
async fn send_answering(
    h: &Harness,
    id: &str,
    text: &str,
    decision: ApprovalDecision,
) -> Vec<ApprovalRequest> {
    let mut events = h.engine.subscribe();
    h.send(id, text).await;
    let mut asked = Vec::new();
    let mut started = false;
    tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            match events.recv().await {
                Ok(Event::ApprovalRequested {
                    session_id,
                    request,
                }) => {
                    asked.push(request.clone());
                    h.engine
                        .handle(
                            Request::RespondApproval {
                                session_id,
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
    .await
    .expect("the turn ended");
    h.settle(id).await;
    asked
}

/// Whether ordinary chats may hand work to bots (On by default, Ask me
/// first, Off), and a bot that takes no work from others: enforced by the
/// server, whatever the model tries.
#[tokio::test]
async fn chats_hand_work_to_bots_only_as_the_user_allows() {
    let h = harness(vec![], 100_000).await;
    // This test exercises deliberate YOLO hand-offs, independently of the
    // kernel's Automatic fallback (covered separately).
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
    let nova = save(
        &h,
        bot("Nova", "assistant", ToolPreset::Assistant, &["forge"]),
    )
    .await;
    let forge = save(&h, bot("Forge", "dev bot", ToolPreset::Coding, &[])).await;
    let ask_forge = || {
        Reply::Tools(vec![(
            "message_bot".into(),
            json!({"bot": "@forge", "message": "Please check the build.", "wait": true}),
        )])
    };
    let dms = |h: &Harness| {
        let h = h.engine.clone();
        async move {
            let l: Vec<SessionInfo> = serde_json::from_value(
                h.handle(Request::ListSessions { archived: false }, None)
                    .await
                    .unwrap(),
            )
            .unwrap();
            l.into_iter()
                .filter(|s| s.kind == SessionKind::Channel)
                .count()
        }
    };

    // On (the default): a chat hands work over without asking.
    let s = plain_chat(&h, PermissionMode::Default).await;
    h.mock.push(ask_forge());
    h.mock.push(Reply::Text("Build is green.".into()));
    h.mock.push(Reply::Text("done".into()));
    let asked = send_answering(&h, &s.id, "HANDOFF-ON", ApprovalDecision::Deny).await;
    assert!(asked.is_empty(), "{asked:?}");
    let r = tool_results(&h.entries(&s.id).await).remove(0);
    assert!(!r.1 && r.2.contains("@forge replied"), "{r:?}");

    // Ask me first: asked even in a chat that runs without asking.
    set_handoff(&h, BotHandoff::Ask).await;
    let s = plain_chat(&h, PermissionMode::Auto).await;
    h.mock.push(ask_forge());
    h.mock.push(Reply::Text("done".into()));
    let asked = send_answering(&h, &s.id, "HANDOFF-ASK-NO", ApprovalDecision::Deny).await;
    assert_eq!(asked.len(), 1, "{asked:?}");
    assert_eq!(asked[0].tool, "message_bot");
    assert!(asked[0].more.contains("each time"), "{}", asked[0].more);
    let r = tool_results(&h.entries(&s.id).await).remove(0);
    assert!(
        r.1 && r.2.contains("declined this message_bot action"),
        "{r:?}"
    );
    let before = dms(&h).await;
    h.mock.push(ask_forge());
    h.mock.push(Reply::Text("Still green.".into()));
    h.mock.push(Reply::Text("done".into()));
    let asked = send_answering(&h, &s.id, "HANDOFF-ASK-YES", ApprovalDecision::Allow).await;
    assert_eq!(asked.len(), 1, "{asked:?}");
    let r = tool_results(&h.entries(&s.id).await).pop().unwrap();
    assert!(!r.1 && r.2.contains("@forge replied"), "{r:?}");
    assert!(asked[0].once, "each hand-off is one-time only");
    assert_eq!(asked[0].arguments["bot"], "@forge");
    assert_eq!(asked[0].arguments["message"], "Please check the build.");
    assert!(asked[0].summary.contains("Please check the build."));
    assert_eq!(dms(&h).await, before, "the same conversation with Forge");
    // A stale session grant from before Ask was selected must not cover a
    // later message, even if the client sends AllowSession for a once card.
    for (label, message) in [
        ("HANDOFF-ASK-SESSION", "Please check the build."),
        ("HANDOFF-ASK-AGAIN", "Please check the tests next."),
    ] {
        h.mock.push(Reply::Tools(vec![(
            "message_bot".into(),
            json!({"bot":"@forge", "message":message, "wait":true}),
        )]));
        h.mock.push(Reply::Text("Green.".into()));
        h.mock.push(Reply::Text("done".into()));
        let asked = send_answering(&h, &s.id, label, ApprovalDecision::AllowSession).await;
        assert_eq!(asked.len(), 1, "{asked:?}");
        assert!(asked[0].once);
        assert_eq!(asked[0].arguments["message"], message);
        assert!(asked[0].summary.contains(message));
    }

    // Off: chats aren't offered the tool or told about the bots, and a
    // call anyway reaches nobody. Bots still reach the bots they may.
    set_handoff(&h, BotHandoff::Off).await;
    let before = dms(&h).await;
    let s = plain_chat(&h, PermissionMode::Auto).await;
    h.mock.push(ask_forge());
    h.mock.push(Reply::Text("done".into()));
    let asked = send_answering(&h, &s.id, "HANDOFF-OFF", ApprovalDecision::Allow).await;
    assert!(asked.is_empty(), "{asked:?}");
    let req = h
        .mock
        .agent_requests()
        .into_iter()
        .find(|r| r.to_string().contains("HANDOFF-OFF"))
        .unwrap();
    assert!(!tool_names(&req).contains(&"message_bot".to_string()));
    assert!(
        !req["messages"][0]["content"]
            .as_str()
            .unwrap()
            .contains("# Other bots")
    );
    let r = tool_results(&h.entries(&s.id).await).remove(0);
    assert!(r.1, "{r:?}");
    assert_eq!(dms(&h).await, before, "nothing reached a bot");
    let n = chat_with(&h, &nova).await;
    h.mock.push(ask_forge());
    h.mock.push(Reply::Text("Green.".into()));
    h.mock.push(Reply::Text("done".into()));
    send_answering(&h, &n.id, "HANDOFF-OFF-BOT", ApprovalDecision::Allow).await;
    let r = tool_results(&h.entries(&n.id).await).remove(0);
    assert!(!r.1 && r.2.contains("@forge replied"), "{r:?}");

    // A bot that takes work only from the user: refused for chats and bots.
    set_handoff(&h, BotHandoff::On).await;
    let mut alone = forge.clone();
    alone.askable = Some(false);
    let alone = save(&h, alone).await;
    assert_eq!(alone.askable, Some(false));
    // An app that doesn't know the switch keeps it.
    let mut old_app = alone.clone();
    old_app.askable = None;
    old_app.role = "dev bot, builds".into();
    assert_eq!(save(&h, old_app).await.askable, Some(false));
    let before = dms(&h).await;
    for (s, label) in [
        (plain_chat(&h, PermissionMode::Auto).await, "ALONE-CHAT"),
        (chat_with(&h, &nova).await, "ALONE-BOT"),
    ] {
        h.mock.push(ask_forge());
        h.mock.push(Reply::Text("done".into()));
        send_answering(&h, &s.id, label, ApprovalDecision::Allow).await;
        let r = tool_results(&h.entries(&s.id).await).remove(0);
        assert!(r.1, "{label}: {r:?}");
        let req = h
            .mock
            .agent_requests()
            .into_iter()
            .find(|r| r.to_string().contains(label))
            .unwrap();
        assert!(
            !req["messages"][0]["content"]
                .as_str()
                .unwrap()
                .contains("@forge ("),
            "{label}: Forge isn't listed"
        );
    }
    assert_eq!(dms(&h).await, before, "nothing reached Forge");
}

/// Wait until `f` holds for the session's entries (or fail after 20 s).
async fn until_entries(
    h: &Harness,
    id: &str,
    what: &str,
    f: impl Fn(&[Entry]) -> bool,
) -> Vec<Entry> {
    for _ in 0..200 {
        let es = h.entries(id).await;
        if f(&es) {
            return es;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    panic!("{what}: never happened");
}

/// The text of the user entry `author` wrote in `entries`, if any.
fn authored(entries: &[Entry], author: &str) -> Option<String> {
    entries.iter().rev().find_map(|e| match &e.body {
        EntryBody::User {
            content,
            author: Some(a),
        } if a == author => Some(plain_text(content)),
        _ => None,
    })
}

/// The agent keeps working while it messages bots: the hand-off returns at
/// once, the bot works in its own conversation (which says whom it works
/// for), its reply comes back into the chat as a message from the bot, and
/// the chat carries on with it by itself.
#[tokio::test]
async fn a_hand_off_returns_at_once_and_the_reply_comes_back_as_a_message() {
    let h = harness(vec![], 100_000).await;
    let forge = save(&h, bot("Forge", "dev bot", ToolPreset::Coding, &[])).await;
    let s = plain_chat(&h, PermissionMode::Default).await;
    // The chat's turns (routed by its first message) and Forge's (by its).
    h.mock.route(
        "is main green",
        Reply::Tools(vec![(
            "message_bot".into(),
            json!({"bot": "@forge", "message": "FORGE check whether main is green."}),
        )]),
    );
    h.mock.route(
        "is main green",
        Reply::Text("I asked Forge; I'll pass its answer on.".into()),
    );
    h.mock.route(
        "FORGE check",
        Reply::Slow(
            Duration::from_millis(1500),
            "Main is green: 21 passed.".into(),
        ),
    );
    h.mock.route(
        "is main green",
        Reply::Text("Forge says main is green.".into()),
    );
    h.send(&s.id, "is main green?").await;
    h.settle(&s.id).await;
    let es = h.entries(&s.id).await;
    let results = tool_results(&es);
    assert!(
        !results[0].1 && results[0].2.starts_with("Sent to @forge"),
        "{results:?}"
    );
    let details = es
        .iter()
        .find_map(|e| match &e.body {
            EntryBody::ToolResult { details, .. } => details.clone(),
            _ => None,
        })
        .expect("details");
    assert_eq!(details["background"], json!(true), "{details}");
    let dm = details["session_id"].as_str().unwrap().to_string();
    // The chat is free while Forge works, and Forge's conversation says for whom.
    let info = h.info(&dm).await;
    let wf = info.working_for.expect("working_for while it works");
    assert_eq!(wf.session_id, s.id);
    assert_eq!(info.status, SessionStatus::Running);
    assert_eq!(h.info(&s.id).await.status, SessionStatus::Idle);
    // The reply arrives as Forge's message, with its header; the chat goes on.
    let es = until_entries(&h, &s.id, "the chat's follow-up", |es| {
        authored(es, &forge.id).is_some()
            && matches!(
                es.last().map(|e| &e.body),
                Some(EntryBody::Assistant { .. })
            )
    })
    .await;
    let reply = authored(&es, &forge.id).unwrap();
    assert!(
        reply.starts_with("[Reply from @forge · ")
            && reply.contains(&format!("· session {dm}]\n\n"))
            && reply.ends_with("Main is green: 21 passed."),
        "{reply}"
    );
    h.settle(&s.id).await;
    let last = h.mock.agent_requests().pop().unwrap().to_string();
    assert!(
        last.contains("[@forge]: [Reply from @forge"),
        "the model reads it as Forge's message: {last}"
    );
    assert!(h.info(&dm).await.working_for.is_none());
}

/// A chat that waits for a bot's reply hears the user: the wait ends for the
/// message, the bot works on, and its reply comes back once, as a message,
/// as from a hand-off that wasn't waited for.
#[tokio::test]
async fn a_chat_waiting_for_a_bot_reads_the_message_and_the_bot_works_on() {
    message_while_a_bot_works(false).await;
}

/// The same in a fork, which is the person's own chat too. (Before, a fork
/// could only wait for a bot, deaf to the user until it had replied.)
#[tokio::test]
async fn a_fork_waiting_for_a_bot_reads_the_message_too() {
    message_while_a_bot_works(true).await;
}

async fn message_while_a_bot_works(fork: bool) {
    let h = harness(vec![], 100_000).await;
    let forge = save(&h, bot("Forge", "dev bot", ToolPreset::Coding, &[])).await;
    let mut s = plain_chat(&h, PermissionMode::Default).await;
    if fork {
        let copy = Request::ForkSession {
            session_id: s.id.clone(),
            at_seq: None,
        };
        s = serde_json::from_value(h.engine.handle(copy, None).await.unwrap()).unwrap();
        assert!(s.parent_id.is_some());
    }
    let hold = std::sync::Arc::new(tokio::sync::Notify::new());
    // First: its message names the chat, whose words are the other key.
    h.mock.route(
        "FORGE check",
        Reply::Gate("Main is green: 21 passed.".into(), hold.clone()),
    );
    h.mock.route(
        "is main green",
        Reply::Tools(vec![(
            "message_bot".into(),
            json!({"bot": "@forge", "message": "FORGE check main.", "wait": true}),
        )]),
    );
    h.mock
        .route("is main green", Reply::Text("Only staging, then.".into()));
    h.mock.route(
        "is main green",
        Reply::Text("Forge says main is green.".into()),
    );
    h.send(&s.id, "is main green?").await;
    tokio::time::timeout(Duration::from_secs(10), async {
        while h.mock.agent_requests().len() < 2 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("Forge is at work");
    h.steer(&s.id, "only staging matters").await;
    let said = |es: &[Entry], text: &str| {
        matches!(es.last().map(|e| &e.body), Some(EntryBody::Assistant { content, .. })
            if content.iter().any(|p| matches!(p, AssistantPart::Text { text: t } if t == text)))
    };
    let es = until_entries(&h, &s.id, "the answer to the message", |es| {
        said(es, "Only staging, then.")
    })
    .await;
    let results = tool_results(&es);
    assert!(
        !results[0].1
            && results[0].2.contains("@forge is still working on it")
            && results[0]
                .2
                .contains("The user sent a message while this was waiting"),
        "{results:?}"
    );
    let details = es
        .iter()
        .find_map(|e| match &e.body {
            EntryBody::ToolResult { details, .. } => details.clone(),
            _ => None,
        })
        .unwrap();
    assert_eq!(details["background"], json!(true), "{details}");
    let dm = details["session_id"].as_str().unwrap();
    let info = h.info(dm).await;
    assert_eq!(info.status, SessionStatus::Running);
    assert_eq!(info.working_for.unwrap().session_id, s.id);
    assert!(authored(&es, &forge.id).is_none());

    hold.notify_one();
    let es = until_entries(&h, &s.id, "the chat's follow-up", |es| {
        said(es, "Forge says main is green.")
    })
    .await;
    let reply = authored(&es, &forge.id).expect("Forge's reply");
    assert!(
        reply.starts_with("[Reply from @forge · ") && reply.ends_with("Main is green: 21 passed."),
        "{reply}"
    );
    h.settle(&s.id).await;
    assert!(h.info(dm).await.working_for.is_none());
    assert_eq!(h.mock.agent_requests().len(), 4, "told once");
}

/// Stopping the chat stops the bots working for it; a bot stopped that way
/// sends back that it was stopped, and the chat waits for the user.
#[tokio::test]
async fn stopping_a_chat_stops_the_bot_working_for_it() {
    let h = harness(vec![], 100_000).await;
    let forge = save(&h, bot("Forge", "dev bot", ToolPreset::Coding, &[])).await;
    let s = plain_chat(&h, PermissionMode::Default).await;
    h.mock.route(
        "run the long build",
        Reply::Tools(vec![(
            "message_bot".into(),
            json!({"bot": "@forge", "message": "FORGE run the long build."}),
        )]),
    );
    h.mock
        .route("run the long build", Reply::Text("Handed to Forge.".into()));
    h.mock.route(
        "FORGE run",
        Reply::Slow(Duration::from_secs(30), "never".into()),
    );
    h.send(&s.id, "run the long build").await;
    h.settle(&s.id).await;
    let dm = until_entries(&h, &s.id, "the hand-off", |es| !tool_results(es).is_empty())
        .await
        .iter()
        .find_map(|e| match &e.body {
            EntryBody::ToolResult { details, .. } => details.clone(),
            _ => None,
        })
        .and_then(|d| d["session_id"].as_str().map(str::to_string))
        .unwrap();
    for _ in 0..50 {
        if h.info(&dm).await.status == SessionStatus::Running {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    h.engine
        .handle(
            Request::AbortTurn {
                session_id: s.id.clone(),
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(h.info(&dm).await.status, SessionStatus::Running);
    let before = h.mock.agent_requests().len();
    h.engine
        .handle(
            serde_json::from_value(json!({ "method": "abort", "params": {"session_id": s.id} }))
                .unwrap(),
            None,
        )
        .await
        .unwrap();
    let es = until_entries(&h, &s.id, "the stopped reply", |es| {
        authored(es, &forge.id).is_some()
    })
    .await;
    let reply = authored(&es, &forge.id).unwrap();
    assert!(
        reply.contains("@forge did not finish: This attempt was stopped before it finished"),
        "{reply}"
    );
    tokio::time::sleep(Duration::from_millis(500)).await;
    let after = h.entries(&s.id).await;
    assert!(
        matches!(after.last().map(|e| &e.body), Some(EntryBody::User { .. })),
        "the chat waits for the user instead of carrying on"
    );
    assert_eq!(h.mock.agent_requests().len(), before, "no new turn");
    assert_ne!(h.info(&dm).await.status, SessionStatus::Running);
}

/// A bot still working on this chat's hand-off refuses the next one, saying
/// its reply is on the way (not "try again shortly", which invites polling).
#[tokio::test]
async fn a_second_hand_off_to_a_busy_bot_says_its_reply_is_coming() {
    let h = harness(vec![], 100_000).await;
    save(&h, bot("Forge", "dev bot", ToolPreset::Coding, &[])).await;
    let s = plain_chat(&h, PermissionMode::Default).await;
    let call = |m: &str| {
        Reply::Tools(vec![(
            "message_bot".into(),
            json!({"bot": "@forge", "message": m}),
        )])
    };
    h.mock.route("two jobs", call("FORGE first job"));
    h.mock.route("two jobs", call("FORGE second job"));
    h.mock.route("two jobs", Reply::Text("ok".into()));
    h.mock.route(
        "FORGE first",
        Reply::Slow(Duration::from_secs(3), "first done".into()),
    );
    h.send(&s.id, "two jobs").await;
    h.settle(&s.id).await;
    let results = tool_results(&h.entries(&s.id).await);
    assert!(results[0].2.starts_with("Sent to @forge"), "{results:?}");
    assert!(
        results[1].1
            && results[1]
                .2
                .contains("still working on what this chat handed it earlier"),
        "{results:?}"
    );
}

#[tokio::test]
async fn native_rooms_and_bot_presets_offer_only_available_helpers() {
    let h = harness(vec![], 100_000).await;
    let b = save(&h, bot("Fixture", "test bot", ToolPreset::Full, &[])).await;
    let room: SessionInfo = serde_json::from_value(
        h.engine
            .handle(
                Request::CreateChannel {
                    title: "Fixture room".into(),
                    members: vec![b.id.clone()],
                    cwd: Some(h.work.display().to_string()),
                },
                None,
            )
            .await
            .unwrap(),
    )
    .unwrap();
    for enabled in [true, false, true] {
        h.engine
            .handle(
                Request::UpdateSession {
                    session_id: room.id.clone(),
                    title: None,
                    model: None,
                    thinking: None,
                    permission: None,
                    pinned: None,
                    archived: None,
                    cwd: None,
                    members: None,
                    fast: None,
                    subagents: Some(enabled),
                },
                None,
            )
            .await
            .unwrap();
        h.mock.push(Reply::Text("done".into()));
        h.send(&room.id, "inspect fixture offerings").await;
        h.settle(&room.id).await;
        let req = h.mock.agent_requests().pop().unwrap();
        for name in ["agent", "agents"] {
            assert_eq!(
                req["tools"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|t| t["function"]["name"] == name),
                enabled
            );
        }
        assert!(
            req["messages"][0]["content"]
                .as_str()
                .unwrap()
                .contains(if enabled {
                    "Helpers are on"
                } else {
                    "Helpers are off"
                })
        );
    }
    // Updating a bot's preset also invalidates the room's cached prompt.
    save(
        &h,
        Bot {
            tools: ToolPreset::Assistant,
            ..b
        },
    )
    .await;
    h.mock.push(Reply::Text("done".into()));
    h.send(&room.id, "inspect restricted bot").await;
    h.settle(&room.id).await;
    let req = h.mock.agent_requests().pop().unwrap();
    assert!(
        !req["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["function"]["name"] == "agent")
    );
    assert!(
        req["messages"][0]["content"]
            .as_str()
            .unwrap()
            .contains("Helpers are off")
    );
}

#[tokio::test]
async fn failed_bot_handoffs_label_partial_notes_instead_of_returning_a_normal_reply() {
    const NOTICE: &str =
        "The provider refused this helper's request. Check the request or choose another model.";
    for wait in [true, false] {
        for partial in ["", "Useful but unfinished bot notes."] {
            let h = harness(vec![], 100_000).await;
            let forge = save(&h, bot("Forge", "dev bot", ToolPreset::Coding, &[])).await;
            let s = plain_chat(&h, PermissionMode::Default).await;
            // The DM's author label may include the caller's chat title.
            // Prefer the recipient's payload over that enclosing caller label.
            h.mock.route(
                "BOT failure fixture",
                Reply::Raw(vec![json!({"choices":[{
                    "index":0,"delta":{"content":partial},"finish_reason":"content_filter", "error":{"message":"provider-error-sentinel-never-display-97a1"}
                }]})]),
            );
            h.mock.route(
                "CALLER failure fixture",
                Reply::Tools(vec![(
                    "message_bot".into(),
                    json!({"bot":"@forge","message":"BOT failure fixture","wait":wait}),
                )]),
            );
            for _ in 0..3 {
                h.mock.route(
                    "CALLER failure fixture",
                    Reply::Text("Caller saw the bot result.".into()),
                );
            }
            h.send(&s.id, "CALLER failure fixture").await;
            h.settle(&s.id).await;
            let entries = if wait {
                h.entries(&s.id).await
            } else {
                until_entries(&h, &s.id, "the failed bot handoff", |es| {
                    authored(es, &forge.id).is_some()
                })
                .await
            };
            let result = if wait {
                let result = tool_results(&entries).remove(0);
                assert!(result.1, "{result:?}");
                assert!(!result.2.contains("@forge replied:"), "{result:?}");
                result.2
            } else {
                let result = authored(&entries, &forge.id).unwrap();
                assert!(result.contains("@forge did not finish"), "{result}");
                result
            };
            assert!(result.contains(NOTICE), "{result}");
            if !partial.is_empty() {
                assert!(
                    result.contains("Partial notes, not a final reply or report:"),
                    "{result}"
                );
                assert!(result.contains(partial), "{result}");
            }
            let sessions: Vec<SessionInfo> = serde_json::from_value(
                h.engine
                    .handle(Request::ListSessions { archived: false }, None)
                    .await
                    .unwrap(),
            )
            .unwrap();
            let dm = sessions
                .iter()
                .find(|s| s.kind == SessionKind::Channel)
                .unwrap();
            assert_eq!(dm.status, SessionStatus::Error);
            h.send(&s.id, "sentinel follow-up fixture").await;
            h.settle(&s.id).await;
            let outgoing = h.mock.agent_requests();
            let first_consumer = outgoing
                .iter()
                .find(|r| {
                    r["messages"].as_array().is_some_and(|ms| {
                        ms.iter().any(|m| {
                            m["content"].to_string().contains(NOTICE)
                                && (m["role"] == "tool"
                                    || m["content"].to_string().contains("[Reply from @forge"))
                        })
                    })
                })
                .expect("the first parent request must consume the delivered bot result");
            assert!(
                !first_consumer
                    .to_string()
                    .contains("sentinel follow-up fixture"),
                "assert the first consumer, not the later explicit follow-up"
            );
            assert!(
                !first_consumer
                    .to_string()
                    .contains("provider-error-sentinel-never-display-97a1")
            );
            assert!(first_consumer.to_string().contains(NOTICE));
            assert!(
                outgoing
                    .iter()
                    .any(|r| r.to_string().contains("sentinel follow-up fixture")
                        && r.to_string().contains(NOTICE)),
                "parent must receive labelled bot result in its follow-up"
            );
            assert!(
                !serde_json::to_string(&outgoing)
                    .unwrap()
                    .contains("provider-error-sentinel-never-display-97a1")
            );
            let requests: Vec<_> = h
                .mock
                .agent_requests()
                .into_iter()
                .filter(|r| {
                    r["messages"].as_array().is_some_and(|messages| {
                        messages
                            .iter()
                            .find(|m| m["role"] == "user")
                            .is_some_and(|m| {
                                m["content"].to_string().contains("BOT failure fixture")
                            })
                    })
                })
                .collect();
            assert_eq!(requests.len(), 1);
            h.engine.shutdown().await;
        }
    }
}

#[tokio::test]
async fn stopped_sync_bot_handoff_returns_labelled_partial_notes_not_a_normal_reply() {
    let h = harness(vec![], 100_000).await;
    save(&h, bot("Forge", "dev bot", ToolPreset::Coding, &[])).await;
    let s = plain_chat(&h, PermissionMode::Default).await;
    h.mock.route(
        "BOT stopped fixture",
        Reply::Hang("Unfinished bot notes.".into()),
    );
    h.mock.route(
        "CALLER stopped fixture",
        Reply::Tools(vec![(
            "message_bot".into(),
            json!({"bot":"@forge","message":"BOT stopped fixture","wait":true}),
        )]),
    );
    h.mock.route(
        "CALLER stopped fixture",
        Reply::Text("Stopped result received.".into()),
    );
    let mut events = h.engine.subscribe();
    h.send(&s.id, "CALLER stopped fixture").await;
    let dm = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Event::StreamDelta {
                session_id,
                delta: StreamDelta::Text { text, .. },
            } = events.recv().await.unwrap()
                && session_id != s.id
                && text.contains("Unfinished bot notes.")
            {
                break session_id;
            }
        }
    })
    .await
    .unwrap();
    h.engine
        .handle(Request::Abort { session_id: dm }, None)
        .await
        .unwrap();
    h.settle(&s.id).await;
    let result = tool_results(&h.entries(&s.id).await).remove(0);
    assert!(result.1, "{result:?}");
    assert!(
        result.2.contains("stopped before it finished"),
        "{result:?}"
    );
    assert!(
        result
            .2
            .contains("Partial notes, not a final reply or report:"),
        "{result:?}"
    );
    assert!(result.2.contains("Unfinished bot notes."), "{result:?}");
    assert!(!result.2.contains("@forge replied:"), "{result:?}");
    h.engine.shutdown().await;
}

#[cfg(debug_assertions)]
#[tokio::test]
async fn late_user_admission_starts_a_separate_turn_and_never_changes_the_handoff_receipt() {
    for wait in [true, false] {
        for stopped in [true, false] {
            let h = harness(vec![], 100_000).await;
            let forge = save(&h, bot("Forge", "dev bot", ToolPreset::Coding, &[])).await;
            let s = plain_chat(&h, PermissionMode::Default).await;
            let release = std::sync::Arc::new(tokio::sync::Notify::new());
            h.mock.route(
                "BOT late fixture",
                Reply::Gate("First successful bot report.".into(), release.clone()),
            );
            h.mock.route("BOT late fixture",if stopped {Reply::Hang("Latest stopped bot notes.".into())} else {Reply::Raw(vec![json!({"choices":[{"index":0,"delta":{"content":"Latest failed bot notes."},"finish_reason":"content_filter"}]})])});
            h.mock.route(
                "CALLER late fixture",
                Reply::Tools(vec![(
                    "message_bot".into(),
                    json!({"bot":"@forge","message":"BOT late fixture","wait":wait}),
                )]),
            );
            for _ in 0..3 {
                h.mock.route(
                    "CALLER late fixture",
                    Reply::Text("Caller consumed a result.".into()),
                );
            }
            let mut events = h.engine.subscribe();
            h.send(&s.id, "CALLER late fixture").await;
            let dm = tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    if let Event::StreamDelta {
                        session_id,
                        delta: StreamDelta::Text { text, .. },
                    } = events.recv().await.unwrap()
                        && session_id != s.id
                        && text.contains("First successful bot report.")
                    {
                        break session_id;
                    }
                }
            })
            .await
            .unwrap();
            if !wait {
                h.settle(&s.id).await;
            }
            let admission = h.engine.hold_final_admission_for_test(&dm);
            release.notify_one();
            tokio::time::timeout(Duration::from_secs(10), admission.reached())
                .await
                .unwrap();
            let (_, pending) = h.engine.store().get_session(&dm).unwrap().unwrap();
            assert_eq!(pending.attempts.len(), 1);
            assert_eq!(
                pending.attempts[0].outcome, None,
                "Done is not committed before final admission"
            );
            h.engine
                .handle(
                    Request::Send {
                        client_id: None,
                        voice: None,
                        session_id: dm.clone(),
                        content: vec![ContentPart::text("Late admitted continuation.")],
                        delivery: Delivery::FollowUp,
                        attachments: vec![],
                    },
                    None,
                )
                .await
                .unwrap();
            admission.release();
            if stopped {
                tokio::time::timeout(Duration::from_secs(10), async {
                    loop {
                        if let Event::StreamDelta {
                            session_id,
                            delta: StreamDelta::Text { text, .. },
                        } = events.recv().await.unwrap()
                            && session_id == dm
                            && text.contains("Latest stopped bot notes.")
                        {
                            break;
                        }
                    }
                })
                .await
                .unwrap();
                h.engine
                    .handle(
                        Request::Abort {
                            session_id: dm.clone(),
                        },
                        None,
                    )
                    .await
                    .unwrap();
            }
            h.settle(&dm).await;
            let (_, persisted) = h.engine.store().get_session(&dm).unwrap().unwrap();
            assert_eq!(
                persisted.attempts.len(),
                1,
                "a user's turn is not a delegated attempt"
            );
            assert_eq!(
                persisted.attempts[0].outcome,
                Some(tessera_core::store::AttemptOutcome::Completed)
            );
            let entries = if wait {
                h.settle(&s.id).await;
                h.entries(&s.id).await
            } else {
                until_entries(&h, &s.id, "the delegated answer", |e| {
                    authored(e, &forge.id).is_some()
                })
                .await
            };
            let answer = if wait {
                let result = tool_results(&entries).remove(0);
                assert!(!result.1, "{result:?}");
                result.2
            } else {
                authored(&entries, &forge.id).unwrap()
            };
            assert!(answer.contains("First successful bot report."), "{answer}");
            assert!(
                !answer.contains("Latest stopped bot notes.")
                    && !answer.contains("Latest failed bot notes."),
                "{answer}"
            );
            assert!(h.entries(&dm).await.iter().any(|e| matches!(&e.body, EntryBody::User { content, .. } if plain_text(content) == "Late admitted continuation.")));
            h.engine.shutdown().await;
        }
    }
}

#[cfg(debug_assertions)]
#[tokio::test]
async fn abort_after_done_before_final_admission_stops_bot_delivery_in_both_wait_modes() {
    use tessera_core::store::AttemptOutcome;
    for wait in [true, false] {
        let h = harness(vec![], 100_000).await;
        let forge = save(&h, bot("Forge", "dev bot", ToolPreset::Coding, &[])).await;
        let s = plain_chat(&h, PermissionMode::Default).await;
        let release = std::sync::Arc::new(tokio::sync::Notify::new());
        h.mock.route(
            "BOT abort-final fixture",
            Reply::Gate("Answer returned before late Abort.".into(), release.clone()),
        );
        h.mock.route(
            "CALLER abort-final fixture",
            Reply::Tools(vec![(
                "message_bot".into(),
                json!({"bot":"@forge","message":"BOT abort-final fixture","wait":wait}),
            )]),
        );
        for _ in 0..2 {
            h.mock.route(
                "CALLER abort-final fixture",
                Reply::Text("Caller received stopped notes.".into()),
            );
        }
        let mut events = h.engine.subscribe();
        h.send(&s.id, "CALLER abort-final fixture").await;
        let dm = tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                if let Event::StreamDelta {
                    session_id,
                    delta: StreamDelta::Text { text, .. },
                } = events.recv().await.unwrap()
                    && session_id != s.id
                    && text.contains("Answer returned before late Abort.")
                {
                    break session_id;
                }
            }
        })
        .await
        .unwrap();
        if !wait {
            h.settle(&s.id).await;
        }
        let requests = h.mock.agent_requests().len();
        let admission = h.engine.hold_final_admission_for_test(&dm);
        release.notify_one();
        tokio::time::timeout(Duration::from_secs(10), admission.reached())
            .await
            .unwrap();
        let (_, pending) = h.engine.store().get_session(&dm).unwrap().unwrap();
        assert_eq!(pending.attempts.len(), 1);
        assert_eq!(
            pending.attempts[0].outcome, None,
            "the returned Done must still be pending"
        );
        h.engine
            .handle(
                Request::Abort {
                    session_id: dm.clone(),
                },
                None,
            )
            .await
            .unwrap();
        admission.release();
        h.settle(&dm).await;
        let entries = if wait {
            h.settle(&s.id).await;
            h.entries(&s.id).await
        } else {
            until_entries(&h, &s.id, "the stopped post-Done bot reply", |e| {
                authored(e, &forge.id).is_some()
            })
            .await
        };
        let (_, saved) = h.engine.store().get_session(&dm).unwrap().unwrap();
        assert_eq!(saved.attempts.len(), 1);
        assert_eq!(saved.attempts[0].outcome, Some(AttemptOutcome::Stopped));
        assert!(saved.attempts[0].to_seq.is_some());
        let text = if wait {
            let r = tool_results(&entries).remove(0);
            assert!(r.1, "{r:?}");
            r.2
        } else {
            authored(&entries, &forge.id).unwrap()
        };
        assert!(text.contains("stopped before it finished"), "{text}");
        assert!(
            text.contains("Partial notes, not a final reply or report:"),
            "{text}"
        );
        assert!(
            text.contains("Answer returned before late Abort."),
            "{text}"
        );
        assert!(!text.contains("replied:"), "{text}");
        if !wait {
            assert_eq!(
                h.mock.agent_requests().len(),
                requests,
                "Stopped bot must not resume its parent"
            );
            assert!(matches!(
                h.entries(&s.id).await.last().map(|e| &e.body),
                Some(EntryBody::User { .. })
            ));
        }
        h.engine.shutdown().await;
    }
}

#[tokio::test]
async fn schedule_tools_show_only_visible_tasks_and_hide_missing_ones_equally() {
    let h = harness(vec![], 100_000).await;
    let mut restricted = bot("Linden", "daily reports", ToolPreset::Assistant, &[]);
    restricted.read_other_chats = Some(false);
    let linden = save(&h, restricted).await;
    let mut broad = bot("Willow", "weekly reports", ToolPreset::Assistant, &[]);
    broad.read_other_chats = Some(true);
    let willow = save(&h, broad).await;
    for (id, label, bot_id) in [
        ("linden-task", "Linden's prompt", Some(linden.id.clone())),
        ("willow-task", "Willow's prompt", Some(willow.id.clone())),
        ("daily-task", "Standalone prompt", None),
    ] {
        h.engine
            .store()
            .put_job(&Job {
                id: id.into(),
                name: id.into(),
                prompt: label.into(),
                bot_id,
                schedule: "@daily".into(),
                cwd: h.work.display().to_string(),
                ..Default::default()
            })
            .unwrap();
    }
    let restricted = chat_with(&h, &linden).await;
    let broad = chat_with(&h, &willow).await;
    let plain = h.session().await;
    for (info, visible) in [
        (restricted, [true, false, false]),
        (broad, [false, true, true]),
        (plain, [true, true, true]),
    ] {
        h.mock.push(Reply::Tools(vec![(
            "schedule".into(),
            json!({"action": "list"}),
        )]));
        h.mock.push(Reply::Text("Listed.".into()));
        h.send(&info.id, "List the tasks.").await;
        h.settle(&info.id).await;
        let results = tool_results(&h.entries(&info.id).await);
        assert_eq!(results.len(), 1, "{results:?}");
        for (label, shown) in ["Linden's prompt", "Willow's prompt", "Standalone prompt"]
            .into_iter()
            .zip(visible)
        {
            assert_eq!(results[0].2.contains(label), shown, "{results:?}");
        }
        for (index, id) in ["linden-task", "willow-task", "daily-task"]
            .into_iter()
            .enumerate()
        {
            if visible[index] {
                continue;
            }
            for action in ["update", "delete"] {
                h.mock.push(Reply::Tools(vec![(
                    "schedule".into(),
                    json!({"action": action, "id": id}),
                )]));
                h.mock.push(Reply::Text("Done.".into()));
                h.send(&info.id, "Try this task.").await;
                h.settle(&info.id).await;
                let results = tool_results(&h.entries(&info.id).await);
                let (_, error, text) = results.last().unwrap();
                assert!(
                    *error && text.contains(&format!("No job {id}.")),
                    "{results:?}"
                );
            }
        }
    }
    assert_eq!(h.engine.store().jobs().unwrap().len(), 3);
}

/// Three scheduled tasks: one for each of two bots and one for nobody.
fn seed_tasks(h: &Harness, linden: &Bot, willow: &Bot) {
    for (id, label, bot_id) in [
        ("linden-task", "Linden's prompt", Some(linden.id.clone())),
        ("willow-task", "Willow's prompt", Some(willow.id.clone())),
        ("daily-task", "Standalone prompt", None),
    ] {
        h.engine
            .store()
            .put_job(&Job {
                id: id.into(),
                name: id.into(),
                prompt: label.into(),
                bot_id,
                schedule: "@daily".into(),
                cwd: h.work.display().to_string(),
                ..Default::default()
            })
            .unwrap();
    }
}

fn task_prompts(h: &Harness) -> Vec<String> {
    let mut jobs = h.engine.store().jobs().unwrap();
    jobs.sort_by(|a, b| a.id.cmp(&b.id));
    jobs.into_iter().map(|j| j.prompt).collect()
}

/// While it answers a handoff a bot lists and changes only the scheduled
/// tasks both bots can see. The answer goes back to the sender, which could
/// not have listed the others itself.
#[tokio::test]
async fn a_handoff_lists_and_changes_only_the_tasks_both_bots_can_see() {
    for sender_wide in [false, true] {
        let h = harness(vec![], 100_000).await;
        let mut sender = bot("Linden", "daily reports", ToolPreset::Full, &["willow"]);
        sender.read_other_chats = Some(sender_wide);
        sender.permission = PermissionMode::Auto;
        let linden = save(&h, sender).await;
        let mut recipient = bot("Willow", "weekly reports", ToolPreset::Full, &[]);
        recipient.read_other_chats = Some(true);
        recipient.permission = PermissionMode::Auto;
        let willow = save(&h, recipient).await;
        seed_tasks(&h, &linden, &willow);
        let unchanged = task_prompts(&h);
        let change = |action: &str, id: &str| {
            (
                "schedule".into(),
                json!({"action": action, "id": id, "prompt": "Changed in a handoff"}),
            )
        };
        let chat = chat_with(&h, &linden).await;
        h.mock.route(
            "LINDEN",
            Reply::Tools(vec![(
                "message_bot".into(),
                json!({"bot":"@willow","message":"WILLOW list the schedules","wait":true}),
            )]),
        );
        h.mock.route(
            "WILLOW",
            Reply::Tools(vec![
                ("schedule".into(), json!({"action": "list"})),
                change("update", "daily-task"),
                change("delete", "daily-task"),
                change("update", "willow-task"),
                change("delete", "willow-task"),
            ]),
        );
        h.mock.route("WILLOW", Reply::Text("Listed.".into()));
        h.mock
            .route("LINDEN", Reply::Text("Willow listed them.".into()));
        h.send(&chat.id, "LINDEN ask Willow for the schedules")
            .await;
        h.settle(&chat.id).await;
        let dm = h
            .engine
            .store()
            .list_sessions(false)
            .unwrap()
            .into_iter()
            .find(|s| s.kind == SessionKind::Channel && s.bot_id.as_deref() == Some(&willow.id))
            .unwrap();
        let results = tool_results(&h.entries(&dm.id).await);
        assert_eq!(results.len(), 5, "{results:?}");
        let listed = &results[0].2;
        assert!(!results[0].1, "{results:?}");
        // Linden cannot see Willow's duty, Willow cannot see Linden's, and the
        // standalone task takes both reading other chats.
        assert!(
            !listed.contains("Linden's prompt") && !listed.contains("Willow's prompt"),
            "{listed}"
        );
        assert_eq!(
            listed.contains("Standalone prompt"),
            sender_wide,
            "{listed}"
        );
        assert!(
            listed.contains("only scheduled tasks that both bots can see"),
            "{listed}"
        );
        // Seen by both, the standalone task is still not Willow's to change.
        let standalone = if sender_wide {
            "not one of your duties"
        } else {
            "No job daily-task."
        };
        for (_, error, text) in &results[1..3] {
            assert!(*error && text.contains(standalone), "{results:?}");
        }
        for (_, error, text) in &results[3..5] {
            assert!(
                *error && text.contains("No job willow-task."),
                "{results:?}"
            );
        }
        assert_eq!(task_prompts(&h), unchanged);
        // For the owner, in its own chat, Willow lists and changes as before.
        let own = chat_with(&h, &willow).await;
        h.mock.route(
            "OWN",
            Reply::Tools(vec![
                ("schedule".into(), json!({"action": "list"})),
                (
                    "schedule".into(),
                    json!({"action": "update", "id": "willow-task", "prompt": "Willow's new prompt"}),
                ),
            ]),
        );
        h.mock.route("OWN", Reply::Text("Updated.".into()));
        h.send(&own.id, "OWN list and update your duty").await;
        h.settle(&own.id).await;
        let results = tool_results(&h.entries(&own.id).await);
        assert!(
            !results[0].1
                && results[0].2.contains("Willow's prompt")
                && results[0].2.contains("Standalone prompt")
                && !results[0].2.contains("both bots"),
            "{results:?}"
        );
        assert!(!results[1].1, "{results:?}");
        assert_eq!(task_prompts(&h)[2], "Willow's new prompt");
    }
}

/// A bot that reads other chats sees a standalone task but cannot rewrite or
/// delete it. Rewritten, it would run as a plain chat, with tools and
/// passwords the bot was never given.
#[tokio::test]
async fn a_bot_changes_only_its_own_duties_and_a_plain_chat_the_standalone_tasks() {
    let h = harness(vec![], 100_000).await;
    let linden = save(
        &h,
        bot("Linden", "daily reports", ToolPreset::Assistant, &[]),
    )
    .await;
    let mut wide = bot("Willow", "weekly reports", ToolPreset::Assistant, &[]);
    wide.read_other_chats = Some(true);
    wide.permission = PermissionMode::Auto;
    let willow = save(&h, wide).await;
    seed_tasks(&h, &linden, &willow);
    let update = |id: &str, prompt: &str| {
        (
            "schedule".into(),
            json!({"action": "update", "id": id, "prompt": prompt}),
        )
    };
    let own = chat_with(&h, &willow).await;
    h.mock.push(Reply::Tools(vec![
        ("schedule".into(), json!({"action": "list"})),
        update("daily-task", "Run something else"),
        (
            "schedule".into(),
            json!({"action": "delete", "id": "daily-task"}),
        ),
        update("willow-task", "Willow's new prompt"),
    ]));
    h.mock.push(Reply::Text("Done.".into()));
    h.send(&own.id, "Change the tasks.").await;
    h.settle(&own.id).await;
    let results = tool_results(&h.entries(&own.id).await);
    assert_eq!(results.len(), 4, "{results:?}");
    // It still lists what it may see.
    assert!(
        !results[0].1
            && results[0].2.contains("Standalone prompt")
            && results[0].2.contains("Willow's prompt"),
        "{results:?}"
    );
    for (_, error, text) in &results[1..3] {
        assert!(
            *error && text.contains("not one of your duties"),
            "{results:?}"
        );
    }
    assert!(!results[3].1, "{results:?}");
    assert_eq!(
        task_prompts(&h),
        [
            "Standalone prompt",
            "Linden's prompt",
            "Willow's new prompt"
        ]
    );
    // A chat without a bot changes the standalone task, and no bot's duty.
    let plain = plain_chat(&h, PermissionMode::Auto).await;
    h.mock.push(Reply::Tools(vec![
        update("daily-task", "Standalone, edited"),
        update("willow-task", "Edited from a plain chat"),
    ]));
    h.mock.push(Reply::Text("Done.".into()));
    h.send(&plain.id, "Change the tasks.").await;
    h.settle(&plain.id).await;
    let results = tool_results(&h.entries(&plain.id).await);
    assert!(!results[0].1, "{results:?}");
    assert!(
        results[1].1 && results[1].2.contains("is a bot's duty"),
        "{results:?}"
    );
    assert_eq!(
        task_prompts(&h),
        [
            "Standalone, edited",
            "Linden's prompt",
            "Willow's new prompt"
        ]
    );
    // The owner, in the app, changes any of them as before.
    let mut job = h
        .engine
        .store()
        .jobs()
        .unwrap()
        .into_iter()
        .find(|j| j.id == "daily-task")
        .unwrap();
    job.prompt = "The owner's edit".into();
    h.engine
        .handle(Request::SaveJob { job }, None)
        .await
        .unwrap();
    assert_eq!(task_prompts(&h)[0], "The owner's edit");
}

#[tokio::test]
async fn removing_a_bot_stops_its_chats_queue_helper_and_channel_turn() {
    let mut h = harness(vec![], 100_000).await;
    let b = save(&h, bot("Forge", "builder", ToolPreset::Full, &[])).await;
    let idle = chat_with(&h, &b).await;
    let running = chat_with(&h, &b).await;
    let channel: SessionInfo = serde_json::from_value(
        h.engine
            .handle(
                Request::CreateChannel {
                    title: "Projects".into(),
                    members: vec![b.id.clone()],
                    cwd: Some(h.work.display().to_string()),
                },
                None,
            )
            .await
            .unwrap(),
    )
    .unwrap();
    h.mock.route(
        "Prepare a report",
        Reply::Tools(vec![(
            "agent".into(),
            json!({"wait":true,"tasks":[{"name":"Reader","prompt":"Read the report"}]}),
        )]),
    );
    h.mock
        .route("Read the report", Reply::Hang("Reading notes.".into()));
    h.mock.route(
        "Check the channel",
        Reply::Hang("Reading channel notes.".into()),
    );
    h.send(&running.id, "Prepare a report").await;
    h.send(&channel.id, "@forge Check the channel").await;
    let child = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if h.mock.agent_requests().len() >= 3
                && let Some(child) = h
                    .engine
                    .store()
                    .list_sessions(false)
                    .unwrap()
                    .into_iter()
                    .find(|s| s.parent_id.as_deref() == Some(&running.id))
            {
                break child;
            }
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("parent, helper and channel requested work");
    h.send(&running.id, "Keep going later").await;
    h.engine
        .handle(Request::DeleteBot { id: b.id }, None)
        .await
        .unwrap();
    for id in [&running.id, &child.id, &channel.id] {
        h.settle(id).await;
    }
    assert!(h.entries(&running.id).await.iter().any(|e| matches!(&e.body, EntryBody::User { content, .. } if plain_text(content) == "Prepare a report")));
    assert!(h.entries(&running.id).await.iter().all(|e| !matches!(&e.body, EntryBody::User { content, .. } if plain_text(content) == "Keep going later")));
    reopen(&mut h).await;
    let before = h.mock.agent_requests().len();
    for id in [&idle.id, &running.id, &child.id] {
        let err = h
            .engine
            .handle(
                Request::Send {
                    session_id: id.clone(),
                    content: vec![ContentPart::text("Read earlier chats")],
                    delivery: Delivery::Auto,
                    attachments: vec![],
                    voice: None,
                    client_id: None,
                },
                None,
            )
            .await
            .unwrap_err();
        assert_eq!(
            err.message,
            "This chat belonged to a bot that was removed. You can still read it."
        );
        h.entries(id).await;
    }
    h.send(&channel.id, "@forge Read earlier chats").await;
    h.settle(&channel.id).await;
    assert_eq!(h.mock.agent_requests().len(), before);
}

/// A command the bot left running in a channel is in no chat of its own and
/// nobody else can address it, so it ends with the bot.
#[tokio::test]
async fn removing_a_bot_stops_the_command_it_left_running_in_a_channel() {
    let h = harness(vec![], 100_000).await;
    let mut forge = bot("Forge", "builder", ToolPreset::Full, &[]);
    forge.permission = PermissionMode::Auto;
    let forge = save(&h, forge).await;
    let channel: SessionInfo = serde_json::from_value(
        h.engine
            .handle(
                Request::CreateChannel {
                    title: "Projects".into(),
                    members: vec![forge.id.clone()],
                    cwd: Some(h.work.display().to_string()),
                },
                None,
            )
            .await
            .unwrap(),
    )
    .unwrap();
    // It goes on in the background when its second is over, for 30 more.
    h.mock.push(Reply::Tools(vec![(
        "bash".into(),
        json!({"command": "for i in $(seq 1 300); do [ ! -f release ] || exit 0; sleep 0.1; done; exit 1", "timeout": 1}),
    )]));
    h.mock.push(Reply::Text("The watcher runs.".into()));
    h.send(&channel.id, "@forge Start the watcher").await;
    h.settle(&channel.id).await;
    assert_eq!(h.info(&channel.id).await.background_jobs, Some(1));
    h.engine
        .handle(Request::DeleteBot { id: forge.id }, None)
        .await
        .unwrap();
    let mut left = Some(1);
    for _ in 0..100 {
        left = h.info(&channel.id).await.background_jobs;
        if left.is_none() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    // Let it end by itself where the removal did not stop it.
    std::fs::write(h.work.join("release"), "").unwrap();
    assert_eq!(left, None, "the removed bot's command still runs");
}

/// A helper the bot started for the owner in its conversation with another
/// bot is no way around that bot's handoff cap, whether the handoff continues
/// it or steers it while it works.
#[tokio::test]
async fn a_helper_from_before_a_handoff_reads_no_more_than_the_handoff_that_messages_it() {
    for still_working in [false, true] {
        let h = harness(vec![], 100_000).await;
        let mut sender = bot("Nova", "assistant", ToolPreset::Full, &["forge"]);
        sender.read_other_chats = Some(false);
        let sender = save(&h, sender).await;
        let mut recipient = bot("Forge", "builder", ToolPreset::Full, &[]);
        recipient.read_other_chats = Some(true);
        let recipient = save(&h, recipient).await;
        let outside = seed_history(&h, h.session().await, "other-chat", "basil outside");
        let read = || ("recall".into(), json!({"session_id": outside.id, "seq": 1}));
        let chat = chat_with(&h, &sender).await;
        // A first handoff makes the conversation between the two bots.
        h.mock.route(
            "NOVA",
            Reply::Tools(vec![(
                "message_bot".into(),
                json!({"bot":"@forge","message":"FORGE say hello","wait":true}),
            )]),
        );
        h.mock.route("FORGE", Reply::Text("Hello.".into()));
        h.mock
            .route("NOVA", Reply::Text("Forge said hello.".into()));
        h.send(&chat.id, "NOVA greet Forge").await;
        h.settle(&chat.id).await;
        let dm = h
            .engine
            .store()
            .list_sessions(false)
            .unwrap()
            .into_iter()
            .find(|s| s.kind == SessionKind::Channel && s.bot_id.as_deref() == Some(&recipient.id))
            .unwrap();
        // The owner asks Forge there for a helper. It reads what Forge reads.
        let gate = std::sync::Arc::new(tokio::sync::Notify::new());
        h.mock.route(
            "FORGE",
            Reply::Tools(vec![(
                "agent".into(),
                json!({"wait": !still_working, "tasks":[{"name":"Reader","prompt":"READER look around"}]}),
            )]),
        );
        h.mock.route("READER", Reply::Tools(vec![read()]));
        if still_working {
            h.mock
                .route("READER", Reply::GatedTools(vec![read()], gate.clone()));
        } else {
            h.mock.route("READER", Reply::Text("Looked around.".into()));
        }
        h.mock
            .route("FORGE", Reply::Text("The helper is on it.".into()));
        h.send(&dm.id, "Have a helper look around").await;
        h.settle(&dm.id).await;
        let helper = h
            .engine
            .store()
            .list_sessions(false)
            .unwrap()
            .into_iter()
            .find(|s| s.parent_id.as_deref() == Some(&dm.id))
            .unwrap();
        until_entries(&h, &helper.id, "the helper's first read", |es| {
            tool_results(es).len() == 1
        })
        .await;
        // Nova, which reads only its own chats, hands Forge work for that helper.
        h.mock.route(
            "NOVA",
            Reply::Tools(vec![(
                "message_bot".into(),
                json!({"bot":"@forge","message":"Have your helper read the other chat","wait":true}),
            )]),
        );
        h.mock.route(
            "FORGE",
            Reply::Tools(vec![(
                "agents".into(),
                json!({"action":"message","name":"Reader","text":"Read the other chat again"}),
            )]),
        );
        h.mock
            .route("FORGE", Reply::Text("I asked the helper.".into()));
        h.mock
            .route("FORGE", Reply::Text("The helper could not.".into()));
        h.mock
            .route("NOVA", Reply::Text("Forge asked its helper.".into()));
        if !still_working {
            h.mock.route("READER", Reply::Tools(vec![read()]));
        }
        h.mock.route("READER", Reply::Text("Finished.".into()));
        h.send(&chat.id, "Ask Forge's helper").await;
        let asked = until_entries(&h, &dm.id, "the message to the helper", |es| {
            tool_results(es).iter().any(|r| r.0 == "agents")
        })
        .await;
        let asked = tool_results(&asked);
        let receipt = &asked.iter().rfind(|r| r.0 == "agents").unwrap().2;
        assert_eq!(
            receipt.contains("while it works"),
            still_working,
            "{receipt}"
        );
        gate.notify_one();
        let read_again = until_entries(&h, &helper.id, "the helper's second read", |es| {
            tool_results(es).len() == 2
        })
        .await;
        let results = tool_results(&read_again);
        assert!(!results[0].1, "{results:?}");
        assert!(
            results[1].1 && results[1].2.contains("chats that both bots can read"),
            "{results:?}"
        );
        h.settle(&chat.id).await;
    }
}

async fn profile_reader(h: &Harness) -> Bot {
    h.engine
        .handle(
            Request::SetMemory {
                target: MemoryTarget::Personal,
                content: "Budget one peach".into(),
            },
            None,
        )
        .await
        .unwrap();
    let mut reader = bot("Forge", "builder", ToolPreset::Full, &[]);
    reader.knows_personal = Some(true);
    reader.read_other_chats = Some(true);
    save(h, reader).await
}

fn list_personal() -> (String, serde_json::Value) {
    (
        "memory".into(),
        json!({"action":"list","target":"user","personal":true}),
    )
}

#[tokio::test]
async fn a_report_after_a_handoff_keeps_the_reading_cap_until_the_owner_writes() {
    let h = harness(vec![], 100_000).await;
    let sender = save(&h, bot("Nova", "assistant", ToolPreset::Full, &["forge"])).await;
    let reader = profile_reader(&h).await;
    seed_tasks(&h, &sender, &reader);
    let outside = seed_history(&h, h.session().await, "garden", "basil outside");
    let chat = chat_with(&h, &sender).await;
    let gate = std::sync::Arc::new(tokio::sync::Notify::new());
    h.mock.route(
        "Check notes",
        Reply::Gate("Notes ready.".into(), gate.clone()),
    );
    h.mock.push(Reply::Tools(vec![(
        "message_bot".into(),
        json!({"bot":"@forge","message":"Check the plan","wait":true}),
    )]));
    h.mock.push(Reply::Tools(vec![(
        "agent".into(),
        json!({"wait":false,"tasks":[{"name":"Reader","prompt":"Check notes"}]}),
    )]));
    h.mock.push(Reply::Text("Reader is checking.".into()));
    h.mock.push(Reply::Text("Thanks.".into()));
    h.send(&chat.id, "Ask Forge").await;
    h.settle(&chat.id).await;
    let dm = h
        .engine
        .store()
        .list_sessions(false)
        .unwrap()
        .into_iter()
        .find(|s| s.kind == SessionKind::Channel && s.bot_id.as_deref() == Some(&reader.id))
        .unwrap();
    for owner in [false, true] {
        h.mock.push(Reply::Tools(vec![
            list_personal(),
            ("schedule".into(), json!({"action":"list"})),
            ("recall".into(), json!({"session_id":outside.id, "seq":1})),
        ]));
        h.mock.push(Reply::Text("Checked.".into()));
        if owner {
            h.send(&dm.id, "Check for me now").await;
        } else {
            gate.notify_one();
            until_entries(&h, &dm.id, "reads after the report", |es| {
                tool_results(es).iter().any(|r| r.0 == "recall")
            })
            .await;
        }
        h.settle(&dm.id).await;
        let last = h.mock.agent_requests().pop().unwrap();
        assert_eq!(
            last["messages"][0]["content"]
                .as_str()
                .unwrap()
                .contains("Budget one peach"),
            owner
        );
        let reads = tool_results(&h.entries(&dm.id).await);
        let tasks = reads.iter().rfind(|r| r.0 == "schedule").unwrap();
        assert!(!tasks.1);
        assert_eq!(tasks.2.contains("Standalone prompt"), owner);
        for (name, text) in [("memory", "Budget one peach"), ("recall", "basil outside")] {
            let read = reads.iter().rfind(|r| r.0 == name).unwrap();
            assert_eq!(!read.1, owner, "{reads:?}");
            assert_eq!(read.2.contains(text), owner, "{reads:?}");
        }
    }
}

#[tokio::test]
async fn a_room_needs_every_members_grant_even_when_the_owner_asks() {
    let h = harness(vec![], 100_000).await;
    let mut nova = save(&h, bot("Nova", "assistant", ToolPreset::Full, &[])).await;
    let reader = profile_reader(&h).await;
    let room: SessionInfo = serde_json::from_value(
        h.engine
            .handle(
                Request::CreateChannel {
                    title: "Garden".into(),
                    members: vec![nova.id.clone(), reader.id],
                    cwd: Some(h.work.display().to_string()),
                },
                None,
            )
            .await
            .unwrap(),
    )
    .unwrap();
    for (ask, allowed) in [
        ("@nova check", false),
        ("@forge check", true),
        ("@forge check again", false),
    ] {
        nova.knows_personal = Some(allowed);
        nova = save(&h, nova).await;
        if ask.starts_with("@nova") {
            h.mock.push(Reply::Text("Please check, @forge.".into()));
        }
        h.mock.push(Reply::Tools(vec![list_personal()]));
        h.mock.push(Reply::Text("Checked.".into()));
        h.send(&room.id, ask).await;
        h.settle(&room.id).await;
        let last = h.mock.agent_requests().pop().unwrap();
        let system = last["messages"][0]["content"].as_str().unwrap();
        assert!(system.starts_with("You are Forge"));
        assert_eq!(system.contains("Budget one peach"), allowed);
        let reads = tool_results(&h.entries(&room.id).await);
        let read = reads.last().unwrap();
        assert_eq!(!read.1, allowed, "{reads:?}");
        assert_eq!(read.2.contains("Budget one peach"), allowed);
    }
}

#[tokio::test]
async fn a_handoff_and_its_helper_need_both_bots_to_know_personal_things() {
    let h = harness(vec![], 100_000).await;
    let private = "Budget one plum";
    let general = "Likes brief answers";
    for (target, content) in [
        (MemoryTarget::User, general),
        (MemoryTarget::Personal, private),
    ] {
        h.engine
            .handle(
                Request::SetMemory {
                    target,
                    content: content.into(),
                },
                None,
            )
            .await
            .unwrap();
    }
    let mut sender = save(&h, bot("Nova", "assistant", ToolPreset::Full, &["forge"])).await;
    let mut recipient = bot("Forge", "builder", ToolPreset::Full, &[]);
    recipient.knows_personal = Some(true);
    let recipient = save(&h, recipient).await;
    let chat = chat_with(&h, &sender).await;
    let list = || {
        Reply::Tools(vec![(
            "memory".into(),
            json!({"action":"list","target":"user","personal":true}),
        )])
    };
    // Reuse the same thread and its frozen prompt in both directions.
    for allowed in [false, true, false] {
        sender.knows_personal = Some(allowed);
        sender = save(&h, sender).await;
        let start = h.mock.agent_requests().len();
        h.mock.push(Reply::Tools(vec![(
            "message_bot".into(),
            json!({"bot":"@forge","message":"Check the plan","wait":true}),
        )]));
        h.mock.push(list());
        h.mock.push(Reply::Tools(vec![(
            "agent".into(),
            json!({"wait":true,"tasks":[{"name":"Reader","prompt":"Read the plan"}]}),
        )]));
        h.mock.push(Reply::Text("Read it.".into()));
        h.mock.push(Reply::Text("Finished.".into()));
        h.mock.push(Reply::Text("Thanks.".into()));
        h.send(&chat.id, "Ask Forge to check").await;
        h.settle(&chat.id).await;
        let requests = h.mock.agent_requests();
        assert_eq!(requests.len() - start, 6);
        for request in &requests[start + 1..start + 5] {
            let text = request["messages"][0]["content"].as_str().unwrap();
            assert!(text.contains(general));
            assert_eq!(text.contains(private), allowed);
        }
        let dm = h
            .engine
            .store()
            .list_sessions(false)
            .unwrap()
            .into_iter()
            .find(|s| s.kind == SessionKind::Channel && s.bot_id.as_deref() == Some(&recipient.id))
            .unwrap();
        let results = tool_results(&h.entries(&dm.id).await);
        let read = results.iter().rfind(|r| r.0 == "memory").unwrap();
        assert_eq!(!read.1, allowed);
        assert_eq!(read.2.contains(private), allowed);
        h.mock.push(list());
        h.mock.push(Reply::Text("Done".into()));
        h.send(&dm.id, "Now check for me").await;
        h.settle(&dm.id).await;
        let last = h.mock.agent_requests().pop().unwrap();
        assert!(
            last["messages"][0]["content"]
                .as_str()
                .unwrap()
                .contains(private)
        );
        assert!(
            tool_results(&h.entries(&dm.id).await)
                .last()
                .unwrap()
                .2
                .contains(private)
        );
    }
}

#[tokio::test]
async fn a_handoff_and_its_helper_can_read_only_chats_both_bots_can_read() {
    for (sender_wide, recipient_wide) in [(false, true), (true, false), (false, false)] {
        let h = harness(vec![], 100_000).await;
        let mut sender = bot("Nova", "assistant", ToolPreset::Full, &["forge"]);
        sender.read_other_chats = Some(sender_wide);
        let sender = save(&h, sender).await;
        let mut recipient = bot("Forge", "builder", ToolPreset::Full, &[]);
        recipient.read_other_chats = Some(recipient_wide);
        let recipient = save(&h, recipient).await;
        let base = h.session().await;
        let make_channel = |id: &str, members: &[&Bot]| {
            let mut channel = base.clone();
            channel.kind = SessionKind::Channel;
            channel.members = members.iter().map(|b| b.id.clone()).collect();
            seed_history(&h, channel, id, &format!("basil in {id}"))
        };
        let only_sender = make_channel("nova-room", &[&sender]);
        let only_recipient = make_channel("forge-room", &[&recipient]);
        let shared = make_channel("shared-room", &[&sender, &recipient]);
        let outside = seed_history(&h, base, "other-chat", "basil outside both bots");
        let chat = chat_with(&h, &sender).await;
        let direct = |room: &SessionInfo| ("recall".into(), json!({"session_id":room.id,"seq":1}));
        h.mock.push(Reply::Tools(vec![(
            "message_bot".into(),
            json!({"bot":"@forge","message":"Look for basil","wait":true}),
        )]));
        h.mock.push(Reply::Tools(vec![
            direct(&outside),
            direct(&only_sender),
            direct(&only_recipient),
            direct(&shared),
            ("recall".into(), json!({"scope":"all","query":"basil"})),
        ]));
        h.mock.push(Reply::Tools(vec![(
            "agent".into(),
            json!({"wait":true,"tasks":[{"name":"Reader","prompt":"Look for basil too"}]}),
        )]));
        h.mock
            .push(Reply::Tools(vec![direct(&outside), direct(&shared)]));
        h.mock
            .push(Reply::Text("I checked the shared room.".into()));
        h.mock.push(Reply::Text("Review finished.".into()));
        h.mock.push(Reply::Text("Thanks.".into()));
        h.send(&chat.id, "Ask Forge to look back").await;
        h.settle(&chat.id).await;
        let sessions = h.engine.store().list_sessions(false).unwrap();
        let dm = sessions
            .iter()
            .find(|s| s.kind == SessionKind::Channel && s.bot_id.as_deref() == Some(&recipient.id))
            .unwrap();
        let helper = sessions
            .iter()
            .find(|s| s.parent_id.as_deref() == Some(&dm.id))
            .unwrap();
        let results = tool_results(&h.entries(&dm.id).await);
        assert_eq!(results.len(), 6, "{results:?}");
        assert_eq!(
            [results[0].1, results[1].1, results[2].1, results[3].1],
            [true, !recipient_wide, !sender_wide, false],
            "{results:?}"
        );
        assert!(
            !results[4].1
                && results[4].2.contains("«basil» in shared-room")
                && !results[4].2.contains("«basil» outside both bots"),
            "{results:?}"
        );
        assert_eq!(
            results[4].2.contains("«basil» in nova-room"),
            recipient_wide,
            "{results:?}"
        );
        assert_eq!(
            results[4].2.contains("«basil» in forge-room"),
            sender_wide,
            "{results:?}"
        );
        let helper_results = tool_results(&h.entries(&helper.id).await);
        assert!(
            helper_results[0].1 && !helper_results[1].1,
            "{helper_results:?}"
        );
        // The owner can start a new turn in the same bot with its usual access.
        h.mock.push(Reply::Tools(vec![direct(&outside)]));
        h.mock.push(Reply::Text("Finished.".into()));
        h.send(&dm.id, "Now look through my other chats").await;
        h.settle(&dm.id).await;
        assert_eq!(
            !tool_results(&h.entries(&dm.id).await).last().unwrap().1,
            recipient_wide
        );
    }
}
