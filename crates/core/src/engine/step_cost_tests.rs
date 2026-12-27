//! What one step of a chat may cost the server, counted (never timed): work
//! that was done again for everything the chat had said before.
use super::*;
use std::sync::atomic::Ordering::Relaxed;

fn call(id: &str, name: &str, arguments: Value) -> AssistantPart {
    AssistantPart::ToolCall {
        id: id.into(),
        name: name.into(),
        arguments,
    }
}

fn reply(content: Vec<AssistantPart>, stop: StopReason) -> EntryBody {
    EntryBody::Assistant {
        content,
        model: "fixture/model".parse().unwrap(),
        usage: Usage::default(),
        stop,
        error: None,
        author: None,
    }
}

fn result(id: &str, text: &str) -> EntryBody {
    EntryBody::ToolResult {
        call_id: id.into(),
        tool: "read".into(),
        content: vec![ContentPart::text(text)],
        is_error: false,
        artifact: None,
        details: None,
    }
}

fn said(text: &str, author: Option<&str>) -> EntryBody {
    EntryBody::User {
        content: vec![ContentPart::text(text)],
        author: author.map(str::to_owned),
    }
}

/// One more step of a turn: what the model says before a call, and what comes of it.
fn step(me: &Inner, rt: &Rt, n: usize) {
    let id = format!("step-{n}");
    let content = vec![
        AssistantPart::Text {
            text: format!("Reading part {n} of the planner."),
        },
        call(&id, "read", json!({"path": format!("part-{n}.txt")})),
    ];
    me.append(rt, reply(content, StopReason::ToolUse)).unwrap();
    me.append(rt, result(&id, "Three lines of it.")).unwrap();
}

#[tokio::test]
async fn a_late_step_reads_nothing_of_its_turn_again_for_the_line_in_the_list() {
    let (engine, _dir, rt) = test_support::engine().await;
    let me = &engine.0;
    me.append(&rt, said("Go through the planner", None))
        .unwrap();
    for n in 0..60 {
        step(me, &rt, n);
        let line = format!("Reading part {n} of the planner.");
        assert_eq!(rt.st.lock().info.preview, line);
    }
    let read = me.store.request_reads.answer_rows.load(Relaxed);
    assert_eq!(read, 0, "entries read again for the line of 60 steps");
}

#[tokio::test]
async fn all_steps_share_one_list_of_what_to_hide() {
    let (engine, _dir, rt) = test_support::engine().await;
    let me = &engine.0;
    let identity = me.paths.data_dir.join("identity.key");
    std::fs::write(&identity, "public\nfixture-identity-value\n").unwrap();
    me.auth.set_secret("KEY", "fixture-key-value").unwrap();
    let hides = |value: &str| me.redaction_secrets().iter().any(|s| s == value);
    assert!(hides("fixture-identity-value") && hides("fixture-key-value"));
    let list = me.redaction_secrets();
    me.append(&rt, said("Go through the planner", None))
        .unwrap();
    for n in 0..20 {
        step(me, &rt, n);
        assert!(me.redaction_secrets().is(&list), "listed again at step {n}");
    }
    std::fs::write(&identity, "public\nfixture-identity-other\n").unwrap();
    assert!(hides("fixture-identity-other") && !hides("fixture-identity-value"));
    me.auth.set_secret("KEY", "fixture-key-other").unwrap();
    // (Also the one it replaced.)
    assert!(hides("fixture-key-other") && hides("fixture-key-value"));
    std::fs::remove_file(&identity).unwrap();
    assert!(hides("fixture-key-other") && !hides("fixture-identity-other"));
}

