//! Scripted memory calls, from the offered schema through stored results.
mod common;

use common::*;
use serde_json::{Value, json};
use tessera_core::config::Paths;
use tessera_core::{Engine, EngineOptions};
use tessera_proto::{Entry, EntryBody, MemoryState, MemoryTarget, Request};

fn memory(args: Value) -> Reply {
    Reply::Tools(vec![("memory".into(), args)])
}

fn id(fact: &str) -> String {
    format!(
        "u-{}",
        &tessera_core::util::sha256_hex(fact.as_bytes())[..16]
    )
}

fn results(entries: &[Entry]) -> Vec<(bool, String, Value)> {
    entries
        .iter()
        .filter_map(|e| match &e.body {
            EntryBody::ToolResult {
                tool,
                is_error,
                content,
                details,
                ..
            } if tool == "memory" => Some((
                *is_error,
                tessera_proto::plain_text(content),
                details.clone().unwrap_or(Value::Null),
            )),
            _ => None,
        })
        .collect()
}

async fn set(h: &Harness, content: String) {
    h.engine
        .handle(
            Request::SetMemory {
                target: MemoryTarget::User,
                content,
            },
            None,
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn profile_saves_moves_and_old_editor_saves_keep_the_other_shelf() {
    let fact = "Shoe size: one apple";
    let shared = "Likes short answers";
    let h = harness(
        vec![
            memory(json!({"target":"user","personal":true,"action":"add","content":fact})),
            memory(json!({"target":"user","action":"list"})),
            memory(json!({"target":"user","personal":true,"action":"list"})),
            memory(json!({"target":"user","personal":"yes","action":"add","content":fact})),
            Reply::Text("Done".into()),
        ],
        100_000,
    )
    .await;
    let chat = h.session().await;
    h.send(&chat.id, "Save this personal fact").await;
    h.settle(&chat.id).await;
    let r = results(&h.entries(&chat.id).await);
    assert_eq!(r.len(), 4);
    assert!(!r[0].0 && !r[1].1.contains(fact) && r[2].1.contains(fact));
    assert_eq!(r[3].2["cause"], "invalid_input");
    set(&h, shared.into()).await;
    let move_to = |personal| Request::MoveProfileEntry {
        entry: shared.into(),
        personal,
    };
    let state = h.engine.handle(move_to(true), None).await.unwrap();
    assert_eq!(state["user"], "");
    assert_eq!(state["personal"], format!("{fact}\n§\n{shared}"));
    assert!(h.engine.handle(move_to(true), None).await.is_err());
    set(&h, "x".repeat(6000)).await;
    assert!(h.engine.handle(move_to(false), None).await.is_err());
    set(&h, String::new()).await;
    let state = h.engine.handle(move_to(false), None).await.unwrap();
    assert_eq!(state["user"], shared);
    assert_eq!(state["personal"], fact);
}

#[tokio::test]
async fn refusals_give_safe_next_steps_and_duplicates_are_success() {
    let biggest = format!("Prefers tabs {}", "a".repeat(5750));
    let second = format!("Prefers tea {}", "b".repeat(150));
    let third = "Builds run nightly";
    let before = [&*biggest, &*second, third].join("\n§\n");
    let add = "A useful fact to keep. ".repeat(5);
    let used = before.chars().count();
    let free = used + 3 + add.trim().chars().count() - 6000;
    let too_long = "x".repeat(6007);
    let h = harness(vec![
        memory(json!({"target":"user","action":"add","content":add})),
        memory(json!({"target":"user","action":"add","content":too_long,"preview":true})),
        memory(json!({"target":"user","action":"remove","old":"builds run NIGHTLY"})),
        memory(json!({"target":"user","action":"remove","old":"Prefers"})),
        memory(json!({"target":"user","action":"remove","old":"u-0123456789abcdef"})),
        memory(json!({"target":"user","action":"add","content":third})),
        memory(json!({"target":"user","action":"add","content":"a hidden\u{200b} word"})),
        memory(json!({"target":"notes","action":"add","content":"Keep this out of the wrong store"})),
        memory(json!({"target":"user","action":"remove","old":[id(third),null]})),
        memory(json!({"target":"user","action":"remove","old":[id(third)],"preview":"true"})),
        Reply::Text("Done".into()),
    ], 100_000).await;
    set(&h, before.clone()).await;
    let chat = h.session().await;
    h.send(&chat.id, "Check these facts").await;
    h.settle(&chat.id).await;
    let r = results(&h.entries(&chat.id).await);
    assert_eq!(r.len(), 10, "{r:?}");
    for ((error, text, details), (cause, fix)) in r.iter().zip([
        ("full", format!("Free {free} characters")),
        ("too_long", "too long by 7 characters".into()),
        ("no_match", format!("Closest: {}: {third}", id(third))),
        (
            "several_matches",
            format!("Matches 2 entries: {}, {}", id(&biggest), id(&second)),
        ),
        ("stale_id", "Use `list` on the intended target".into()),
        (
            "duplicate",
            format!("Already saved as {}. Nothing changed.", id(third)),
        ),
        ("scan", "Write plain facts".into()),
        (
            "unknown_target",
            "Set `target` to `memory` or `user`.".into(),
        ),
        ("invalid_input", "Give `old` as a nonempty ID array".into()),
        ("invalid_input", "Give `preview` as true or false".into()),
    ]) {
        assert_eq!(details["cause"], cause, "{text}");
        assert_eq!(*error, cause != "duplicate", "{text}");
        assert!(text.contains(&fix), "{text} did not contain {fix}");
    }
    assert_eq!(r[0].2["chars_to_free"], free);
    assert_eq!(r[1].2["chars_to_free"], 7);
    let full = &r[0].1;
    assert!(full.contains(&format!(
        "{} ({} chars): Prefers tabs",
        id(&biggest),
        biggest.chars().count()
    )));
    assert!(full.contains("one `replace` with `old` as an ID array"));
    assert!(
        full.find(&id(&biggest)) < full.find(&id(&second))
            && full.find(&id(&second)) < full.find(&id(third)),
        "{full}"
    );
    assert!(r[1].1.contains("Preview rejected. NOT saved"));
    let state: MemoryState =
        serde_json::from_value(h.engine.handle(Request::GetMemory, None).await.unwrap()).unwrap();
    assert_eq!(state.user, before);
    assert!(state.memory.is_empty());
    // The sizes by default (they were 2,000 and 4,000 once).
    assert_eq!(state.user_limit, 6000);
    assert_eq!(state.memory_limit, 12000);
}

#[tokio::test]
async fn atomic_preview_and_write_leave_no_partial_change_and_survive_reopen() {
    let a = "Prefers tabs for code";
    let b = "Reads the docs first";
    let keep = "Prefers plain text";
    let before = [a, b, keep].join("\n§\n");
    let merged = "Reads docs before coding with tabs";
    let h = harness(vec![
        memory(json!({"target":"user","action":"replace","old":[id(a),"u-0000000000000000",id(b)],"content":merged})),
        memory(json!({"target":"user","action":"replace","old":[id(a),id(b)],"content":merged,"preview":true})),
        memory(json!({"target":"user","action":"list"})),
        memory(json!({"target":"user","action":"replace","old":[id(a),id(b)],"content":merged})),
        memory(json!({"target":"user","action":"replace","old":"plain text","content":"Prefers plain Markdown"})),
        memory(json!({"target":"user","action":"remove","old":[id(merged),id("Prefers plain Markdown")],"content":"Reads docs and prefers Markdown"})),
        Reply::Text("Saved".into()),
    ], 100_000).await;
    set(&h, before.clone()).await;
    let chat = h.session().await;
    h.send(&chat.id, "Consolidate the profile").await;
    h.settle(&chat.id).await;
    let r = results(&h.entries(&chat.id).await);
    assert_eq!(r.len(), 6, "{r:?}");
    assert_eq!(r[0].2["cause"], "stale_id");
    assert!(r[0].1.contains("`old` item 2"), "{r:?}");
    assert!(
        r[1].1.contains(&format!(
            "Current: {}/6000 chars; proposed: {}/6000",
            before.chars().count(),
            merged.len() + keep.len() + 3
        )),
        "{r:?}"
    );
    assert!(r[1].1.contains("NOT saved"));
    assert!(r[1].2.get("memory_changed").is_none());
    assert!(r[2].1.contains(a) && r[2].1.contains(b) && !r[2].1.contains(merged));
    assert!(
        r[3..]
            .iter()
            .all(|(err, _, d)| !err && d["memory_changed"] == true),
        "{r:?}"
    );
    let paths = Paths::at(h.dir.path());
    drop(h.engine);
    let reopened = Engine::open(paths, EngineOptions { scheduler: false })
        .await
        .unwrap();
    let state: MemoryState =
        serde_json::from_value(reopened.handle(Request::GetMemory, None).await.unwrap()).unwrap();
    assert_eq!(state.user, "Reads docs and prefers Markdown");
    assert!(state.memory.is_empty());
}

#[tokio::test]
async fn unchanged_refusals_skip_execution_until_the_store_or_turn_changes() {
    let add =
        json!({"target":"user","action":"add","content":"Prefers the small screen on trains"});
    let large = "a".repeat(5991);
    let no_match = json!({"target":"user","action":"remove","old":"A different fact"});
    let h = harness(
        vec![
            memory(add.clone()),
            memory(json!({"target":"memory","action":"add","content":"Local notes are separate"})),
            memory(add.clone()),
            memory(json!({"target":"user","action":"remove","old":id(&large)})),
            memory(add),
            memory(no_match.clone()),
            Reply::Text("Done".into()),
            memory(no_match),
            Reply::Text("Done again".into()),
        ],
        100_000,
    )
    .await;
    set(&h, large).await;
    let chat = h.session().await;
    h.send(&chat.id, "Make room and save").await;
    h.settle(&chat.id).await;
    h.send(&chat.id, "Check again in a new turn").await;
    h.settle(&chat.id).await;
    let r = results(&h.entries(&chat.id).await);
    assert_eq!(r.len(), 7, "{r:?}");
    assert_eq!(r[0].2["cause"], "full");
    assert!(r[0].2["duration_ms"].is_number());
    assert_eq!(r[2].2["cause"], "full");
    assert_eq!(r[2].2["memory_replay"], true);
    assert!(r[2].2.get("duration_ms").is_none(), "run again: {r:?}");
    assert_eq!(
        r[2].1,
        format!("{}\nNothing changed since: change the call.", r[0].1)
    );
    assert_eq!(r[4].2["memory_changed"], true);
    assert_eq!(r[5].2["cause"], "no_match");
    assert_eq!(r[6].2["cause"], "no_match");
    assert!(r[6].2["duration_ms"].is_number());
    assert!(r[6].2.get("memory_replay").is_none());
}

fn notices(entries: &[Entry]) -> Vec<String> {
    entries
        .iter()
        .filter_map(|e| match &e.body {
            EntryBody::Notice { text, .. } if text.starts_with("Not saved to memory") => {
                Some(text.clone())
            }
            _ => None,
        })
        .collect()
}

/// "Remember this" with no room left used to fail in silence: only the
/// model was told. Now the user reads it in the chat, in plain words, when
/// the turn ends without the save. If the agent makes room and saves after
/// all, nothing is said.
#[tokio::test]
async fn a_save_that_found_no_room_is_told_to_the_user_unless_it_is_saved_after_all() {
    let kept = "Likes tea";
    let wanted = "Never use the phone for alerts";
    let add = || memory(json!({"target":"user","action":"add","content":wanted}));
    let h = harness_agent(
        vec![
            add(),
            Reply::Text("I could not save that.".into()),
            add(),
            memory(json!({"target":"user","action":"replace","old":[id(kept)],"content":wanted})),
            Reply::Text("Saved.".into()),
        ],
        200_000,
        "[memory]\nuser_chars = 40",
    )
    .await;
    set(&h, kept.into()).await;
    let s = h.session().await;
    h.send(&s.id, "Remember: never use the phone for alerts")
        .await;
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    let (failed, text, details) = results(&entries).remove(0);
    assert!(failed && text.starts_with("Not saved"), "{text}");
    assert_eq!(details["cause"], "full");
    let told = notices(&entries);
    assert_eq!(
        told,
        [
            "Not saved to memory: your profile is full (9 of 40 characters used), so nothing was remembered. Make room in Settings → Memory & skills, or ask the agent to merge older entries."
        ]
    );
    // Asked again: this time the agent merges and the save succeeds.
    h.send(&s.id, "Make room and remember it").await;
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    assert_eq!(
        notices(&entries).len(),
        1,
        "no second notice: {:?}",
        notices(&entries)
    );
    let state: MemoryState =
        serde_json::from_value(h.engine.handle(Request::GetMemory, None).await.unwrap()).unwrap();
    assert_eq!(state.user, wanted);
}

/// A rule that found no room in the profile is still told when the turn
/// then saves a work note to the agent's own notes: one store's save does
/// not clear another's "not saved". An entry longer than its whole store
/// says it is too long, not that the store is full.
#[tokio::test]
async fn a_save_elsewhere_does_not_hide_that_a_rule_was_not_saved() {
    let kept = "Likes tea";
    let h = harness_agent(
        vec![
            memory(json!({"target":"user","action":"add","content":"Never deploy on Fridays"})),
            memory(json!({"target":"memory","action":"add","content":"The deploy script is in tools/"})),
            Reply::Text("Noted.".into()),
            memory(json!({"target":"user","action":"add","content":"x".repeat(60)})),
            Reply::Text("Tried.".into()),
        ],
        200_000,
        "[memory]\nuser_chars = 30",
    )
    .await;
    set(&h, kept.into()).await;
    let s = h.session().await;
    h.send(
        &s.id,
        "Never deploy on Fridays, and note where the script is",
    )
    .await;
    h.settle(&s.id).await;
    let entries = h.entries(&s.id).await;
    let r = results(&entries);
    assert!(r[0].0 && !r[1].0, "{r:?}");
    assert_eq!(
        notices(&entries),
        [
            "Not saved to memory: your profile is full (9 of 30 characters used), so nothing was remembered. Make room in Settings → Memory & skills, or ask the agent to merge older entries."
        ]
    );
    h.send(&s.id, "Remember this long thing").await;
    h.settle(&s.id).await;
    let told = notices(&h.entries(&s.id).await);
    assert_eq!(told.len(), 2, "{told:?}");
    assert_eq!(
        told[1],
        "Not saved to memory: that entry is too long (your profile holds 30 characters in all), so nothing was remembered. Ask for a shorter note, or raise the size in Settings → Memory & skills."
    );
}

/// A model with a small window is shown memory within the old sizes, so
/// the bigger stores cost it no more of its window than before; a model
/// with a large window is shown everything.
#[tokio::test]
async fn only_a_small_window_gets_the_short_view_of_a_big_memory() {
    let notes: Vec<String> = (0..40)
        .map(|i| format!("Note {i:02} {}", "y".repeat(190)))
        .collect();
    for (window, short) in [(32_000, true), (200_000, false)] {
        let h = harness(vec![Reply::Text("ok".into())], window).await;
        h.engine
            .handle(
                Request::SetMemory {
                    target: MemoryTarget::Memory,
                    content: notes.join("\n§\n"),
                },
                None,
            )
            .await
            .unwrap();
        let s = h.session().await;
        h.send(&s.id, "hello").await;
        h.settle(&s.id).await;
        let prompt = h.mock.agent_requests()[0].to_string();
        assert_eq!(
            prompt.contains("not shown to fit this model"),
            short,
            "{window}"
        );
        assert_eq!(prompt.contains(&notes[0]), !short, "{window}");
        assert!(prompt.contains(&notes[39]), "the newest is always shown");
    }
}
