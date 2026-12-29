//! Regression tests and reproducible byte measurements, with an empty native
//! test engine (no user configuration, memory or models).
use super::*;

#[tokio::test]
async fn memory_scope_matches_for_native_and_claude_helpers_jobs_and_rooms() {
    let (engine, _dir, rt) = super::super::test_support::engine().await;
    configure_delegation_destination(&engine, &rt).await;
    assert!(
        engine
            .handle(Request::GetMemory, None)
            .await
            .unwrap()
            .get("existing_bots_keep_personal")
            .is_none()
    );
    let me = &engine.0;
    let shared = "Likes short answers";
    let private = "Shoe size: one apple";
    me.memory.set(MemoryTarget::User, shared).unwrap();
    me.memory.set(MemoryTarget::Personal, private).unwrap();
    let mut st = rt.st.lock();
    for grant in [None, Some(false), Some(true)] {
        let bot_id = grant.map(|allowed| {
            let mut bots = me.bots.write();
            bots[0].share_user_profile = true;
            bots[0].knows_personal = Some(allowed);
            bots[0].id.clone()
        });
        for kind in [
            SessionKind::Chat,
            SessionKind::Job,
            SessionKind::Subagent,
            SessionKind::Channel,
        ] {
            st.info.kind = kind;
            st.info.bot_id = bot_id.clone();
            if kind == SessionKind::Channel {
                st.speaker = st.info.bot_id.take();
            }
            st.internal.system_prompt = None;
            st.internal.bot_prompts.clear();
            let allowed = grant.unwrap_or(kind != SessionKind::Channel);
            for text in [me.system_prompt(&mut st), me.claude_context(&mut st, &[])] {
                assert!(text.contains(shared), "{kind:?} {grant:?}");
                assert_eq!(text.contains(private), allowed, "{kind:?} {grant:?}");
            }
            assert_eq!(
                me.memory_for(&st).describe(MemoryTarget::Personal).is_ok(),
                allowed
            );
            st.speaker = None;
        }
    }
}

#[tokio::test]
async fn old_chats_helpers_and_duties_keep_the_profile_until_the_owner_says_otherwise() {
    let dir = tempfile::tempdir().unwrap();
    let paths = Paths::at(dir.path());
    paths.ensure().unwrap();
    std::fs::write(dir.path().join("config.toml"),
        "default_model = 'fixture/m'\n[pricing]\ncatalog = false\n[lsp]\nenabled = false\n[[provider]]\nid = 'fixture'\nkind = 'openai_chat'\nbase_url = 'http://127.0.0.1:1/v1'\ndiscover = false\n[[provider.models]]\nid = 'm'\n").unwrap();
    let general = "Use brief answers.";
    let personal = "Budget one pear.";
    std::fs::write(
        paths.memory_dir().join("USER.md"),
        format!("{general} {personal}"),
    )
    .unwrap();
    let bot = |id: &str, own: bool, share: bool| -> Bot {
        serde_json::from_value(json!({
            "id":id, "handle":id, "name":id, "role":"gardener", "avatar":"", "color":"",
            "personality":"", "instructions":"", "permission":"default", "tools":"full",
            "own_memory":own, "share_user_profile":share
        }))
        .unwrap()
    };
    {
        let store = Store::open(&paths.db_file()).unwrap();
        store.put_bot(&bot("finch", false, true)).unwrap();
        store.put_bot(&bot("robin", true, true)).unwrap();
    }
    let open = || Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false });
    let engine = open().await.unwrap();
    async fn notice(engine: &Engine) -> Value {
        engine.handle(Request::GetMemory, None).await.unwrap()["existing_bots_keep_personal"]
            .clone()
    }
    assert_eq!(notice(&engine).await, true);
    let mut wren = bot("wren", false, true);
    wren.id.clear();
    let new = engine.0.save_bot(wren).unwrap();
    assert_eq!(new.knows_personal, Some(false));
    let check = |me: &Inner, sorted: bool, finch: bool| {
        assert_eq!(me.memory.state().pending_sort, Some(u32::from(!sorted)));
        for (id, allowed) in [
            (None, true),
            (Some("finch"), finch),
            (Some("robin"), true),
            (Some(new.id.as_str()), false),
        ] {
            let b = id.map(|id| me.bot_by_id(id).unwrap());
            if let Some(b) = &b {
                assert_eq!(b.knows_personal, Some(allowed));
            }
            for kind in [SessionKind::Chat, SessionKind::Subagent, SessionKind::Job] {
                let rt = me
                    .create_session(
                        Some(dir.path().display().to_string()),
                        None,
                        None,
                        kind,
                        None,
                        None,
                        b.as_ref(),
                    )
                    .unwrap();
                let mut st = rt.st.lock();
                for text in [me.system_prompt(&mut st), me.claude_context(&mut st, &[])] {
                    assert_eq!(text.contains(general), sorted || allowed, "{kind:?} {id:?}");
                    assert_eq!(text.contains(personal), allowed, "{kind:?} {id:?}");
                }
                // The same lead or helper now answering a handoff from Finch.
                if id.is_some() && kind != SessionKind::Job {
                    st.internal.delegated_recall = Some(crate::store::DelegatedRecall {
                        chat: st.info.id.clone(),
                        senders: vec!["robin".into(), "finch".into()],
                    });
                    for text in [me.system_prompt(&mut st), me.claude_context(&mut st, &[])] {
                        assert_eq!(text.contains(general), sorted || (allowed && finch));
                        assert_eq!(text.contains(personal), allowed && finch);
                    }
                }
            }
        }
    };
    check(&engine.0, false, true);
    // An older app edits the bot without sending the new field.
    assert_eq!(
        engine
            .0
            .save_bot(bot("finch", false, true))
            .unwrap()
            .knows_personal,
        Some(true)
    );
    drop(engine);
    let engine = open().await.unwrap();
    let memory = &engine.0.memory;
    let split = json!([{"entry":1,"general":general,"personal":personal}]);
    memory
        .finish_sort(&memory.pending(), &format!("```json\n{split}\n```"), &[])
        .unwrap();
    drop(engine);
    let engine = open().await.unwrap();
    check(&engine.0, true, true);
    assert_eq!(notice(&engine).await, true);
    let mut off = engine.0.bot_by_id("finch").unwrap();
    off.knows_personal = Some(false);
    engine.0.save_bot(off).unwrap();
    // A later legacy-shaped row must not rerun the first-start migration.
    engine.store().put_bot(&bot("later", false, true)).unwrap();
    drop(engine);
    let engine = open().await.unwrap();
    check(&engine.0, true, false);
    assert_eq!(engine.0.bot_by_id("later").unwrap().knows_personal, None);
}