/// A helper inside Claude Code runs its commands in the name of this chat, but
/// its steps stand in a chat of their own. How one of them ended is looked for
/// once, not with every step from then on.
#[tokio::test]
async fn an_end_without_a_step_in_this_chat_is_looked_for_once() {
    let (engine, _dir, rt) = test_support::engine().await;
    let me = &engine.0;
    let id = rt.st.lock().info.id.clone();
    let looked = || me.store.request_reads.results.load(Relaxed);
    let ended = |call: &str| crate::tools::bash::CommandEnd {
        call: call.into(),
        ..Default::default()
    };
    step(me, &rt, 1);
    rt.st.lock().claude_ended.push(ended("of-a-helper"));
    for _ in 0..100 {
        me.background_jobs_changed(&id);
    }
    assert_eq!(looked(), 1);

    // One whose result is still to come isn't let go of.
    let content = vec![call("step-2", "bash", json!({"command": "true"}))];
    me.append(&rt, reply(content, StopReason::ToolUse)).unwrap();
    rt.st.lock().claude_ended.push(ended("step-2"));
    me.background_jobs_changed(&id);
    assert_eq!(rt.st.lock().claude_ended, [ended("step-2")]);
    let mut body = result("step-2", "It goes on.");
    if let EntryBody::ToolResult { details, .. } = &mut body {
        *details = Some(json!({"background": true}));
    }
    let seq = me.append(&rt, body).unwrap().seq;
    assert!(rt.st.lock().claude_ended.is_empty());
    let step = me.store.entry(&id, seq).unwrap().unwrap();
    let EntryBody::ToolResult { details, .. } = step.body else {
        panic!("another entry");
    };
    assert_eq!(details.unwrap()["background"], false);

    // The same for a command of Tessera's own. (It may say itself that it is
    // over while this looks.)
    #[cfg(unix)]
    {
        let work = tempfile::tempdir().unwrap();
        {
            let mut st = rt.st.lock();
            st.info.cwd = work.path().display().to_string();
            st.running = true;
            st.turn_stops = me.stops_here();
        }
        let before = looked();
        let bash = me.registry.read().get("bash").unwrap();
        let args = json!({"command": "echo done", "background": true});
        let cancel = CancellationToken::new();
        let run = me.execute_tool(&rt, bash, "of-another", args, 0, &cancel);
        let out = run.await;
        assert!(!out.is_error, "{}", plain_text(&out.content));
        assert_eq!(out.details.unwrap()["background"], true);
        for _ in 0..100 {
            me.background_jobs_changed(&id);
        }
        let looked = looked() - before;
        assert!((1..5).contains(&looked), "looked for {looked} times");
    }
}

/// A check's bare mark says nothing by itself: what it stands for is read from
/// the chat. When that fails, the line in the list stays as it was.
#[tokio::test]
async fn a_failed_read_leaves_the_line_in_the_list_alone() {
    let (engine, _dir, rt) = test_support::engine().await;
    let me = &engine.0;
    let says = |text: &str| {
        let text = text.to_string();
        reply(vec![AssistantPart::Text { text }], StopReason::Stop)
    };
    me.append(&rt, said("Go through the planner", None))
        .unwrap();
    me.append(&rt, says("All of it is read.")).unwrap();
    assert_eq!(rt.st.lock().info.preview, "All of it is read.");
    let database = rusqlite::Connection::open(me.paths.db_file()).unwrap();
    let changed = database.execute("UPDATE entries SET body = '{}' WHERE kind = 'user'", []);
    assert_eq!(changed.unwrap(), 1);
    me.append(&rt, says("\u{2713}")).unwrap();
    assert_eq!(rt.st.lock().info.preview, "All of it is read.");
}

/// A tool that counts how often it is asked what a model is told of it.
#[derive(Default)]
struct Asked(std::sync::atomic::AtomicUsize);

impl crate::tools::Tool for Asked {
    fn name(&self) -> &'static str {
        "asked"
    }
    fn description(&self) -> String {
        self.0.fetch_add(1, Relaxed);
        "Counts.".into()
    }
    fn schema(&self) -> Value {
        self.0.fetch_add(1, Relaxed);
        json!({"type": "object"})
    }
    fn kind(&self) -> crate::tools::ToolKind {
        crate::tools::ToolKind::Read
    }
    fn run<'a>(&'a self, _: Value, _: &'a ToolCtx) -> BoxFuture<'a, ToolOutput> {
        Box::pin(async { ToolOutput::text("Counted.") })
    }
}

#[tokio::test]
async fn what_a_model_is_told_of_a_tool_is_made_once() {
    let (engine, _dir, rt) = test_support::engine().await;
    let me = &engine.0;
    let tool = Arc::new(Asked::default());
    me.registry.write().add(tool.clone());
    let there = |t: &crate::llm::ToolSpec| t.name == "asked" && t.parameters["type"] == "object";
    for _ in 0..20 {
        assert!(me.tool_specs(&rt.st.lock()).iter().any(there));
        assert!(me.callable_tools(&rt.st.lock()).iter().any(there));
    }
    assert_eq!(tool.0.load(Relaxed), 2, "its description and its schema");
}

