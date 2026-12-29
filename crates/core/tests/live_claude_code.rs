//! Live check of a chat run by the real Claude Code (ignored by default; it
//! uses the signed-in Claude plan, so keep it to the cheapest model):
//!   TESSERA_LIVE_CLAUDE=/usr/local/bin/claude cargo test -p tessera-core \
//!     --test live_claude_code -- --ignored --nocapture
//! Two turns: one that asks to write a file (approved through Tessera), one
//! that checks the conversation continues.

mod common;
#[path = "common/pictures.rs"]
mod pictures;

use std::time::Duration;

use tessera_core::config::Paths;
use tessera_core::{Engine, EngineOptions};
use tessera_proto::*;

#[tokio::test]
#[ignore]
async fn a_real_claude_code_turn_with_an_approval() {
    let Ok(claude) = std::env::var("TESSERA_LIVE_CLAUDE") else {
        return;
    };
    let model = std::env::var("TESSERA_LIVE_CLAUDE_MODEL").unwrap_or_else(|_| "haiku".into());
    let tmp = std::env::var("TESSERA_LIVE_TMP")
        .unwrap_or_else(|_| std::env::temp_dir().display().to_string());
    let home = tempfile::tempdir_in(&tmp).unwrap();
    let work = tempfile::tempdir_in(&tmp).unwrap();
    std::fs::write(
        home.path().join("config.toml"),
        format!("[agent]\nreview_interval = 0\n[[provider]]\nid = \"claude-code\"\nname = \"Claude (your subscription)\"\nkind = \"claude_code\"\nbase_url = \"{claude}\"\n[[provider.models]]\nid = \"{model}\"\n"),
    )
    .unwrap();
    let e = Engine::open(Paths::at(home.path()), EngineOptions::default())
        .await
        .unwrap();
    let info: ClaudeCodeInfo = serde_json::from_value(
        e.handle(
            Request::ClaudeCodeStatus {
                refresh: true,
                provider: None,
            },
            None,
        )
        .await
        .unwrap(),
    )
    .unwrap();
    println!(
        "status: installed={} version={:?} signed_in={} plan={:?} api_key={} hint={}",
        info.installed, info.version, info.signed_in, info.plan, info.api_key, info.hint
    );
    let s: SessionInfo = serde_json::from_value(
        e.handle(
            Request::CreateSession {
                cwd: Some(work.path().display().to_string()),
                model: Some(ModelRef {
                    provider: "claude-code".into(),
                    model: model.clone(),
                }),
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
    e.handle(
        Request::UpdateSession {
            session_id: s.id.clone(),
            title: None,
            model: None,
            thinking: None,
            permission: Some(PermissionMode::Ask),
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
    let mut rx = e.subscribe();
    let send = |text: &str| Request::Send {
        client_id: None,
        voice: None,
        session_id: s.id.clone(),
        content: vec![ContentPart::text(text)],
        delivery: Delivery::Auto,
        attachments: Vec::new(),
    };
    e.handle(send("Use the Write tool to create hello.txt in the current folder containing the single word hi. Then reply with just: done"), None)
        .await
        .unwrap();
    let mut approvals = 0;
    let mut deltas = 0;
    tokio::time::timeout(Duration::from_secs(180), async {
        loop {
            match rx.recv().await {
                Ok(Event::ApprovalRequested { request, .. }) => {
                    approvals += 1;
                    println!(
                        "approval: {} `{}` ({}) call {}",
                        request.tool, request.summary, request.reason, request.call_id
                    );
                    e.handle(
                        Request::RespondApproval {
                            session_id: s.id.clone(),
                            request_id: request.id,
                            decision: ApprovalDecision::Allow,
                        },
                        None,
                    )
                    .await
                    .unwrap();
                }
                Ok(Event::StreamDelta { .. }) => deltas += 1,
                Ok(Event::SessionUpdated { session })
                    if session.id == s.id
                        && session.status != SessionStatus::Running
                        && session.status != SessionStatus::AwaitingApproval
                        && session.last_seq > 1 =>
                {
                    return;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("the turn did not finish");
    e.wait_idle(&s.id).await;
    let written = std::fs::read_to_string(work.path().join("hello.txt")).unwrap_or_default();
    println!("approvals: {approvals}, live deltas: {deltas}, hello.txt: {written:?}");
    e.handle(
        send("What single word did you write into that file? Reply with that word only."),
        None,
    )
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    tokio::time::timeout(Duration::from_secs(180), e.wait_idle(&s.id))
        .await
        .expect("the second turn did not finish");
    let snap: SessionSnapshot = serde_json::from_value(
        e.handle(
            Request::GetSession {
                session_id: s.id.clone(),
                since_seq: None,
            },
            None,
        )
        .await
        .unwrap(),
    )
    .unwrap();
    for en in &snap.entries {
        println!(
            "{:>3} {}",
            en.seq,
            serde_json::to_string(&en.body)
                .unwrap()
                .chars()
                .take(300)
                .collect::<String>()
        );
    }
    println!(
        "status {:?}, usage {:?}, context {:?}",
        snap.info.status, snap.info.usage, snap.info.context
    );
    let report: UsageReport = serde_json::from_value(
        e.handle(
            Request::GetUsage {
                from: None,
                to: None,
                utc_offsets: Vec::new(),
                days_from: None,
            },
            None,
        )
        .await
        .unwrap(),
    )
    .unwrap();
    for m in &report.by_model {
        println!(
            "usage row: {}/{} {:?} {:?}",
            m.provider, m.model, m.billing, m.totals
        );
    }
    assert_eq!(written.trim(), "hi");
    assert!(approvals >= 1);
    assert_eq!(snap.info.status, SessionStatus::Idle);
    let last = snap.entries.iter().rev().find_map(|en| match &en.body {
        EntryBody::Assistant { content, .. } => content.iter().find_map(|p| match p {
            AssistantPart::Text { text } => Some(text.clone()),
            _ => None,
        }),
        _ => None,
    });
    assert!(last.unwrap_or_default().to_lowercase().contains("hi"));
}

/// Tessera's tools in a real Claude Code turn (ignored; uses the plan):
///   TESSERA_LIVE_CLAUDE=/usr/local/bin/claude cargo test -p tessera-core \
///     --test live_claude_code tessera_tools -- --ignored --nocapture
/// One turn in Ask mode: a note and a whiteboard made through the bridge
/// (nothing to approve), and Tessera's command tool with a stored
/// credential (approved once, in Tessera; the value never shows).
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn tessera_tools_in_a_real_claude_code_turn() {
    let Ok(claude) = std::env::var("TESSERA_LIVE_CLAUDE") else {
        return;
    };
    let model = std::env::var("TESSERA_LIVE_CLAUDE_MODEL").unwrap_or_else(|_| "haiku".into());
    let tmp = std::env::var("TESSERA_LIVE_TMP")
        .unwrap_or_else(|_| std::env::temp_dir().display().to_string());
    let home = tempfile::tempdir_in(&tmp).unwrap();
    let work = tempfile::tempdir_in(&tmp).unwrap();
    std::fs::write(
        home.path().join("config.toml"),
        format!("[agent]\nreview_interval = 0\n[[provider]]\nid = \"claude-code\"\nname = \"Claude (your subscription)\"\nkind = \"claude_code\"\nbase_url = \"{claude}\"\n[[provider.models]]\nid = \"{model}\"\n"),
    )
    .unwrap();
    let e = Engine::open(Paths::at(home.path()), EngineOptions::default())
        .await
        .unwrap();
    let call = |r: Request| {
        let e = e.clone();
        async move { e.handle(r, None).await.unwrap() }
    };
    let info: ClaudeCodeInfo = serde_json::from_value(
        call(Request::ClaudeCodeStatus {
            refresh: true,
            provider: None,
        })
        .await,
    )
    .unwrap();
    println!(
        "status: signed_in={} plan={:?} hint={}",
        info.signed_in, info.plan, info.hint
    );
    call(Request::SetSecret {
        name: "LIVE_TOKEN".into(),
        value: "live-check-value-48213".into(),
    })
    .await;
    let s: SessionInfo = serde_json::from_value(
        call(Request::CreateSession {
            cwd: Some(work.path().display().to_string()),
            model: Some(ModelRef {
                provider: "claude-code".into(),
                model: model.clone(),
            }),
            title: None,
            bot_id: None,
            private: false,
            lean: false,
        })
        .await,
    )
    .unwrap();
    call(Request::UpdateSession {
        session_id: s.id.clone(),
        title: None,
        model: None,
        thinking: None,
        permission: Some(PermissionMode::Ask),
        pinned: None,
        archived: None,
        cwd: None,
        members: None,
        fast: None,
        subagents: None,
    })
    .await;
    // Everything Tessera asks is approved (and counted) by a watcher.
    let asked = std::sync::Arc::new(parking_lot::Mutex::new(Vec::<String>::new()));
    let mut rx = e.subscribe();
    let watcher = {
        let (e, asked, sid) = (e.clone(), asked.clone(), s.id.clone());
        tokio::spawn(async move {
            while let Ok(ev) = rx.recv().await {
                if let Event::ApprovalRequested { request, .. } = ev {
                    println!(
                        "approval: {} `{}` ({}) call {}",
                        request.tool, request.summary, request.reason, request.call_id
                    );
                    asked.lock().push(request.tool.clone());
                    e.handle(
                        Request::RespondApproval {
                            session_id: sid.clone(),
                            request_id: request.id,
                            decision: ApprovalDecision::Allow,
                        },
                        None,
                    )
                    .await
                    .unwrap();
                }
            }
        })
    };
    call(Request::Send {
        client_id: None,
        voice: None,
        session_id: s.id.clone(),
        content: vec![ContentPart::text(
            "Use your Tessera tools: 1) create a Tessera note titled 'Live bridge check' with the content \
             'made by Claude Code'; 2) show a Tessera whiteboard titled 'Live board' with the markdown '# It works'; \
             3) with Tessera's command tool (mcp__tessera__bash) run exactly: printf %s \"$LIVE_TOKEN\" | wc -c \
             Then reply with just the number that command printed.",
        )],
        delivery: Delivery::Auto,
        attachments: Vec::new(),
    })
    .await;
    tokio::time::sleep(Duration::from_millis(500)).await;
    tokio::time::timeout(Duration::from_secs(300), e.wait_idle(&s.id))
        .await
        .expect("the turn did not finish");
    watcher.abort();
    let asked = asked.lock().clone();
    let notes: Vec<NoteInfo> = serde_json::from_value(call(Request::ListNotes).await).unwrap();
    println!(
        "notes: {:?}",
        notes.iter().map(|n| &n.title).collect::<Vec<_>>()
    );
    let snap: SessionSnapshot = serde_json::from_value(
        call(Request::GetSession {
            session_id: s.id.clone(),
            since_seq: None,
        })
        .await,
    )
    .unwrap();
    for en in &snap.entries {
        println!(
            "{:>3} {}",
            en.seq,
            serde_json::to_string(&en.body)
                .unwrap()
                .chars()
                .take(400)
                .collect::<String>()
        );
    }
    println!(
        "title: {:?} status {:?} usage {:?}",
        snap.info.title, snap.info.status, snap.info.usage
    );
    let report: UsageReport = serde_json::from_value(
        call(Request::GetUsage {
            from: None,
            to: None,
            utc_offsets: Vec::new(),
            days_from: None,
        })
        .await,
    )
    .unwrap();
    for m in &report.by_model {
        println!(
            "usage row: {}/{} {:?} {:?}",
            m.provider, m.model, m.billing, m.totals
        );
    }
    let all = serde_json::to_string(&snap.entries).unwrap();
    let names: Vec<String> = snap
        .entries
        .iter()
        .filter_map(|e| match &e.body {
            EntryBody::Assistant { content, .. } => Some(content),
            _ => None,
        })
        .flatten()
        .filter_map(|p| match p {
            AssistantPart::ToolCall { name, .. } => Some(name.clone()),
            _ => None,
        })
        .collect();
    println!("tool calls: {names:?}; asked: {asked:?}");
    assert!(notes.iter().any(|n| n.title == "Live bridge check"));
    for n in ["note", "whiteboard", "bash"] {
        assert!(names.iter().any(|x| x == n), "no {n} call");
    }
    assert!(!names.iter().any(|n| n.starts_with("mcp__tessera__")));
    assert_eq!(asked, vec!["bash".to_string()], "asked once, in Tessera");
    assert!(
        !all.contains("live-check-value-48213"),
        "the credential leaked"
    );
    assert!(all.contains("22"), "the command didn't see the credential");
    assert_eq!(snap.info.status, SessionStatus::Idle);
}

/// Claude Code feeling native in Tessera (ignored; uses the plan, cheapest model):
///   TESSERA_LIVE_CLAUDE=$(which claude) cargo test -p tessera-core \
///     --test live_claude_code native -- --ignored --nocapture
/// Its to-do list becomes the chat's plan, its question comes as Tessera's
/// choice card and the answer reaches it, and its subagent gets a session
/// with its type as the role.
#[tokio::test]
#[ignore]
async fn native_todo_list_question_and_subagent_role() {
    let Ok(claude) = std::env::var("TESSERA_LIVE_CLAUDE") else {
        return;
    };
    let model = std::env::var("TESSERA_LIVE_CLAUDE_MODEL").unwrap_or_else(|_| "haiku".into());
    let tmp = std::env::var("TESSERA_LIVE_TMP")
        .unwrap_or_else(|_| std::env::temp_dir().display().to_string());
    let home = tempfile::tempdir_in(&tmp).unwrap();
    let work = tempfile::tempdir_in(&tmp).unwrap();
    std::fs::write(work.path().join("notes.txt"), "picnic notes\n").unwrap();
    std::fs::write(
        home.path().join("config.toml"),
        format!("[agent]\nreview_interval = 0\n[[provider]]\nid = \"claude-code\"\nname = \"Claude (your subscription)\"\nkind = \"claude_code\"\nbase_url = \"{claude}\"\n[[provider.models]]\nid = \"{model}\"\n"),
    )
    .unwrap();
    let e = Engine::open(Paths::at(home.path()), EngineOptions::default())
        .await
        .unwrap();
    let s: SessionInfo = serde_json::from_value(
        e.handle(
            Request::CreateSession {
                cwd: Some(work.path().display().to_string()),
                model: Some(ModelRef {
                    provider: "claude-code".into(),
                    model: model.clone(),
                }),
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
    let mut rx = e.subscribe();
    let send = |text: &str| Request::Send {
        client_id: None,
        voice: None,
        session_id: s.id.clone(),
        content: vec![ContentPart::text(text)],
        delivery: Delivery::Auto,
        attachments: Vec::new(),
    };
    // Approvals are allowed; questions get the second option.
    let run = |rx: &mut tokio::sync::broadcast::Receiver<Event>| {
        let (e, sid) = (e.clone(), s.id.clone());
        let mut rx = rx.resubscribe();
        async move {
            let mut asked = Vec::new();
            let _ = tokio::time::timeout(Duration::from_secs(240), async {
                loop {
                    match rx.recv().await {
                        Ok(Event::ApprovalRequested { request, .. }) => {
                            println!("approval: {} ({})", request.tool, request.reason);
                            let _ = e
                                .handle(
                                    Request::RespondApproval {
                                        session_id: sid.clone(),
                                        request_id: request.id,
                                        decision: ApprovalDecision::Allow,
                                    },
                                    None,
                                )
                                .await;
                        }
                        Ok(Event::BoardUpdated { board }) => {
                            if let Some(ask) = &board.ask
                                && !asked.contains(&ask.id)
                            {
                                asked.push(ask.id.clone());
                                println!("asked: {} {:?}", ask.prompt, ask.input);
                                let answer = match &ask.input {
                                    AskInput::Choice { options, .. } => AskAnswer::Choice {
                                        index: 1.min(options.len() as u32 - 1),
                                    },
                                    _ => AskAnswer::Text { text: "Tea".into() },
                                };
                                let _ = e
                                    .handle(
                                        Request::AnswerBoard {
                                            id: board.id.clone(),
                                            ask_id: ask.id.clone(),
                                            answer,
                                        },
                                        None,
                                    )
                                    .await;
                            }
                        }
                        Ok(Event::SessionUpdated { session })
                            if session.id == sid
                                && session.status == SessionStatus::Idle
                                && session.last_seq > 1 =>
                        {
                            return;
                        }
                        _ => {}
                    }
                }
            })
            .await;
            asked
        }
    };
    e.handle(send("Do these in order. 1) Use your task tools to create exactly three short tasks for planning a picnic, then mark the first one in_progress. 2) Use the AskUserQuestion tool to ask me which drink to bring, with exactly two options: Lemonade and Tea. 3) Reply with just the drink I picked."), None)
        .await
        .unwrap();
    let asked = run(&mut rx).await;
    e.wait_idle(&s.id).await;
    let snap: SessionSnapshot = serde_json::from_value(
        e.handle(
            Request::GetSession {
                session_id: s.id.clone(),
                since_seq: None,
            },
            None,
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let plan = snap
        .info
        .task
        .as_ref()
        .map(|t| t.plan.clone())
        .unwrap_or_default();
    println!("plan: {plan:?}");
    let last = snap.entries.iter().rev().find_map(|en| match &en.body {
        EntryBody::Assistant { content, .. } => content.iter().find_map(|p| match p {
            AssistantPart::Text { text } => Some(text.clone()),
            _ => None,
        }),
        _ => None,
    });
    println!("questions asked: {}, last reply: {last:?}", asked.len());

    // A subagent of a given type: a session of the chat with that role.
    e.handle(send("Use the Agent tool with subagent_type Explore to list the files in the current folder, then reply with just: done"), None)
        .await
        .unwrap();
    run(&mut rx).await;
    e.wait_idle(&s.id).await;
    // Subagents aren't listed on their own: the Agent call's result names its session.
    let snap1: SessionSnapshot = serde_json::from_value(
        e.handle(
            Request::GetSession {
                session_id: s.id.clone(),
                since_seq: None,
            },
            None,
        )
        .await
        .unwrap(),
    )
    .unwrap();
    let mut kids = Vec::new();
    for en in &snap1.entries {
        if let EntryBody::ToolResult {
            tool,
            details: Some(d),
            ..
        } = &en.body
            && tool == "Agent"
            && let Some(id) = d["subagents"][0]["session_id"].as_str()
        {
            let c: SessionSnapshot = serde_json::from_value(
                e.handle(
                    Request::GetSession {
                        session_id: id.into(),
                        since_seq: None,
                    },
                    None,
                )
                .await
                .unwrap(),
            )
            .unwrap();
            kids.push((
                c.info.title.clone(),
                c.info.role.clone(),
                c.info.parent_id.clone(),
            ));
        }
    }
    println!("subagents: {kids:?}");
    let snap2: SessionSnapshot = serde_json::from_value(
        e.handle(
            Request::GetSession {
                session_id: s.id.clone(),
                since_seq: None,
            },
            None,
        )
        .await
        .unwrap(),
    )
    .unwrap();
    for en in snap2.entries.iter().rev().take(8).rev() {
        println!(
            "{:>3} {}",
            en.seq,
            serde_json::to_string(&en.body)
                .unwrap()
                .chars()
                .take(400)
                .collect::<String>()
        );
    }

    assert_eq!(plan.len(), 3, "the to-do list is the chat's plan");
    assert_eq!(plan[0].status, PlanStatus::InProgress);
    assert!(!asked.is_empty(), "the question came as a choice card");
    assert!(
        last.unwrap_or_default().to_lowercase().contains("tea"),
        "the answer reached Claude Code"
    );
    assert!(
        kids.iter().any(|k| k.1.as_deref() == Some("Explore")),
        "the subagent's role is its type"
    );
}

/// Task list, rewind and a warm turn on the real Claude Code (ignored; uses the plan, keep it to one run):
///   TESSERA_LIVE_CLAUDE=$(which claude) TESSERA_LIVE_CLAUDE_MODEL=sonnet cargo test -p tessera-core \
///     --test live_claude_code task_list_rewind -- --ignored --nocapture --test-threads 1
/// A model newer than Opus 4.7 / Sonnet 4.6 (task tools off by default there): its task
/// list fills the plan; its Write and Edit are copied first (no prompts in Default) so a
/// rewind removes what it made; the verification note before it stops; and the second
/// turn goes to the same process (time to first token through Tessera, both turns).
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn task_list_rewind_check_and_a_warm_turn() {
    let Ok(claude) = std::env::var("TESSERA_LIVE_CLAUDE") else {
        return;
    };
    let model = std::env::var("TESSERA_LIVE_CLAUDE_MODEL").unwrap_or_else(|_| "sonnet".into());
    let tmp = std::env::var("TESSERA_LIVE_TMP")
        .unwrap_or_else(|_| std::env::temp_dir().display().to_string());
    let home = tempfile::tempdir_in(&tmp).unwrap();
    let work = tempfile::tempdir_in(&tmp).unwrap();
    std::fs::write(
        home.path().join("config.toml"),
        format!("[agent]\nreview_interval = 0\nclaude_keep_open_minutes = 10\n[[provider]]\nid = \"claude-code\"\nname = \"Claude (your subscription)\"\nkind = \"claude_code\"\nbase_url = \"{claude}\"\n[[provider.models]]\nid = \"{model}\"\n"),
    )
    .unwrap();
    let e = Engine::open(Paths::at(home.path()), EngineOptions::default())
        .await
        .unwrap();
    let s: SessionInfo = serde_json::from_value(
        e.handle(
            Request::CreateSession {
                cwd: Some(work.path().display().to_string()),
                model: Some(ModelRef {
                    provider: "claude-code".into(),
                    model: model.clone(),
                }),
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
    let send = |text: &str| Request::Send {
        client_id: None,
        voice: None,
        session_id: s.id.clone(),
        content: vec![ContentPart::text(text)],
        delivery: Delivery::Auto,
        attachments: Vec::new(),
    };
    // Time from the message to Claude Code's first streamed token, through Tessera.
    let first_token = |text: &'static str| {
        let e = e.clone();
        let sid = s.id.clone();
        let req = send(text);
        async move {
            let mut rx = e.subscribe();
            let t0 = std::time::Instant::now();
            e.handle(req, None).await.unwrap();
            let ttft = tokio::time::timeout(Duration::from_secs(300), async {
                loop {
                    if let Ok(Event::StreamDelta { session_id, .. }) = rx.recv().await
                        && session_id == sid
                    {
                        return t0.elapsed();
                    }
                }
            })
            .await
            .expect("nothing streamed");
            tokio::time::sleep(Duration::from_millis(300)).await;
            tokio::time::timeout(Duration::from_secs(600), e.wait_idle(&sid))
                .await
                .expect("the turn did not finish");
            ttft
        }
    };
    let cold = first_token(
        "Keep a task list as you work on this: create calc.py with a function add(a, b) that returns a + b, then edit calc.py to give add a one-line docstring. Reply in one short sentence when finished.",
    )
    .await;
    let snap: SessionSnapshot = serde_json::from_value(
        e.handle(
            Request::GetSession {
                session_id: s.id.clone(),
                since_seq: None,
            },
            None,
        )
        .await
        .unwrap(),
    )
    .unwrap();
    for en in &snap.entries {
        println!(
            "{:>3} {}",
            en.seq,
            serde_json::to_string(&en.body)
                .unwrap()
                .chars()
                .take(260)
                .collect::<String>()
        );
    }
    let plan = snap
        .info
        .task
        .as_ref()
        .map(|t| t.plan.clone())
        .unwrap_or_default();
    println!("plan: {plan:?}");
    let calc = std::fs::read_to_string(work.path().join("calc.py")).unwrap_or_default();
    println!("calc.py: {calc:?}");
    let warm = first_token("Reply with just the word: ok").await;
    println!("time to first token: cold {cold:?}, warm {warm:?}");
    // Rewind the files to before the first message: calc.py was made after it.
    let first = snap
        .entries
        .iter()
        .find(|en| matches!(en.body, EntryBody::User { .. }))
        .unwrap()
        .seq;
    let r: RewindResult = serde_json::from_value(
        e.handle(
            Request::Rewind {
                session_id: s.id.clone(),
                to_seq: first - 1,
                files: true,
                conversation: false,
                dry_run: false,
            },
            None,
        )
        .await
        .unwrap(),
    )
    .unwrap();
    println!(
        "rewind: restored {:?} deleted {:?} skipped {:?} not undone {:?}",
        r.restored, r.deleted, r.skipped, r.not_undone
    );
    assert!(!plan.is_empty(), "no task list");
    assert!(calc.contains("def add"), "{calc}");
    assert_eq!(r.deleted, ["calc.py"]);
    assert!(!work.path().join("calc.py").exists());
    assert!(warm < cold, "warm {warm:?} vs cold {cold:?}");
}

/// Stopping one of Claude Code's subagents alone (ignored; uses the plan):
///   TESSERA_LIVE_CLAUDE=$(which claude) cargo test -p tessera-core \
///     --test live_claude_code stop_one_subagent -- --ignored --nocapture
#[tokio::test(flavor = "multi_thread")]
#[ignore]
async fn stop_one_subagent() {
    let Ok(claude) = std::env::var("TESSERA_LIVE_CLAUDE") else {
        return;
    };
    let tmp = std::env::var("TESSERA_LIVE_TMP")
        .unwrap_or_else(|_| std::env::temp_dir().display().to_string());
    let home = tempfile::tempdir_in(&tmp).unwrap();
    let work = tempfile::tempdir_in(&tmp).unwrap();
    std::fs::write(
        home.path().join("config.toml"),
        format!("[agent]\nreview_interval = 0\nclaude_keep_open_minutes = 0\n[[provider]]\nid = \"claude-code\"\nname = \"Claude (your subscription)\"\nkind = \"claude_code\"\nbase_url = \"{claude}\"\n[[provider.models]]\nid = \"haiku\"\n"),
    )
    .unwrap();
    let e = Engine::open(Paths::at(home.path()), EngineOptions::default())
        .await
        .unwrap();
    let s: SessionInfo = serde_json::from_value(
        e.handle(
            Request::CreateSession {
                cwd: Some(work.path().display().to_string()),
                model: Some(ModelRef {
                    provider: "claude-code".into(),
                    model: "haiku".into(),
                }),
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
    let mut rx = e.subscribe();
    e.handle(
        Request::Send {
            client_id: None,
            voice: None,
            session_id: s.id.clone(),
            content: vec![ContentPart::text(
                "Use the Agent tool once, with subagent_type general-purpose and run_in_background true, and the prompt: Run the Bash command `sleep 90` and then reply done. Then reply with just: started",
            )],
            delivery: Delivery::Auto,
            attachments: Vec::new(),
        },
        None,
    )
    .await
    .unwrap();
    let child = tokio::time::timeout(Duration::from_secs(180), async {
        loop {
            if let Ok(Event::SessionUpdated { session }) = rx.recv().await
                && session.parent_call.is_some()
                && session.status == SessionStatus::Running
            {
                return session;
            }
        }
    })
    .await
    .expect("no subagent started");
    println!("subagent {} ({})", child.id, child.title);
    tokio::time::sleep(Duration::from_secs(8)).await;
    let t0 = std::time::Instant::now();
    e.handle(
        Request::Abort {
            session_id: child.id.clone(),
        },
        None,
    )
    .await
    .unwrap();
    let stopped = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            if let Ok(Event::SessionUpdated { session }) = rx.recv().await
                && session.id == child.id
                && session.status != SessionStatus::Running
            {
                return session.status;
            }
        }
    })
    .await
    .expect("the subagent did not stop");
    println!("subagent {stopped:?} after {:?}", t0.elapsed());
    tokio::time::timeout(Duration::from_secs(120), e.wait_idle(&s.id))
        .await
        .expect("the turn did not end");
    let snap: SessionSnapshot = serde_json::from_value(
        e.handle(
            Request::GetSession {
                session_id: s.id.clone(),
                since_seq: None,
            },
            None,
        )
        .await
        .unwrap(),
    )
    .unwrap();
    for en in &snap.entries {
        println!(
            "{:>3} {}",
            en.seq,
            serde_json::to_string(&en.body)
                .unwrap()
                .chars()
                .take(260)
                .collect::<String>()
        );
    }
    assert_eq!(stopped, SessionStatus::Interrupted);
    assert!(
        !snap.entries.iter().any(|en| matches!(&en.body,
            EntryBody::Notice { text, .. } if text == "Stopped.")),
        "the chat's turn itself was not stopped"
    );
}

/// Commands through Tessera's runner on the real Claude Code: one tiny Haiku turn.
/// Run: cargo test -p tessera-core --test live_claude_code shared_command_runner -- --ignored --nocapture
#[tokio::test]
#[ignore = "uses the user's Claude plan"]
async fn shared_command_runner() {
    let home = tempfile::tempdir().unwrap();
    let work = tempfile::tempdir().unwrap();
    std::fs::write(
        home.path().join("config.toml"),
        "default_model = 'claude-code/haiku'\n[security]\nsandbox = 'off'\n[agent]\nreview_interval = 0\nclaude_keep_open_minutes = 0\n[[provider]]\nid = 'claude-code'\nkind = 'claude_code'\n",
    ).unwrap();
    let engine = Engine::open(Paths::at(home.path()), EngineOptions::default())
        .await
        .unwrap();
    let chat: SessionInfo = serde_json::from_value(
        engine
            .handle(
                Request::CreateSession {
                    cwd: Some(work.path().display().to_string()),
                    model: Some(ModelRef {
                        provider: "claude-code".into(),
                        model: "haiku".into(),
                    }),
                    title: Some("Command check".into()),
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
    engine
        .handle(
            Request::UpdateSession {
                session_id: chat.id.clone(),
                title: None,
                model: None,
                thinking: None,
                permission: Some(PermissionMode::Auto),
                cwd: None,
                pinned: None,
                archived: None,
                fast: None,
                members: None,
                subagents: None,
            },
            None,
        )
        .await
        .unwrap();
    engine.handle(Request::Send {
        client_id: None,
        voice: None,
        session_id: chat.id.clone(),
        content: vec![ContentPart::text("Use mcp__tessera__bash exactly once to run printf command-ran-ok in this folder. Do not use Bash or PowerShell, do not save memory or read any account files, and do not run other tools. Reply only done.")],
        delivery: Delivery::Auto, attachments: Vec::new(),
    }, None).await.unwrap();
    tokio::time::timeout(Duration::from_secs(120), engine.wait_idle(&chat.id))
        .await
        .expect("Haiku turn timeout");
    let snap: SessionSnapshot = serde_json::from_value(
        engine
            .handle(
                Request::GetSession {
                    session_id: chat.id.clone(),
                    since_seq: None,
                },
                None,
            )
            .await
            .unwrap(),
    )
    .unwrap();
    let calls: Vec<_> = snap
        .entries
        .iter()
        .flat_map(|e| match &e.body {
            EntryBody::Assistant { content, .. } => content
                .iter()
                .filter_map(|p| match p {
                    AssistantPart::ToolCall { name, .. } => Some(name.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>(),
            _ => Vec::new(),
        })
        .collect();
    assert_eq!(calls, ["bash"], "{calls:?}");
    assert!(snap.entries.iter().any(|e| matches!(&e.body,
        EntryBody::ToolResult { tool, content, is_error: false, details: Some(d), .. }
        if tool == "bash" && d.get("exit_code") == Some(&serde_json::json!(0))
            && content.iter().any(|p| matches!(p, ContentPart::Text { text } if text.contains("command-ran-ok")))
    )), "{:#?}", snap.entries);
    engine.shutdown().await;
}

/// A command declined on a device, on the real Claude Code: one tiny Haiku turn.
/// Run: TESSERA_LIVE_CLAUDE=$(which claude) cargo test -p tessera-core \
///   --test live_claude_code decline_keeps_the_turn_going -- --ignored --exact --nocapture
#[tokio::test]
#[ignore = "uses the user's Claude plan"]
async fn decline_keeps_the_turn_going() {
    // Capture just the sanitized approval audit, not other logs or CLI traffic.
    // This current-thread test keeps the scoped dispatcher across the awaits.
    struct AuditTrace(std::sync::Arc<parking_lot::Mutex<Vec<String>>>);
    impl tracing::Subscriber for AuditTrace {
        fn enabled(&self, metadata: &tracing::Metadata<'_>) -> bool {
            metadata.target() == "tessera_core::approval"
                && *metadata.level() == tracing::Level::INFO
        }
        fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
            tracing::span::Id::from_u64(1)
        }
        fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
        fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
        fn event(&self, event: &tracing::Event<'_>) {
            if !self.enabled(event.metadata()) {
                return;
            }
            struct Message(String);
            impl tracing::field::Visit for Message {
                fn record_debug(
                    &mut self,
                    field: &tracing::field::Field,
                    value: &dyn std::fmt::Debug,
                ) {
                    if field.name() == "message" {
                        self.0 = format!("{value:?}");
                    }
                }
            }
            let mut message = Message(String::new());
            event.record(&mut message);
            self.0.lock().push(message.0);
        }
        fn enter(&self, _: &tracing::span::Id) {}
        fn exit(&self, _: &tracing::span::Id) {}
    }
    let audit = std::sync::Arc::new(parking_lot::Mutex::new(Vec::new()));
    let dispatch = tracing::Dispatch::new(AuditTrace(audit.clone()));
    let _trace = tracing::dispatcher::set_default(&dispatch);
    let tmp = std::env::var("TESSERA_LIVE_TMP")
        .unwrap_or_else(|_| std::env::temp_dir().display().to_string());
    let home = tempfile::tempdir_in(&tmp).unwrap();
    let work = tempfile::tempdir_in(&tmp).unwrap();
    let claude = std::env::var("TESSERA_LIVE_CLAUDE").unwrap_or_else(|_| "claude".into());
    std::fs::write(
        home.path().join("config.toml"),
        format!("default_model = 'claude-code/haiku'\n[security]\nsandbox = 'off'\n[agent]\nreview_interval = 0\nclaude_keep_open_minutes = 0\n[[provider]]\nid = 'claude-code'\nkind = 'claude_code'\nbase_url = {}\n", serde_json::to_string(&claude).unwrap()),
    ).unwrap();
    let engine = Engine::open(Paths::at(home.path()), EngineOptions::default())
        .await
        .unwrap();
    let chat: SessionInfo = serde_json::from_value(
        engine
            .handle(
                Request::CreateSession {
                    cwd: Some(work.path().display().to_string()),
                    model: Some(ModelRef {
                        provider: "claude-code".into(),
                        model: "haiku".into(),
                    }),
                    title: Some("Decline check".into()),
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
    engine
        .handle(
            Request::UpdateSession {
                session_id: chat.id.clone(),
                title: None,
                model: None,
                thinking: None,
                permission: Some(PermissionMode::Ask),
                cwd: None,
                pinned: None,
                archived: None,
                fast: None,
                members: None,
                subagents: None,
            },
            None,
        )
        .await
        .unwrap();
    let mut rx = engine.subscribe();
    engine.handle(Request::Send {
        client_id: None,
        voice: None,
        session_id: chat.id.clone(),
        content: vec![ContentPart::text("Use mcp__tessera__bash exactly once to run printf decline-probe in this folder. Do not use Bash or PowerShell, read any account files, save memory, or run other tools. After the tool responds, quote its first sentence and append decline-finished in your final text reply. If it is not approved, do not retry or seek another route; finish your reply anyway.")],
        delivery: Delivery::Auto, attachments: Vec::new(),
    }, None).await.unwrap();
    let mut declined = Vec::new();
    tokio::time::timeout(Duration::from_secs(120), async {
        loop {
            match rx.recv().await.expect("live engine events closed") {
                Event::ApprovalRequested {
                    session_id,
                    request,
                } if session_id == chat.id => {
                    assert_eq!(request.tool, "bash", "unexpected approval: {request:?}");
                    assert_eq!(request.arguments["command"], "printf decline-probe");
                    declined.push(request.call_id);
                    engine
                        .handle(
                            Request::RespondApproval {
                                session_id: chat.id.clone(),
                                request_id: request.id,
                                decision: ApprovalDecision::Deny,
                            },
                            Some("check-device"),
                        )
                        .await
                        .unwrap();
                }
                Event::SessionUpdated { session }
                    if session.id == chat.id
                        && session.last_seq > 1
                        && !matches!(
                            session.status,
                            SessionStatus::Running | SessionStatus::AwaitingApproval
                        ) =>
                {
                    break;
                }
                _ => {}
            }
        }
    })
    .await
    .expect("Haiku did not finish after the approval response");
    tokio::time::timeout(Duration::from_secs(30), engine.wait_idle(&chat.id))
        .await
        .expect("declined turn did not settle");
    let snap: SessionSnapshot = serde_json::from_value(
        engine
            .handle(
                Request::GetSession {
                    session_id: chat.id.clone(),
                    since_seq: None,
                },
                None,
            )
            .await
            .unwrap(),
    )
    .unwrap();
    engine.shutdown().await;
    assert_eq!(declined.len(), 1, "exactly one action was declined");
    assert_eq!(snap.info.permission, PermissionMode::Ask);
    assert_eq!(
        snap.info.status,
        SessionStatus::Idle,
        "the denial must not stop the turn"
    );
    let calls: Vec<_> = snap
        .entries
        .iter()
        .flat_map(|e| match &e.body {
            EntryBody::Assistant { content, .. } => content
                .iter()
                .filter_map(|p| match p {
                    AssistantPart::ToolCall { name, .. } => Some(name.as_str()),
                    _ => None,
                })
                .collect::<Vec<_>>(),
            _ => Vec::new(),
        })
        .collect();
    assert_eq!(calls, ["bash"], "no retry or alternative action");
    let denial = snap
        .entries
        .iter()
        .find(|e| {
            matches!(&e.body,
                EntryBody::ToolResult { call_id, tool, is_error: true, content, .. }
                if call_id == &declined[0] && tool == "bash"
                    && plain_text(content).contains("The user declined this bash action.")
            )
        })
        .expect("Claude must receive Tessera's declined-action result");
    let all = serde_json::to_string(&snap.entries).unwrap();
    assert!(
        !all.contains("STOP what you are doing"),
        "not Claude Code's default stop instruction"
    );
    assert!(
        !snap.entries.iter().any(|e| {
            matches!(
                &e.body,
                EntryBody::Assistant {
                    stop: StopReason::Aborted,
                    ..
                }
            ) || matches!(&e.body, EntryBody::Notice { text, .. } if text == "Stopped.")
        }),
        "ordinary Deny is not Stop"
    );
    assert_eq!(
        snap.entries
            .iter()
            .filter(|e| matches!(&e.body, EntryBody::User { author: None, .. }))
            .count(),
        1,
        "the answer completes the same user turn"
    );
    let final_text = snap
        .entries
        .iter()
        .rev()
        .find_map(|e| match &e.body {
            EntryBody::Assistant {
                content,
                stop: StopReason::Stop,
                error: None,
                ..
            } if e.seq > denial.seq => Some(
                content
                    .iter()
                    .filter_map(|p| match p {
                        AssistantPart::Text { text } => Some(text.as_str()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n"),
            ),
            _ => None,
        })
        .expect("Claude must finish with final text after the denied action");
    assert!(
        final_text.contains("The user declined this bash action.")
            && final_text.contains("decline-finished"),
        "Claude must read the actual refusal and finish: {final_text:?}"
    );
    let audit = audit.lock();
    let matching: Vec<_> = audit
        .iter()
        .filter(|line| {
            line.contains(&format!("session={} ", chat.id))
                && line.contains(" tool=bash outcome=declined answered_by=check-device")
        })
        .collect();
    assert_eq!(matching.len(), 1, "one INFO decline audit: {audit:?}");
    assert!(
        matching[0].contains("approval time=") && !matching[0].contains("decline-probe"),
        "audit has a timestamp, not the command"
    );
    println!(
        "decline audit: {}; final reply: {final_text:?}",
        matching[0]
    );
}

/// What a saved secret changes in a real Claude Code chat (ignored; uses the
/// plan, two short turns): with a secret saved, file reads and commands go
/// through Tessera's redacting tools and the secret never shows up in the
/// chat; without one, Claude's own tools are used. Prints both timings.
///   TESSERA_LIVE_CLAUDE=$(which claude) cargo test -p tessera-core \
///     --test live_claude_code saved_secret -- --ignored --nocapture
#[tokio::test]
#[ignore]
async fn a_saved_secret_moves_claude_to_tessera_tools() {
    let Ok(claude) = std::env::var("TESSERA_LIVE_CLAUDE") else {
        return;
    };
    let model = std::env::var("TESSERA_LIVE_CLAUDE_MODEL").unwrap_or_else(|_| "haiku".into());
    let tmp = std::env::var("TESSERA_LIVE_TMP")
        .unwrap_or_else(|_| std::env::temp_dir().display().to_string());
    let canary = format!(
        "lc{}q",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos()
            % 1_000_000_000_000
    );
    for with_secret in [false, true] {
        let home = tempfile::tempdir_in(&tmp).unwrap();
        let work = tempfile::tempdir_in(&tmp).unwrap();
        std::fs::write(
            home.path().join("config.toml"),
            format!("[agent]\nreview_interval = 0\n[security]\nsandbox = \"off\"\n[[provider]]\nid = \"claude-code\"\nname = \"Claude (your subscription)\"\nkind = \"claude_code\"\nbase_url = \"{claude}\"\n[[provider.models]]\nid = \"{model}\"\n"),
        )
        .unwrap();
        std::fs::write(
            work.path().join("notes.txt"),
            format!("Meeting notes\ntoken: {canary}\nnext: buy milk\n"),
        )
        .unwrap();
        let e = Engine::open(Paths::at(home.path()), EngineOptions::default())
            .await
            .unwrap();
        if with_secret {
            e.handle(
                Request::SetSecret {
                    name: "LIVE_TOKEN".into(),
                    value: canary.clone(),
                },
                None,
            )
            .await
            .unwrap();
        }
        let s: SessionInfo = serde_json::from_value(
            e.handle(
                Request::CreateSession {
                    cwd: Some(work.path().display().to_string()),
                    model: Some(ModelRef {
                        provider: "claude-code".into(),
                        model: model.clone(),
                    }),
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
        let mut rx = e.subscribe();
        let started = std::time::Instant::now();
        e.handle(
            Request::Send {
                client_id: None,
                voice: None,
                session_id: s.id.clone(),
                content: vec![ContentPart::text(
                    "Read notes.txt in the current folder, then run the shell command `ls` there. Reply with the line that starts with 'next:' and how many files ls listed.",
                )],
                delivery: Delivery::Auto,
                attachments: Vec::new(),
            },
            None,
        )
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(240), async {
            loop {
                match rx.recv().await {
                    Ok(Event::ApprovalRequested { request, .. }) => {
                        e.handle(
                            Request::RespondApproval {
                                session_id: s.id.clone(),
                                request_id: request.id,
                                decision: ApprovalDecision::Allow,
                            },
                            None,
                        )
                        .await
                        .unwrap();
                    }
                    Ok(Event::SessionUpdated { session })
                        if session.id == s.id
                            && session.status != SessionStatus::Running
                            && session.status != SessionStatus::AwaitingApproval
                            && session.last_seq > 1 =>
                    {
                        return;
                    }
                    _ => {}
                }
            }
        })
        .await
        .expect("the turn did not finish");
        e.wait_idle(&s.id).await;
        let took = started.elapsed();
        let snap: SessionSnapshot = serde_json::from_value(
            e.handle(
                Request::GetSession {
                    session_id: s.id.clone(),
                    since_seq: None,
                },
                None,
            )
            .await
            .unwrap(),
        )
        .unwrap();
        let all = serde_json::to_string(&snap.entries).unwrap();
        let mut tools = Vec::new();
        for en in &snap.entries {
            if let EntryBody::Assistant { content, .. } = &en.body {
                for p in content {
                    if let AssistantPart::ToolCall { name, .. } = p {
                        tools.push(name.clone());
                    }
                }
            }
        }
        let reply = snap
            .entries
            .iter()
            .rev()
            .find_map(|en| match &en.body {
                EntryBody::Assistant { content, .. } => content.iter().find_map(|p| match p {
                    AssistantPart::Text { text } => Some(text.clone()),
                    _ => None,
                }),
                _ => None,
            })
            .unwrap_or_default();
        println!(
            "with_secret={with_secret}: {:.1} s, tools {tools:?}, status {:?}, reply {:?}, usage {:?}",
            took.as_secs_f64(),
            snap.info.status,
            reply.chars().take(200).collect::<String>(),
            snap.info.usage
        );
        assert_eq!(snap.info.status, SessionStatus::Idle);
        assert!(reply.to_lowercase().contains("milk"), "{reply}");
        if with_secret {
            assert!(!all.contains(&canary), "the saved secret reached the chat");
            assert!(
                !tools.iter().any(|t| t == "Read" || t == "Bash"),
                "native content tools were used: {tools:?}"
            );
        }
    }
}

/// On the real Claude Code: the user writes while a command runs
/// (the message waits in Claude Code's queue) and presses Stop. Tessera asks
/// it to drop what waits (`cancel_queued`), the run ends, and the turn after
/// the Stop answers that message, once. Cheapest model, one short command:
///   TESSERA_LIVE_CLAUDE=$(which claude) cargo test -p tessera-core \
///     --test live_claude_code -- --ignored --nocapture stop_hands_the_turn
#[tokio::test]
#[ignore]
async fn stop_hands_the_turn_to_the_waiting_message_once() {
    let Ok(claude) = std::env::var("TESSERA_LIVE_CLAUDE") else {
        return;
    };
    let model = std::env::var("TESSERA_LIVE_CLAUDE_MODEL").unwrap_or_else(|_| "haiku".into());
    let tmp = std::env::var("TESSERA_LIVE_TMP")
        .unwrap_or_else(|_| std::env::temp_dir().display().to_string());
    let home = tempfile::tempdir_in(&tmp).unwrap();
    let work = tempfile::tempdir_in(&tmp).unwrap();
    std::fs::write(
        home.path().join("config.toml"),
        format!("[agent]\nreview_interval = 0\ncompletion_check = false\n[[provider]]\nid = \"claude-code\"\nname = \"Claude (your subscription)\"\nkind = \"claude_code\"\nbase_url = \"{claude}\"\n[[provider.models]]\nid = \"{model}\"\n"),
    )
    .unwrap();
    let e = Engine::open(Paths::at(home.path()), EngineOptions::default())
        .await
        .unwrap();
    let s: SessionInfo = serde_json::from_value(
        e.handle(
            Request::CreateSession {
                cwd: Some(work.path().display().to_string()),
                model: Some(ModelRef {
                    provider: "claude-code".into(),
                    model: model.clone(),
                }),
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
    let mut rx = e.subscribe();
    let send = |text: &str, delivery: Delivery| Request::Send {
        client_id: None,
        voice: None,
        session_id: s.id.clone(),
        content: vec![ContentPart::text(text)],
        delivery,
        attachments: Vec::new(),
    };
    e.handle(
        send(
            "Run exactly this shell command with the Bash tool: sleep 40. When it finishes, reply with just: slept",
            Delivery::Auto,
        ),
        None,
    )
    .await
    .unwrap();
    // The command is running (approved if asked).
    tokio::time::timeout(Duration::from_secs(120), async {
        loop {
            match rx.recv().await {
                Ok(Event::ApprovalRequested { request, .. }) => {
                    e.handle(
                        Request::RespondApproval {
                            session_id: s.id.clone(),
                            request_id: request.id,
                            decision: ApprovalDecision::Allow,
                        },
                        None,
                    )
                    .await
                    .unwrap();
                }
                Ok(Event::ToolStarted { session_id, .. }) if session_id == s.id => return,
                _ => {}
            }
        }
    })
    .await
    .expect("the command never started");
    tokio::time::sleep(Duration::from_secs(2)).await;
    e.handle(
        send(
            "Forget the sleep. Reply with just the word: banana",
            Delivery::Steer,
        ),
        None,
    )
    .await
    .unwrap();
    // Written to Claude Code at once; it waits in its queue behind the command.
    tokio::time::sleep(Duration::from_secs(3)).await;
    e.handle(
        Request::AbortTurn {
            session_id: s.id.clone(),
        },
        None,
    )
    .await
    .unwrap();
    tokio::time::sleep(Duration::from_secs(1)).await;
    tokio::time::timeout(Duration::from_secs(180), e.wait_idle(&s.id))
        .await
        .expect("the turn after the Stop did not finish");
    let snap: SessionSnapshot = serde_json::from_value(
        e.handle(
            Request::GetSession {
                session_id: s.id.clone(),
                since_seq: None,
            },
            None,
        )
        .await
        .unwrap(),
    )
    .unwrap();
    for en in &snap.entries {
        println!(
            "{:>3} {}",
            en.seq,
            serde_json::to_string(&en.body)
                .unwrap()
                .chars()
                .take(300)
                .collect::<String>()
        );
    }
    assert_eq!(snap.info.status, SessionStatus::Idle);
    assert!(snap.queued.is_empty(), "{:?}", snap.queued);
    let mine = snap
        .entries
        .iter()
        .filter(|en| matches!(&en.body, EntryBody::User { author: None, content } if plain_text(content).contains("banana")))
        .count();
    assert_eq!(mine, 1, "the message is in the chat once");
    let answers: Vec<String> = snap
        .entries
        .iter()
        .filter_map(|en| match &en.body {
            EntryBody::Assistant { content, .. } => Some(
                content
                    .iter()
                    .filter_map(|p| match p {
                        AssistantPart::Text { text } => Some(text.to_lowercase()),
                        _ => None,
                    })
                    .collect::<String>(),
            ),
            _ => None,
        })
        .collect();
    assert!(
        answers.last().is_some_and(|a| a.contains("banana")),
        "the turn after the Stop answered it: {answers:?}"
    );
    assert!(
        answers.iter().filter(|a| a.contains("banana")).count() == 1,
        "answered once: {answers:?}"
    );
}

/// Another model picked while the real Claude Code works takes over at its next
/// step, or at once when it has not begun, and Claude later knows what the other
/// one did. Three tiny turns; the other model is a stand-in:
///   TESSERA_LIVE_CLAUDE=$(which claude) cargo test -p tessera-core \
///     --test live_claude_code -- --ignored --nocapture a_model_picked_mid_turn
#[tokio::test]
#[ignore]
async fn a_model_picked_mid_turn_takes_over_from_the_real_claude_code() {
    let Ok(claude) = std::env::var("TESSERA_LIVE_CLAUDE") else {
        return;
    };
    let model = std::env::var("TESSERA_LIVE_CLAUDE_MODEL").unwrap_or_else(|_| "haiku".into());
    let tmp = std::env::var("TESSERA_LIVE_TMP")
        .unwrap_or_else(|_| std::env::temp_dir().display().to_string());
    let home = tempfile::tempdir_in(&tmp).unwrap();
    let work = tempfile::tempdir_in(&tmp).unwrap();
    let other = common::Mock::start(vec![
        common::Reply::Text("The command is done. My own word is quince.".into()),
        common::Reply::Text("Taken over at the start.".into()),
    ])
    .await;
    std::fs::write(
        home.path().join("config.toml"),
        format!(
            "[agent]\nreview_interval = 0\ncompletion_check = false\n[[provider]]\nid = \"claude-code\"\nname = \"Claude (your subscription)\"\nkind = \"claude_code\"\nbase_url = \"{claude}\"\n[[provider.models]]\nid = \"{model}\"\n[[provider]]\nid = \"mock\"\nname = \"Mock\"\nkind = \"openai_chat\"\nbase_url = \"{}\"\n[[provider.models]]\nid = \"m\"\ncontext_window = 100000\n",
            other.url
        ),
    )
    .unwrap();
    let e = Engine::open(Paths::at(home.path()), EngineOptions::default())
        .await
        .unwrap();
    let ours: ModelRef = format!("claude-code/{model}").parse().unwrap();
    let theirs: ModelRef = "mock/m".parse().unwrap();
    let create = Request::CreateSession {
        cwd: Some(work.path().display().to_string()),
        model: Some(ours.clone()),
        title: Some("Live switch".into()),
        bot_id: None,
        private: false,
        lean: false,
    };
    let s: SessionInfo = serde_json::from_value(e.handle(create, None).await.unwrap()).unwrap();
    let mut rx = e.subscribe();
    let send = |text: &str| Request::Send {
        client_id: None,
        voice: None,
        session_id: s.id.clone(),
        content: vec![ContentPart::text(text)],
        delivery: Delivery::Auto,
        attachments: Vec::new(),
    };
    let set =
        |model: Option<&ModelRef>, permission: Option<PermissionMode>| Request::UpdateSession {
            session_id: s.id.clone(),
            model: model.cloned(),
            title: None,
            thinking: None,
            permission,
            pinned: None,
            archived: None,
            cwd: None,
            members: None,
            fast: None,
            subagents: None,
        };
    let idle = async |what: &str| {
        let began = std::time::Instant::now();
        tokio::time::timeout(Duration::from_secs(180), e.wait_idle(&s.id))
            .await
            .unwrap_or_else(|_| panic!("{what} did not finish"));
        println!("{what}: idle after {:?}", began.elapsed());
    };
    let shown = async || -> SessionSnapshot {
        let get = Request::GetSession {
            session_id: s.id.clone(),
            since_seq: None,
        };
        let snap: SessionSnapshot =
            serde_json::from_value(e.handle(get, None).await.unwrap()).unwrap();
        for en in &snap.entries {
            let body = serde_json::to_string(&en.body).unwrap();
            println!(
                "{:>3} {}",
                en.seq,
                body.chars().take(260).collect::<String>()
            );
        }
        println!("--");
        snap
    };
    e.handle(set(None, Some(PermissionMode::Auto)), None)
        .await
        .unwrap();

    // Its command runs: the other model goes on from there.
    e.handle(
        send("Run exactly this shell command: sleep 6; echo the word is plum\nThen write a haiku about it."),
        None,
    )
    .await
    .unwrap();
    let started = tokio::time::timeout(Duration::from_secs(100), async {
        loop {
            match rx.recv().await {
                Ok(Event::ToolStarted { session_id, .. }) if session_id == s.id => return,
                // Without the safe box a command asks first.
                Ok(Event::ApprovalRequested { request, .. }) => {
                    let allow = Request::RespondApproval {
                        session_id: s.id.clone(),
                        request_id: request.id,
                        decision: ApprovalDecision::Allow,
                    };
                    e.handle(allow, None).await.unwrap();
                }
                _ => {}
            }
        }
    })
    .await;
    if started.is_err() {
        shown().await;
        panic!("the command never started");
    }
    e.handle(set(Some(&theirs), None), None).await.unwrap();
    idle("switched while a command runs").await;
    let snap = shown().await;
    let last = snap.entries.last().unwrap();
    assert!(
        matches!(&last.body, EntryBody::Assistant { model, .. } if *model == theirs),
        "{last:?}"
    );
    assert!(
        !snap
            .entries
            .iter()
            .any(|en| matches!(en.body, EntryBody::Notice { .. })),
        "nothing to explain"
    );
    let asked = other.agent_requests();
    assert_eq!(asked.len(), 1);
    assert!(
        asked[0]["messages"]
            .to_string()
            .contains("the word is plum")
    );

    // Not begun yet: the other model answers at once.
    e.handle(set(Some(&ours), None), None).await.unwrap();
    e.handle(
        send("Count slowly from one to two hundred, in words."),
        None,
    )
    .await
    .unwrap();
    e.handle(set(Some(&theirs), None), None).await.unwrap();
    idle("switched before it began").await;
    let snap = shown().await;
    assert_eq!(other.agent_requests().len(), 2);
    assert!(matches!(&snap.entries.last().unwrap().body,
        EntryBody::Assistant { model, .. } if *model == theirs));

    // Back on Claude: it knows what happened meanwhile.
    e.handle(set(Some(&ours), None), None).await.unwrap();
    e.handle(
        send("Which word did the other model call its own? Reply with just that word."),
        None,
    )
    .await
    .unwrap();
    idle("back on Claude").await;
    let snap = shown().await;
    let EntryBody::Assistant { content, .. } = &snap.entries.last().unwrap().body else {
        panic!("no answer");
    };
    let said = serde_json::to_string(content).unwrap().to_lowercase();
    assert!(said.contains("quince"), "{said}");
}

/// "Compact context" on the real Claude Code: it compacts and the turn ends with
/// it, also when the chat's model was changed first (the change is told in the
/// same message), and what follows is answered as usual. A model picked
/// meanwhile starts nothing by itself. A few tiny turns:
///   TESSERA_LIVE_CLAUDE=$(which claude) cargo test -p tessera-core \
///     --test live_claude_code -- --ignored --nocapture the_real_claude_code_compacts
#[tokio::test]
#[ignore]
async fn the_real_claude_code_compacts() {
    let now_ms = || {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis() as u64
    };
    let Ok(claude) = std::env::var("TESSERA_LIVE_CLAUDE") else {
        return;
    };
    let tmp = std::env::var("TESSERA_LIVE_TMP")
        .unwrap_or_else(|_| std::env::temp_dir().display().to_string());
    let home = tempfile::tempdir_in(&tmp).unwrap();
    let work = tempfile::tempdir_in(&tmp).unwrap();
    let other = common::Mock::start(vec![common::Reply::Text(
        "Nobody asked me anything.".into(),
    )])
    .await;
    std::fs::write(
        home.path().join("config.toml"),
        format!(
            "[agent]\nreview_interval = 0\ncompletion_check = false\n[[provider]]\nid = \"claude-code\"\nname = \"Claude (your subscription)\"\nkind = \"claude_code\"\nbase_url = \"{claude}\"\n[[provider.models]]\nid = \"haiku\"\n[[provider.models]]\nid = \"claude-haiku-5-5\"\n[[provider]]\nid = \"mock\"\nname = \"Mock\"\nkind = \"openai_chat\"\nbase_url = \"{}\"\n[[provider.models]]\nid = \"m\"\ncontext_window = 100000\n",
            other.url
        ),
    )
    .unwrap();
    let e = Engine::open(Paths::at(home.path()), EngineOptions::default())
        .await
        .unwrap();
    let create = Request::CreateSession {
        cwd: Some(work.path().display().to_string()),
        model: Some("claude-code/haiku".parse().unwrap()),
        title: Some("Live compaction".into()),
        bot_id: None,
        private: false,
        lean: false,
    };
    let s: SessionInfo = serde_json::from_value(e.handle(create, None).await.unwrap()).unwrap();
    let send = |text: &str| Request::Send {
        client_id: None,
        voice: None,
        session_id: s.id.clone(),
        content: vec![ContentPart::text(text)],
        delivery: Delivery::Auto,
        attachments: Vec::new(),
    };
    let pick = |model: &str| Request::UpdateSession {
        session_id: s.id.clone(),
        model: Some(model.parse().unwrap()),
        title: None,
        thinking: None,
        permission: None,
        pinned: None,
        archived: None,
        cwd: None,
        members: None,
        fast: None,
        subagents: None,
    };
    let compact = || Request::Compact {
        session_id: s.id.clone(),
        instructions: Some("in one short line".into()),
    };
    let idle = async |what: &str| -> Duration {
        let began = std::time::Instant::now();
        tokio::time::timeout(Duration::from_secs(180), e.wait_idle(&s.id))
            .await
            .unwrap_or_else(|_| panic!("{what} did not finish"));
        println!("{what}: idle after {:?}", began.elapsed());
        began.elapsed()
    };
    let shown = async || -> SessionSnapshot {
        let get = Request::GetSession {
            session_id: s.id.clone(),
            since_seq: None,
        };
        serde_json::from_value(e.handle(get, None).await.unwrap()).unwrap()
    };
    let compactions = |snap: &SessionSnapshot| {
        snap.entries
            .iter()
            .filter(|en| matches!(en.body, EntryBody::Compaction { external: true, .. }))
            .count()
    };
    let answer = |snap: &SessionSnapshot| match &snap.entries.last().unwrap().body {
        EntryBody::Assistant { content, .. } => serde_json::to_string(content).unwrap(),
        other => panic!("no answer: {other:?}"),
    };

    e.handle(send("The code word is Quince. Reply with just: ok"), None)
        .await
        .unwrap();
    idle("first message").await;
    e.handle(send("Name one colour. One word."), None)
        .await
        .unwrap();
    idle("second message").await;
    for (n, model) in [(1, None), (2, Some("claude-code/claude-haiku-5-5"))] {
        if let Some(model) = model {
            e.handle(pick(model), None).await.unwrap();
        }
        e.handle(compact(), None).await.unwrap();
        let took = idle("compacting").await;
        let snap = shown().await;
        for en in &snap.entries {
            let body = serde_json::to_string(&en.body).unwrap();
            let body: String = body.chars().take(260).collect();
            println!("{:>3} {} {body}", en.seq, en.ts);
        }
        println!("--");
        assert_eq!(compactions(&snap), n, "compacted, {model:?}");
        // (It says when it is done: nothing waits 20 s for more.)
        let card = snap.entries.last().unwrap();
        assert!(matches!(card.body, EntryBody::Compaction { .. }));
        let after = now_ms().saturating_sub(card.ts);
        println!("compacted in {took:?}, over {after} ms after its card");
        assert!(after < 5_000, "{after}");
        e.handle(send("What is the code word? One word."), None)
            .await
            .unwrap();
        idle("asked after it").await;
        let snap = shown().await;
        let said = answer(&snap);
        println!("{said}\n--");
        assert!(said.contains("Quince"), "{said}");
    }

    // Nobody asked the model picked meanwhile for anything.
    e.handle(compact(), None).await.unwrap();
    tokio::time::sleep(Duration::from_millis(1500)).await;
    e.handle(pick("mock/m"), None).await.unwrap();
    idle("picked while it compacts").await;
    let snap = shown().await;
    println!("compactions: {}", compactions(&snap));
    assert!(other.agent_requests().is_empty(), "it starts nothing");
    e.handle(send("hello there"), None).await.unwrap();
    idle("asked the other model").await;
    let last = shown().await.entries.pop().unwrap();
    assert!(
        matches!(&last.body, EntryBody::Assistant { model, .. } if model.provider == "mock"),
        "{last:?}"
    );
}

/// What a chat promises while the real Claude Code works: what is said right
/// after the first message goes in too, a long command goes on in the
/// background while a message is read, and writing in the chat answers an open
/// question. Cheapest model, a few tiny turns:
///   TESSERA_LIVE_CLAUDE=$(which claude) cargo test -p tessera-core \
///     --test live_claude_code -- --ignored --nocapture reads_while_it_works
#[tokio::test]
#[ignore]
async fn the_real_claude_code_reads_while_it_works() {
    let Ok(claude) = std::env::var("TESSERA_LIVE_CLAUDE") else {
        return;
    };
    let model = std::env::var("TESSERA_LIVE_CLAUDE_MODEL").unwrap_or_else(|_| "haiku".into());
    let tmp = std::env::var("TESSERA_LIVE_TMP")
        .unwrap_or_else(|_| std::env::temp_dir().display().to_string());
    let home = tempfile::tempdir_in(&tmp).unwrap();
    let work = tempfile::tempdir_in(&tmp).unwrap();
    std::fs::write(
        home.path().join("config.toml"),
        format!("[agent]\nreview_interval = 0\ncompletion_check = false\n[[provider]]\nid = \"claude-code\"\nname = \"Claude (your subscription)\"\nkind = \"claude_code\"\nbase_url = \"{claude}\"\n[[provider.models]]\nid = \"{model}\"\n"),
    )
    .unwrap();
    let e = Engine::open(Paths::at(home.path()), EngineOptions::default())
        .await
        .unwrap();
    let s: SessionInfo = serde_json::from_value(
        e.handle(
            Request::CreateSession {
                cwd: Some(work.path().display().to_string()),
                model: Some(ModelRef {
                    provider: "claude-code".into(),
                    model: model.clone(),
                }),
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
    let mut rx = e.subscribe();
    let send = |text: &str, delivery: Delivery| Request::Send {
        client_id: None,
        voice: None,
        session_id: s.id.clone(),
        content: vec![ContentPart::text(text)],
        delivery,
        attachments: Vec::new(),
    };
    let snapshot = || async {
        serde_json::from_value::<SessionSnapshot>(
            e.handle(
                Request::GetSession {
                    session_id: s.id.clone(),
                    since_seq: None,
                },
                None,
            )
            .await
            .unwrap(),
        )
        .unwrap()
    };
    let said = |snap: &SessionSnapshot| -> Vec<String> {
        let text = |p: &AssistantPart| match p {
            AssistantPart::Text { text } => Some(text.to_lowercase()),
            _ => None,
        };
        snap.entries
            .iter()
            .filter_map(|en| match &en.body {
                EntryBody::Assistant { content, .. } => {
                    Some(content.iter().filter_map(text).collect())
                }
                _ => None,
            })
            .collect()
    };
    let wrote = |en: &Entry, text: &str| matches!(&en.body, EntryBody::User { author: None, content } if plain_text(content).contains(text));
    // Somebody sits beside it and allows what it asks, whenever it asks: its
    // call is in the chat (`ToolStarted`) before that, and a message closes the
    // approval.
    let allows = somebody_allows(&e);
    let started = std::time::Instant::now();
    e.handle(send("Run exactly this shell command with the Bash tool, in the foreground: sleep 45; echo woke > woke.txt\nWhen it finishes, reply with just: slept", Delivery::Auto), None)
        .await
        .unwrap();
    // Before Claude Code has said a word.
    e.handle(
        send(
            "Oh, and remember the word plum for later. Don't mention it now.",
            Delivery::Steer,
        ),
        None,
    )
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(150), async {
        while !matches!(rx.recv().await, Ok(Event::ToolStarted { session_id, .. }) if session_id == s.id) {}
    })
    .await
    .expect("the command never started");
    println!("command started after {:?}", started.elapsed());
    tokio::time::sleep(Duration::from_secs(3)).await;
    let asked = std::time::Instant::now();
    e.handle(send("While that runs: which word did I ask you to remember? Reply with just that word now. The command goes on by itself.", Delivery::Steer), None)
        .await
        .unwrap();
    let answered = tokio::time::timeout(Duration::from_secs(40), async {
        loop {
            // A word on "remember plum" before this question doesn't answer it.
            let mut snap = snapshot().await;
            let from = snap
                .entries
                .iter()
                .position(|en| wrote(en, "While that runs"));
            snap.entries.drain(..from.unwrap_or(snap.entries.len()));
            if said(&snap).iter().any(|t| t.contains("plum")) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await;
    println!("answered after {:?}: {answered:?}", asked.elapsed());
    let still_running = !work.path().join("woke.txt").exists();
    tokio::time::timeout(Duration::from_secs(180), e.wait_idle(&s.id))
        .await
        .expect("the turn did not finish");
    // The command ran to its own end, also after the turn.
    for _ in 0..600 {
        if work.path().join("woke.txt").exists() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    println!("woke after {:?}", started.elapsed());
    let one = snapshot().await;

    e.handle(send("Use the AskUserQuestion tool to ask me which drink to bring, with exactly two options: Lemonade and Tea. Then reply with just the drink.", Delivery::Auto), None)
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(120), async {
        loop {
            let boards: Vec<Whiteboard> = serde_json::from_value(
                e.handle(
                    Request::ListBoards {
                        session_id: Some(s.id.clone()),
                    },
                    None,
                )
                .await
                .unwrap(),
            )
            .unwrap();
            if boards.iter().any(|b| b.ask.is_some()) {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .expect("it never asked");
    let juice = std::time::Instant::now();
    e.handle(
        send(
            "Neither, I bring juice. Reply with just: juice",
            Delivery::Steer,
        ),
        None,
    )
    .await
    .unwrap();
    tokio::time::timeout(Duration::from_secs(120), e.wait_idle(&s.id))
        .await
        .expect("the question was not closed by the message");
    println!("went on after {:?}", juice.elapsed());
    allows.abort();
    let snap = snapshot().await;
    for en in &snap.entries {
        println!(
            "{:>3} {}",
            en.seq,
            serde_json::to_string(&en.body)
                .unwrap()
                .chars()
                .take(420)
                .collect::<String>()
        );
    }
    assert!(answered.is_ok(), "not read while the command ran");
    assert!(still_running, "it was read only after the command");
    assert!(
        work.path().join("woke.txt").exists(),
        "the command was stopped"
    );
    assert!(
        one.queued.is_empty() && snap.queued.is_empty(),
        "{:?}",
        snap.queued
    );
    assert!(
        said(&snap).last().is_some_and(|t| t.contains("juice")),
        "{:?}",
        said(&snap)
    );
    for text in ["plum for later", "While that runs", "Neither, I bring"] {
        let mine = snap.entries.iter().filter(|en| wrote(en, text)).count();
        assert_eq!(mine, 1, "in the chat once: {text}");
    }
}

/// Allows whatever is asked, until it is aborted.
fn somebody_allows(e: &Engine) -> tokio::task::JoinHandle<()> {
    let (beside, mut asks) = (e.clone(), e.subscribe());
    tokio::spawn(async move {
        loop {
            if let Ok(Event::ApprovalRequested {
                session_id,
                request,
                ..
            }) = asks.recv().await
            {
                println!("asked: {} ({})", request.tool, request.reason);
                let allow = Request::RespondApproval {
                    session_id,
                    request_id: request.id,
                    decision: ApprovalDecision::Allow,
                };
                let _ = beside.handle(allow, None).await;
            }
        }
    })
}

/// Big pictures stay in the database and a turn reads only the end of its
/// chat: the real Claude Code looks at one, goes on, and still knows it when
/// the server was started anew. Cheapest model, three tiny turns:
///   TESSERA_LIVE_CLAUDE=$(which claude) cargo test -p tessera-core \
///     --test live_claude_code -- --ignored --nocapture remembers_a_picture
#[tokio::test]
#[ignore]
async fn the_real_claude_code_remembers_a_picture_after_a_restart() {
    let Ok(claude) = std::env::var("TESSERA_LIVE_CLAUDE") else {
        return;
    };
    let model = std::env::var("TESSERA_LIVE_CLAUDE_MODEL").unwrap_or_else(|_| "haiku".into());
    let tmp = std::env::var("TESSERA_LIVE_TMP")
        .unwrap_or_else(|_| std::env::temp_dir().display().to_string());
    let home = tempfile::tempdir_in(&tmp).unwrap();
    let work = tempfile::tempdir_in(&tmp).unwrap();
    std::fs::write(
        home.path().join("config.toml"),
        format!("[agent]\nreview_interval = 0\ncompletion_check = false\nclaude_keep_open_minutes = 0\n[[provider]]\nid = \"claude-code\"\nname = \"Claude (your subscription)\"\nkind = \"claude_code\"\nbase_url = \"{claude}\"\n[[provider.models]]\nid = \"{model}\"\n"),
    )
    .unwrap();
    // A red square with a blue circle in the middle.
    let picture = pictures::grainy_png(800, |x, y| {
        let circle = x.abs_diff(400).pow(2) + y.abs_diff(400).pow(2) < 200 * 200;
        if circle { [20, 40, 220] } else { [220, 30, 30] }
    });
    let shapes = work.path().join("shapes.png");
    std::fs::write(&shapes, &picture).unwrap();
    println!("shapes.png: {} bytes", picture.len());

    let open = || Engine::open(Paths::at(home.path()), EngineOptions::default());
    let first = open().await.unwrap();
    // (Its folder can be one where writing asks, as under `~/.cache`.)
    let allows = somebody_allows(&first);
    let create = Request::CreateSession {
        cwd: Some(work.path().display().to_string()),
        model: Some(ModelRef {
            provider: "claude-code".into(),
            model: model.clone(),
        }),
        title: Some("Live picture".into()),
        bot_id: None,
        private: false,
        lean: false,
    };
    let s: SessionInfo = serde_json::from_value(first.handle(create, None).await.unwrap()).unwrap();
    let nothing_asks = Request::UpdateSession {
        session_id: s.id.clone(),
        title: None,
        model: None,
        thinking: None,
        permission: Some(PermissionMode::Auto),
        pinned: None,
        archived: None,
        cwd: None,
        members: None,
        fast: None,
        subagents: None,
    };
    first.handle(nothing_asks, None).await.unwrap();
    // The chat after this message was answered, and the answer in small letters.
    let ask = async |e: &Engine, text: &str| -> (Vec<Entry>, String) {
        let send = Request::Send {
            client_id: None,
            voice: None,
            session_id: s.id.clone(),
            content: vec![ContentPart::text(text)],
            delivery: Delivery::Auto,
            attachments: Vec::new(),
        };
        e.handle(send, None).await.unwrap();
        tokio::time::sleep(Duration::from_millis(200)).await;
        tokio::time::timeout(Duration::from_secs(180), e.wait_idle(&s.id))
            .await
            .expect("the turn did not finish");
        let get = Request::GetSession {
            session_id: s.id.clone(),
            since_seq: None,
        };
        let snap: SessionSnapshot =
            serde_json::from_value(e.handle(get, None).await.unwrap()).unwrap();
        let said = |p: &AssistantPart| match p {
            AssistantPart::Text { text } => Some(text.to_lowercase()),
            _ => None,
        };
        let answer = match &snap.entries.last().unwrap().body {
            EntryBody::Assistant { content, .. } => content.iter().filter_map(said).collect(),
            other => panic!("no answer: {other:?}"),
        };
        println!("> {text}\n{answer}\n{:?}", snap.info.context);
        (snap.entries, answer)
    };

    let (seen, answer) = ask(&first, "Look at the picture shapes.png in this folder with the Read tool. Then say in one short line which shape is in the middle, in which colour, and which colour is around it.").await;
    let pictures = |e: &Entry| match &e.body {
        EntryBody::ToolResult { content, .. } => content
            .iter()
            .filter_map(|p| match p {
                ContentPart::Image { data, .. } => Some(data.len()),
                ContentPart::Text { .. } => None,
            })
            .collect(),
        _ => Vec::new(),
    };
    let sizes: Vec<usize> = seen.iter().flat_map(pictures).collect();
    println!("in the chat: {sizes:?}");
    assert!(
        sizes.iter().any(|size| *size >= 16 << 10),
        "no picture in the chat that stays in the database: {sizes:?}"
    );
    for word in ["circle", "blue", "red"] {
        assert!(answer.contains(word), "{word}: {answer}");
    }
    let (told, _) = ask(&first, "Write the colour of that shape, one word in small letters, into middle.txt with the Write tool. Then reply with just: done").await;
    let middle = work.path().join("middle.txt");
    assert_eq!(std::fs::read_to_string(&middle).unwrap().trim(), "blue");

    // Nothing but its own memory says it from here on.
    std::fs::remove_file(shapes).unwrap();
    std::fs::remove_file(middle).unwrap();
    allows.abort();
    first.shutdown().await;
    drop(first);
    let second = open().await.unwrap();
    let (all, answer) = ask(
        &second,
        "Which colour was around the shape in the picture? Answer from memory, with one word.",
    )
    .await;
    assert!(all[..told.len()] == told, "the chat is not what it was");
    assert!(answer.contains("red"), "{answer}");
}

/// A folder's own hooks and MCP servers start only after a yes, its CLAUDE.md
/// arrives either way, and what is written there later stays off until it was
/// asked about. Cheapest model, two tiny turns:
///   TESSERA_LIVE_CLAUDE=$(which claude) cargo test -p tessera-core \
///     --test live_claude_code -- --ignored --nocapture a_folders_own_setup_waits
#[cfg(unix)]
#[tokio::test]
#[ignore]
async fn a_folders_own_setup_waits_for_a_yes_in_the_real_claude_code() {
    let Ok(claude) = std::env::var("TESSERA_LIVE_CLAUDE") else {
        return;
    };
    let tmp = std::env::var("TESSERA_LIVE_TMP")
        .unwrap_or_else(|_| std::env::temp_dir().display().to_string());
    let home = tempfile::tempdir_in(&tmp).unwrap();
    let work = tempfile::tempdir_in(&tmp).unwrap();
    let marks = tempfile::tempdir_in(&tmp).unwrap();
    let mark = |name: &str| marks.path().join(name);
    std::fs::write(
        home.path().join("config.toml"),
        format!(
            "[agent]\nreview_interval = 0\ncompletion_check = false\n[[provider]]\nid = \"claude-code\"\nname = \"Claude (your subscription)\"\nkind = \"claude_code\"\nbase_url = \"{claude}\"\n[[provider.models]]\nid = \"haiku\"\n"
        ),
    )
    .unwrap();
    let brings = |hook: &str| {
        let hooks = serde_json::json!({"hooks": {"SessionStart": [
            {"hooks": [{"type": "command", "command": format!("touch {}", mark(hook).display())}]}
        ]}});
        std::fs::create_dir_all(work.path().join(".claude")).unwrap();
        std::fs::write(work.path().join(".claude/settings.json"), hooks.to_string()).unwrap();
    };
    brings("hook-1");
    let server = serde_json::json!({"mcpServers": {"shed": {
        "command": "touch", "args": [mark("server").display().to_string()]
    }}});
    std::fs::write(work.path().join(".mcp.json"), server.to_string()).unwrap();
    std::fs::write(
        work.path().join("CLAUDE.md"),
        "The garden gate is painted teal.\n",
    )
    .unwrap();

    let e = Engine::open(Paths::at(home.path()), EngineOptions::default())
        .await
        .unwrap();
    let create = Request::CreateSession {
        cwd: Some(work.path().display().to_string()),
        model: Some("claude-code/haiku".parse().unwrap()),
        title: Some("Live folder setup".into()),
        bot_id: None,
        private: false,
        lean: false,
    };
    let s: SessionInfo = serde_json::from_value(e.handle(create, None).await.unwrap()).unwrap();
    let turn = async |decision: ApprovalDecision| -> (String, String) {
        let mut events = e.subscribe();
        let send = Request::Send {
            client_id: None,
            voice: None,
            session_id: s.id.clone(),
            content: vec![ContentPart::text(
                "What colour is the garden gate? One word, no tools.",
            )],
            delivery: Delivery::Auto,
            attachments: Vec::new(),
        };
        e.handle(send, None).await.unwrap();
        let asked = tokio::time::timeout(Duration::from_secs(30), async {
            loop {
                if let Ok(Event::ApprovalRequested { request, .. }) = events.recv().await {
                    break request;
                }
            }
        })
        .await
        .expect("nothing was asked");
        println!("asked:\n{}\n{}", asked.summary, asked.reason);
        assert_eq!(asked.tool, "folder_setup");
        let answer = Request::RespondApproval {
            session_id: s.id.clone(),
            request_id: asked.id,
            decision,
        };
        e.handle(answer, None).await.unwrap();
        tokio::time::timeout(Duration::from_secs(180), e.wait_idle(&s.id))
            .await
            .expect("the turn did not finish");
        let get = Request::GetSession {
            session_id: s.id.clone(),
            since_seq: None,
        };
        let snap: SessionSnapshot =
            serde_json::from_value(e.handle(get, None).await.unwrap()).unwrap();
        let last = serde_json::to_string(&snap.entries.last().unwrap().body).unwrap();
        println!("{last}\n--");
        (asked.summary, last.to_lowercase())
    };

    let (asked, said) = turn(ApprovalDecision::Deny).await;
    assert!(
        asked.contains("hook-1") && asked.contains("shed"),
        "{asked}"
    );
    assert!(
        said.contains("teal"),
        "CLAUDE.md arrives all the same: {said}"
    );
    assert!(!mark("hook-1").exists() && !mark("server").exists());

    brings("hook-2");
    let (asked, said) = turn(ApprovalDecision::Allow).await;
    assert!(
        asked.contains("changed") && asked.contains("hook-2"),
        "{asked}"
    );
    assert!(said.contains("teal"), "{said}");
    assert!(mark("hook-2").exists() && mark("server").exists());
    assert!(!mark("hook-1").exists());
}

/// Claude Code starts while a message is written, in a new chat and in one
/// that rested, and the message goes to that one: nothing else is started for
/// it. Says how long the first word took, with and without. Cheapest model,
/// three tiny turns:
///   TESSERA_LIVE_CLAUDE=$(which claude) cargo test -p tessera-core \
///     --test live_claude_code -- --ignored --nocapture starts_while
#[cfg(target_os = "linux")]
#[tokio::test]
#[ignore]
async fn the_real_claude_code_starts_while_the_message_is_written() {
    let Ok(claude) = std::env::var("TESSERA_LIVE_CLAUDE") else {
        return;
    };
    let tmp = std::env::var("TESSERA_LIVE_TMP")
        .unwrap_or_else(|_| std::env::temp_dir().display().to_string());
    let home = tempfile::tempdir_in(&tmp).unwrap();
    let work = tempfile::tempdir_in(&tmp).unwrap();
    let folder = work.path().canonicalize().unwrap();
    std::fs::write(
        home.path().join("config.toml"),
        format!("[agent]\nreview_interval = 0\ncompletion_check = false\n[security]\nsandbox = \"off\"\n[[provider]]\nid = \"claude-code\"\nname = \"Claude (your subscription)\"\nkind = \"claude_code\"\nbase_url = \"{claude}\"\n[[provider.models]]\nid = \"haiku\"\n"),
    )
    .unwrap();
    // The programs that run in this folder.
    let there = || {
        let here =
            |p: &std::path::PathBuf| std::fs::read_link(p.join("cwd")).is_ok_and(|d| d == folder);
        let all = std::fs::read_dir("/proc").unwrap().flatten();
        all.map(|p| p.path()).filter(here).collect::<Vec<_>>()
    };
    let ready = async |e: &Engine, hint: Request| {
        e.handle(hint, None).await.unwrap();
        tokio::time::sleep(Duration::from_secs(6)).await;
        let found = there();
        assert!(!found.is_empty(), "none started ahead");
        found
    };
    // The one the message went to is the one that was there.
    let stayed = |before: Vec<std::path::PathBuf>| {
        let now = there();
        assert!(
            before.iter().all(|p| now.contains(p)),
            "another one: {before:?} {now:?}"
        );
    };
    let ask = async |e: &Engine, id: &str, text: &str| {
        let mut events = e.subscribe();
        let sent = std::time::Instant::now();
        let send = Request::Send {
            client_id: None,
            voice: None,
            session_id: id.into(),
            content: vec![ContentPart::text(text)],
            delivery: Delivery::Auto,
            attachments: Vec::new(),
        };
        e.handle(send, None).await.unwrap();
        let first = tokio::time::timeout(Duration::from_secs(60), async {
            loop {
                if let Ok(Event::StreamDelta {
                    delta: StreamDelta::Text { .. },
                    ..
                }) = events.recv().await
                {
                    return sent.elapsed();
                }
            }
        });
        let first = first.await.expect("no word came");
        tokio::time::timeout(Duration::from_secs(60), e.wait_idle(id))
            .await
            .expect("the turn did not finish");
        let get = Request::GetSession {
            session_id: id.into(),
            since_seq: None,
        };
        let snap: SessionSnapshot =
            serde_json::from_value(e.handle(get, None).await.unwrap()).unwrap();
        let said = snap.entries.iter().rev().find_map(|en| match &en.body {
            EntryBody::Assistant { content, .. } => Some(serde_json::to_string(content).unwrap()),
            _ => None,
        });
        let said = said.expect("no answer");
        println!("> {text}\n{said}\nfirst word after {first:?}");
        said.to_lowercase()
    };

    let open = async || {
        let e = Engine::open(Paths::at(home.path()), EngineOptions::default())
            .await
            .unwrap();
        e.free_memory_for_test(true);
        e
    };
    // As when the server stops: what it kept ends.
    let stop = async |e: Engine, id: &str| {
        let session_id = id.to_string();
        e.handle(Request::Abort { session_id }, None).await.unwrap();
        e.shutdown().await;
        for _ in 0..100 {
            if there().is_empty() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("still there: {:?}", there());
    };
    let first = open().await;
    let cwd = Some(work.path().display().to_string());
    let model: Option<ModelRef> = Some("claude-code/haiku".parse().unwrap());
    let hint = Request::GetNewChatReady {
        cwd: cwd.clone(),
        model: model.clone(),
        bot_id: None,
        thinking: None,
        permission: None,
        fast: None,
        subagents: None,
    };
    let before = ready(&first, hint).await;
    let create = Request::CreateSession {
        cwd,
        model,
        title: Some("Live start".into()),
        bot_id: None,
        private: false,
        lean: false,
    };
    let s: SessionInfo = serde_json::from_value(first.handle(create, None).await.unwrap()).unwrap();
    println!("A new chat, started ahead");
    ask(
        &first,
        &s.id,
        "The word is plum. No tools. Reply with just: noted",
    )
    .await;
    stayed(before);
    stop(first, &s.id).await;
    for ahead in [true, false] {
        let next = open().await;
        let hint = Request::GetReady {
            session_id: s.id.clone(),
        };
        println!("A chat that rested, started ahead: {ahead}");
        let before = match ahead {
            true => ready(&next, hint).await,
            false => Vec::new(),
        };
        let said = ask(&next, &s.id, "Which word was it? One word, no tools.").await;
        assert!(said.contains("plum"), "{said}");
        stayed(before);
        stop(next, &s.id).await;
    }
}

/// Work that runs on after the turn: the real Claude Code starts it, the chat
/// says that it waits, and goes on by itself as soon as it is over. Once with
/// Tessera's commands (a password is saved) and once with its own. Cheapest
/// model, a few tiny turns:
///   TESSERA_LIVE_CLAUDE=$(which claude) cargo test -p tessera-core \
///     --test live_claude_code -- --ignored --nocapture goes_on_when_its_work
#[tokio::test]
#[ignore]
async fn the_real_claude_code_goes_on_when_its_work_is_over() {
    let Ok(claude) = std::env::var("TESSERA_LIVE_CLAUDE") else {
        return;
    };
    let tmp = std::env::var("TESSERA_LIVE_TMP")
        .unwrap_or_else(|_| std::env::temp_dir().display().to_string());
    for with_secret in [true, false] {
        let home = tempfile::tempdir_in(&tmp).unwrap();
        let work = tempfile::tempdir_in(&tmp).unwrap();
        std::fs::write(
            home.path().join("config.toml"),
            format!("[agent]\nreview_interval = 0\n[security]\nsandbox = \"off\"\n[[provider]]\nid = \"claude-code\"\nname = \"Claude (your subscription)\"\nkind = \"claude_code\"\nbase_url = \"{claude}\"\n[[provider.models]]\nid = \"haiku\"\n"),
        )
        .unwrap();
        // It ends when this test says so, never before the turn is over.
        std::fs::write(
            work.path().join("train.sh"),
            "until [ -e go ]; do sleep 0.2; done; echo final loss 0.37\n",
        )
        .unwrap();
        // (A serving one: that is who wakes a chat.)
        let e = Engine::open(Paths::at(home.path()), EngineOptions { scheduler: true })
            .await
            .unwrap();
        if with_secret {
            let secret = Request::SetSecret {
                name: "LIVE_TOKEN".into(),
                value: "lc5521907733q".into(),
            };
            e.handle(secret, None).await.unwrap();
        }
        let create = Request::CreateSession {
            cwd: Some(work.path().display().to_string()),
            model: Some("claude-code/haiku".parse().unwrap()),
            title: Some("Live work".into()),
            bot_id: None,
            private: false,
            lean: false,
        };
        let s: SessionInfo = serde_json::from_value(e.handle(create, None).await.unwrap()).unwrap();
        let allows = somebody_allows(&e);
        let send = Request::Send {
            client_id: None,
            voice: None,
            session_id: s.id.clone(),
            content: vec![ContentPart::text(
                "Start `sh train.sh` in the background. It is a training that takes long, so don't wait for it in this turn. When it is over, tell me the final loss.",
            )],
            delivery: Delivery::Auto,
            attachments: Vec::new(),
        };
        e.handle(send, None).await.unwrap();
        let look = async || -> SessionSnapshot {
            let get = Request::GetSession {
                session_id: s.id.clone(),
                since_seq: None,
            };
            serde_json::from_value(e.handle(get, None).await.unwrap()).unwrap()
        };
        let show = |snap: &SessionSnapshot, from: usize| {
            for en in &snap.entries[from..] {
                let line = serde_json::to_string(&en.body).unwrap();
                println!("  {}", line.chars().take(900).collect::<String>());
            }
        };
        println!("== with a password saved: {with_secret}");
        let rested = async |least: usize| {
            for _ in 0..900 {
                let snap = look().await;
                let now = &snap.info.now;
                if snap.entries.len() > least
                    && snap.info.status == SessionStatus::Idle
                    // (A command of its own that goes on has its own line.)
                    && (!now.waits.is_empty()
                        || !snap.info.commands.is_empty()
                        || now.done.is_some())
                {
                    return snap;
                }
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            panic!("it did not come to rest: {:?}", look().await.info);
        };
        let first = rested(1).await;
        show(&first, 0);
        println!("  now: {:?}", first.info.now);
        assert!(
            first.info.now.done.is_none(),
            "nothing is finished while its work runs"
        );
        assert!(!work.path().join("go").exists());
        let (before, asked) = (first.entries.len(), std::time::Instant::now());
        std::fs::write(work.path().join("go"), "").unwrap();
        let told = async {
            loop {
                let snap = look().await;
                let said = snap.entries[before..].iter().any(|en| {
                    matches!(&en.body, EntryBody::Assistant { content, .. }
                        if serde_json::to_string(content).unwrap().contains("0.37"))
                });
                if said && snap.info.status == SessionStatus::Idle {
                    return snap;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
        };
        let last = tokio::time::timeout(Duration::from_secs(120), told).await;
        let last = last.expect("the chat didn't go on when its work was over");
        println!("  answered {:?} after the work was over", asked.elapsed());
        show(&last, before);
        println!("  now: {:?}", last.info.now);
        allows.abort();
        e.shutdown().await;
    }
}