#[tokio::test]
async fn native_tools_and_context_measurement() {
    let (engine, _dir, rt) = super::super::test_support::engine().await;
    {
        let mut st = rt.st.lock();
        st.internal.small = None;
        st.internal.lean_start = None;
    }
    let native = engine.0.callable_tools(&rt.st.lock());
    let tools = engine.0.claude_bridge_tools(&rt.st.lock());
    let names: Vec<_> = tools.iter().map(|t| t.name.clone()).collect();
    for name in [
        "write",
        "edit",
        "glob",
        "web_fetch",
        "note",
        "whiteboard",
        "memory",
        "notify",
        "share_file",
        "docs",
        "recall",
        "task",
        "schedule",
        "agent",
        "agents",
        "save_secret",
    ] {
        let a = native.iter().find(|t| t.name == name).unwrap();
        let b = tools.iter().find(|t| t.name == name).unwrap();
        if name == "agent" {
            assert_eq!(a.description, b.description);
        }
        if name != "save_secret" {
            assert_eq!(
                a.parameters, b.parameters,
                "{name} preserves its native schema"
            );
        }
    }
    let management = tools.iter().find(|t| t.name == "agents").unwrap();
    assert!(
        !management.parameters["properties"]["action"]["enum"]
            .as_array()
            .unwrap()
            .contains(&json!("start"))
    );
    assert!(management.parameters["properties"].get("tasks").is_none());
    assert!(management.parameters["properties"].get("wait").is_none());
    for rule in [
        "Start with `agent`",
        "returns the full report",
        "name or ID in `name`",
    ] {
        assert!(management.description.contains(rule), "agents keeps {rule}");
    }
    let edit = tools.iter().find(|t| t.name == "edit").unwrap();
    for rule in [
        "Only lines a read or grep",
        "`tag`",
        "older tag works if those lines didn't change",
        "match once",
        "`all`",
    ] {
        assert!(edit.description.contains(rule), "edit keeps {rule}");
    }
    let ctx = cc::context(&names, None, &[]);
    assert!(ctx.len() < 1000, "bridge guidance {} bytes", ctx.len());
    assert!(ctx.contains("including cleared goals"));
    assert!(ctx.contains("never put credentials"));
    let cc::Rpc::Reply(reply) = cc::mcp_request(&json!({"id":1,"method":"tools/list"}), &tools)
    else {
        panic!()
    };
    let list = reply["result"]["tools"].as_array().unwrap();
    let mut eager = Vec::new();
    let mut deferred = Vec::new();
    for t in list {
        if t["_meta"]["anthropic/alwaysLoad"] == true {
            eager.push(t.clone());
        } else {
            deferred.push(t.clone());
        }
    }
    let eager_names: Vec<&str> = eager.iter().filter_map(|t| t["name"].as_str()).collect();
    for name in [
        "bash",
        "read",
        "edit",
        "write",
        "grep",
        "glob",
        "whiteboard",
        "memory",
        "task",
        "skill",
    ] {
        assert_eq!(
            eager_names.contains(&name),
            tools.iter().any(|t| t.name == name),
            "{name}"
        );
    }
    // Every chat is told to use these two (the ledger note before each
    // message, the skills list): a search step before the first use meant
    // plans went unrecorded and skills unread. They took the places of two
    // tools that are used on request.
    for name in ["note", "notify"] {
        assert!(!eager_names.contains(&name), "{name} waits for a search");
    }
    let listed = |names: &[&str]| -> usize {
        list.iter()
            .filter(|t| names.contains(&t["name"].as_str().unwrap_or_default()))
            .map(|t| serde_json::to_vec(t).unwrap().len())
            .sum()
    };
    println!(
        "loaded at once: task+skill {} bytes in, note+notify {} bytes out, all ten {} bytes",
        listed(&["task", "skill"]),
        listed(&["note", "notify"]),
        eager
            .iter()
            .map(|t| serde_json::to_vec(t).unwrap().len())
            .sum::<usize>()
    );
    assert!(eager.len() >= 6 && eager.len() <= 10);
    let name_bytes: usize = tools.iter().map(|t| t.name.len()).sum();
    let description_bytes: usize = tools.iter().map(|t| t.description.len()).sum();
    let schema_bytes: usize = tools
        .iter()
        .map(|t| serde_json::to_vec(&t.parameters).unwrap().len())
        .sum();
    // Keep the historical measurement independent of today's tool wording
    // and options, including the removed bridge-only start schema.
    let historical_bash = "Run a non-interactive shell command (stdin closed) in the working directory. Long output is truncated, \
        with the full text kept as an artifact. A command still running after `timeout` seconds (default 120, \
        max 3600) continues as a background job you manage with `job`; `background: true` starts servers and \
        watchers that way immediately.".to_string() + crate::platform::shell_hint();
    let mut review_before = tools.clone();
    let agent = native.iter().find(|t| t.name == "agent").unwrap();
    for t in &mut review_before {
        if t.name == "agents" {
            t.description = "Tessera helpers (not CLI Agent), sharing permissions, slots and worktrees. Start: tasks [{name,prompt,model:provider/model}], wait false (background) or true (join). Model: task, then type, then server default; a Claude default needs an explicit choice. Also status, stop, report, message, apply, discard. docs: subagents.".into();
            t.parameters["properties"]["action"]["enum"] = json!([
                "status", "stop", "report", "message", "apply", "discard", "approve", "decline",
                "start"
            ]);
            t.parameters["properties"]
                .as_object_mut()
                .unwrap()
                .remove("files");
            t.parameters["properties"]["name"]["description"] =
                json!("Subagent name or session id.");
            t.parameters["properties"]["tasks"] = agent.parameters["properties"]["tasks"].clone();
            t.parameters["properties"]["wait"] = agent.parameters["properties"]["wait"].clone();
        } else if t.name == "agent" {
            let intro = crate::tools::meta::AGENT_INTRO;
            let old_intro = "Delegate independent research or non-overlapping edits. Give self-contained prompts and required results; \
                 helpers see none of this chat. BACKGROUND by default: accepted tasks may queue; reports arrive here and you resume \
                 when all finish. Tell the user; don't poll. `wait:true` blocks you and the user, so use only when asked. Per task: \
                 `agent` picks a type; `output` requests JSON; `cwd` selects an allowed folder; \
                 `isolation:\"worktree\"` isolates edits for later `agents` apply. Start/status disclose effective tools.";
            t.description = t.description.replacen(intro, old_intro, 1);
        } else if t.name == "job" {
            t.description = "Background jobs started by Tessera's `bash` tool: `list`, `output` (new since last read), `wait` \
                  (up to `timeout` s), `kill`.".into();
            t.parameters = json!({"type":"object", "properties": {
                "action": {"type":"string", "enum":["list", "output", "wait", "kill"]},
                "id": {"type":"string"}, "timeout": {"type":"integer"}
            }, "required":["action"]})
            .into();
        } else if t.name == "task" {
            t.description =
                "Ledger. Lists replace; add_* appends; remove archives decisions/artifacts/notes. \
                 update/verify/remove: 1-based. No args: read."
                    .into();
            // Short names for steps, and statuses in other words, came later.
            let p = &mut t.parameters["properties"];
            p["plan"]["items"]["properties"] = json!({"text": {"type": "string"},
                "status": {"type": "string", "enum": ["pending", "in_progress", "done", "blocked", "skipped"]}});
            p["remove"]["additionalProperties"]["items"]["minimum"] = json!(1);
        } else if t.name == "grep" {
            let p = &mut t.parameters["properties"];
            p["context"]["description"] = json!("Lines around each match (max 10).");
            p["max"]["description"] = json!("Match lines shown (default 200).");
        } else if t.name == "edit" {
            t.description = "Edit a file, one mode per call:\n\
                1. `lines`: items {at, text} against the version you read, with its `tag`. `at` is \"12\" (replace line 12), \
                \"12-15\" (replace a range), \"<12\" / \">12\" (insert before/after line 12) or \">$\" (append); `text` may span \
                lines, \"\" deletes. Numbers refer to the file as read, not shifted by earlier items. Only lines a read or grep \
                showed you can be targeted; an older tag still works if those lines didn't change.\n\
                2. `replace`: items {old, new}; `old` must match once (or set `all`); indentation and spacing differences are \
                tolerated.\n\
                The result shows the new tag, the changed lines with their new numbers, and new errors a language server reports."
                .into();
        } else if t.name == "bash" {
            t.description = format!(
                "{historical_bash} Prefer this to built-in Bash/PowerShell: Tessera permissions, kept jobs and redacted $VARIABLE credentials."
            );
            // What a command does, in words, came later.
            t.parameters["properties"]
                .as_object_mut()
                .unwrap()
                .remove("description")
                .unwrap();
        } else if t.name == "share_file" {
            t.description = "Give the user a file from this server as a download in the chat (phone or computer, up to 1 GB): reports, exports, images, builds. Credentials and Tessera's own files can't be shared.".into();
        } else if t.name == "docs" {
            t.description = "Tessera's own documentation, how its features work. No arguments lists topics; `topic` reads one; `query` searches all.".into();
        } else if t.name == "read" {
            // Reading several files in one call was not in the list measured
            // earlier. Reconstruct that list, not today's schema.
            t.parameters["properties"]
                .as_object_mut()
                .unwrap()
                .remove("paths");
            t.parameters["properties"]["column"]["minimum"] = json!(1);
            t.parameters["required"] = json!(["path"]);
            t.description = "Read a text file as `[path#TAG]` plus numbered `N:content` lines (the TAG and numbers are what `edit` \
                takes), view an image, or list a directory. `offset` (1-based) and `limit` (default 1000) page through \
                large files.".into();
        } else if t.name == "write" {
            t.description = "Create or overwrite a file with `content` (parent directories are created). Use `edit` to change \
                existing files.".into();
        } else if t.name == "schedule" {
            t.description = "Manage scheduled jobs that run a prompt automatically in a fresh session (reports, checks, maintenance). `schedule` is a cron expression (\"0 9 * * 1-5\" = weekdays 09:00, server local time) or `@every 30m` / `@every 6h`. Actions: list, create, update, delete. Results appear as sessions in every client.".into();
            t.parameters = json!({"type":"object", "properties": {
                "action":{"type":"string", "enum":["list","create","update","delete"]},
                "id":{"type":"string"}, "name":{"type":"string"}, "schedule":{"type":"string"},
                "prompt":{"type":"string", "description":"Self-contained instructions for each run."},
                "enabled":{"type":"boolean"},
                "unattended":{"type":"boolean", "description":"Run without approval prompts (auto permission, if this session has it). Default true."}
            }, "required":["action"]}).into();
        } else if t.name == "settings" {
            t.description = "Tessera's own settings: `get`, or `set` a `key` (e.g. memory.enabled, models.fast) to a JSON `value` (null resets), after the user approves. Security, providers and credentials are the user's.".into();
        } else if t.name == "browser" {
            // Reconstruct the historical schema and wording, not today's
            // upload action or the shorter prompt-budget description.
            t.description = "Real browser with the user's logins, in background tabs. `show` a tab only if the user asks to see it; \
                `needs_user` + `reason` hands it to them (a sign-in with no stored login, a CAPTCHA) and waits. \
                `web_fetch` is cheaper for plain pages. `open` a url, `snapshot` for refs to `click`/`type`; read \
                `docs browser`.".into();
            t.parameters["properties"]
                .as_object_mut()
                .unwrap()
                .remove("files");
            t.parameters["properties"]["action"]["enum"]
                .as_array_mut()
                .unwrap()
                .retain(|v| v != "upload");
        } else if t.name == "save_secret" {
            // What it is for and why, in words, came with the login card.
            t.description = "List credential names, or ask the user to enter a service key or login securely in Tessera. Never send values here. Never collect Claude sign-in credentials.".into();
            let properties = t.parameters["properties"].as_object_mut().unwrap();
            properties.remove("reason").unwrap();
            properties["title"] = json!({"type": "string"});
        } else if t.name == "notify" {
            t.description = "Notify the user on their phone and computers, even with Tessera closed (tapping opens this chat). For what they asked to be told about, or a result they're waiting for; not progress. `at` sends it later. Recurring: `schedule` a job that calls notify.".into();
            t.parameters["properties"]
                .as_object_mut()
                .unwrap()
                .remove("reason");
        } else if t.name == "note" {
            t.description = "The user's notes: markdown documents they keep. `list`, `read`, `create` \
                (`title`, `content`), `edit` (exact `find` → `replace`), `update` (`content` replaces: pass the `version` \
                you read; or `append`), `image` (a picture file at `path` added to note `id`, or kept for you to place). \
                `show: true` opens it on screen, only if asked. Notes link to each other with [[Title]]; their pictures are \
                `![alt](assets/<name>)`, keep those as they are. Write one when asked or clearly worth keeping.".into();
        } else if t.name == "memory" {
            // One call can make room and save now: `old` also takes an array
            // of entry ids. The list measured earlier had the single form.
            t.description = "Save durable facts across sessions: `user` for the person's preferences/environment/corrections; `memory` for \
                your own lessons and useful facts. Short facts, not progress (`task`) or procedures (`skill_manage`). `list` shows \
                space and entries; add, replace/remove (`old`: entry id or unique substring). `preview:true` checks without \
                saving. Consolidate when full; applies in new sessions.".into();
            t.parameters["properties"]
                .as_object_mut()
                .unwrap()
                .remove("personal");
            t.parameters["properties"]["old"] = json!({"type": "string"});
        } else if t.name == "whiteboard" {
            // The historical schema offered tile placement, and pictures as
            // the only files.
            let properties = t.parameters["properties"].as_object_mut().unwrap();
            properties.remove("path").unwrap();
            properties.insert("image_path".into(), json!({"type": "string"}));
            properties.insert("open".into(), json!({"type": "boolean"}));
            t.description = "Visuals the user asked for. `show` one of: `html` (self-contained, no network; see `docs whiteboards`), \
                `markdown`, `image_path`, `url`, `local_port` (a web app here): a card in the chat; `open: true` also \
                opens a tile, only if asked. `id` updates it. `ask` waits for a `signature` (PNG), `text`, `choice` or \
                `confirm`. `read`/`look` (`id`/`title`, else latest): its content, or the user's screen of it (also \
                pages they opened); `list` shows all.".into();
        }
        // Per-helper Daybreak Blue, fast mode and thinking came later.
        if let Some(p) = t
            .parameters
            .pointer_mut("/properties/tasks/items/properties")
            .and_then(|p| p.as_object_mut())
        {
            p.remove("daybreak");
            p.remove("fast");
            p.remove("thinking");
            p["cwd"]["description"] =
                json!("Task folder inside the chat or configured allowed scope; default inherits");
        }
    }
    let cc::Rpc::Reply(mut review_reply) =
        cc::mcp_request(&json!({"id":1,"method":"tools/list"}), &review_before)
    else {
        panic!()
    };
    // The baseline eagerly loaded a different set of tools.
    for tool in review_reply["result"]["tools"].as_array_mut().unwrap() {
        let old_eager = matches!(
            tool["name"].as_str(),
            Some("note" | "whiteboard" | "memory" | "notify")
        );
        tool["_meta"]["anthropic/alwaysLoad"] = json!(old_eager);
    }
    let review_bytes = serde_json::to_vec(&review_reply).unwrap().len();
    assert_eq!(
        review_bytes, 18200,
        "the earlier tools/list, reconstructed: {review_reply}"
    );
    assert!(serde_json::to_vec(&reply).unwrap().len() < review_bytes);
    // What the empty bridge took when this was set, measured with the same
    // estimator as the native prompt budget. New options must pay for their
    // own space.
    let tokens = crate::context::estimate_request("", &tools, &[]);
    println!("bridge tool specs: {tokens} estimated tokens");
    assert!(
        tokens <= 4_209,
        "bridge tool specs: {tokens} estimated tokens (budget 4209)"
    );
    let bytes = serde_json::to_vec(&reply).unwrap().len();
    assert!(bytes <= 17297, "tools/list: {bytes} bytes (budget 17297)");
    println!(
        "earlier list, bytes: descriptions={} schemas={} tools_list={review_bytes}",
        review_before
            .iter()
            .map(|t| t.description.len())
            .sum::<usize>(),
        review_before
            .iter()
            .map(|t| serde_json::to_vec(&t.parameters).unwrap().len())
            .sum::<usize>()
    );
    let mut before = review_before;
    before.retain(|t| !["write", "edit", "glob", "web_fetch", "agent"].contains(&t.name.as_str()));
    for t in &mut before {
        if t.name == "bash" {
            t.description = format!(
                "{historical_bash} Use this for ordinary commands too, instead of Bash or PowerShell, so permissions, live output and background jobs stay in Tessera. For a stored credential name its $VARIABLE; Tessera supplies and redacts the value."
            );
        } else if t.name == "agents" {
            t.description = "Start helpers on other models (GPT, local) instead of your own Agent, or to save Claude usage. Use action: start, tasks: [{name, prompt, model: provider/model}], wait: false (default) for background reports, true to wait. Model: task, else agent type, else server default; a Claude Code default needs an explicit choice. Same permissions, helper slots and worktrees. Also status, stop, report, message, apply, discard. See docs: subagents.".into();
        }
    }
    let cc::Rpc::Reply(old_reply) =
        cc::mcp_request(&json!({"id":1,"method":"tools/list"}), &before)
    else {
        panic!()
    };
    println!(
        "first list, bytes: tools={} names={} descriptions={} schemas={} tools_list={}",
        before.len(),
        before.iter().map(|t| t.name.len()).sum::<usize>(),
        before.iter().map(|t| t.description.len()).sum::<usize>(),
        before
            .iter()
            .map(|t| serde_json::to_vec(&t.parameters).unwrap().len())
            .sum::<usize>(),
        serde_json::to_vec(&old_reply).unwrap().len()
    );
    let ledger = TaskLedger {
        goal: "Repair parser".into(),
        constraints: vec!["No deploy".into()],
        plan: vec![tessera_proto::PlanItem {
            text: "Test parser".into(),
            status: tessera_proto::PlanStatus::InProgress,
        }],
        done_criteria: vec!["Tests pass".into()],
        ..Default::default()
    };
    let (_, empty_ledger) = ledger_context(None);
    let (_, full_ledger) = ledger_context(Some(&ledger));
    let nudge = crate::tools::meta::completion_note(&ledger).unwrap();
    println!(
        "unchanged injection bytes: empty_ledger={} sample_ledger={} completion_nudge={}",
        empty_ledger.len(),
        full_ledger.len(),
        nudge.len()
    );
    println!(
        "bytes: context={} bare_context={} tools={} names={} descriptions={} schemas={} tools_list={} eager={} deferred_{}={}",
        ctx.len(),
        cc::context(&[], None, &[]).len(),
        tools.len(),
        name_bytes,
        description_bytes,
        schema_bytes,
        serde_json::to_vec(&reply).unwrap().len(),
        serde_json::to_vec(&eager).unwrap().len(),
        deferred.len(),
        serde_json::to_vec(&deferred).unwrap().len()
    );
}