/// The line under a chat's name is taken from the newest message alone. This
/// goes through turns of every shape and compares that with the line the
/// whole turn gives.
#[test]
fn the_line_of_a_message_is_the_same_with_and_without_the_turn_before_it() {
    use rand::{Rng, SeedableRng};
    let words = [
        "Let me check the files.",
        "Checking the log",
        "Now let me run the tests.",
        "I'll read the notes, so nothing is missed",
        "The planner works.",
        "Done.",
        "\u{2713}",
        "\u{2713} Done.",
        "Let me check the files.\nThen the tests.",
        "```\nlet a = 1;\n```",
        "# Result\n\n- one\n- two",
        "  \n ",
        "",
        "Two of the three parts are ready, and the third one needs an answer from you before it can go on, because it changes how the planner keeps its lists over the year and every list depends on it.",
        "| a | b |\n|---|---|\n| 1 | 2 |",
    ];
    let notes = [
        (None, "Go on, please"),
        (Some("harness"), "[Check] The code changed and nothing ran."),
        (Some("harness"), "[Completion check] Is all of it done?"),
        (Some("harness"), "[Mid-turn update] The user sent this."),
        (Some("harness"), "[Progress check] 250 steps."),
        (Some("subagent:reader"), "What the helper found"),
        (Some("goal"), "The goal goes on"),
        (Some("chat:other"), "From another chat"),
    ];
    let tools = ["read", "bash", "task", "memory", "mcp__tessera__task"];
    let stops = [
        StopReason::Stop,
        StopReason::ToolUse,
        StopReason::Length,
        StopReason::Aborted,
    ];
    let mut dice = rand::rngs::StdRng::seed_from_u64(26);
    let (mut compared, mut without) = (0, 0);
    for _ in 0..4_000 {
        let mut turn: Vec<Entry> = Vec::new();
        for seq in 1..=dice.random_range(2..14) {
            // What the reading leaves out (results, notices) still takes a number.
            if dice.random_bool(0.15) {
                continue;
            }
            let body = if turn.is_empty() || dice.random_bool(0.3) {
                let (author, text) = notes[if turn.is_empty() {
                    0
                } else {
                    dice.random_range(0..notes.len())
                }];
                said(text, author)
            } else {
                let mut content = Vec::new();
                for _ in 0..dice.random_range(0..4) {
                    content.push(if dice.random_bool(0.65) {
                        // Often what was said before, as after a check.
                        AssistantPart::Text {
                            text: words[dice.random_range(0..words.len())].into(),
                        }
                    } else {
                        call("c", tools[dice.random_range(0..tools.len())], json!({}))
                    });
                }
                if dice.random_bool(0.3)
                    && let Some(EntryBody::Assistant { content: last, .. }) = turn
                        .iter()
                        .rev()
                        .map(|e| &e.body)
                        .find(|b| matches!(b, EntryBody::Assistant { .. }))
                {
                    content = last.clone();
                }
                let mut body = reply(content, stops[dice.random_range(0..stops.len())]);
                if let EntryBody::Assistant { author, error, .. } = &mut body {
                    if dice.random_bool(0.05) {
                        *author = Some(crate::tools::meta::CHECK_AUTHOR.into());
                    }
                    if dice.random_bool(0.1) {
                        *error = Some("Cut off".into());
                    }
                }
                body
            };
            turn.push(Entry {
                client_id: None,
                seq,
                ts: seq,
                body,
            });
            let entry = turn.last().unwrap();
            let EntryBody::Assistant { content, .. } = &entry.body else {
                continue;
            };
            let speaks = content.iter().any(|p| matches!(p, AssistantPart::Text { text } if !tessera_proto::trim_answer_text(text).is_empty()));
            if tessera_proto::is_protocol_entry(entry)
                || !speaks
                || tessera_proto::check_ack_parts(content)
            {
                continue;
            }
            let from = turn
                .iter()
                .rposition(tessera_proto::starts_answer_turn)
                .unwrap();
            let whole = tessera_proto::turn_answer_line(&turn[from..]).unwrap_or_default();
            let alone = tessera_proto::turn_answer_line([entry]).unwrap_or_default();
            assert_eq!(whole, alone, "{:#?}", &turn[from..]);
            compared += 1;
            without += usize::from(alone.is_empty());
        }
    }
    assert!(compared > 5_000 && without > 500, "{compared} {without}");
}