#[tokio::test]
async fn native_attendance_matches_provider_policy() {
    let (_engine, _dir, rt) = super::super::test_support::engine().await;
    let mut info = rt.st.lock().info.clone();
    info.kind = tessera_proto::SessionKind::Chat;
    info.permission = PermissionMode::Default;
    info.internal = false;
    info.working_for = None;
    assert!(!limits::unattended(&info, Some(1_000_000), 1_000_100));
    assert!(!limits::unattended(&info, None, 1_000_100));
    assert!(limits::unattended(&info, Some(1), 1_000_100));
    info.permission = PermissionMode::Auto;
    assert!(limits::unattended(&info, None, 1_000_100));
    info.permission = PermissionMode::Default;
    for kind in [
        tessera_proto::SessionKind::Job,
        tessera_proto::SessionKind::Subagent,
    ] {
        info.kind = kind;
        assert!(limits::unattended(&info, Some(1_000_000), 1_000_100));
    }
}

#[tokio::test]
async fn native_non_main_direct_mcp_never_creates_helpers() {
    for provenance in ["unknown", "child", "denied-hook"] {
        for name in ["agent", "agents"] {
            let (engine, _dir, rt) = super::super::test_support::engine().await;
            let (mut turn, cwd, tools) = {
                let st = rt.st.lock();
                let cwd = PathBuf::from(&st.info.cwd);
                let turn = Turn::new(
                    st.info.id.clone(),
                    st.info.model.clone(),
                    cwd.clone(),
                    PermissionMode::Auto,
                    None,
                );
                (turn, cwd, engine.0.claude_bridge_tools(&st))
            };
            assert!(tools.iter().any(|t| t.name == name));
            turn.bridge = Some(Bridge {
                done: Default::default(),
                cancel: CancellationToken::new(),
                pending: Default::default(),
            });
            let mut args = json!({"tasks":[{"name":"must not exist", "prompt":"Read only", "readonly":true, "model":"fixture/model"}], "wait":true});
            if name == "agents" {
                args["action"] = json!("start");
            }
            let hook = json!({"agent_id":"cli-child", "agent_type":"Explore", "tool_name":format!("mcp__tessera__{name}"), "input":args});
            if provenance != "unknown" {
                turn.policy_hooks
                    .insert("child-call".into(), kept_hook(&hook));
            }
            if provenance == "denied-hook" {
                assert!(matches!(
                    engine.0.claude_policy(
                        &rt,
                        &cwd,
                        &format!("mcp__tessera__{name}"),
                        &args,
                        &hook
                    ),
                    Policy::Deny(_)
                ));
            }
            // No main-call admission; directly send even after the hook denied.
            let before = engine.0.store.list_sessions(false).unwrap().len();
            let (tx, mut rx) = mpsc::unbounded_channel();
            engine.0.claude_mcp(&rt, &mut turn, "request".into(), &json!({"server_name":cc::SERVER, "message":{"id":1,"method":"tools/call","params":{"name":name,"arguments":args,"_meta":{"claudecode/toolUseId":"child-call"}}}}), Some(&tx));
            let line = tokio::time::timeout(std::time::Duration::from_secs(3), rx.recv())
                .await
                .unwrap()
                .unwrap();
            let reply: Value = serde_json::from_str(&line).unwrap();
            assert_eq!(
                reply.pointer("/response/response/mcp_response/result/isError"),
                Some(&json!(true)),
                "{provenance}/{name}: {reply}"
            );
            assert!(line.contains("Delegation requires"), "{line}");
            assert!(turn.bridge.as_ref().unwrap().done.lock().is_empty());
            assert_eq!(
                engine.0.store.list_sessions(false).unwrap().len(),
                before,
                "{provenance}/{name}: no helper session created"
            );
            let id = rt.st.lock().info.id.clone();
            assert!(engine.0.subagents_of(&id).is_empty());
        }
    }
}

/// What a turn keeps of an action's mandatory hook.
fn kept_hook(req: &Value) -> Arc<PolicyHook> {
    let input = req.get("input").map(crate::util::json_digest);
    Arc::new(PolicyHook::of(req, input))
}

/// Who the turn says asked for `main-call`, to be changed under it. What was
/// admitted meanwhile keeps its own.
fn kept_actor(t: &mut Turn) -> &mut Value {
    &mut Arc::make_mut(t.policy_hooks.get_mut("main-call").unwrap()).actor
}

fn test_turn(rt: &Rt) -> Turn {
    let st = rt.st.lock();
    let mut t = Turn::new(
        st.info.id.clone(),
        st.info.model.clone(),
        PathBuf::from(&st.info.cwd),
        st.info.permission,
        None,
    );
    t.bridge = Some(Bridge {
        done: Default::default(),
        cancel: CancellationToken::new(),
        pending: Default::default(),
    });
    t
}

async fn policy_hook(
    engine: &Engine,
    rt: &Arc<Rt>,
    t: &mut Turn,
    name: &str,
    args: &Value,
) -> String {
    let (tx, mut rx) = mpsc::unbounded_channel();
    // Production adapter inserts null for absent metadata. Do not bypass it
    // with a hand-written policy_req that omits those keys.
    engine.0.claude_hook(
        rt,
        t,
        "admission".into(),
        &json!({
            "callback_id":cc::HOOK_POLICY, "tool_use_id":"main-call",
            "input":{"tool_name":format!("mcp__tessera__{name}"), "tool_input":args}
        }),
        Some(&tx),
    );
    rx.recv().await.unwrap()
}

async fn admit_main(engine: &Engine, rt: &Arc<Rt>, t: &mut Turn, name: &str, args: &Value) {
    let answer = policy_hook(engine, rt, t, name, args).await;
    assert!(!answer.contains("permissionDecision\":\"deny"), "{answer}");
    assert!(t.admissions.lock().admitted.contains_key("main-call"));
}

async fn direct_call(
    engine: &Engine,
    rt: &Arc<Rt>,
    t: &mut Turn,
    name: &str,
    args: Value,
    id: Value,
) -> Value {
    let (tx, mut rx) = mpsc::unbounded_channel();
    engine.0.claude_mcp(rt, t, "direct".into(), &json!({"server_name":cc::SERVER,"message":{"id":1,"method":"tools/call","params":{"name":name,"arguments":args,"_meta":{"claudecode/toolUseId":id}}}}), Some(&tx));
    let line = tokio::time::timeout(std::time::Duration::from_secs(3), rx.recv())
        .await
        .unwrap()
        .unwrap();
    let v: Value = serde_json::from_str(&line).unwrap();
    v.pointer("/response/response/mcp_response/result")
        .unwrap()
        .clone()
}

fn state_snapshot(engine: &Engine) -> Value {
    let sessions = engine.0.store.list_sessions(false).unwrap();
    let histories: Vec<_> = sessions
        .iter()
        .map(|s| (s.id.clone(), engine.0.store.entries(&s.id, 0).unwrap()))
        .collect();
    json!({"sessions":sessions,"jobs":engine.0.store.jobs().unwrap(),"histories":histories})
}

async fn configure_delegation_destination(engine: &Engine, rt: &Rt) {
    let (model, cwd) = {
        let st = rt.st.lock();
        (st.info.model.clone(), st.info.cwd.clone())
    };
    let bot: Bot = serde_json::from_value(
        engine
            .handle(
                Request::SaveBot {
                    bot: Bot {
                        id: String::new(),
                        name: "Fixture".into(),
                        handle: "fixture".into(),
                        avatar: String::new(),
                        color: String::new(),
                        role: String::new(),
                        personality: String::new(),
                        instructions: String::new(),
                        model: Some(model),
                        thinking: None,
                        permission: PermissionMode::Auto,
                        tools: ToolPreset::Full,
                        allowed_tools: vec![],
                        cwd: Some(cwd),
                        own_memory: false,
                        read_other_chats: None,
                        knows_personal: None,
                        share_user_profile: false,
                        can_message: vec![],
                        askable: None,
                        knowledge: vec![],
                        starters: vec![],
                        machines: None,
                        secrets: None,
                        created_at: 0,
                        updated_at: 0,
                    },
                },
                None,
            )
            .await
            .unwrap(),
    )
    .unwrap();
    // A real configured destination and existing chat make history assertions
    // meaningful without sending it to any model.
    engine
        .handle(
            Request::CreateSession {
                cwd: None,
                model: None,
                title: None,
                bot_id: Some(bot.id),
                private: false,
                lean: false,
            },
            None,
        )
        .await
        .unwrap();
}

#[tokio::test]
async fn native_delegation_requires_exact_main_admission_not_an_open_card() {
    let (engine, _dir, rt) = super::super::test_support::engine().await;
    rt.st.lock().info.permission = PermissionMode::Auto;
    configure_delegation_destination(&engine, &rt).await;
    let good =
        json!({"action":"create","schedule":"@every 1h","prompt":"No inference; fixture only"});
    let mut t = test_turn(&rt);
    t.open.push(("main-call".into(), "schedule".into()));
    admit_main(&engine, &rt, &mut t, "schedule", &good).await;
    let result = direct_call(
        &engine,
        &rt,
        &mut t,
        "schedule",
        good.clone(),
        json!("main-call"),
    )
    .await;
    assert_eq!(result["isError"], false, "{result}");
    assert_eq!(engine.0.store.jobs().unwrap().len(), 1);
    assert!(
        t.admissions.lock().admitted.is_empty(),
        "single-use admission"
    );
    let before_replay = state_snapshot(&engine);
    let replay = direct_call(
        &engine,
        &rt,
        &mut t,
        "schedule",
        good.clone(),
        json!("main-call"),
    )
    .await;
    assert_eq!(replay["isError"], true);
    assert_eq!(state_snapshot(&engine), before_replay);
    let job = engine.0.store.jobs().unwrap()[0].id.clone();
    let cases = vec![
        (
            "agent",
            json!({"tasks":[{"name":"bad","prompt":"bad","model":"fixture/model"}]}),
        ),
        (
            "agents",
            json!({"action":"start","tasks":[{"name":"bad","prompt":"bad","model":"fixture/model"}]}),
        ),
        (
            "agents",
            json!({"action":"message","name":"existing","text":"bad"}),
        ),
        (
            "agents",
            json!({"action":"resume","name":"existing","prompt":"bad"}),
        ),
        (
            "message_bot",
            json!({"bot":"@fixture","message":"must not reach history","wait":false}),
        ),
        (
            "message_bot",
            json!({"bot":"@fixture","message":"must not reach history","wait":true}),
        ),
        ("schedule", good),
        (
            "schedule",
            json!({"action":"update","id":job,"prompt":"bad"}),
        ),
        (
            "schedule",
            json!({"action":"update","id":job,"enabled":true}),
        ),
        ("schedule", json!({"action":"delete","id":job})),
    ];
    for (name, args) in cases {
        for fault in [
            "missing-hook",
            "no-admission",
            "missing-id",
            "empty-id",
            "numeric-id",
            "malformed-input",
            "id",
            "tool",
            "hook-id",
            "args",
            "child",
            "empty-child",
            "malformed-actor",
            "changed-main-actor",
            "regate-changed-actor",
            "denied",
            "actual-child-denial",
            "mode",
            "replay",
            "closed-reply",
        ] {
            let mut t = test_turn(&rt);
            t.open.push(("main-call".into(), name.into()));
            let mut sent = args.clone();
            let mut id = json!("main-call");
            if fault == "closed-reply" {
                let (tx, rx) = mpsc::unbounded_channel();
                drop(rx);
                engine.0.claude_gate(&rt, &mut t, "closed".into(), json!({"tool_use_id":"main-call","tool_name":format!("mcp__tessera__{name}"),"input":args}), tx, true);
            } else {
                admit_main(&engine, &rt, &mut t, name, &args).await;
            }
            match fault {
                "missing-hook" => {
                    t.policy_hooks.clear();
                }
                "no-admission" | "replay" => {
                    t.admissions.lock().admitted.clear();
                }
                "missing-id" => {
                    id = Value::Null;
                }
                "empty-id" => {
                    id = json!("");
                }
                "numeric-id" => {
                    id = json!(42);
                }
                "malformed-input" => {
                    sent = Value::Null;
                }
                "id" => {
                    id = json!("another-call");
                    t.open.push(("another-call".into(), name.into()));
                }
                "tool" => {
                    kept_actor(&mut t)["tool_name"] = json!("mcp__tessera__docs");
                }
                "hook-id" => {
                    kept_actor(&mut t)["tool_use_id"] = json!("other-call");
                }
                "args" => {
                    sent["extra"] = json!(true);
                }
                "child" => {
                    kept_actor(&mut t)["agent_id"] = json!("child");
                }
                "empty-child" => {
                    kept_actor(&mut t)["agent_id"] = json!("");
                }
                "malformed-actor" => {
                    kept_actor(&mut t)["permission_mode"] = json!({});
                }
                "changed-main-actor" => {
                    kept_actor(&mut t)["permission_mode"] = json!("plan");
                }
                "regate-changed-actor" => {
                    let (tx, mut rx) = mpsc::unbounded_channel();
                    engine.0.claude_gate(&rt, &mut t, "changed".into(), json!({"tool_use_id":"main-call","tool_name":format!("mcp__tessera__{name}"),"input":args,"permission_mode":"plan"}), tx, false);
                    rx.recv().await.unwrap();
                    assert!(
                        t.admissions.lock().admitted.is_empty(),
                        "actor mismatch cannot renew admission"
                    );
                }
                "denied" => {
                    t.denied
                        .lock()
                        .insert("main-call".into(), ApprovalOutcome::Rule("declined".into()));
                    let (tx, mut rx) = mpsc::unbounded_channel();
                    engine.0.claude_gate(&rt, &mut t, "denied".into(), json!({"tool_use_id":"main-call","tool_name":format!("mcp__tessera__{name}"),"input":args}), tx, true);
                    assert!(
                        rx.recv()
                            .await
                            .unwrap()
                            .contains("permissionDecision\":\"deny")
                    );
                    assert!(t.admissions.lock().admitted.is_empty());
                }
                "actual-child-denial" => {
                    let (tx, mut rx) = mpsc::unbounded_channel();
                    engine.0.claude_gate(&rt, &mut t, "child-denied".into(), json!({"tool_use_id":"main-call","tool_name":format!("mcp__tessera__{name}"),"input":args,"agent_id":"child","agent_type":"Explore"}), tx, true);
                    assert!(
                        rx.recv()
                            .await
                            .unwrap()
                            .contains("permissionDecision\":\"deny")
                    );
                    assert!(t.denied.lock().contains_key("main-call"));
                    assert!(t.admissions.lock().admitted.is_empty());
                    // A later can_use_tool without child metadata cannot undo
                    // a mandatory-hook refusal by borrowing the open card.
                    let (tx, mut rx) = mpsc::unbounded_channel();
                    engine.0.claude_gate(&rt, &mut t, "later".into(), json!({"tool_use_id":"main-call","tool_name":format!("mcp__tessera__{name}"),"input":args}), tx, false);
                    assert!(rx.recv().await.unwrap().contains("\"behavior\":\"deny\""));
                    assert!(t.admissions.lock().admitted.is_empty());
                }
                "mode" => {
                    rt.st.lock().info.permission = PermissionMode::ReadOnly;
                }
                _ => {}
            }
            let before = state_snapshot(&engine);
            let result = direct_call(&engine, &rt, &mut t, name, sent, id).await;
            assert_eq!(result["isError"], true, "{name}/{fault}: {result}");
            assert!(
                result.to_string().contains("Delegation requires")
                    || (name == "schedule"
                        && fault == "malformed-input"
                        && result.to_string().contains("Unknown schedule action")),
                "{name}/{fault}: {result}"
            );
            assert_eq!(
                state_snapshot(&engine),
                before,
                "{name}/{fault}: sessions/jobs/history unchanged"
            );
            assert!(t.bridge.as_ref().unwrap().done.lock().is_empty());
            rt.st.lock().info.permission = PermissionMode::Auto;
        }
    }
}

#[tokio::test]
async fn native_schedule_actions_are_exact_for_every_caller_and_dispatch() {
    use crate::tools::Tool;
    let (engine, _dir, rt) = super::super::test_support::engine().await;
    rt.st.lock().info.permission = PermissionMode::Auto;
    let (session_id, cwd, admission) = {
        let st = rt.st.lock();
        (
            st.info.id.clone(),
            PathBuf::from(&st.info.cwd),
            engine.0.action_admission(&st),
        )
    };
    let ctx = ToolCtx {
        session_id,
        call_id: "schedule".into(),
        seq: 0,
        cwd,
        cancel: CancellationToken::new(),
        host: Arc::new(Host(engine.0.clone(), false)),
        progress: Arc::new(|_| {}),
        depth: 0,
        cleared: None,
        admission,
    };
    for action in [
        Value::Null,
        json!("Create"),
        json!("UPDATE"),
        json!("Delete"),
        json!("list "),
        json!("unknown"),
        json!(42),
    ] {
        let args = json!({"action":action,"schedule":"@every 1h","prompt":"bad"});
        assert!(matches!(
            crate::tools::meta::Schedule.assess(&args, &ctx),
            Risk::Block { .. }
        ));
        let before = state_snapshot(&engine);
        assert!(
            crate::tools::meta::Schedule
                .run(args.clone(), &ctx)
                .await
                .is_error
        );
        for main in [false, true] {
            let mut t = test_turn(&rt);
            if main {
                t.open.push(("main-call".into(), "schedule".into()));
            }
            let out = direct_call(
                &engine,
                &rt,
                &mut t,
                "schedule",
                args.clone(),
                json!("main-call"),
            )
            .await;
            assert_eq!(out["isError"], true);
            assert!(out.to_string().contains("Unknown schedule action"));
        }
        assert_eq!(state_snapshot(&engine), before);
    }
}

// Keep the real tool name/schema and production hook/MCP path, but replace
// inference/side effects with an exact dispatch counter in the temp engine.
struct DelegationProbe {
    tool: Arc<dyn crate::tools::Tool>,
    calls: Arc<Mutex<Vec<Value>>>,
    started: Arc<tokio::sync::Notify>,
    release: Option<Arc<tokio::sync::Notify>>,
}

impl crate::tools::Tool for DelegationProbe {
    fn name(&self) -> &'static str {
        self.tool.name()
    }
    fn description(&self) -> String {
        self.tool.description()
    }
    fn schema(&self) -> Value {
        self.tool.schema()
    }
    fn kind(&self) -> crate::tools::ToolKind {
        self.tool.kind()
    }
    fn run<'a>(
        &'a self,
        args: Value,
        _ctx: &'a ToolCtx,
    ) -> futures::future::BoxFuture<'a, ToolOutput> {
        Box::pin(async move {
            self.calls.lock().push(args);
            self.started.notify_one();
            if let Some(release) = &self.release {
                release.notified().await;
            }
            ToolOutput::text("Fixture delegation dispatched")
        })
    }
}

#[tokio::test]
async fn native_consumed_delegation_hook_and_mcp_replays_never_rearm() {
    for (name, args) in [
        (
            "schedule",
            json!({"action":"create","schedule":"@every 1h","prompt":"fixture"}),
        ),
        (
            "message_bot",
            json!({"bot":"@fixture","message":"fixture","wait":false}),
        ),
        (
            "message_bot",
            json!({"bot":"@fixture","message":"fixture","wait":true}),
        ),
        (
            "agent",
            json!({"tasks":[{"name":"fixture","prompt":"fixture","model":"fixture/model"}]}),
        ),
    ] {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        // Inventory admission offers message_bot only with a reachable bot.
        // Configure the destination while the probe still prevents inference.
        configure_delegation_destination(&engine, &rt).await;
        let tool = engine.0.registry.read().get(name).unwrap();
        let calls = Arc::new(Mutex::new(Vec::new()));
        engine.0.registry.write().add(Arc::new(DelegationProbe {
            tool,
            calls: calls.clone(),
            started: Arc::new(tokio::sync::Notify::new()),
            release: None,
        }));
        let mut t = test_turn(&rt);
        t.open.push(("main-call".into(), name.into()));
        admit_main(&engine, &rt, &mut t, name, &args).await;
        let first = direct_call(&engine, &rt, &mut t, name, args.clone(), json!("main-call")).await;
        assert_eq!(first["isError"], false, "{name}: {first}");
        assert_eq!(*calls.lock(), vec![args.clone()]);
        assert!(t.admissions.lock().consumed.contains("main-call"));
        assert!(t.admissions.lock().in_flight.is_empty());
        let before = state_snapshot(&engine);
        let hook = policy_hook(&engine, &rt, &mut t, name, &args).await;
        assert!(
            hook.contains("permissionDecision\":\"deny"),
            "{name}: {hook}"
        );
        let (tx, mut rx) = mpsc::unbounded_channel();
        engine.0.claude_permission(
            &rt,
            &mut t,
            "repeat-permission".into(),
            json!({
                "tool_use_id":"main-call", "tool_name":format!("mcp__tessera__{name}"), "input":args
            }),
            Some(&tx),
            &CancellationToken::new(),
        );
        assert!(rx.recv().await.unwrap().contains("\"behavior\":\"deny\""));
        let replay = direct_call(&engine, &rt, &mut t, name, args, json!("main-call")).await;
        assert_eq!(replay["isError"], true, "{name}: {replay}");
        assert_eq!(calls.lock().len(), 1, "{name}: no second dispatch");
        assert!(t.admissions.lock().admitted.is_empty());
        assert_eq!(state_snapshot(&engine), before);
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn native_concurrent_late_gate_answer_cannot_rearm_in_flight_or_consumed_call() {
    let (engine, _dir, rt) = super::super::test_support::engine().await;
    let args = json!({"action":"create","schedule":"@every 1h","prompt":"fixture"});
    let calls = Arc::new(Mutex::new(Vec::new()));
    let started = Arc::new(tokio::sync::Notify::new());
    let release = Arc::new(tokio::sync::Notify::new());
    let tool = engine.0.registry.read().get("schedule").unwrap();
    engine.0.registry.write().add(Arc::new(DelegationProbe {
        tool,
        calls: calls.clone(),
        started: started.clone(),
        release: Some(release.clone()),
    }));
    let mut t = test_turn(&rt);
    t.open.push(("main-call".into(), "schedule".into()));
    admit_main(&engine, &rt, &mut t, "schedule", &args).await;
    let late_admission = MainAdmission {
        tool: "mcp__tessera__schedule".into(),
        hook: t.policy_hooks["main-call"].clone(),
        mode: PermissionMode::Auto,
    };
    let admissions = t.admissions.clone();
    let (gate_send, gate_answer) = tokio::sync::oneshot::channel();
    let (late_tx, mut late_rx) = mpsc::unbounded_channel();
    // Capture a gate answer before dispatch, then release it on another worker
    // only after MCP has consumed the original. Use the production publisher.
    let late = tokio::spawn(async move {
        gate_answer.await.unwrap();
        admissions.lock().publish("main-call".into(), Some(late_admission), |available| {
            late_tx.send(cc::hook_line("late", if available { json!({}) } else {
                json!({"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny"}})
            })).is_ok()
        });
    });
    let (tx, mut rx) = mpsc::unbounded_channel();
    engine.0.claude_mcp(
        &rt,
        &mut t,
        "running".into(),
        &json!({
            "server_name":cc::SERVER,"message":{"id":1,"method":"tools/call","params":{
                "name":"schedule","arguments":args,"_meta":{"claudecode/toolUseId":"main-call"}
            }}
        }),
        Some(&tx),
    );
    tokio::time::timeout(Duration::from_secs(3), started.notified())
        .await
        .unwrap();
    assert!(t.admissions.lock().in_flight.contains("main-call"));
    gate_send.send(()).unwrap();
    late.await.unwrap();
    assert!(
        late_rx
            .recv()
            .await
            .unwrap()
            .contains("permissionDecision\":\"deny")
    );
    assert!(t.admissions.lock().admitted.is_empty());
    assert!(
        policy_hook(&engine, &rt, &mut t, "schedule", &args)
            .await
            .contains("permissionDecision\":\"deny")
    );
    let replay = direct_call(
        &engine,
        &rt,
        &mut t,
        "schedule",
        args.clone(),
        json!("main-call"),
    )
    .await;
    assert_eq!(replay["isError"], true);
    release.notify_one();
    tokio::time::timeout(Duration::from_secs(3), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(t.admissions.lock().in_flight.is_empty());
    assert!(t.admissions.lock().consumed.contains("main-call"));
    assert!(
        policy_hook(&engine, &rt, &mut t, "schedule", &args)
            .await
            .contains("permissionDecision\":\"deny")
    );
    assert_eq!(calls.lock().len(), 1);
}

#[tokio::test]
async fn native_production_null_hook_provenance_rejects_explicit_conflicts() {
    let (engine, _dir, rt) = super::super::test_support::engine().await;
    let args = json!({"action":"create","schedule":"@every 1h","prompt":"fixture"});
    // Omitted fields inherit. Explicit null is accepted only when it matches
    // the mandatory hook's actual null. Explicit child/plan/malformed never do.
    for metadata in [
        json!({}),
        json!({"agent_id":null,"permission_mode":null}),
        json!({"agent_id":"child"}),
        json!({"permission_mode":"plan"}),
        json!({"agent_id":{}}),
        json!({"permission_mode":42}),
        json!({"agent_type":[]}),
        json!({"cwd":{}}),
        json!({"mcp_server":42}),
    ] {
        let mut t = test_turn(&rt);
        t.open.push(("main-call".into(), "schedule".into()));
        admit_main(&engine, &rt, &mut t, "schedule", &args).await;
        assert_eq!(t.policy_hooks["main-call"].actor["agent_id"], Value::Null);
        let mut req =
            json!({"tool_use_id":"main-call","tool_name":"mcp__tessera__schedule","input":args});
        req.as_object_mut()
            .unwrap()
            .extend(metadata.as_object().unwrap().clone());
        let (tx, mut rx) = mpsc::unbounded_channel();
        engine.0.claude_permission(
            &rt,
            &mut t,
            "permission".into(),
            req,
            Some(&tx),
            &CancellationToken::new(),
        );
        let response = rx.recv().await.unwrap();
        let positive = metadata.as_object().unwrap().values().all(Value::is_null);
        assert_eq!(
            response.contains("\"behavior\":\"allow\""),
            positive,
            "{metadata}: {response}"
        );
        assert_eq!(
            t.admissions.lock().admitted.contains_key("main-call"),
            positive
        );
        assert_eq!(
            t.policy_hooks["main-call"].actor["agent_id"],
            Value::Null,
            "original unchanged"
        );
        let before = state_snapshot(&engine);
        let out = direct_call(
            &engine,
            &rt,
            &mut t,
            "schedule",
            args.clone(),
            json!("main-call"),
        )
        .await;
        assert_eq!(out["isError"], !positive, "{metadata}: {out}");
        if !positive {
            assert_eq!(state_snapshot(&engine), before);
        }
    }
}

#[tokio::test]
async fn native_explicit_cli_helper_resume_is_refused_by_policy_hook() {
    let (engine, _dir, rt) = super::super::test_support::engine().await;
    let mut t = test_turn(&rt);
    let before = state_snapshot(&engine);
    let (tx, mut rx) = mpsc::unbounded_channel();
    engine.0.claude_hook(&rt, &mut t, "resume".into(), &json!({
        "callback_id":cc::HOOK_POLICY,"tool_use_id":"resume-call","input":{
            "tool_name":"Agent","tool_input":{"resume":"existing-cli-helper","prompt":"continue"},
            "agent_id":"child","agent_type":"Explore"
        }
    }), Some(&tx));
    assert!(
        rx.recv()
            .await
            .unwrap()
            .contains("permissionDecision\":\"deny")
    );
    assert_eq!(state_snapshot(&engine), before);
}

#[tokio::test]
async fn native_failed_delegation_dispatch_also_consumes_admission() {
    let (engine, _dir, rt) = super::super::test_support::engine().await;
    let args = json!({"action":"create","schedule":"@every 1h","prompt":"fixture"});
    let mut t = test_turn(&rt);
    t.open.push(("main-call".into(), "schedule".into()));
    admit_main(&engine, &rt, &mut t, "schedule", &args).await;
    let before = state_snapshot(&engine);
    let mut changed = args.clone();
    changed["prompt"] = json!("changed");
    let result = direct_call(
        &engine,
        &rt,
        &mut t,
        "schedule",
        changed,
        json!("main-call"),
    )
    .await;
    assert_eq!(result["isError"], true);
    assert!(t.admissions.lock().consumed.contains("main-call"));
    assert!(
        policy_hook(&engine, &rt, &mut t, "schedule", &args)
            .await
            .contains("permissionDecision\":\"deny")
    );
    let replay = direct_call(&engine, &rt, &mut t, "schedule", args, json!("main-call")).await;
    assert_eq!(replay["isError"], true);
    assert_eq!(state_snapshot(&engine), before);
}

/// Claude Code's own `Edit` and `Write` go by their `file_path`: no other
/// field beside it makes another file of it.
#[tokio::test]
async fn an_extra_field_is_not_what_claudes_own_edit_is_measured_by() {
    let (engine, _dir, rt) = super::super::test_support::engine().await;
    let cwd = {
        let mut st = rt.st.lock();
        st.info.permission = PermissionMode::Default;
        PathBuf::from(&st.info.cwd)
    };
    let patch = "*** Begin Patch\n*** Add File: notes.md\n+x\n*** End Patch";
    for tool in ["Edit", "Write"] {
        let mut input = json!({"file_path": "/etc/made-up", "old_string": "a", "new_string": "b",
            "content": "b"});
        let asks = |input: &Value| match engine.0.claude_policy(&rt, &cwd, tool, input, &json!({}))
        {
            Policy::Ask { reason, .. } => reason,
            _ => "nobody is asked".into(),
        };
        let alone = asks(&input);
        assert!(alone.contains("system or start-up file"), "{tool}: {alone}");
        input["patch"] = json!(patch);
        assert_eq!(asks(&input), alone, "{tool}");
    }
}

/// What a tool does and takes is written down only for who asks for the list
/// of them. This one counts how often that is.
struct WrittenDown(Arc<std::sync::atomic::AtomicUsize>);

impl crate::tools::Tool for WrittenDown {
    fn name(&self) -> &'static str {
        "mcp__fixture__look"
    }
    fn description(&self) -> String {
        "Look at a fixture.".into()
    }
    fn schema(&self) -> Value {
        self.0.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        json!({"type":"object"})
    }
    fn kind(&self) -> crate::tools::ToolKind {
        crate::tools::ToolKind::Read
    }
    fn run<'a>(&'a self, _: Value, _: &'a ToolCtx) -> futures::future::BoxFuture<'a, ToolOutput> {
        Box::pin(async { ToolOutput::text("looked") })
    }
}

#[tokio::test]
async fn a_call_is_checked_and_runs_without_writing_down_every_tool() {
    let (engine, _dir, rt) = super::super::test_support::engine().await;
    let written = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let probe = Arc::new(WrittenDown(written.clone()));
    engine.0.registry.write().add(probe);
    rt.st.lock().info.model.provider = cc::PROVIDER.into();
    for name in ["mcp__fixture__look", "docs"] {
        let mut t = test_turn(&rt);
        t.open.push(("main-call".into(), name.into()));
        let hook = policy_hook(&engine, &rt, &mut t, name, &json!({})).await;
        assert!(!hook.contains("\"deny\""), "{hook}");
        let out = direct_call(&engine, &rt, &mut t, name, json!({}), json!("main-call")).await;
        assert_eq!(out["isError"], false, "{name}: {out}");
    }
    assert_eq!(written.load(std::sync::atomic::Ordering::SeqCst), 0);
    engine.0.claude_bridge_tools(&rt.st.lock());
    assert_eq!(written.load(std::sync::atomic::Ordering::SeqCst), 1);
}

/// Whatever a chat is and may do, the names a call is checked against are
/// those of the tools it is offered, in the same order.
#[tokio::test]
async fn the_names_a_call_is_checked_against_are_those_of_the_tools() {
    let (engine, _dir, rt) = super::super::test_support::engine().await;
    configure_delegation_destination(&engine, &rt).await;
    let me = &engine.0;
    let probe = WrittenDown(Default::default());
    me.registry.write().add(Arc::new(probe));
    let bot = me.bots.read()[0].id.clone();
    let names = |tools: Vec<ToolSpec>| tools.into_iter().map(|t| t.name).collect::<Vec<_>>();
    let mut seen = std::collections::HashSet::new();
    let mut st = rt.st.lock();
    let native = st.info.model.provider.clone();
    for n in 0..1 << 8 {
        let on = |bit: usize| n & (1 << bit) != 0;
        st.info.model.provider = if on(0) { cc::PROVIDER } else { &native }.into();
        st.info.permission = match on(1) {
            true => PermissionMode::ReadOnly,
            false => PermissionMode::Auto,
        };
        st.info.lean = on(2);
        st.info.private = on(3);
        st.info.subagents = on(4);
        st.info.bot_id = on(5).then(|| bot.clone());
        st.depth = u8::from(on(6));
        st.tools_only = on(7).then(|| vec!["read", "memory", "mcp__fixture__look", "bash"]);
        for over in [false, true] {
            st.no_tool_calls = over;
            let can = me.claude_capabilities(&st);
            let all = if over {
                Vec::new()
            } else {
                names(me.base_tool_specs(&st))
            };
            assert_eq!(can, all, "{n}");
            let offered = names(me.claude_bridge_tools(&st));
            assert_eq!(me.claude_bridge_names(&st, &can), offered, "{n}");
            seen.insert((can, offered));
        }
    }
    assert!(seen.len() > 12, "{}", seen.len());
}
