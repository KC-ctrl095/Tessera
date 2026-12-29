//! Chat turns run by the user's own Claude Code (`crate::claude_code`):
//! one `claude -p` process per turn, in the chat's folder and the command
//! sandbox, continuing its Claude Code conversation (`--resume`). Its stream
//! becomes ordinary transcript entries and live events, its permission
//! prompts become Tessera approvals, and its usage is recorded as the plan's.
//!
//! Tessera's own tools come along over the turn's pipe (the bridge): Claude
//! Code's `mcp_message` requests are answered with [`Inner::execute_tool_ext`],
//! the dispatch Tessera's own agent uses, on this chat's session, so its
//! approvals, refusals, credential and machine rules apply unchanged.

use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

use super::command_steps::ClaudeCommand;
use super::*;
use crate::claude_code::{self as cc, Link};
use crate::config::VerifyCheck;
use crate::llm::ToolSpec;
use crate::tools::bash::{ChildTree, queue};

pub mod folder;
mod limits;
#[cfg(test)]
mod native_tests;
mod start;

use start::{Ahead, Set, Start, goes_on, hooks_taken};

/// How long a stopped turn may take to wind down before it is killed.
const STOP_GRACE: std::time::Duration = std::time::Duration::from_secs(8);
/// Silence alone is not a failure. Give the CLI time to answer a free probe.
const TURN_QUIET: Duration = Duration::from_secs(15 * 60);
const LIVENESS_GRACE: Duration = Duration::from_secs(10);
/// How long a fresh Claude Code may take to answer its start. Nothing of the
/// chat was sent to it yet, so waiting risks nothing, and a computer whose
/// disk is in full use needs far longer than the usual few seconds to load it
/// (over 40 s was seen).
const START_LIMIT: Duration = Duration::from_secs(5 * 60);
/// From here on the chat says what it waits for.
const START_SHOWN: Duration = Duration::from_secs(10);
/// Once what Claude Code left running in the background is done, how long it
/// may stay quiet before its input closes (it takes the turn up again by itself).
const BACKGROUND_GRACE: std::time::Duration = std::time::Duration::from_secs(20);
/// Right after background work it waited for ended, Claude Code takes the
/// turn up again by itself; its first words may take a while then (a long
/// conversation, a prompt cache gone cold while the work ran).
const RESUME_GRACE: std::time::Duration = std::time::Duration::from_secs(10 * 60);

/// Nothing is left in the background and Claude Code has been quiet long
/// enough to call its run over (see [`BACKGROUND_GRACE`], [`RESUME_GRACE`]).
fn gone_quiet(tasks_left: bool, silent: std::time::Duration, carry_on_expected: bool) -> bool {
    !tasks_left
        && silent
            >= if carry_on_expected {
                RESUME_GRACE
            } else {
                BACKGROUND_GRACE
            }
}
/// The longest a turn's run waits for its background work: hours of work
/// (upgrades, builds, subagents) are normal, and closing its input while
/// that work runs breaks what Claude Code does when it ends. The chat shows
/// as idle meanwhile, so even a dev server left running costs nothing.
/// Helpers that get on and commands that do something are waited for beyond it.
const BACKGROUND_MAX: std::time::Duration = std::time::Duration::from_secs(12 * 3600);
/// Whether a turn's run still waits for what Claude Code left running in the
/// background, keeping its input open meanwhile. Closing it too early is
/// what breaks it: when the work ends, Claude Code takes the turn up again by
/// itself, and then its approvals and Tessera's tools fail ("Stream closed").
#[derive(Default)]
struct BackgroundWait {
    /// Its turn ended with work still running: since when.
    since: Option<tokio::time::Instant>,
    /// The chat was told why a message waits ([`SANDBOX_CHANGED`]).
    told: bool,
}

/// A message never starts new work under a sandbox the user has replaced.
const SANDBOX_CHANGED: &str = "Your message is waiting: the command sandbox was changed, and the work still running in the background uses the old one. Stop everything to send it now.";

#[derive(Debug, PartialEq)]
enum BackgroundTick {
    Expired,
    Stale,
    Current,
}

fn stream_progress(event: &Value) -> bool {
    match event.get("type").and_then(Value::as_str) {
        Some("message_start" | "message_delta" | "message_stop" | "content_block_stop") => true,
        Some("content_block_start") => matches!(
            event.pointer("/content_block/type").and_then(Value::as_str),
            Some("text" | "thinking" | "tool_use" | "redacted_thinking")
        ),
        Some("content_block_delta") => matches!(
            event.pointer("/delta/type").and_then(Value::as_str),
            Some("text_delta" | "thinking_delta" | "input_json_delta" | "signature_delta")
        ),
        _ => false,
    }
}

fn wire_progress(value: &Value) -> bool {
    match value.get("type").and_then(Value::as_str) {
        Some("stream_event") => stream_progress(value.get("event").unwrap_or(&Value::Null)),
        Some("system") => matches!(
            value.get("subtype").and_then(Value::as_str),
            Some(
                "init"
                    | "api_retry"
                    | "status"
                    | "compact_boundary"
                    | "task_started"
                    | "task_progress"
                    | "task_notification"
                    | "task_updated"
                    | "thinking_tokens"
            )
        ),
        Some("control_request") => matches!(
            value.pointer("/request/subtype").and_then(Value::as_str),
            Some("can_use_tool" | "hook_callback" | "mcp_message")
        ),
        Some("assistant" | "user" | "tool_progress" | "tool_use_summary") => true,
        Some("result") => terminal_result(value),
        _ => false,
    }
}

fn terminal_result(value: &Value) -> bool {
    matches!(
        value.get("subtype").and_then(Value::as_str),
        Some(
            "success"
                | "error_during_execution"
                | "error_max_turns"
                | "error_max_budget_usd"
                | "error_max_structured_output_retries"
        )
    )
}

impl BackgroundWait {
    /// Expiry takes precedence over context admission: stale runs must still end.
    fn tick(&self, stale: bool) -> BackgroundTick {
        if self.expired() {
            BackgroundTick::Expired
        } else if stale {
            BackgroundTick::Stale
        } else {
            BackgroundTick::Current
        }
    }

    fn waiting(&self) -> bool {
        self.since.is_some()
    }

    /// Its turn ended with work still running (the first such end counts).
    fn start(&mut self) {
        self.since.get_or_insert_with(tokio::time::Instant::now);
    }

    fn stop(&mut self) {
        self.since = None;
    }

    /// A message from Claude Code's own turn (not a subagent's): it is
    /// working on the turn. (A context line it echoes is no turn.)
    fn takes_turn(v: &Value) -> bool {
        let kind = v.get("type").and_then(Value::as_str);
        Self::answers(v)
            || (kind == Some("user")
                && v.get("parent_tool_use_id").is_none_or(Value::is_null)
                && v.get("isReplay").and_then(Value::as_bool) == Some(true)
                && v.get("isSynthetic").and_then(Value::as_bool) != Some(true))
    }

    /// Its own model at work (not a subagent's): a turn it is in, which ends
    /// with a result.
    fn answers(v: &Value) -> bool {
        let kind = v.get("type").and_then(Value::as_str);
        v.get("parent_tool_use_id").is_none_or(Value::is_null)
            && (kind == Some("assistant")
                || (kind == Some("stream_event") && wire_progress(v))
                || (kind == Some("system")
                    && v.get("subtype").and_then(Value::as_str) == Some("init")))
    }

    /// A line from Claude Code. When it took the turn up again by itself (a
    /// background task ended) it is busy, not waiting, until its next
    /// result: the clock starts over then, however long this wait was.
    /// `true` when this line ended the wait.
    fn heard(&mut self, v: &Value) -> bool {
        let carried_on = self.waiting() && Self::takes_turn(v);
        if carried_on {
            self.stop();
        }
        carried_on
    }

    /// Waited too long (see [`BACKGROUND_MAX`]).
    fn expired(&self) -> bool {
        self.since.is_some_and(|s| s.elapsed() >= BACKGROUND_MAX)
    }

    /// Its time is up: it counts from when a helper last got on.
    fn again(&mut self, moved: tokio::time::Instant) -> bool {
        self.since = self.since.map(|since| since.max(moved));
        !self.expired()
    }
}

/// Its background work ended with nobody left to follow up on it.
const ENDED_EARLY: &str = "Claude Code stopped before it could follow up on its background work. Send a message to continue.";
/// What a subagent's session says when the user stopped it alone.
const STOPPED_ALONE: &str = "Stopped by the user; the chat's turn went on without it.";
/// How the request that stops a command of its own is named, before its call.
const STOP_COMMAND: &str = "stop-command-";
/// Files bigger than this get no copy before Claude Code changes them.
const MAX_SNAPSHOT: u64 = 16 << 20;
/// Claude Code processes kept open between turns at most (see [`ClaudeProcs`]).
const MAX_PARKED: usize = 3;
/// Another `claude` was renewing the shared sign-in: try again after this.
const REFRESH_WAIT: std::time::Duration = std::time::Duration::from_secs(30);
const ACCOUNT_UNAVAILABLE: &str = "This Claude Code account is no longer available. Choose an account and send your message again.";

impl Inner {
    /// The session's turns run in Claude Code.
    pub(super) fn runs_claude_code(&self, st: &RtState) -> bool {
        self.providers.kind_of(&self.effective_model(st).provider) == Some(ProviderKind::ClaudeCode)
    }

    /// The Claude account a provider (`claude-code`, or another account of
    /// the user's) runs as: its `claude` command and its own folder.
    pub(super) fn claude_account(&self, provider: &str) -> Result<cc::Account, ApiError> {
        match self
            .providers
            .configs()
            .into_iter()
            .find(|c| c.id == provider)
        {
            Some(c) if c.kind == ProviderKind::ClaudeCode => Ok(self.providers.claude_account(&c)),
            None if provider == cc::PROVIDER => Ok(cc::Account::default()),
            _ => Err(ApiError::new(ErrorCode::NotFound, ACCOUNT_UNAVAILABLE)),
        }
    }

    /// `claude_code_status`: installed? signed in? (asked again on
    /// `refresh`), for one account (default: the usual one).
    pub(super) async fn claude_code_status(
        &self,
        refresh: bool,
        provider: Option<&str>,
        device: Option<&str>,
    ) -> Result<ClaudeCodeInfo, ApiError> {
        let provider = provider.unwrap_or(cc::PROVIDER);
        let account = self.claude_account(provider)?;
        let refused = self.claude_refused();
        // Kept while nothing speaks against it. What wasn't there may have
        // been installed by hand since, and looking for it starts nothing.
        // One that never said its version couldn't be started then: because
        // of a setting that has changed since, or by 0.2.0, which started
        // none where there is no sandbox.
        let kept = self.providers.claude_code(&account.key()).filter(|d| {
            !refresh
                && d.path.is_some()
                && (d.version.is_some()
                    || refused
                    || !d.refused
                        && !self
                            .providers
                            .claim_claude_check(&account.key(), Duration::from_secs(60)))
        });
        let mut d = match kept {
            Some(d) => d,
            None => self.claude_code_detect(&account).await,
        };
        d.refused = refused;
        Ok(ClaudeCodeInfo {
            running: device.and_then(|d| self.claude_setup.running(d, provider)),
            ..cc::info(&d, &crate::node::hostname(), provider, &account)
        })
    }

    /// The `claude` an account runs: the one last asked about it, while it is
    /// there.
    fn claude_path(&self, account: &cc::Account) -> Option<PathBuf> {
        self.providers
            .claude_code(&account.key())
            .and_then(|d| d.path)
            .filter(|p| p.is_file())
            .or_else(|| cc::locate(&account.command))
    }

    /// The `claude` of every configured account.
    pub(super) fn claude_programs(&self) -> Vec<PathBuf> {
        self.providers
            .configs()
            .iter()
            .filter(|c| c.kind == ProviderKind::ClaudeCode)
            .filter_map(|c| self.claude_path(&self.providers.claude_account(c)))
            .collect()
    }

    /// Ask every configured Claude account about itself again (a refreshed
    /// model list).
    pub(super) async fn claude_code_refresh(&self) {
        let accounts: Vec<cc::Account> = self
            .providers
            .configs()
            .iter()
            .filter(|c| c.kind == ProviderKind::ClaudeCode)
            .map(|c| self.providers.claude_account(c))
            .collect();
        for a in accounts {
            self.claude_code_detect(&a).await;
        }
    }

    /// Usage checks only revisit accounts already set up here.
    pub(super) async fn claude_code_refresh_known(&self) {
        for cfg in self
            .providers
            .configs()
            .into_iter()
            .filter(|c| c.kind == ProviderKind::ClaudeCode)
        {
            let a = self.providers.claude_account(&cfg);
            if self
                .providers
                .claude_code(&a.key())
                .is_some_and(|d| d.path.is_some())
                && self
                    .providers
                    .claim_claude_check(&a.key(), std::time::Duration::from_secs(10 * 60))
            {
                self.claude_code_detect(&a).await;
            }
        }
    }

    /// Run `claude` to ask it about an account, and keep the answer.
    pub(super) async fn claude_code_detect(&self, account: &cc::Account) -> cc::Detection {
        // A user's explicit Check again must notice a just-finished sign-in.
        // Chat and Usage checks are throttled by their callers.
        self.providers.record_claude_check(&account.key());
        let known = self.providers.claude_code(&account.key());
        let refused = self.claude_refused();
        let sandbox = Self::claude_sandbox(self.sandbox_spec());
        let mut d = cc::detect(account, known, sandbox.as_ref()).await;
        d.refused = refused;
        self.claude_code_known(&account.key(), d.clone());
        d
    }

    /// Whether Claude Code can't start here as the setting is now: Strict
    /// wants the full sandbox, and there is none.
    fn claude_refused(&self) -> bool {
        Self::claude_sandbox(self.sandbox_spec())
            .is_some_and(|(_, strict)| crate::sandbox::refusal(strict).is_some())
    }

    /// Keep what is known about a Claude account (by `Account::key`; also
    /// for after a restart, so nothing has to run `claude` then) and tell
    /// clients when it changed.
    pub(super) fn claude_code_known(&self, key: &str, d: cc::Detection) {
        if d.signed_in
            && !d.api_key
            && let Some(plan) = &d.plan
        {
            for cfg in self.providers.configs().into_iter().filter(|c| {
                c.kind == ProviderKind::ClaudeCode && self.providers.claude_account(c).key() == key
            }) {
                self.follow_subscription(&cfg.id, cfg.kind, plan);
            }
        }
        if !self.providers.set_claude_code(key, d) {
            return;
        }
        if let Ok(json) = serde_json::to_string(&self.providers.claude_code_all()) {
            let _ = self.store.kv_set("claude_code_detected", &json);
        }
        let _ = self.events.send(Event::ProvidersChanged);
    }

    /// What a turn showed about an account's sign-in (it failed for want of
    /// one, or worked).
    fn claude_code_signed_in(&self, key: &str, signed_in: bool) {
        if let Some(mut d) = self.providers.claude_code(key) {
            d.signed_in = signed_in;
            self.claude_code_known(key, d);
        }
    }

    /// What earlier runs learnt: Claude Code's model list and whether it is
    /// installed and signed in. Nothing runs `claude` here.
    pub(super) fn claude_code_restore(&self) {
        if let Ok(Some(json)) = self.store.kv_get("claude_code_detected")
            && let Ok(known) = serde_json::from_str::<HashMap<String, cc::Detection>>(&json)
        {
            for (key, d) in known {
                self.providers.set_claude_code(&key, d);
            }
        }
        for cfg in self
            .providers
            .configs()
            .into_iter()
            .filter(|c| c.kind == ProviderKind::ClaudeCode)
        {
            if let Ok(Some(json)) = self.store.kv_get(&claude_models_key(&cfg.id))
                && let Ok((scope, models)) =
                    serde_json::from_str::<([u8; 32], Vec<ModelInfo>)>(&json)
            {
                self.providers.restore_cli_models(&cfg, scope, models);
            }
        }
    }

    /// The models Claude Code tells of in its answer to `initialize`.
    fn claude_models_told(&self, model: &ModelRef, fast: bool, reply: &Value) {
        if !reply.get("models").is_some_and(Value::is_array) {
            return;
        }
        let models = cc::models_from_init(reply, &model.provider);
        if self.providers.set_discovered(&model.provider, models) {
            self.save_cli_model_facts(&model.provider);
        }
        self.providers
            .catalog_miss(model, fast, &self.config.read());
    }

    fn save_cli_model_facts(&self, provider: &str) {
        if let Some(list) = self.providers.cli_facts(provider)
            && let Ok(json) = serde_json::to_string(&list)
        {
            let _ = self.store.kv_set(&claude_models_key(provider), &json);
        }
        let _ = self.events.send(Event::ProvidersChanged);
    }

    /// Tessera's tools offered to Claude Code in this chat: what Tessera's
    /// own agent is offered here (a bot's preset, the permission mode,
    /// `machines` once there is one…), less what Claude Code has itself.
    /// Private chats expose only the chosen search provider, never local tools.
    pub(super) fn claude_bridge_tools(&self, st: &RtState) -> Vec<ToolSpec> {
        let bridged = self.claude_bridged(st);
        self.callable_tools(st)
            .into_iter()
            .filter(|t| bridged(&t.name))
            .map(|mut t| {
                t.description = cc::bridge_description(&t.name, &t.description);
                if t.name == "save_secret" {
                    t.description = "List names or ask the user for a key or login. Never send values here. Never collect Claude sign-in credentials.".into();
                    t.parameters = crate::tools::secrets::entry_schema().into();
                }
                t
            })
            .collect()
    }

    /// Their names, which is all a call is checked against (`can`: those of all
    /// this chat may use).
    fn claude_bridge_names(&self, st: &RtState, can: &[String]) -> Vec<String> {
        // (On its way to another model, which may be offered fewer.)
        if !self.runs_claude_code(st) {
            let tools = self.claude_bridge_tools(st);
            return tools.into_iter().map(|t| t.name).collect();
        }
        let bridged = self.claude_bridged(st);
        can.iter().filter(|name| bridged(name)).cloned().collect()
    }

    /// Which of the tools a chat may use Claude Code gets from Tessera.
    fn claude_bridged(&self, st: &RtState) -> impl Fn(&str) -> bool + use<> {
        let protected = !self.redaction_secrets().is_empty();
        let search = self.claude_tessera_search() || protected;
        let private = st.info.private;
        // Private CLI chats use their built-ins, with only an explicitly
        // selected public search bridged. Preserve that narrower contract
        // even when callable_tools offers a public reader to native chats.
        move |name| {
            (!private || name == "web_search" || (protected && name == "web_fetch"))
                && (cc::bridged(name) || (name == "web_search" && search))
        }
    }

    /// An explicit provider choice, or an installed provider in Auto. Default
    /// Auto with no configured service leaves Claude's WebSearch available.
    fn claude_tessera_search(&self) -> bool {
        let cfg = self.config.read();
        cfg.web.search != "auto"
            || cfg
                .web
                .searxng_url
                .as_ref()
                .is_some_and(|u| !u.trim().is_empty())
            || crate::tools::web::KEYED
                .iter()
                .any(|p| self.auth.get(&crate::tools::web::key_id(p)).is_some())
    }

    /// Tessera's context for a Claude Code chat (`--append-system-prompt-file`):
    /// its tools in a few lines, memory and the user profile, a bot's persona,
    /// knowledge and contacts, the credentials it may use, the user's own
    /// instructions. Scanned like the native prompt; findings are reported.
    fn claude_context(&self, st: &mut RtState, tools: &[ToolSpec]) -> String {
        let (text, findings) = self.claude_context_scanned(st, tools);
        self.report_findings(st, findings);
        text
    }

    /// The same, with what was found in it.
    fn claude_context_scanned(&self, st: &RtState, tools: &[ToolSpec]) -> (String, Vec<String>) {
        let names: Vec<String> = tools.iter().map(|t| t.name.clone()).collect();
        let has = |n: &str| names.iter().any(|t| t == n);
        let speaker = self.speaker_bot(st);
        let cfg = self.config.read().clone();
        let mut blocks = Vec::new();
        blocks.push(self.helper_note(st).to_string());
        let secrets = self.redaction_secrets();
        if !secrets.is_empty() {
            blocks.push("Stored credentials are protected by Tessera. Use mcp__tessera__read, grep, glob, edit, write, bash, job and web tools for content. Native content tools and external MCP servers are disabled while stored values exist. Planning and helpers still use Claude Code's loop.".into());
        }
        let mut findings = Vec::new();
        if names.iter().any(|n| n.starts_with("mcp__")) {
            blocks.push("Tools named `mcp__…` relay the user's Tessera-configured external integrations, with Tessera's permissions.".into());
        }
        let cwd = PathBuf::from(&st.info.cwd);
        let (project, found) =
            crate::prompt::claude_project_context(&cwd, &self.protected_paths(), &secrets);
        if !project.is_empty() {
            blocks.push(format!("# Project instructions\n{project}"));
        }
        findings.extend(found);
        if has("skill") {
            let (index, found) = crate::skills::prompt_index_scanned(&self.skills_for(&cwd));
            blocks.push(index);
            findings.extend(found);
        }
        // A scheduled duty: nobody watches; it ends with a report.
        if st.info.kind == SessionKind::Job {
            blocks.push(crate::prompt::JOB.to_string());
        }
        if cfg.memory.enabled {
            // A terminal chat: only the user profile, as in Tessera's own.
            let (mut memory, found) = if st.info.lean {
                self.memory_for(st).profile_block_scanned()
            } else {
                self.memory_for(st).prompt_block_scanned()
            };
            // A bot with its own memory is told which memory is whose.
            if let Some(g) = speaker.as_ref().and_then(crate::bots::memory_guidance) {
                memory.push_str(&g);
            }
            if !memory.trim().is_empty() {
                blocks.push(format!("# Memory\n{memory}"));
            }
            findings.extend(found);
        }
        if let Some(b) = speaker.as_ref().filter(|b| !b.knowledge.is_empty()) {
            let notes: Vec<NoteInfo> = b
                .knowledge
                .iter()
                .filter_map(|id| self.store.note(id).ok().flatten())
                .map(|n| notes::note_info(&n))
                .collect();
            blocks.push(crate::bots::knowledge_block(&notes));
        }
        if has("message_bot") {
            blocks.push(crate::bots::contacts_block(
                speaker.as_ref(),
                &self.all_bots(),
                self.config.read().security.bot_handoff,
            ));
        }
        if has("bash")
            && let Some(secrets) = self.secrets_prompt(st)
        {
            blocks.push(secrets);
        }
        if let (true, Some(b)) = (is_room(&st.info), speaker.as_ref()) {
            let bots = self.all_bots();
            let members: Vec<&Bot> = bots
                .iter()
                .filter(|m| st.info.members.contains(&m.id))
                .collect();
            blocks.push(crate::bots::channel_block(&st.info.title, b, &members));
        }
        if let Some(extra) = cfg.agent.instructions.as_deref()
            && !extra.trim().is_empty()
        {
            blocks.push(format!("# The user's instructions\n{}", extra.trim()));
        }
        let persona = speaker.as_ref().map(crate::bots::persona);
        let text = cc::context(&names, persona.as_deref(), &blocks);
        (crate::prompt::redact_saved(&text, &secrets), findings)
    }

    /// The Claude Code conversation the session (or, in a channel, the bot
    /// speaking now) continues.
    fn claude_link(&self, st: &RtState) -> Option<Link> {
        match st.speaker.as_ref().filter(|_| is_room(&st.info)) {
            Some(bot) => st.internal.claude_code_bots.get(bot).cloned(),
            None => st.internal.claude_code.clone(),
        }
    }

    fn set_claude_link(&self, st: &mut RtState, link: Option<Link>) {
        match st.speaker.clone().filter(|_| is_room(&st.info)) {
            Some(bot) => match link {
                Some(l) => {
                    st.internal.claude_code_bots.insert(bot, l);
                }
                None => {
                    st.internal.claude_code_bots.remove(&bot);
                }
            },
            None => st.internal.claude_code = link,
        }
    }

    /// A turn of a chat that is on Claude Code, or the rest of one that was
    /// just switched to it. A user's own chat pauses at its step limit.
    pub(super) async fn claude_turn(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        cancel: &CancellationToken,
        moved: &mut bool,
    ) -> Outcome {
        let (sid, bounded, start) = {
            let st = rt.st.lock();
            (st.info.id.clone(), user_chat(&st.info), st.info.steps)
        };
        // Nothing more is asked of the server it was on, if it was on one.
        self.providers.release_slot(&sid);
        let limit = {
            let cfg = self.config.read();
            u64::from(cfg.agent.max_steps.max(1)) * u64::from(cfg.agent.chat_max_rounds.max(1))
        };
        let work = crate::activity::monitor(
            &crate::activity::CLAUDE,
            self.claude_code_turn(rt, cancel, moved),
        );
        tokio::pin!(work);
        let mut ticks = tokio::time::interval(Duration::from_secs(1));
        ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            tokio::select! {
                result = &mut work => return result,
                _ = ticks.tick(), if bounded => {
                    let steps = u64::from(rt.st.lock().info.steps.saturating_sub(start));
                    if steps >= limit {
                        cancel.cancel();
                        self.dismiss_approvals_for(&sid);
                        self.claude.close_for(&sid);
                        let _ = tokio::time::timeout(Duration::from_secs(10), &mut work).await;
                        self.notice(rt, NoticeLevel::Warning, format!("Paused after {steps} steps in one turn. Send a message to continue."));
                        return Outcome::Done;
                    }
                }
            }
        }
    }

    /// One turn (and the follow-ups queued meanwhile) in Claude Code. A
    /// plan's usage limit with a known reset is waited out, as in Tessera's
    /// unattended turns, within one bounded wait budget.
    async fn claude_code_turn(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        cancel: &CancellationToken,
        moved: &mut bool,
    ) -> Outcome {
        let sid = rt.st.lock().info.id.clone();
        // This turn goes on with what its kept process started by itself
        // (taken at once: a turn that ends early must not leave it behind).
        let mut resumed = self.claude.resumed.lock().remove(&sid);
        if let Err(why) = self.check_actor(&rt.st.lock()) {
            return Outcome::Failed(why.into());
        }
        rt.st.lock().folder.unanswered = None;
        let mut waits = limits::Waits::default();
        let mut retry_rejected = false;
        let mut busy = 0;
        let mut binding = None;
        // Accounts this turn moved away from (their plan's limit reached).
        let mut tried: Vec<String> = Vec::new();
        let mut switched = false;
        // Asked before a restart: the same cards first, so it knows the
        // answers when it goes on.
        if let Err(e) = self.claude_held_asks(rt, cancel).await {
            return Outcome::Failed(format!("Could not save an approval's answer: {e}"));
        }
        self.asked_before_is_over(rt);
        // Before anything is looked at that a start goes by: the folder and
        // the permission may be chosen anew while it waits. (Once is enough:
        // none is started ahead for a chat whose turn runs.)
        if !self.claude.started(&sid, cancel).await {
            return Outcome::Aborted;
        }
        loop {
            let (here, left) = {
                let mut st = rt.st.lock();
                // (An account that is gone is for the attempt to say.)
                let left = self
                    .providers
                    .kind_of(&self.effective_model(&st).provider)
                    .is_some_and(|kind| kind != ProviderKind::ClaudeCode);
                if !left {
                    // Claude Code reports what it holds.
                    st.recount_due = false;
                }
                (st.here.clone(), left)
            };
            // The user picked another model meanwhile: that one goes on from
            // here, in Claude Code (maybe on another account) or outside it.
            if std::mem::take(&mut switched) || left {
                // Asked again as it is of a Claude model, and of no other.
                let compact = self.store.history(&sid).is_ok_and(|h| asked_to_compact(&h));
                if compact && left {
                    return Outcome::Done;
                }
                if !compact && let Err(e) = self.tell_switched(rt) {
                    return Outcome::Failed(format!("Could not save the change of model: {e}"));
                }
                if left {
                    *moved = true;
                    return Outcome::Done;
                }
                binding = None;
                retry_rejected = true;
            }
            if !self.may_start(rt, "", cancel).await {
                return Outcome::Aborted;
            }
            // What came until now is there from its first word on, beside
            // what a restart or a wait did: handed over once it is at work,
            // it would come after it was told to go on (or to read it first).
            let (rows, id) = {
                let mut st = rt.st.lock();
                // What comes from here on is still to be handed over.
                let said = st.said();
                st.gave(Some(said));
                let rows = if is_room(&st.info) {
                    Vec::new()
                } else {
                    st.take_queue(Queue::Steer)
                };
                (rows, st.info.id.clone())
            };
            if rows.iter().any(|w| w.author.is_none()) {
                self.close_left_asks(&id);
            }
            if let Err(e) = self.append_steers(rt, rows) {
                return Outcome::Failed(format!("Could not save queued message: {e}"));
            }
            let mut tries = 0;
            let rejected = std::mem::take(&mut retry_rejected);
            let (outcome, limit) = loop {
                // Where nobody knows yet whether `claude` works here, it is
                // asked now: that can take seconds, and what is chosen meanwhile
                // counts.
                let provider = self.effective_model(&rt.st.lock()).provider;
                if let Ok(account) = self.claude_account(&provider) {
                    self.claude_check(&account).await;
                }
                // Looked at anew for every start: it may just have changed.
                // (Nothing may wait between this and the attempt: which folder
                // and which permission the chat has is read there once more.)
                let Some(folder) = self.claude_folder(rt, cancel, &here).await else {
                    switched = !cancel.is_cancelled() && here.is_cancelled();
                    break (Outcome::Aborted, None);
                };
                let goes_on = std::mem::take(&mut resumed);
                match self
                    .claude_code_attempt(
                        rt,
                        (cancel, &here),
                        &mut binding,
                        rejected,
                        &folder,
                        goes_on,
                    )
                    .await
                {
                    Ok(r) => break r,
                    Err(Retry::Switched) => {
                        switched = true;
                        break (Outcome::Done, None);
                    }
                    Err(_) if tries >= 2 => {
                        break (
                            Outcome::Failed(
                                "Claude Code could not continue this chat. Send a message to try again."
                                    .into(),
                            ),
                            None,
                        );
                    }
                    // A conversation Claude Code no longer has: start a new one,
                    // told what happened so far.
                    Err(Retry::Afresh) => {
                        tries += 1;
                        self.set_claude_link(&mut rt.st.lock(), None);
                        self.save(rt);
                    }
                    // The kept process was gone: a new one, same conversation.
                    Err(Retry::Again) => tries += 1,
                }
            };
            // What stopped a model that was left no longer matters (a provider's
            // own stop for safety ends the turn as ever).
            if let Outcome::Failed(why) = &outcome {
                switched = here.is_cancelled()
                    && !cancel.is_cancelled()
                    && why != super::PROVIDER_SAFETY_NOTICE;
            }
            if switched {
                continue;
            }
            // A changed inventory ends a clean run before delivering the next
            // queued turn. Re-launch only here, never in a live tool/turn.
            if matches!(outcome, Outcome::Done) && !cancel.is_cancelled() {
                let next = {
                    let mut st = rt.st.lock();
                    // (For another model it is a turn of its own.)
                    if is_room(&st.info) || st.bot_depth > 0 || here.is_cancelled() {
                        None
                    } else {
                        st.take_one(Queue::Steer)
                            .or_else(|| st.take_one(Queue::FollowUp))
                    }
                };
                if let Some(w) = next {
                    if let Err(e) = self.append_waiting(rt, w) {
                        return Outcome::Failed(format!("Could not save queued message: {e}"));
                    }
                    self.queue_changed(&rt.st.lock());
                    continue;
                }
            }
            // Its sign-in was being renewed by another `claude`: shortly again.
            if let Outcome::Failed(why) = &outcome
                && cc::refreshing(why)
                && busy < 2
                && !cancel.is_cancelled()
            {
                busy += 1;
                retry_rejected = true;
                tracing::info!("another claude is renewing this sign-in; trying again");
                self.show_waiting(rt, Some("Waiting for your Claude sign-in to renew".into()));
                tokio::select! {
                    _ = tokio::time::sleep(REFRESH_WAIT) => {}
                    _ = here.cancelled() => switched = true,
                    _ = cancel.cancelled() => return Outcome::Aborted,
                }
                self.show_waiting(rt, None);
                continue;
            }
            let (Outcome::Failed(_), Some(hit)) = (&outcome, limit) else {
                return outcome;
            };
            if cancel.is_cancelled() {
                return Outcome::Aborted;
            }
            let (info, current) = {
                let st = rt.st.lock();
                (st.info.clone(), self.effective_model(&st))
            };
            let (provider, account) = binding
                .as_ref()
                .expect("a limit came from a Claude account");
            if current.provider != *provider
                || self.claude_account(provider).as_ref().ok() != Some(account)
            {
                return Outcome::Failed(ACCOUNT_UNAVAILABLE.into());
            }
            // The plan's limit is reached: the same model on the user's next
            // Claude account, for good, if they asked for that (`[accounts]`).
            // Private turns may wait and retry on the same account, never move.
            if !info.private
                && let Some(next) = self.next_account(&current, &tried)
            {
                tried.push(current.provider.clone());
                if self.move_to_account(rt, &current, &next) {
                    binding = None;
                    continue;
                }
            }
            let last_user = self.store.history(&info.id).ok().and_then(|history| {
                history.iter().rev().find_map(|e| match &e.body {
                    EntryBody::User { author: None, .. } => Some(e.ts),
                    _ => None,
                })
            });
            if info.kind == SessionKind::Subagent {
                return Outcome::Failed(hit.notice(false));
            }
            let window = hit.notification_window(&info.id, &account.key());
            rt.st.lock().claude_limit_window = window.clone();
            let unattended = limits::unattended(&info, last_user, now_ms());
            let Some(wait) = waits.next(&hit, unattended, now_ms(), tokio::time::Instant::now())
            else {
                return Outcome::Failed(hit.notice(false));
            };
            tracing::info!("claude code: waiting {wait:?} for the plan's limit");
            self.notice(rt, NoticeLevel::Warning, hit.notice(true));
            let notify = self.config.read().agent.notify_after_minutes > 0.0
                && !rt.st.lock().claude_limit_notified;
            if notify
                && self.notify_long_work_window(
                    rt,
                    now_ms(),
                    "Waiting for your Claude plan's limit",
                    hit.notice(true),
                    window.as_ref().map(|(id, at)| (id.as_str(), *at)),
                )
            {
                // Not before insertion succeeds. Duplicate persisted windows
                // also suppress this run's terminal error/Finished message.
                rt.st.lock().claude_limit_notified = true;
            }
            retry_rejected = true;
            self.show_limit_wait(rt, Some(now_ms() + wait.as_millis() as u64));
            let _rest = self.winding.at_rest(&info.id, "");
            tokio::select! {
                _ = tokio::time::sleep(wait) => {}
                _ = here.cancelled() => switched = true,
                _ = cancel.cancelled() => return Outcome::Aborted,
            }
            self.show_limit_wait(rt, None);
        }
    }

    /// One `claude` run, with the public plan rejection if it stopped the turn.
    async fn claude_code_attempt(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        (cancel, here): (&CancellationToken, &CancellationToken),
        binding: &mut Option<(String, cc::Account)>,
        retry_rejected: bool,
        folder: &folder::Use,
        resumed: bool,
    ) -> Result<(Outcome, Option<limits::Hit>), Retry> {
        if cancel.is_cancelled() {
            return Ok((Outcome::Aborted, None));
        }
        let history_epoch = rt.st.lock().internal.claude_history_epoch;
        let context_epoch = rt.st.lock().internal.claude_context_epoch;
        let delegated = rt.st.lock().internal.subagent.is_some();
        let (sid, model, cwd, mode, thinking, private, link, room, helper, bot, fast) = {
            let st = rt.st.lock();
            (
                st.info.id.clone(),
                self.effective_model(&st),
                PathBuf::from(&st.info.cwd),
                self.effective_permission(&st),
                st.info.thinking,
                st.info.private,
                self.claude_link(&st),
                is_room(&st.info),
                // Tessera's own helper (the memory review): its tools only.
                st.info.internal && st.tools_only.is_some(),
                self.speaker_bot(&st).filter(|_| !st.info.internal),
                st.info.fast,
            )
        };
        let failed = |msg: String| Ok((Outcome::Failed(msg), None));
        // The Claude account the chat's model is on (its own folder, for any but the usual one).
        let Ok(account) = self.claude_account(&model.provider) else {
            return failed(ACCOUNT_UNAVAILABLE.into());
        };
        let (provider, expected) =
            binding.get_or_insert_with(|| (model.provider.clone(), account.clone()));
        if *provider != model.provider || *expected != account {
            return failed(ACCOUNT_UNAVAILABLE.into());
        }
        if self.claude_check(&account).await
            && (self.effective_model(&rt.st.lock()).provider != model.provider
                || self.claude_account(&model.provider).ok().as_ref() != Some(&account))
        {
            return failed(ACCOUNT_UNAVAILABLE.into());
        }
        let Some(path) = self.claude_path(&account) else {
            self.claude_code_known(&account.key(), cc::Detection::default());
            return failed(
                cc::info(
                    &cc::Detection::default(),
                    &crate::node::hostname(),
                    &model.provider,
                    &account,
                )
                .hint,
            );
        };
        if let Err(e) = self.refresh_environment(rt) {
            return failed(e.to_string());
        }
        // Continue Claude Code's conversation only if it is this chat's here
        // ([`goes_on`]) and nothing it saw was rewound since. A helper starts
        // afresh each time.
        let profile_scope = self.memory_for(&rt.st.lock()).profile_scope();
        let link =
            link.filter(|l| !helper && goes_on(l, &sid, &cwd, &model.provider, profile_scope));
        // Then the end of the chat is enough, from the turn on that it saw
        // last. (A long chat is some hundred MB.)
        let from = link.as_ref().filter(|_| !retry_rejected).map_or(0, |l| {
            let st = rt.st.lock();
            let unread = st.internal.unread_human.iter().copied().min();
            unread.map_or(l.seq, |seq| seq.min(l.seq))
        });
        let known = |l: &cc::Link, entries: &[Entry]| {
            entries.iter().any(|e| e.seq == l.seq && e.ts == l.ts)
        };
        let read = self
            .store
            .entries_from_turn(&sid, from)
            .and_then(|entries| {
                if from == 0 || link.as_ref().is_some_and(|l| known(l, &entries)) {
                    return Ok(entries);
                }
                self.store.entries(&sid, 0)
            });
        let entries = match read {
            Ok(e) => e,
            Err(e) => return failed(e.to_string()),
        };
        let link = link.filter(|l| known(l, &entries));
        let seen = link.as_ref().map_or(0, |l| l.seq);
        // The profile it was first told is the profile as it is now (the same
        // shelves, no owner edit since). If not, the context is built again
        // from what this chat may read today, and it is told so once.
        let profile_current = profile_scope.is_some()
            && link
                .as_ref()
                .is_some_and(|l| l.profile_scope == profile_scope);
        // The user's messages it was sent and never took up: still new to
        // it, wherever they are in the transcript by now. A later input
        // can be accepted while an earlier one was explicitly cancelled.
        // Only that input's echo, or a rewind, removes its own marker.
        let unread = {
            let mut st = rt.st.lock();
            st.internal.unread_human.retain(|seq| {
                entries.iter().any(|e| {
                    e.seq == *seq && matches!(e.body, EntryBody::User { author: None, .. })
                })
            });
            st.internal.unread_human.clone()
        };
        // Added to the chat since Claude Code last saw it (a helper's report,
        // a note): never skipped, even when it carries on by itself.
        let unseen = !unread.is_empty()
            || entries
                .iter()
                .any(|e| e.seq > seen && !matches!(e.body, EntryBody::Notice { .. }));
        let mut prompt = match bot.as_ref().filter(|_| room) {
            Some(b) => {
                let bots = self.all_bots();
                let handle = |id: &str| {
                    bots.iter()
                        .find(|x| x.id == id)
                        .map(|x| format!("@{}", x.handle))
                        .unwrap_or_else(|| "a bot".into())
                };
                room_prompt(&entries, seen, &b.id, &handle)
            }
            None => {
                // Who wrote what it hasn't seen (a bot, another chat's
                // agent), as Tessera's own turns label it; harness notes
                // say what they are.
                let labels = self.author_labels(&entries, &rt.st.lock());
                let label = |a: &str| match a {
                    "harness" => String::new(),
                    a => labels.get(a).cloned().unwrap_or_default(),
                };
                // A plan or sign-in rejection needs the rejected request,
                // even though the CLI echoed it. Only this explicit retry
                // can repeat an accepted tail. Never rewind the stored link.
                let through = if retry_rejected {
                    seen.min(entries[..prompt_tail(&entries)].last().map_or(0, |e| e.seq))
                } else {
                    seen
                };
                prompt(&entries, through, &unread, &label)
            }
        };
        self.claude_picture_parts(rt, &model, &mut prompt);
        if !room && let Some(note) = super::live_feedback::previous_failure(&entries) {
            prompt.insert(0, ContentPart::text(note));
        }
        if !room && rt.st.lock().voice_turn {
            prompt.push(ContentPart::text(super::voice::TURN_INSTRUCTION));
        }
        // Private chats keep nothing on disk: a scratch folder, no history.
        let dir = if private {
            let d = std::env::temp_dir().join(format!("tessera-private-{sid}"));
            if let Err(e) = std::fs::create_dir_all(&d) {
                return failed(format!("Could not make a scratch folder: {e}"));
            }
            d
        } else {
            cwd.clone()
        };
        // A folder that is gone (or can't be opened) would read as Claude Code
        // failing to start: say what it is.
        if !dir.is_dir() {
            return failed(format!(
                "This chat's folder ({}) doesn't exist or can't be opened. Choose another folder for this chat, then send your message again.",
                dir.display()
            ));
        }
        let directory = match self.process_directory(rt, &dir) {
            Ok(d) => d,
            Err(e) => return failed(e),
        };
        let place = directory.identity();
        // The model's own window from the start of the turn (an older Tessera could
        // have stored another model's).
        if let Some(i) = self.providers.model_info(&model) {
            rt.st.lock().info.context.window = i.context_window;
        }
        let set = Set {
            account: account.clone(),
            model: model.clone(),
            mode,
            thinking,
            fast,
            private,
            helper,
            dir: dir.clone(),
        };
        let known_context =
            (link.as_ref().filter(|_| profile_current)).and_then(|l| l.context.clone());
        let (start, findings) =
            self.claude_start(rt, &sid, set, known_context, folder.clone(), context_epoch);
        self.report_findings(&mut rt.st.lock(), findings);
        let (key, hooks, fast) = (start.key(), start.hooks, start.set.fast);
        let (ledger_version, ledger_update) = ledger_context(rt.st.lock().info.task.as_ref());
        let knows_ledger = link
            .as_ref()
            .is_some_and(|l| l.ledger_version == ledger_version);
        if !private && !helper {
            let update = if knows_ledger {
                known_ledger(&ledger_version)
            } else {
                ledger_update
            };
            prompt.insert(0, ContentPart::text(update));
        }
        if !helper
            && !room
            && !start
                .context
                .as_ref()
                .is_some_and(|c| c.text.contains(crate::prompt::PUBLIC_FIRST))
        {
            prompt.insert(0, ContentPart::text(crate::prompt::PUBLIC_FIRST));
        }
        if link.is_some() && !profile_current && !private && !helper && !room {
            prompt.insert(0, ContentPart::text(PROFILE_RENEWED));
        }
        if let Some(note) = self.helper_request_note(&rt.st.lock()) {
            prompt.push(ContentPart::text(note));
        }
        let secure_entry = rt.st.lock().internal.claude_secure_entry;
        if secure_entry && let Some(credentials) = self.secrets_prompt(&rt.st.lock()) {
            // Metadata only. The original appended context stays frozen;
            // freshly saved variable names arrive as normal turn context.
            prompt.insert(0, ContentPart::text(passwords_note(&credentials)));
        }
        // Claude Code reads a command (`/compact`, a skill) only in the last
        // part (2.1.354): what Tessera adds goes before it.
        if let Some(text) = command(&entries)
            && let Some(i) = prompt
                .iter()
                .rposition(|p| matches!(p, ContentPart::Text { text: t } if t == text))
        {
            let part = prompt.remove(i);
            prompt.push(part);
        }
        let keep_open = self.config.read().agent.claude_keep_open_minutes;
        let (mut carried, mut carried_closed) = (false, false);
        let read = match self.claude.has_ahead(&sid) {
            true => {
                let (instructions, _) = self.claude_folder_instructions(&start);
                tokio::select! {
                    read = self.claude_read(&start.set, &instructions) => read,
                    _ = cancel.cancelled() => return Ok((Outcome::Aborted, None)),
                }
            }
            false => None,
        };
        let now = Now {
            session: link.as_ref().map(|l| l.session.as_str()),
            key: &key,
            place,
            read: read.as_ref(),
            secure_entry,
        };
        let kept = match self.claude.take(&sid) {
            Some(p) if p.fits(&now) => {
                carried = p.carried();
                p.resume().await
            }
            // Started another way than it would be now (settings changed):
            // never continue under the old ones, even what it started itself.
            // And never two at once: what the person's own hooks and servers
            // put away when one ends, the next may need.
            Some(p) => {
                carried_closed = p.carried();
                let _ = p.rest(&sid, &self.claude.left).await;
                None
            }
            None => None,
        };
        // It is in the middle of a turn of its own: its lines so far come first.
        let adopted = carried && kept.is_some();
        if resumed && !adopted {
            if !carried_closed {
                // Its process is gone (it ended, or a Stop closed it): nothing
                // goes on that nobody asked for.
                self.notice(rt, NoticeLevel::Info, ENDED_EARLY);
                return Ok((Outcome::Done, None));
            }
            tracing::info!(
                "session {sid}: goes on in a new run, with the settings changed meanwhile"
            );
        }
        let warm = kept.is_some();
        rt.st.lock().internal.claude_secure_entry = false;
        let mut proc = match kept {
            Some(p) => p,
            None => {
                let (instructions, findings) = self.claude_folder_instructions(&start);
                self.report_findings(&mut rt.st.lock(), findings);
                let resume = link.as_ref().map(|l| l.session.as_str());
                match self.claude_spawn(&sid, &path, &start, &instructions, resume, directory) {
                    Ok(p) => p,
                    Err(e) => return failed(e),
                }
            }
        };
        let Start { tools, context, .. } = start;
        let wtx = proc.wtx.take().expect("a process has its input");
        // No user work enters a fresh CLI until it accepts the hook registration.
        let mut initial_prompt = Some(prompt);
        let start = tokio::time::Instant::now();
        let mut start_due = start + START_SHOWN;

        let author = self.speaker_id(&rt.st.lock());
        let mut t = Turn::new(sid.clone(), model.clone(), dir.clone(), mode, author);
        t.limit_generation = self.providers.plan_limits().generation(&model.provider);
        t.command = account.key();
        if !private && !helper {
            t.resume = Some((
                history_epoch,
                Link {
                    owner: sid.clone(),
                    profile_scope,
                    provider: model.provider.clone(),
                    dir: dir_key(&cwd),
                    ..Default::default()
                },
            ));
        }
        t.first = link.is_none();
        t.room = room;
        t.fast = fast;
        t.guard = self.guardrails(rt);
        t.turn_from = entries
            .iter()
            .rev()
            .find(|e| matches!(e.body, EntryBody::User { .. }))
            .map_or(0, |e| e.seq.saturating_sub(1));
        t.completion_ledger = completion_ledger(rt);
        t.ledger_version = link
            .as_ref()
            .map(|l| l.ledger_version.clone())
            .unwrap_or_default();
        t.last = link.as_ref().map(|l| (l.seq, l.ts));
        let initial_boundary = entries.last().map(|e| (e.seq, e.ts));
        rt.st.lock().ledger_steps.clear();
        let initial_ledger = (!private && !helper && !knows_ledger).then_some(ledger_version);
        // A report saved just before the pipe closed may precede the new
        // user message. Renew only when the CLI accepts the resent input.
        let initial_report = link.is_some() && entries.iter().rev().take_while(|e| e.seq > seen).any(|e| {
            matches!(&e.body, EntryBody::User { author, .. } if self.claude_own_report(&sid, author.as_deref()))
        });
        // The turn may last for hours and needs none of it.
        drop(entries);
        let send_initial =
            |t: &mut Turn, tx: &mpsc::UnboundedSender<String>, prompt: &[ContentPart]| {
                if !t.send_input(tx, prompt, initial_ledger.clone(), initial_boundary, false) {
                    return false;
                }
                let input = t.pending_inputs.back_mut().expect("sent input");
                input.completion_dependency = initial_report;
                // Read once this prompt is taken up.
                input.human = unread.clone();
                true
            };
        if adopted {
            // A turn of its own (it started it): nothing to send unless a
            // message started this turn or something reached the chat since
            // its last turn; it takes that up after its own.
            t.adopted = true;
            t.started = true;
            t.claude_session = link.as_ref().map(|l| l.session.clone());
            if resumed && !unseen {
                initial_prompt = None;
            }
        }
        // A kept process already accepted this handshake on its first turn (one
        // got ready for this message may still be on its way there).
        t.hooks_ready = proc.ready;
        if t.hooks_ready
            && let Some(prompt) = initial_prompt.take()
        {
            let _ = send_initial(&mut t, &wtx, &prompt);
        }
        t.snapshots = hooks;
        t.cancel = cancel.clone();
        if warm {
            tracing::debug!(
                "session {sid}: Claude Code's process from the last turn takes this one"
            );
        }
        t.reported = link
            .as_ref()
            .map(|l| l.reported.clone())
            .unwrap_or_default();
        if !tools.is_empty() {
            t.bridge = Some(Bridge {
                done: Default::default(),
                cancel: cancel.child_token(),
                pending: Default::default(),
            });
        }
        let inventory = serde_json::to_string(&tools).expect("tool specs serialize");
        let helpers = self.helpers_offered(&rt.st.lock());
        let helpers_changed = || helpers != self.helpers_offered(&rt.st.lock());
        // The user picked another model for this chat: that one goes on from the
        // next action boundary, or once what runs in the background has ended.
        let switched = |t: &Turn| {
            here.is_cancelled()
                && !room
                && !t.works_beside()
                && self.effective_model(&rt.st.lock()) != t.model
        };
        let context_changed = || {
            let st = rt.st.lock();
            context_epoch != st.internal.claude_context_epoch
                || history_epoch != st.internal.claude_history_epoch
        };
        let stale = || {
            let st = rt.st.lock();
            context_epoch != st.internal.claude_context_epoch
                || history_epoch != st.internal.claude_history_epoch
                || (!st.internal.claude_secure_entry
                    && inventory
                        != serde_json::to_string(&self.claude_bridge_tools(&st))
                            .expect("tool specs serialize"))
        };
        // The command sandbox the user chose, fixed when a process starts.
        let confined = || {
            let security = &self.config.read().security;
            (security.sandbox, security.folders.clone())
        };
        let started_with = confined();
        // Set differently since. With nothing left running, a new run takes
        // what waits. Beside background work a message goes in here: every
        // call is checked against the settings of now, all but the sandbox.
        let held = |t: &Turn| {
            (context_changed() || rt.st.lock().internal.claude_secure_entry)
                && (!t.retain_background() || confined() != started_with)
        };
        // The saved passwords and keys this run was told of by name.
        t.passwords = self.secrets_prompt(&rt.st.lock());
        let mut wtx = Some(wtx);
        let pace = self.winding.paced(&sid);
        let mut pulse = crate::tools::bash::ChatPulse::default();
        let mut refreshing = false;
        let mut folder_changed = false;
        let mut stopping = false;
        // The turn ended cleanly and the process stays open for the next one.
        let mut parking = false;
        let at_rest = |t: &Turn| {
            t.finished
                && t.failure.is_none()
                && !t.retain_background()
                && t.taken >= t.sent
                && t.claude_session.is_some()
        };
        let can_park = |t: &Turn| keep_open > 0 && !private && !helper && !room && at_rest(t);
        let deadline = tokio::time::sleep(STOP_GRACE);
        tokio::pin!(deadline);
        // Take all updates together, but never combine two explicit follow-ups.
        let next_queued = |t: &Turn| {
            // Before a restart a message waits, as one to an idle chat does.
            if !t.hooks_ready
                || t.failure.is_some()
                || room
                || switched(t)
                || self.winding.holds(&sid)
            {
                return (Vec::new(), Sent::NextTurn);
            }
            let mut st = rt.st.lock();
            if st.bot_depth > 0 {
                return (Vec::new(), Sent::NextTurn);
            }
            let steers = st.take_queue(Queue::Steer);
            if steers.is_empty() {
                let next = st.take_one(Queue::FollowUp);
                (next.into_iter().collect(), Sent::NextTurn)
            } else {
                (steers, Sent::Next)
            }
        };
        let deliver =
            |t: &mut Turn, tx: &mpsc::UnboundedSender<String>, rows: Vec<Waiting>, how: Sent| {
                let steer = how != Sent::NextTurn;
                let (version, update) = ledger_context(rt.st.lock().info.task.as_ref());
                let mut content = Vec::new();
                let knows_ledger = t.knows_ledger(&version);
                if !private && !helper {
                    let update = if knows_ledger {
                        known_ledger(&version)
                    } else {
                        update
                    };
                    content.push(ContentPart::text(update));
                }
                // A message never waits for a run that knows of the newest
                // passwords and keys: their names come with it.
                if !private && !helper {
                    let now = self.secrets_prompt(&rt.st.lock());
                    if now != t.passwords {
                        if let Some(names) = &now {
                            content.push(ContentPart::text(passwords_note(names)));
                        }
                        t.passwords = now;
                    }
                }
                // A retained process gets one note for the new batch, even
                // if more than one waiting message reached the threshold.
                let last_burst = rows
                    .iter()
                    .rev()
                    .find(|w| w.burst_count.is_some())
                    .map(|w| w.id.clone());
                // The mid-turn note speaks for the user's own rows only: what
                // others sent (a helper's report, a wake, a goal note, a bot)
                // goes first, labelled, never under the user's word.
                let (mine, others): (Vec<_>, Vec<_>) =
                    rows.into_iter().partition(|w| w.author.is_none());
                let any_mine = !mine.is_empty();
                let note = (steer && any_mine).then_some(None);
                let rows = others
                    .into_iter()
                    .map(Some)
                    .chain(note)
                    .chain(mine.into_iter().map(Some));
                if any_mine {
                    t.nudged = false;
                    if !steer {
                        t.guard.new_turn();
                        t.guard_notes.clear();
                        t.turn_from = rt.st.lock().info.last_seq;
                        t.completion_ledger = completion_ledger(rt);
                    }
                }
                let mut own_report = false;
                let mut boundary = None;
                let mut human = Vec::new();
                for w in rows {
                    let Some(w) = w else {
                        content.push(ContentPart::text(tessera_proto::MID_TURN_MESSAGE));
                        continue;
                    };
                    own_report |= self.claude_own_report(&sid, w.author.as_deref());
                    let voice = w.voice && w.author.is_none();
                    let mine = w.author.is_none();
                    let burst = !steer && last_burst.as_ref() == Some(&w.id);
                    // A steer has the mid-turn note, which says the same and
                    // more; a second note per message would bury a short one.
                    match self.append_waiting_with_note(rt, w, burst) {
                        Ok((e, note)) => {
                            boundary = Some((e.seq, e.ts));
                            if mine {
                                human.push(e.seq);
                            }
                            if let Some(note) = note {
                                content.insert(0, ContentPart::text(note));
                            }
                            if let EntryBody::User {
                                author: Some(author),
                                ..
                            } = &e.body
                            {
                                // Who wrote it, as the model sees it in a
                                // native chat (`author_label`).
                                let label = self
                                    .author_labels(std::slice::from_ref(&e), &rt.st.lock())
                                    .remove(author)
                                    .unwrap_or_default();
                                if !label.is_empty() {
                                    content.push(ContentPart::text(format!("[{label}]:")));
                                }
                            }
                            if let EntryBody::User { content: parts, .. } = e.body {
                                content.extend(parts);
                            }
                            if voice {
                                content.push(ContentPart::text(super::voice::TURN_INSTRUCTION));
                            }
                        }
                        Err(e) => {
                            t.failure = Some(format!("Could not save queued message: {e}"));
                            return;
                        }
                    }
                }
                if let Some(note) = self.helper_request_note(&rt.st.lock()) {
                    content.push(ContentPart::text(note));
                }
                self.claude_picture_parts(rt, &t.model, &mut content);
                // After its answer to the last one, this starts a turn of its own.
                if std::mem::take(&mut t.finished) {
                    t.between = true;
                }
                // Saving/queueing is not acceptance. Keep the previous resume
                // boundary until the exact input is echoed as taken by the CLI.
                if t.send_input(
                    tx,
                    &content,
                    (!private && !helper && !knows_ledger).then_some(version),
                    boundary,
                    how == Sent::Now,
                ) {
                    let input = t.pending_inputs.back_mut().expect("sent input");
                    // Renew only after this admitted report's exact acceptance,
                    // never merely because it was saved or sent to stdin.
                    input.completion_dependency = own_report;
                    // The queue transaction already recorded these as unread.
                    input.human = human;
                }
                let _ = self.events.send(Event::QueueChanged {
                    session_id: sid.clone(),
                    queued: queued_messages(&rt.st.lock()),
                });
            };
        // Its turn ended with work left running in the background.
        let mut waiting = BackgroundWait::default();
        // It went on after its input closed (noticed once).
        let mut carried_on = false;
        let mut init_refused = false;
        // Lines read, and the last few that weren't its JSON (an error printed
        // as plain text says why a run ended, when nothing else does).
        let (mut lines_in, mut stray) = (0usize, Vec::<String>::new());
        let mut tick = tokio::time::interval(std::time::Duration::from_secs(1));
        // A server that stood still (or a computer that slept) has nothing to
        // make up for, second by second and in every chat.
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        let mut changes = self.events.subscribe();
        // What the user says mid-turn is read within seconds, and stops
        // nothing that runs. Beside a running tool it is written to Claude
        // Code at once: it takes a message up only between its steps, and one
        // written after a tool's result waits for the whole next step
        // (measured on 2.1.332: 13 s for the next 12 s command). A thought
        // ends for it: sent as `now` it takes the place of the request, and
        // Claude Code goes on with it (2.1.354: a second later, with
        // everything in its background untouched). What it writes is finished
        // first, unless the user wants their message read now.
        let steer = |t: &mut Turn, tx: &mpsc::UnboundedSender<String>| {
            let since = t.waits_since.take();
            if !t.hooks_ready || room || t.finished || t.failure.is_some() {
                return;
            }
            // Before a restart it waits, as one to an idle chat does.
            if self.winding.holds(&sid) {
                return;
            }
            // It is for the model they picked, which takes over after this
            // step: a wait ends for it all the same.
            if switched(t) {
                let mut st = rt.st.lock();
                let said = st.said();
                st.gave(Some(said));
                return;
            }
            // Until its first line it can't read anything, nor is it known
            // whether it lets a message cut in: one written now would wait
            // for the whole first step.
            if !t.started {
                return;
            }
            let doing = t.doing();
            let (waits, urgent, compacting) = {
                let st = rt.st.lock();
                (
                    st.cuts_in(false),
                    st.cuts_in(true),
                    st.info.status == SessionStatus::Compacting,
                )
            };
            let how = match doing {
                Doing::Acting => Sent::Next,
                // (An older one is told between its steps, as ever; so are
                // reports and notes, which never end a thought.)
                Doing::Thinking if !waits || !t.cuts_in => {
                    if t.streaming {
                        return;
                    }
                    Sent::Next
                }
                Doing::Writing if !urgent || !t.cuts_in || t.wrote_call() => return,
                _ if compacting => return,
                Doing::Writing => Sent::Now,
                Doing::Thinking => {
                    // It may end by itself first, or a second message join.
                    let since = since.unwrap_or_else(tokio::time::Instant::now);
                    if !urgent && since.elapsed() < tools::YIELD_GRACE {
                        t.waits_since = Some(since);
                        return;
                    }
                    Sent::Now
                }
            };
            let (rows, said) = {
                let mut st = rt.st.lock();
                (st.take_queue(Queue::Steer), st.said())
            };
            if rows.is_empty() {
                return;
            }
            if how == Sent::Now {
                self.claude_cut_short(rt, t);
            } else {
                self.claude_flush(rt, t);
            }
            deliver(t, tx, rows, how);
            // Only now may a wait or a card end for it (`Listening::given`).
            rt.st.lock().gave(Some(said));
        };
        loop {
            // Claude's --tools and model are fixed at launch. Refresh at an action
            // boundary, never interrupt a running tool or background task.
            if !stopping
                && !refreshing
                && (helpers_changed() || (t.between && switched(&t)))
                && t.started
                && t.open.is_empty()
                && !t.asks()
                && !t.retain_background()
                && t.taken >= t.sent
            {
                if t.finished {
                    break;
                }
                refreshing = true;
                if let Some(tx) = &wtx {
                    let _ = tx.send(cc::control_line("refresh-tools", "interrupt"));
                }
                deadline
                    .as_mut()
                    .reset(tokio::time::Instant::now() + STOP_GRACE);
            }
            tokio::select! {
                _ = tokio::time::sleep_until(start_due), if !t.hooks_ready && !stopping => {
                    if start_due < start + START_LIMIT {
                        start_due = start + START_LIMIT;
                        self.show_waiting(rt, Some("Starting Claude Code".into()));
                        continue;
                    }
                    init_refused = true;
                    t.failure = Some("Claude Code did not start within 5 minutes. The computer running Tessera may be too busy. Nothing was sent to it yet. Send a message to try again.".into());
                    break;
                }
                _ = changes.recv(), if !stopping && !refreshing => {
                    self.claude_sync_permission(rt, &mut t, wtx.as_ref());
                    // A message sent just now goes in without waiting for the tick.
                    if !waiting.waiting()
                        && rt.st.lock().has_admitted(Queue::Steer)
                        && let Some(tx) = wtx.as_ref()
                    {
                        steer(&mut t, tx);
                    }
                }
                // The thought had its moment to end by itself.
                _ = tokio::time::sleep_until(t.waits_since.map_or_else(tokio::time::Instant::now, |since| since + tools::YIELD_GRACE)),
                    if t.waits_since.is_some() && !stopping && !refreshing =>
                {
                    match wtx.as_ref() {
                        Some(tx) if !waiting.waiting() => steer(&mut t, tx),
                        _ => t.waits_since = None,
                    }
                }
                line = proc.next_line() => {
                    let Ok(Some(line)) = line else { break };
                    lines_in += 1;
                    let Ok(v) = serde_json::from_str::<Value>(&line) else {
                        let text = line.trim();
                        if !text.is_empty() {
                            t.unrecognized("non-JSON line");
                            stray.push(crate::util::truncate(text, 300));
                            if stray.len() > 6 {
                                stray.remove(0);
                            }
                        }
                        continue;
                    };
                    let probe_reply = t.liveness_probe.as_ref().is_some_and(|(id, _)| {
                        v.get("type").and_then(Value::as_str) == Some("control_response")
                            && v.pointer("/response/request_id").and_then(Value::as_str) == Some(id)
                    });
                    if probe_reply || wire_progress(&v) {
                        t.note_activity();
                    }
                    if waiting.heard(&v) {
                        // Busy again, in a turn of its own: the chat shows it,
                        // and it ends with its result like any turn.
                        t.finished = false;
                        self.works_again(rt);
                    }
                    if wtx.is_none() && !stopping && !carried_on && BackgroundWait::takes_turn(&v) {
                        // Too late to keep its input open: say so rather than let its
                        // approvals and Tessera's tools fail without a word.
                        carried_on = true;
                        tracing::warn!("session {sid}: Claude Code carried on after its input was closed");
                        self.notice(
                            rt,
                            NoticeLevel::Warning,
                            "Claude Code goes on without approvals or Tessera's tools. Stop it, or send a message to continue with them.",
                        );
                    }
                    if !t.hooks_ready && let Some(taken) = hooks_taken(&v) {
                        if let Err(why) = taken {
                            init_refused = true;
                            t.failure = Some(why.into());
                            break;
                        }
                        // It has read the folder by now. Nothing of the chat
                        // went to it yet.
                        if !self.claude_folder_is(rt, folder).await {
                            folder_changed = true;
                            break;
                        }
                        proc.ready = true;
                        t.hooks_ready = true;
                        rt.st.lock().got_going = None;
                        self.show_waiting(rt, None);
                        if !stopping && let (Some(prompt), Some(tx)) = (initial_prompt.take(), wtx.as_ref())
                            && !send_initial(&mut t, tx, &prompt)
                        {
                            break;
                        }
                    }
                    self.claude_sync_permission(rt, &mut t, wtx.as_ref());
                    if refreshing && v.get("type").and_then(Value::as_str) == Some("control_request") {
                        if let Some(tx) = wtx.as_ref() {
                            let _ = tx.send(cc::decline_request(&v, "Not performed: this chat's tools changed. Claude Code restarts with the updated list and continues; submit the action again if it is still needed."));
                        }
                        continue;
                    }
                    let startup_error = v.get("type").and_then(Value::as_str) == Some("result")
                        && v.get("is_error").and_then(Value::as_bool) == Some(true);
                    if !t.hooks_ready && !startup_error {
                        // Startup can send inventory requests, but an untimely
                        // result must not close input or drain the user queue.
                        if v.get("type").and_then(Value::as_str) == Some("control_request")
                            && let Some(tx) = &wtx
                        {
                            if v.pointer("/request/subtype").and_then(Value::as_str) == Some("mcp_message")
                                && v.pointer("/request/message/method").and_then(Value::as_str) != Some("tools/call")
                            {
                                self.claude_message(rt, &mut t, v, wtx.as_ref(), cancel);
                            } else {
                                let _ = tx.send(cc::decline_request(&v, "Not performed: waiting for Claude Code to accept Tessera's permission hooks."));
                            }
                        }
                        continue;
                    }
                    if matches!(
                        v.get("type").and_then(Value::as_str),
                        Some("stream_event" | "assistant" | "user" | "result")
                    ) {
                        self.show_waiting(rt, None);
                    }
                    // A call asks as soon as it is written, a moment before its
                    // reply is over. A message that waits for that end goes in
                    // first: then it is there when the call's result is.
                    if t.still_writes() && own_call_asks(&v) && rt.st.lock().cuts_in(false) {
                        t.asked.push((tokio::time::Instant::now(), v));
                        continue;
                    }
                    let done = self.claude_message(rt, &mut t, v, wtx.as_ref(), cancel);
                    if refreshing && done { break; }
                    if !done {
                        if !stopping && !refreshing && !waiting.waiting()
                            && let Some(tx) = wtx.as_ref()
                        {
                            steer(&mut t, tx);
                        }
                        for v in t.may_ask() {
                            self.claude_message(rt, &mut t, v, wtx.as_ref(), cancel);
                        }
                        continue;
                    }
                    // Exact context refresh is bounded for older CLIs.
                    let mut went_on = false;
                    if let Some(tx) = wtx.as_ref().filter(|_| !t.retain_background() && t.taken >= t.sent) {
                        self.claude_context_request(&mut t, tx, true);
                        let deadline = tokio::time::Instant::now() + Duration::from_millis(250);
                        while t.context_request.is_some() {
                            let Ok(Ok(Some(line))) = tokio::time::timeout_at(deadline, proc.next_line()).await else { break };
                            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
                            // No new work is admitted after the turn ended.
                            // Especially not late MCP calls during this wait.
                            if v.get("type").and_then(Value::as_str) == Some("control_response") {
                                self.claude_message(rt, &mut t, v, wtx.as_ref(), cancel);
                            } else if v.get("type").and_then(Value::as_str) == Some("control_request") {
                                let _ = tx.send(cc::decline_request(&v, "Not performed: this turn had already finished. Submit the action again in your next turn if it is still needed."));
                            } else {
                                // Anything else is read as usual, in order: a turn it
                                // took up by itself right away goes on in this run.
                                went_on = BackgroundWait::answers(&v);
                                proc.backlog.push_back(line);
                                break;
                            }
                        }
                    }
                    if went_on {
                        t.finished = false;
                        continue;
                    }
                    // Its turn ended: the next queued message, or (with nothing
                    // left in the background) close stdin.
                    // (With its input closed, a queued message waits for the next run.)
                    if !stopping && t.finished && t.failure.is_none() && !t.retain_background() && t.taken >= t.sent && (stale() || switched(&t)) {
                        break;
                    }
                    let (next, how) = if stopping || t.refused || (t.failure.is_some() && t.transport.is_some()) || wtx.is_none() || held(&t) { (Vec::new(), Sent::NextTurn) } else { next_queued(&t) };
                    match wtx.as_ref() {
                        Some(tx) if !next.is_empty() => {
                            deliver(&mut t, tx, next, how);
                            waiting.stop();
                        }
                        // A command or subagent it runs in the background goes on, and
                        // Claude Code takes the turn up again when it is done; or that
                        // turn was one of its own (after a restart, say) and a message
                        // sent to it is still to come. Until then it keeps its input
                        // (approvals, Tessera's tools, messages).
                        _ if wtx.is_some()
                            && !stopping
                            && t.failure.is_none()
                            && (t.retain_background() || t.taken < t.sent) =>
                        {
                            waiting.start();
                            // Its answer is in: the chat is idle (messages go
                            // straight to it) while the work goes on.
                            if t.retain_background() {
                                self.set_status(rt, SessionStatus::Idle);
                            }
                        }
                        // All done: the process stays open for the chat's next
                        // turn (see `ClaudeProcs`), or its input closes.
                        _ if wtx.is_some() && !stopping && can_park(&t) => {
                            parking = true;
                            break;
                        }
                        _ => {
                            self.claude_close(&mut t);
                            proc.before_its_end().await;
                            wtx = None;
                            waiting.stop();
                        }
                    }
                }
                // Streamed pieces that waited long enough.
                _ = tokio::time::sleep_until(t.deltas.due().unwrap_or_else(tokio::time::Instant::now)), if t.deltas.due().is_some() => {
                    self.send_deltas(rt, &mut t);
                }
                _ = tick.tick(), if !stopping && !refreshing => {
                    pace.set(!self.winding.holds(&sid) || {
                        let quiet = t.retain_background() && !t.background_works(&proc, &mut pulse);
                        !t.rests(&self.winding.resting(&sid), quiet)
                    });
                    self.check_budget(rt);
                    let waiting_on_tessera = t.asks()
                        || t.bridge.as_ref().is_some_and(|b| b.pending.load(std::sync::atomic::Ordering::Relaxed) > 0);
                    if waiting_on_tessera || t.has_unfinished_tool() || t.retain_background() {
                        t.note_activity();
                    } else if t.hooks_ready && !waiting.waiting() && (!t.finished || t.taken < t.sent)
                        && let Some(tx) = wtx.as_ref()
                        && t.heard.elapsed() >= TURN_QUIET
                    {
                        if let Some((_, started)) = &t.liveness_probe {
                            if started.elapsed() >= LIVENESS_GRACE {
                                t.failure = Some("Claude Code stopped responding, including to a liveness check. Any reply and tool results received so far are kept. Send a message to continue, and check any unfinished work before retrying it.".into());
                                break;
                            }
                        } else {
                            // Even an unsupported request's error proves the CLI
                            // is alive. Do not change its context-meter state.
                            let id = format!("liveness-{}", new_id());
                            let _ = tx.send(cc::context_usage_line(&id));
                            t.liveness_probe = Some((id, tokio::time::Instant::now()));
                        }
                    }
                    for v in t.may_ask() {
                        self.claude_message(rt, &mut t, v, wtx.as_ref(), cancel);
                    }
                    // Subagents and commands the user stopped alone.
                    let stops = self.claude.stops.lock().remove(&sid).unwrap_or_default();
                    for call in stops {
                        self.claude_stop_alone_now(&mut t, &call, wtx.as_ref());
                    }
                    for v in t.silent_ends() {
                        self.claude_message(rt, &mut t, v, wtx.as_ref(), cancel);
                    }
                    // Expiry is independent of the frozen context. Closing input
                    // also starts the bounded process cleanup when settings changed.
                    let changed = context_changed() || rt.st.lock().internal.claude_secure_entry;
                    let mut background_tick = waiting.tick(changed);
                    if background_tick == BackgroundTick::Expired && !changed
                        && (waiting.again(self.last_moved(rt)) || t.background_works(&proc, &mut pulse))
                    {
                        background_tick = BackgroundTick::Current;
                    }
                    if background_tick == BackgroundTick::Expired {
                        tracing::info!("session {sid}: stopped waiting for Claude Code's background work");
                        self.notice(rt, NoticeLevel::Warning,
                            "Work in the background was ended after 12 hours without anything new. Send a message to continue.");
                        self.claude_close(&mut t);
                        proc.before_its_end().await;
                        wtx = None;
                        waiting.stop();
                        break;
                    }
                    if !waiting.waiting() {
                        if let Some(tx) = &wtx {
                            steer(&mut t, tx);
                            t.make_way(tx);
                        }
                        if !changed {
                            continue;
                        }
                    }
                    if background_tick == BackgroundTick::Stale {
                        if t.finished && !t.retain_background() && t.taken >= t.sent && t.taken <= t.answered {
                            parking = !context_changed() && can_park(&t);
                            break;
                        }
                        // Its answer is in and nothing runs in the background, but an
                        // echo that never matched would hold the chat (and its queue)
                        // here for hours: quiet as long as usual, the run ends.
                        if wtx.is_some()
                            && t.finished
                            && gone_quiet(t.retain_background(), t.heard.elapsed(), t.carry_on_expected)
                        {
                            tracing::info!("session {sid}: Claude Code went quiet after its answer; the run ends");
                            self.claude_close(&mut t);
                            proc.before_its_end().await;
                            wtx = None;
                            waiting.stop();
                        }
                        if !waiting.waiting() || held(&t) {
                            // The one change it does wait for: say so once,
                            // with the way out.
                            if waiting.waiting()
                                && t.retain_background()
                                && !waiting.told
                                && !queued_messages(&rt.st.lock()).is_empty()
                            {
                                waiting.told = true;
                                self.notice(rt, NoticeLevel::Info, SANDBOX_CHANGED);
                            }
                            continue;
                        }
                    }
                    // A message sent meanwhile goes in now.
                    let (next, how) = if wtx.is_some() { next_queued(&t) } else { (Vec::new(), Sent::NextTurn) };
                    if let Some(tx) = &wtx && !next.is_empty() {
                        deliver(&mut t, tx, next, how);
                        waiting.stop();
                        self.works_again(rt);
                        continue;
                    }
                    let quiet = gone_quiet(t.retain_background(), t.heard.elapsed(), t.carry_on_expected);
                    if quiet && wtx.is_some() && can_park(&t) {
                        parking = true;
                        break;
                    }
                    if quiet {
                        self.claude_close(&mut t);
                        proc.before_its_end().await;
                        wtx = None;
                        waiting.stop();
                    }
                }
                _ = cancel.cancelled(), if !stopping => {
                    stopping = true;
                    if let Some(tx) = &wtx {
                        // The plain request unless something of ours still
                        // waits in its queue (an older Claude Code may not
                        // know the extra field).
                        let _ = tx.send(if t.pending_inputs.is_empty() {
                            cc::control_line("stop", "interrupt")
                        } else {
                            t.stop_drop_asked = true;
                            cc::stop_dropping_queued("stop")
                        });
                    }
                    deadline.as_mut().reset(tokio::time::Instant::now() + STOP_GRACE);
                }
                _ = &mut deadline, if stopping || refreshing => break,
            }
        }
        let rests = at_rest(&t);
        for (_, a) in t.approvals.drain() {
            a.cancel();
        }
        if let Some(b) = &t.bridge {
            b.cancel.cancel();
        }
        // Copies taken before its edits: what the files hold now.
        for seq in std::mem::take(&mut t.snapped) {
            let _ = self.seal_snapshots(&sid, seq);
        }
        let (kept, ended) = if parking {
            proc.wtx = wtx;
            (Some(proc), Ended::default())
        } else {
            drop(wtx);
            let all = stopping || private || self.stopping.load(Ordering::SeqCst);
            let ended = match all {
                true => proc.close().await,
                false => close_quietly(proc, &sid, &self.claude.left).await,
            };
            (None, ended)
        };
        if private {
            let _ = std::fs::remove_dir_all(&dir);
        }
        if stopping || !t.finished {
            self.claude_cut_off(rt, &mut t, stopping);
        }
        // A whole message it hadn't followed up yet (it ended right after) stays too.
        self.claude_flush(rt, &mut t);
        self.end_stream(rt, &mut t);
        // The server is stopping: what is open stays so, and the next start
        // finds out what became of it (`engine/restart.rs`).
        if self.stopping.load(std::sync::atomic::Ordering::SeqCst) {
            return Ok((Outcome::Aborted, None));
        }
        // Calls that never got a result (stopped, or it died).
        for (id, name) in std::mem::take(&mut t.open) {
            let text = if stopping {
                "Stopped by the user before this finished."
            } else {
                "Claude Code ended before this finished."
            };
            let _ = self.store.tool_finished(&sid, &id);
            let _ = self.append(
                rt,
                EntryBody::ToolResult {
                    call_id: id,
                    tool: name,
                    content: vec![ContentPart::text(text)],
                    is_error: true,
                    artifact: None,
                    details: None,
                },
            );
        }
        // Subagents still at work (in the background, or the run stopped) end with it.
        let model = t.resolved.clone().unwrap_or_else(|| t.model.model.clone());
        let why = if stopping {
            "Stopped with the rest of the turn."
        } else {
            "Claude Code's run ended before this subagent finished."
        };
        for a in t.agents.values_mut() {
            self.claude_agent_end(
                a,
                &t.model.provider,
                &model,
                SessionStatus::Interrupted,
                Some(why),
            );
        }
        let waited = {
            let mut st = rt.st.lock();
            st.claude_coupled_work = false;
            st.claude_commands = 0;
            // Its commands in the background end with it.
            let cut = std::mem::take(&mut st.claude_background);
            let by = stopping.then_some("person");
            st.claude_ended
                .extend(cut.into_iter().map(|c| c.cut_off(by)));
            st.info.stoppable.clear();
            if let Some(s) = st.streaming.as_mut() {
                s.running_tools.clear();
            }
            std::mem::take(&mut st.claude_wakes) > 0
        };
        if waited {
            self.save(rt);
        }
        self.background_jobs_changed(&sid);
        // Link writes and secure-entry invalidation share the same state lock;
        // a turn finishing concurrently cannot restore an unsanitized resume.
        let linked = {
            let mut st = rt.st.lock();
            if !private && !helper && history_epoch == st.internal.claude_history_epoch {
                if let (Some(session), Some((seq, ts))) = (t.claude_session.clone(), t.last) {
                    let link = Link {
                        session,
                        owner: sid.clone(),
                        profile_scope,
                        provider: t.model.provider.clone(),
                        dir: dir_key(&cwd),
                        seq,
                        ts,
                        reported: std::mem::take(&mut t.reported),
                        ledger_version: t.delivered_ledger_version(),
                        // After compaction/settings changes, rebuild context.
                        context: context.filter(|_| {
                            !t.compacted && context_epoch == st.internal.claude_context_epoch
                        }),
                        rests: rests && !stopping,
                    };
                    self.set_claude_link(&mut st, Some(link));
                    true
                } else if t.compacted
                    && let Some(l) = self.claude_link(&st)
                {
                    let link = Link {
                        ledger_version: String::new(),
                        context: None,
                        ..l
                    };
                    self.set_claude_link(&mut st, Some(link));
                    true
                } else {
                    false
                }
            } else {
                false
            }
        };
        if linked {
            self.save(rt);
        }
        if stopping {
            return Ok((Outcome::Aborted, None));
        }
        if t.refused {
            return failed(super::PROVIDER_SAFETY_NOTICE.into());
        }
        if folder_changed {
            tracing::info!(
                "session {sid}: the folder's Claude Code setup changed while it started"
            );
            return Err(Retry::Again);
        }
        // (Unless it had finished by itself: its answer stands.)
        if refreshing && !(t.finished && t.failure.is_none()) {
            // (Back on this model before it had stopped: it goes on.)
            if switched(&t) || !helpers_changed() {
                return Err(Retry::Switched);
            }
            let note = self.helper_note(&rt.st.lock());
            self.append(rt, EntryBody::User {
                content: vec![ContentPart::text(format!("{} {note} Continue the current task with the updated tools; don't repeat completed actions.", tessera_proto::MID_TURN_PREFIX))],
                author: Some("harness".into()),
            }).map_err(|_| Retry::Again)?;
            return Err(Retry::Again);
        }
        // The process kept from the last turn had ended before it took this
        // one (it said nothing at all): a new process, same conversation.
        if warm && lines_in == 0 && !t.finished && !stopping {
            tracing::info!(
                "session {sid}: the kept Claude Code process had ended; starting a new one"
            );
            return Err(Retry::Again);
        }
        // It couldn't resume (its copy is gone or unusable): start afresh. Not
        // when it never got that far (no output at all, and its error isn't
        // about the conversation: an option it doesn't know, a crash at start).
        let reached = lines_in > 0 || ended.stderr.to_ascii_lowercase().contains("conversation");
        if !init_refused
            && link.is_some()
            && !t.started
            && reached
            && (t.failure.is_some() || !t.finished)
        {
            return Err(Retry::Afresh);
        }
        if let Some(f) = t.failure {
            if delegated && f == super::subagents::HELPER_REFUSED {
                return failed(f);
            }
            let hit = t.limit.or_else(|| limits::Hit::result(&f));
            if hit.is_none() && !cc::refreshing(&f) {
                use crate::llm::transport::Failure;
                if let Some(failure) = Failure::diagnosis(&f).or(t.transport) {
                    if failure == Failure::Auth {
                        self.claude_code_signed_in(&t.command, false);
                    }
                    return failed(self.recovery_offer(rt, failure));
                }
            }
            let (msg, signed_out) = cc::failure(&f);
            if signed_out && hit.is_none() {
                self.claude_code_signed_in(&t.command, false);
            }
            let msg = if delegated {
                super::subagents::claude_helper_failure(msg, signed_out)
            } else {
                msg
            };
            return Ok((Outcome::Failed(msg), hit));
        }
        if !t.finished {
            if t.unknown.contains("result subtype") {
                return failed("Claude Code ended with an unrecognized or incomplete result; this turn is not confirmed as finished. Send a message to try again.".into());
            }
            let version = self
                .providers
                .claude_code(&t.command)
                .and_then(|d| d.version);
            let why = cc::unfinished(
                &ended.stderr,
                &stray.join("\n"),
                ended.how.as_deref(),
                version.as_deref(),
            );
            use crate::llm::transport::Failure;
            let evidence = format!("{}\n{}", ended.stderr, stray.join("\n"));
            if let Some(failure) = Failure::diagnosis(&evidence).or(t.transport) {
                if failure == Failure::Auth {
                    self.claude_code_signed_in(&t.command, false);
                }
                return failed(self.recovery_offer(rt, failure));
            }
            let signed_out = why.starts_with(cc::SIGN_IN_ENDED);
            return failed(if delegated {
                super::subagents::claude_helper_failure(why, signed_out)
            } else if ended.how.is_some() && !why.contains("too old") {
                format!("{} {why}", Failure::ClaudeExited.sentence())
            } else {
                why
            });
        }
        self.claude_code_signed_in(&t.command, true);
        if let (Some(p), Some(session)) = (kept, t.claude_session.clone()) {
            if history_epoch != rt.st.lock().internal.claude_history_epoch {
                p.close().await;
                return Ok((Outcome::Done, None));
            }
            let kept = Kept {
                key,
                session: Some(session),
                place,
                wait: Duration::from_secs(u64::from(keep_open) * 60),
                ahead: None,
            };
            self.claude_park(&sid, p, kept);
        }
        Ok((Outcome::Done, None))
    }

    /// The mandatory policy hook authorizes every action; only then does its
    /// file-copy bookkeeping run before the CLI is released. A separate edit
    /// callback would race approvals because CLI hooks may run concurrently.
    /// Stop observes lifecycle and optionally nudges verification.
    fn claude_hook(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        t: &mut Turn,
        request_id: String,
        req: &Value,
        wtx: Option<&mpsc::UnboundedSender<String>>,
    ) {
        let Some(tx) = wtx.cloned() else { return };
        let input = req.get("input").unwrap_or(&Value::Null);
        let carry_on = |tx: &mpsc::UnboundedSender<String>, id: &str| {
            let _ = tx.send(cc::hook_line(id, json!({})));
        };
        match req.get("callback_id").and_then(Value::as_str) {
            Some(cc::HOOK_POLICY) => {
                let policy_req = json!({
                    "tool_name": input.get("tool_name"),
                    "input": input.get("tool_input"),
                    "tool_use_id": req.get("tool_use_id").or_else(|| input.get("tool_use_id")),
                    "agent_id": input.get("agent_id"),
                    "agent_type": input.get("agent_type"),
                    "permission_mode": input.get("permission_mode"),
                    "cwd": input.get("cwd"),
                    "mcp_server": input.get("mcp_server"),
                });
                self.claude_gate(rt, t, request_id, policy_req, tx, true);
            }
            Some(cc::HOOK_FOLDER) => self.claude_folder_changed(rt, request_id, tx),
            Some(cc::HOOK_CHECK) => {
                let mut args = input
                    .get("tool_input")
                    .filter(|v| v.is_object())
                    .cloned()
                    .unwrap_or_else(|| json!({}));
                if let Some(cwd) = input.get("cwd").and_then(Value::as_str) {
                    args["cwd"] = json!(cwd);
                    if let Some(path) = cc::edit_path(&args) {
                        args["path"] = json!(Path::new(cwd).join(path));
                    }
                }
                let name = input
                    .get("tool_name")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let Some(path) = args
                    .get("path")
                    .and_then(Value::as_str)
                    .or_else(|| cc::edit_path(&args))
                    .filter(|_| cc::is_edit_tool(&name))
                else {
                    return carry_on(&tx, &request_id);
                };
                let path = t.cwd.join(path);
                let me = self.clone();
                let rt = rt.clone();
                let checked = t.post_checks.clone();
                let call = req
                    .get("tool_use_id")
                    .or_else(|| input.get("tool_use_id"))
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let cancel = t.cancel.clone();
                let cwd = args
                    .get("cwd")
                    .and_then(Value::as_str)
                    .map(PathBuf::from)
                    .unwrap_or_else(|| t.cwd.clone());
                tokio::spawn(async move {
                    let (session_id, admission) = {
                        let st = rt.st.lock();
                        (st.info.id.clone(), me.action_admission(&st))
                    };
                    let ctx = ToolCtx {
                        session_id,
                        call_id: String::new(),
                        seq: 0,
                        cwd,
                        cancel,
                        host: Arc::new(Host(me.clone(), false)),
                        progress: Arc::new(|_| {}),
                        depth: 0,
                        cleared: None,
                        admission,
                    };
                    let mut note = String::new();
                    // Reassess before reading a CLI-owned path after the edit.
                    if !ctx.cancel.is_cancelled()
                        && !matches!(
                            me.claude_policy(&rt, &ctx.cwd, &name, &args, &json!({})),
                            Policy::Deny(_)
                        )
                        && let Ok(bytes) =
                            crate::tools::files::authorized_bytes(&path, &ctx, MAX_SNAPSHOT).await
                        && let Ok(text) = String::from_utf8(bytes)
                    {
                        let display = ctx.display(&path);
                        let after =
                            crate::tools::files::post_write(&ctx, &path, &display, None, &text)
                                .await;
                        if let Some(clean) = after.clean {
                            let out = ToolOutput::text("").with_details(
                                json!({"checked": if clean { "clean" } else { "problems" }}),
                            );
                            checked.lock().insert(
                                call,
                                (json!({"action": "diagnostics", "path": path}), out),
                            );
                        }
                        note = after.blocks.join("\n");
                        if note.is_empty() && after.clean == Some(true) {
                            note = format!("[File check] {display}: clean.");
                        }
                    }
                    let _ = tx.send(cc::hook_line(&request_id, if note.is_empty() { json!({}) } else {
                        json!({"hookSpecificOutput": {"hookEventName": "PostToolUse", "additionalContext": note}})
                    }));
                });
            }
            Some(cc::HOOK_STOP) => {
                let again = input.get("stop_hook_active").and_then(Value::as_bool) == Some(true);
                // A child finishing is not the parent finishing. A relevant
                // dependency result invalidates the cached reasons separately.
                let child = input.get("agent_id").is_some_and(|a| !a.is_null());
                // Commit before checking so an acknowledgement updates skip state.
                if !child {
                    if let Some(crons) = input.get("session_crons").and_then(Value::as_array) {
                        t.carry_on_expected |= t.finished && t.crons > 0 && crons.is_empty();
                        t.crons = crons.len();
                        self.claude_dependencies(rt, t);
                    }
                    self.claude_flush(rt, t);
                }
                let mut notes = Vec::new();
                if !again && !child && !t.refused && !t.nudged && !t.cancel.is_cancelled() {
                    if let Some(note) = self.verify_note(rt, &mut t.guard, t.turn_from) {
                        notes.push(note);
                    }
                    // What runs for it brings it back by itself.
                    let rests = t.inputs_confirmed()
                        && t.tasks.is_empty()
                        && !t
                            .agents
                            .values()
                            .any(|a| !a.done && (a.background || a.requested_background));
                    if rests && t.crons == 0 {
                        let runs_on = t.guard.runs_on.as_ref();
                        notes.extend(self.come_back_note(rt, t.turn_from, runs_on));
                    }
                    if notes.is_empty()
                        && rests
                        && let Some(note) = self.completion_check_after_work(
                            rt,
                            t.turn_from,
                            t.completion_ledger.as_ref(),
                        )
                    {
                        notes.push(note);
                    }
                    notes.append(&mut t.guard_notes);
                }
                if notes.is_empty() {
                    carry_on(&tx, &request_id);
                } else {
                    t.nudged = true;
                    let out = cc::stop_output(&notes.join("\n\n"));
                    let _ = tx.send(cc::hook_line(&request_id, out));
                }
            }
            _ => {
                t.unrecognized("hook callback");
                carry_on(&tx, &request_id);
            }
        }
    }

    fn claude_own_report(&self, sid: &str, author: Option<&str>) -> bool {
        author
            .and_then(|a| a.strip_prefix("subagent:"))
            .and_then(|child| self.store.get_session(child).ok().flatten())
            .is_some_and(|(info, internal)| {
                info.parent_id.as_deref() == Some(sid) && internal.subagent.is_some()
            })
    }

    /// The transcript entry a tool call belongs to: its own, or for a
    /// subagent's call the entry of the `Agent` call that started it.
    fn claude_call_seq(&self, rt: &Rt, t: &Turn, call: &str) -> u64 {
        t.calls
            .get(call)
            .copied()
            .or_else(|| {
                t.agents
                    .iter()
                    .find(|(_, a)| a.open.iter().any(|(id, _)| id == call))
                    .and_then(|(c, _)| t.calls.get(c).copied())
            })
            .unwrap_or_else(|| rt.st.lock().info.last_seq)
    }

    /// A tool call of its own or of one of its subagents finished: what its
    /// edits and checks mean for the verification note, and the copy taken
    /// before an edit gets what the file holds now.
    fn claude_tool_done(self: &Arc<Self>, t: &mut Turn, call: &str, _name: &str, _failed: bool) {
        let snapped = t.edits.remove(call);
        if let Some((_, seq)) = &snapped {
            let _ = self.seal_snapshots(&t.sid, *seq);
        }
        t.edit_paths.remove(call);
    }

    /// CLI task tools only alter the plan inside the same durable ledger.
    /// Returns the step from the work state before to the one after.
    fn claude_task_result(
        &self,
        rt: &Rt,
        name: &str,
        args: &Value,
        message: &Value,
    ) -> Option<(String, String)> {
        if !matches!(name, "TaskCreate" | "TaskUpdate" | "TodoWrite") {
            return None;
        }
        let step = {
            let mut st = rt.st.lock();
            let RtState { info, internal, .. } = &mut *st;
            let before = info.task.clone();
            let ledger = info.task.get_or_insert_with(TaskLedger::default);
            let changed = cc::task_result(
                &mut ledger.plan,
                &mut internal.claude_tasks,
                name,
                args,
                message.get("tool_use_result").unwrap_or(&Value::Null),
            );
            if changed {
                ledger.updated_at = crate::util::now_ms();
            }
            changed.then(|| own_step(before.as_ref(), ledger)).flatten()
        };
        if step.is_some() {
            self.save(rt);
        }
        step
    }

    /// Use native observational bookkeeping, without replacing Claude's loop.
    fn claude_observe(&self, t: &mut Turn, call: &str, name: &str, out: &ToolOutput) {
        let Some(mut args) = t.call_args.remove(call) else {
            return;
        };
        let name = match name {
            "Bash" | "PowerShell" => "bash",
            "Write" => "write",
            "Read" => "read",
            "Glob" => "glob",
            "Grep" => "grep",
            "WebFetch" => "web_fetch",
            "WebSearch" => "web_search",
            n if cc::is_edit_tool(n) => "edit",
            n => cc::native_name(n).unwrap_or(n),
        };
        let path = args
            .get("path")
            .and_then(Value::as_str)
            .or_else(|| cc::edit_path(&args))
            .map(str::to_string);
        if let Some(path) = path {
            args["path"] = json!(path);
        }
        if let Some(note) = t.guard.observe(name, &args, out)
            && t.guard_notes.len() < 3
            && !t.guard_notes.contains(&note)
        {
            t.guard_notes.push(note);
        }
        if let Some((args, out)) = t.post_checks.lock().remove(call) {
            t.guard.verify.observe("lsp", &args, &out);
        }
    }

    /// The user stopped one of Claude Code's subagents (its session): its
    /// chat's turn stops it alone, at its next tick (`stop_task`).
    pub(super) fn claude_stop_subagent(&self, child: &Rt) {
        let (parent, call, done) = {
            let st = child.st.lock();
            (
                st.info.parent_id.clone(),
                st.info.parent_call.clone(),
                !matches!(
                    st.info.status,
                    SessionStatus::Running | SessionStatus::AwaitingApproval
                ),
            )
        };
        let (Some(parent), Some(call), false) = (parent, call, done) else {
            return;
        };
        let running = self
            .live_session(&parent)
            .is_some_and(|p| p.st.lock().running);
        if running {
            self.claude
                .stops
                .lock()
                .entry(parent)
                .or_default()
                .push(call);
        }
    }

    /// Ask the CLI for current context, throttled and request-correlated.
    fn claude_context_request(
        &self,
        t: &mut Turn,
        tx: &mpsc::UnboundedSender<String>,
        force: bool,
    ) {
        if !t.context_supported
            || (!force
                && t.context_last
                    .is_some_and(|at| at.elapsed() < Duration::from_secs(2)))
        {
            return;
        }
        if t.context_request.is_some()
            && t.context_last
                .is_some_and(|at| at.elapsed() < Duration::from_secs(2))
        {
            return;
        }
        let id = format!("context-{}", new_id());
        t.context_request = Some(id.clone());
        t.context_last = Some(std::time::Instant::now());
        let _ = tx.send(cc::context_usage_line(&id));
    }

    /// The user stops one of its own commands alone (`stop_command`). False:
    /// `call` is none of those that run.
    pub(super) fn claude_stop_command(&self, rt: &Rt, call: &str) -> bool {
        let (sid, runs) = {
            let st = rt.st.lock();
            let runs = st.claude_background.iter().any(|c| c.call == call)
                || st.info.stoppable.iter().any(|c| c == call);
            (st.info.id.clone(), runs)
        };
        if runs {
            let mut stops = self.claude.stops.lock();
            stops.entry(sid).or_default().push(call.to_string());
        }
        runs
    }

    /// Ask Claude Code to stop only what `call` started: a subagent, or a
    /// command of its own.
    fn claude_stop_alone_now(
        &self,
        t: &mut Turn,
        call: &str,
        wtx: Option<&mpsc::UnboundedSender<String>>,
    ) {
        if !t.agents.contains_key(call) {
            let task = t.tasks.iter().find(|(_, (c, _))| c == call);
            if let (Some((task, _)), Some(tx)) = (task, wtx) {
                let _ = tx.send(cc::stop_task_line(&format!("{STOP_COMMAND}{call}"), task));
                t.stopped_alone.insert(call.to_string());
            }
            return;
        }
        let Some(a) = t.agents.get_mut(call).filter(|a| !a.done && !a.stop_asked) else {
            return;
        };
        // agentId can also appear in `tasks` for correlation, but stop_task
        // accepts the task id, not an agent id.
        match (a.task_id.as_deref(), wtx) {
            (Some(task), Some(tx)) => {
                let id = new_id();
                if tx.send(cc::stop_task_line(&id, task)).is_ok() {
                    a.stop_asked = true;
                    a.stop_request = Some(id);
                }
            }
            // Its task isn't known yet (it is just starting): next time.
            (None, Some(_)) if !a.stop_asked => {
                self.claude
                    .stops
                    .lock()
                    .entry(t.sid.clone())
                    .or_default()
                    .push(call.to_string());
            }
            _ => {}
        }
    }

    /// A kept process of `sid` took a turn up by itself (its background work
    /// ended): it goes on as a turn of the chat, started as a message would
    /// start one, so its approvals, Tessera's tools, Stop and the completion
    /// check work as in any turn. Nothing that would ask is allowed by this.
    pub(super) fn claude_carried_on(self: &Arc<Self>, sid: &str) -> Handoff {
        let Some(rt) = self.live_session(sid) else {
            return Handoff::Refused("its chat isn't open");
        };
        let marks = {
            let st = rt.st.lock();
            // A helper works only through its runner (slot, budget, report,
            // worktree): what its kept process starts by itself is closed.
            if st.info.kind == SessionKind::Subagent {
                return Handoff::Refused("a helper's process doesn't start work by itself");
            }
            if st.running {
                return Handoff::Busy;
            }
            if st.rewinding {
                return Handoff::Refused("its chat is being rewound");
            }
            if !self.runs_claude_code(&st)
                || st.info.private
                || st.info.internal
                || is_room(&st.info)
            {
                return Handoff::Refused("its chat doesn't run on Claude Code now");
            }
            st.internal.turn_marks.clone()
        };
        // It goes on from its last turn: not across a Stop on this computer.
        if !self.running_here_since(&marks) {
            self.notice(&rt, NoticeLevel::Info, ENDED_EARLY);
            return Handoff::Refused("this computer was stopped since its turn");
        }
        // Its Stop token is the chat's from the moment it is accepted: a Stop
        // right now stops this turn, not only a turn that is yet to begin.
        let cancel = CancellationToken::new();
        {
            let mut st = rt.st.lock();
            if st.running || st.rewinding {
                return Handoff::Busy;
            }
            st.running = true;
            st.cancel = Some(cancel.clone());
            st.next_turn_stops = Some(marks);
        }
        self.claude.resumed.lock().insert(sid.to_string());
        tracing::info!(
            "session {sid}: Claude Code took a turn up by itself (its background work ended); it goes on as a turn"
        );
        let me = self.clone();
        tokio::spawn(async move { me.run(rt, cancel).await });
        Handoff::Started
    }

    /// Keep a process open for the chat's next turn, for `wait` at most (see
    /// [`ClaudeProcs`]): a finished turn's, or one got ready `ahead` of it.
    fn claude_park(&self, sid: &str, proc: Proc, kept: Kept) {
        let Kept {
            key,
            session,
            place,
            wait,
            ahead,
        } = kept;
        let cancel = CancellationToken::new();
        let id = new_id();
        let carried = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let until = Arc::new(Mutex::new(tokio::time::Instant::now() + wait));
        let read = ahead.as_ref().map(|a| a.read.clone());
        let task = {
            let (cancel, until, me, sid, id, carried, left) = (
                cancel.clone(),
                until.clone(),
                self.me.clone(),
                sid.to_string(),
                id.clone(),
                carried.clone(),
                self.claude.left.clone(),
            );
            tokio::spawn(async move {
                let (mut proc, mut ahead) = (proc, ahead);
                let idle = tokio::time::sleep(wait);
                tokio::pin!(idle);
                let why = loop {
                    tokio::select! {
                        // Taken back or closed (a rewind) first, before any line.
                        biased;
                        _ = cancel.cancelled() => return Some(proc),
                        _ = &mut idle => {
                            // Someone writes to it meanwhile.
                            let until = *until.lock();
                            if until <= tokio::time::Instant::now() {
                                break "idle";
                            }
                            idle.as_mut().reset(until);
                        }
                        line = proc.lines.next_line() => {
                            let Ok(Some(line)) = line else { break "it exited" };
                            let Ok(v) = serde_json::from_str::<Value>(&line) else { continue };
                            // A new setup of its folder needs a yes here as well.
                            if v.pointer("/request/callback_id").and_then(Value::as_str) == Some(cc::HOOK_FOLDER) {
                                let Some(me) = me.upgrade() else { break "the server is stopping" };
                                let rt = ahead.as_ref().map(|a| a.rt.clone()).or_else(|| me.live_session(&sid));
                                let id = v.get("request_id").and_then(Value::as_str);
                                let (Some(rt), Some(id), Some(tx)) = (rt, id, proc.wtx.clone()) else {
                                    break "its chat isn't open";
                                };
                                if me.claude_folder_changed_at_rest(&rt, id, tx).await {
                                    continue;
                                }
                                // (It has the answer before its input ends.)
                                proc.before_its_end().await;
                                proc.wtx = None;
                                let said = &mut proc.writer;
                                let _ = tokio::time::timeout(Duration::from_secs(1), said).await;
                                break "its folder's setup changed";
                            }
                            if let Some(ahead) = &mut ahead {
                                match ahead.heard(&me, &mut proc, &v).await {
                                    Ok(()) => continue,
                                    Err(why) => break why,
                                }
                            }
                            if parked_line(&v, proc.wtx.as_ref()) == ParkedLine::Quiet {
                                continue;
                            }
                            // It took a turn up by itself: the chat's next turn
                            // takes the process, starting with this line.
                            proc.backlog.push_back(line);
                            carried.store(true, std::sync::atomic::Ordering::SeqCst);
                            match hand_over(&me, &sid, &cancel).await {
                                None => return Some(proc),
                                Some(why) => break why,
                            }
                        }
                    }
                };
                tracing::debug!("session {sid}: closing its Claude Code process ({why})");
                if let Some(me) = me.upgrade() {
                    me.claude.forget(&sid, &id);
                }
                close_quietly(proc, &sid, &left).await;
                None
            })
        };
        let parked = Parked {
            id,
            key,
            session,
            place,
            since: std::time::Instant::now(),
            until,
            cancel,
            task,
            carried,
            ahead: read,
        };
        let mut gone = Vec::new();
        {
            let mut all = self.claude.parked.lock();
            let before = all.insert(sid.to_string(), parked);
            gone.extend(before.map(|p| (sid.to_string(), p)));
            // A few at most: each holds a few hundred MB. Those nobody has sent
            // anything go first, all but the last of them: what is only being
            // written closes none that is kept from a turn.
            while all.len() > MAX_PARKED {
                let ahead = (all.values()).filter(|p| p.ahead.is_some()).count();
                if ahead == 1 && all.len() == MAX_PARKED + 1 {
                    break;
                }
                let Some(oldest) = (all.iter())
                    .filter(|(_, p)| p.ahead.is_some() == (ahead > 1))
                    .min_by_key(|(_, p)| p.since)
                    .map(|(k, _)| k.clone())
                else {
                    break;
                };
                gone.extend(all.remove_entry(&oldest));
            }
        }
        for (sid, p) in gone {
            p.rest(&sid, &self.claude.left);
        }
    }

    /// Persist only whether losing the opaque CLI roster changes completion
    /// reasons. In particular an idle background Bash has no helper child.
    fn claude_dependencies(&self, rt: &Rt, t: &Turn) {
        let changed = {
            let mut st = rt.st.lock();
            st.claude_commands = t.background_commands();
            st.claude_wakes = t.crons;
            if let Some(now) = self.claude_background(t, &st.claude_background) {
                st.claude_background = now;
            }
            let stoppable = t.stoppable();
            let other_stops =
                std::mem::replace(&mut st.info.stoppable, stoppable.clone()) != stoppable;
            // Scheduled wake-ups end with Stop. Only live helpers and background
            // commands need separate consent to end the process they share.
            // What only makes way for the user's message is this turn's own
            // work, and ends with it.
            st.claude_coupled_work = t
                .tasks
                .values()
                .any(|(call, background)| *background && !t.let_go.contains(call))
                || t.agents
                    .iter()
                    .any(|(call, a)| a.started && !a.done && !t.background_ended(None, Some(call)));
            let outstanding = t.retain_background();
            other_stops
                | (std::mem::replace(&mut st.internal.claude_dependencies, outstanding)
                    != outstanding)
        };
        if changed {
            self.save(rt);
        }
        self.background_jobs_changed(&t.sid);
    }

    /// The commands it runs in the background; None while they are the ones
    /// in `known`.
    fn claude_background(&self, t: &Turn, known: &[ClaudeCommand]) -> Option<Vec<ClaudeCommand>> {
        let mut calls: Vec<&String> = t
            .tasks
            .values()
            .filter(|(call, background)| {
                *background && !call.is_empty() && !t.agents.contains_key(call)
            })
            .map(|(call, _)| call)
            .collect();
        calls.sort();
        calls.dedup();
        if calls.iter().copied().eq(known.iter().map(|c| &c.call)) {
            return None;
        }
        let arguments = |call: &str| {
            let entry = self.store.entry(&t.sid, *t.calls.get(call)?).ok()??;
            let EntryBody::Assistant { content, .. } = entry.body else {
                return None;
            };
            content.into_iter().find_map(|p| match p {
                AssistantPart::ToolCall { id, arguments, .. } if id == call => Some(arguments),
                _ => None,
            })
        };
        let new = |call: &str| {
            let args = arguments(call).unwrap_or_default();
            let said = |k: &str| args.get(k).and_then(Value::as_str).map(str::to_string);
            let began = self.store.tool_began(&t.sid, call).ok().flatten();
            ClaudeCommand {
                call: call.into(),
                command: said("command").unwrap_or_else(|| "a command".into()),
                about: said("description").unwrap_or_default(),
                since: began.unwrap_or_else(now_ms),
            }
        };
        let was = |call: &str| known.iter().find(|c| c.call == call).cloned();
        let all = calls.into_iter().map(|c| was(c).unwrap_or_else(|| new(c)));
        Some(all.collect())
    }

    /// A command it ran in the background has ended, as `v` says. Its step
    /// gets that with the next `background_jobs_changed`.
    fn claude_command_ended(&self, rt: &Rt, t: &Turn, call: &str, v: &Value) {
        let over = cc::command_over(v, &self.protected_paths());
        let mut st = rt.st.lock();
        let its = st.claude_background.iter().find(|c| c.call == call);
        if let Some(mut end) = its.map(|c| c.ended(over)) {
            end.by = t.stopped_alone.contains(call).then_some("person");
            st.claude_ended.push(end);
        }
    }

    /// The result of `call` is of a command that goes on, or did until just now.
    fn claude_goes_on(&self, rt: &Rt, t: &Turn, call: &str) -> bool {
        t.goes_on(call) || rt.st.lock().claude_ended.iter().any(|end| end.call == call)
    }

    /// Its input closes: approvals still open are dropped, and the bridge with
    /// them (whatever still runs stops, and nothing new runs).
    fn claude_close(&self, t: &mut Turn) {
        for (_, a) in t.approvals.drain() {
            a.cancel();
        }
        if let Some(b) = &t.bridge {
            b.cancel.cancel();
        }
    }

    /// Handle one message from Claude Code; `true` when its turn ended.
    fn claude_message(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        t: &mut Turn,
        v: Value,
        wtx: Option<&mpsc::UnboundedSender<String>>,
        cancel: &CancellationToken,
    ) -> bool {
        let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
        let sub = v.get("parent_tool_use_id").is_some_and(|p| !p.is_null());
        let kind = v.get("type").and_then(Value::as_str).unwrap_or_default();
        if kind == "user"
            && v.get("isSynthetic").and_then(Value::as_bool) == Some(true)
            && v.pointer("/message/content/0/text")
                .and_then(Value::as_str)
                .is_some_and(|s| s.starts_with("[Tessera work state, version "))
        {
            return false;
        }
        if kind != "stream_event" || sub {
            // Whatever this brings follows the pieces streamed so far.
            self.send_deltas(rt, t);
        }
        let taken = t.taken;
        let mut renewed = false;
        match kind {
            "system" => self.claude_system(rt, t, &v, wtx),
            "stream_event" if !sub => {
                self.claude_stream(rt, t, v.get("event").unwrap_or(&Value::Null))
            }
            // Its own error message (no sign-in, a failed request): the
            // turn's result says it, as a notice, not as a reply (kept in case
            // the result doesn't).
            "assistant" if v.get("error").is_some_and(|e| !e.is_null()) => {
                if !sub {
                    let msg = v.get("message").unwrap_or(&Value::Null);
                    let text: String =
                        cc::assistant_parts(msg.get("content").unwrap_or(&Value::Null))
                            .into_iter()
                            .filter_map(|p| match p {
                                AssistantPart::Text { text } => Some(text),
                                _ => None,
                            })
                            .collect::<Vec<_>>()
                            .join(" ");
                    let error = v
                        .get("error")
                        .map(|e| e.as_str().map_or_else(|| e.to_string(), str::to_string));
                    t.refused |= v.get("error").is_some_and(crate::llm::safety_error);
                    t.api_error = Some(if text.trim().is_empty() {
                        format!("its request failed ({})", error.unwrap_or_default())
                    } else {
                        text.trim().to_string()
                    });
                }
            }
            "assistant" => {
                if !sub {
                    t.api_error = None;
                    t.transport = None;
                }
                let msg = v.get("message").unwrap_or(&Value::Null);
                let blocks = msg.get("content").unwrap_or(&Value::Null);
                for block in blocks.as_array().into_iter().flatten() {
                    match block.get("type").and_then(Value::as_str) {
                        Some("tool_use") => {
                            if let Some(name) = block.get("name").and_then(Value::as_str)
                                && !name.starts_with("mcp__")
                                && !cc::BUILTINS.iter().any(|(tool, _)| *tool == name)
                            {
                                t.unrecognized("tool name");
                            }
                        }
                        Some("text" | "thinking" | "redacted_thinking") => {}
                        _ => t.unrecognized("assistant content block"),
                    }
                }
                let parts = cc::assistant_parts(blocks);
                if sub {
                    // A subagent's steps go to its own session (shown like one of
                    // Tessera's subagents), and as progress on its card for
                    // clients from before that.
                    self.claude_flush(rt, t);
                    // (In a private chat it has no session that would say so.)
                    rt.st.lock().moved = tokio::time::Instant::now();
                    let parent = s(&v, "parent_tool_use_id").unwrap_or_default();
                    for p in &parts {
                        if let AssistantPart::ToolCall {
                            id,
                            name,
                            arguments,
                        } = p
                        {
                            t.note_check(id, name, arguments);
                            let line = format!(
                                "→ {} {}\n",
                                cc::shown_name(name),
                                one_line(&cc::summary(arguments, &t.cwd), 160)
                            );
                            self.claude_progress(rt, &parent, &line);
                            if let Some(a) = t.agents.get_mut(&parent) {
                                a.steps += 1;
                            }
                        }
                    }
                    if let Some(id) = s(&v, "agent_id") {
                        self.claude_agent_known(t, &parent, &id);
                    }
                    self.claude_agent_message(t, &parent, msg, parts);
                    return false;
                }
                // Its subagents: each gets its session as soon as its call is there.
                for p in &parts {
                    if let AssistantPart::ToolCall {
                        id,
                        name,
                        arguments,
                    } = p
                    {
                        t.note_check(id, name, arguments);
                        if cc::is_agent(name) {
                            self.claude_agent_start(rt, t, id, arguments);
                        } else if name == cc::SEND
                            && let Some(to) = arguments.get("to").and_then(Value::as_str)
                        {
                            t.sends.insert(id.clone(), to.to_string());
                        }
                    }
                }
                self.claude_dependencies(rt, t);
                let id = s(msg, "id").unwrap_or_default();
                // What it had said when the user's message took its place is
                // in the chat already.
                let mut parts = parts;
                if let Some(cut) = t.cut.as_mut().filter(|c| c.id == id) {
                    parts.retain(|p| {
                        !matches!(p, AssistantPart::Text { text }
                            if self.claude_ends_cut(&t.sid, cut, text))
                    });
                }
                if t.pending.as_ref().is_some_and(|p| p.id != id) {
                    self.claude_flush(rt, t);
                }
                // A message that came without its stream begins here.
                if !t.counted.contains(&id) && t.current.as_ref() != Some(&id) {
                    rt.st.lock().asked_again();
                }
                let usage = (!t.counted.contains(&id))
                    .then(|| cc::usage(msg.get("usage").unwrap_or(&Value::Null)));
                let p = t.pending.get_or_insert_with(|| Pending {
                    id: id.clone(),
                    ..Default::default()
                });
                if !sub {
                    t.refused |= msg
                        .get("stop_reason")
                        .and_then(Value::as_str)
                        .is_some_and(crate::llm::safety_stop_reason);
                }
                p.record_stop(msg.get("stop_reason"));
                p.parts.extend(parts.into_iter().map(shown_part));
                if let Some(u) = usage {
                    t.counted.push(id);
                    p.usage = u;
                }
            }
            // One of the messages sent to it, echoed as it takes it up.
            "user" if v.get("isReplay").and_then(Value::as_bool) == Some(true) => {
                renewed = !sub && t.accept_input(&v);
            }
            "user" if !sub => {
                self.claude_flush(rt, t);
                let blocks = v
                    .pointer("/message/content")
                    .and_then(Value::as_array)
                    .cloned()
                    .unwrap_or_default();
                for b in blocks
                    .iter()
                    .filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_result"))
                {
                    let Some(call_id) = s(b, "tool_use_id") else {
                        continue;
                    };
                    let Some(i) = t.open.iter().position(|(id, _)| *id == call_id) else {
                        continue;
                    };
                    let (_, name) = t.open.remove(i);
                    t.journal_failed.lock().remove(&call_id);
                    rt.st
                        .lock()
                        .internal
                        .asks
                        .retain(|a| a.request.call_id != call_id);
                    t.tool_blocks.retain(|_, (id, _)| *id != call_id);
                    let failed = b.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                    self.claude_tool_done(t, &call_id, &name, failed);
                    if let Some(agent) = v
                        .pointer("/tool_use_result/agentId")
                        .and_then(Value::as_str)
                        .filter(|_| cc::is_agent(&name))
                    {
                        self.claude_agent_known(t, &call_id, agent);
                    }
                    if name == cc::SEND && !failed {
                        self.claude_agent_told(rt, t, &call_id, &v);
                    }
                    t.background_result(&call_id, &name, &v, failed);
                    // A bridged call: what Tessera's tool returned, with its
                    // details (a note's card, a board…), already redacted.
                    let bridged = t
                        .bridge
                        .as_ref()
                        .and_then(|br| br.done.lock().remove(&call_id));
                    let (content, is_error, mut details, artifact) = match bridged {
                        Some(out) => {
                            let artifact = out
                                .details
                                .as_ref()
                                .and_then(|d| d.get("artifact"))
                                .and_then(Value::as_str)
                                .map(str::to_string);
                            (out.content, out.is_error, out.details, artifact)
                        }
                        None => {
                            let is_error =
                                b.get("is_error").and_then(Value::as_bool).unwrap_or(false);
                            let mut content =
                                cc::tool_result_parts(b.get("content").unwrap_or(&Value::Null));
                            self.redact_parts(&mut content);
                            // A subagent's call ends its session also when it failed or was
                            // stopped (its card still opens that session).
                            let details = if let Some(a) = t.agents.get_mut(&call_id) {
                                let details = a.details();
                                // One in the background goes on (its notification ends it).
                                if is_error || !a.background {
                                    let (status, why) = if a.stop_asked {
                                        (SessionStatus::Interrupted, Some(STOPPED_ALONE))
                                    } else if is_error {
                                        (SessionStatus::Error, None)
                                    } else {
                                        (SessionStatus::Idle, None)
                                    };
                                    let model =
                                        t.resolved.clone().unwrap_or_else(|| t.model.model.clone());
                                    if !a.done {
                                        self.invalidate_completion(rt, true);
                                        t.nudged = false;
                                    }
                                    self.claude_agent_end(
                                        a,
                                        &t.model.provider,
                                        &model,
                                        status,
                                        why,
                                    );
                                }
                                Some(details)
                            } else if is_error {
                                v.get("tool_use_result")
                                    .and_then(|r| cc::shell_details(&name, r))
                            } else if let Some(q) = t.questions.get(&call_id) {
                                q.answers().map(|mut answers| {
                                    self.redact_metadata(&mut answers);
                                    answers
                                })
                            } else if matches!(name.as_str(), "Edit" | "MultiEdit" | "Write") {
                                v.get("tool_use_result").cloned().and_then(|mut result| {
                                    self.redact_metadata(&mut result);
                                    cc::edit_details(&result, &t.cwd)
                                })
                            } else {
                                v.get("tool_use_result")
                                    .and_then(|r| cc::shell_details(&name, r))
                            };
                            (content, is_error, details, None)
                        }
                    };
                    if !is_error && self.claude_goes_on(rt, t, &call_id) {
                        details.get_or_insert_with(|| json!({}))["background"] = json!(true);
                    }
                    if t.stopped_alone.contains(&call_id) && is_error {
                        let d = details.get_or_insert_with(|| json!({}));
                        d["stopped"] = json!(true);
                        d["by"] = json!("person");
                    }
                    let refusal = t.denied.lock().get(&call_id).cloned();
                    if matches!(
                        refusal,
                        Some(ApprovalOutcome::UserWrote | ApprovalOutcome::NotRun(_))
                    ) {
                        let d = details.get_or_insert_with(|| json!({}));
                        d["stopped"] = json!(true);
                        d["not_run"] = json!(true);
                    }
                    let out = ToolOutput {
                        content: content.clone(),
                        is_error,
                        details: details.clone(),
                    };
                    let mut step = rt.st.lock().ledger_steps.remove(&call_id);
                    if let Some(args) = t.call_args.get(&call_id).filter(|_| !is_error) {
                        step = step.or(self.claude_task_result(rt, &name, args, &v));
                    }
                    if let Some((from, to)) = step.filter(|_| !is_error && !failed)
                        && t.ledger_version == from
                    {
                        // It made the new one itself, and has read that it is saved.
                        t.ledger_version = to;
                    }
                    self.claude_observe(t, &call_id, &name, &out);
                    // Result text is not provenance: execution can return the
                    // same words as a CLI refusal. Only Tessera's exact-id
                    // recorded denial can refund a released claim.
                    let denied = refusal.is_some_and(|o| !o.allowed());
                    self.finish_helper_step(rt, &call_id, denied);
                    t.in_line.lock().remove(&call_id);
                    let _ = self.store.tool_finished(&t.sid, &call_id);
                    let details = self.tool_timing(&t.sid, &call_id, details);
                    if let Some(st) = rt.st.lock().streaming.as_mut() {
                        st.running_tools.retain(|r| r.call_id != call_id);
                    }
                    if let Ok(e) = self.append(
                        rt,
                        EntryBody::ToolResult {
                            call_id,
                            tool: name,
                            content,
                            is_error,
                            artifact,
                            details,
                        },
                    ) {
                        t.record_last((e.seq, e.ts));
                    }
                    t.between = t.open.is_empty();
                    t.retire_agents();
                    self.claude_dependencies(rt, t);
                }
            }
            "user" => {
                let parent = s(&v, "parent_tool_use_id").unwrap_or_default();
                self.claude_agent_results(t, &parent, &v);
            }
            "control_request" => {
                let id = s(&v, "request_id").unwrap_or_default();
                let req = v.get("request").cloned().unwrap_or(Value::Null);
                match s(&req, "subtype").as_deref() {
                    Some("can_use_tool") => {
                        self.claude_flush(rt, t);
                        self.claude_permission(rt, t, id, req, wtx, cancel);
                    }
                    Some("mcp_message") => self.claude_mcp(rt, t, id, &req, wtx),
                    Some("hook_callback") => self.claude_hook(rt, t, id, &req, wtx),
                    _ => {
                        t.unrecognized("control request");
                        // Still answer: the CLI may be waiting for this call.
                        if let Some(tx) = wtx {
                            let _ = tx.send(cc::refusal_line(&id, "not supported by Tessera"));
                        }
                    }
                }
            }
            "control_cancel_request" => {
                if let Some(a) = s(&v, "request_id").and_then(|id| t.approvals.remove(&id)) {
                    a.cancel();
                }
            }
            "control_response" => {
                let reply = v.pointer("/response/response").unwrap_or(&Value::Null);
                let id = v.pointer("/response/request_id").and_then(Value::as_str);
                if id.is_some() && id == t.context_request.as_deref() {
                    t.context_request = None;
                    if v.pointer("/response/subtype").and_then(Value::as_str) == Some("success")
                        && let Some((tokens, window)) = cc::context_usage(reply)
                    {
                        let mut st = rt.st.lock();
                        st.info.context.tokens = tokens;
                        st.info.context.window = window;
                        st.info.context.source = Some("reported".into());
                        t.context_reported = true;
                        let _ = self.events.send(Event::SessionUpdated {
                            session: st.info.clone(),
                        });
                    } else {
                        t.context_supported = false;
                        let mut st = rt.st.lock();
                        st.info.context.source = Some("estimated".into());
                        let _ = self.events.send(Event::SessionUpdated {
                            session: st.info.clone(),
                        });
                    }
                }
                if id == Some("stop") && std::mem::take(&mut t.stop_drop_asked) {
                    if v.pointer("/response/subtype").and_then(Value::as_str) == Some("error") {
                        // An older CLI refused the field, not the queued input.
                        if let Some(tx) = wtx {
                            let _ = tx.send(cc::control_line("stop-plain", "interrupt"));
                        }
                    } else if let Some(cancelled) = reply.get("cancelled").and_then(Value::as_array)
                    {
                        // Only explicitly cancelled UUIDs are final. They stay
                        // unread. A missing list or still_queued is not a
                        // disposition: those ids may yet be echoed on close.
                        let before = t.pending_inputs.len();
                        t.pending_inputs
                            .retain(|p| !cancelled.iter().any(|id| id.as_str() == Some(&p.uuid)));
                        // Later output cannot skip a cancelled user entry.
                        t.input_uncertain |= before != t.pending_inputs.len();
                        renewed = t.advance_inputs();
                    }
                }
                if id.is_some_and(|id| id.starts_with("background-"))
                    && v.pointer("/response/subtype").and_then(Value::as_str) == Some("error")
                    && t.unknown.insert("background_tasks")
                {
                    tracing::info!(
                        "Claude Code did not move a running call to the background; the message waits for it"
                    );
                }
                if let Some(call) = id.and_then(|id| id.strip_prefix(STOP_COMMAND))
                    && v.pointer("/response/subtype").and_then(Value::as_str) == Some("error")
                {
                    t.stopped_alone.remove(call);
                }
                if let Some(id) = id
                    && let Some(a) = t
                        .agents
                        .values_mut()
                        .find(|a| a.stop_request.as_deref() == Some(id))
                {
                    a.stop_request = None;
                    if v.pointer("/response/subtype").and_then(Value::as_str) == Some("error") {
                        a.stop_asked = false;
                        self.notice(
                            rt,
                            NoticeLevel::Warning,
                            "The helper couldn't be stopped. It may already have finished.",
                        );
                    }
                }
                self.claude_models_told(&t.model, t.fast, reply);
            }
            "rate_limit_event" => self.claude_rate_limit(rt, t, &v),
            "result" if !terminal_result(&v) => t.unrecognized("result subtype"),
            // The user's message took the place of what it was doing: the
            // turn goes on, with that message.
            "result"
                if cc::result_cut_off(&v)
                    && !cancel.is_cancelled()
                    && t.pending_inputs.iter().any(|p| p.now) =>
            {
                self.claude_flush(rt, t);
                self.end_stream(rt, t);
                if v.get("modelUsage")
                    .and_then(Value::as_object)
                    .is_some_and(|m| !m.is_empty())
                {
                    self.claude_usage(rt, t, &v);
                }
                t.tool_blocks.clear();
                t.writing = false;
                t.between = true;
                t.api_error = None;
                t.transport = None;
            }
            "result" => {
                t.refused |= v
                    .get("stop_reason")
                    .and_then(Value::as_str)
                    .is_some_and(crate::llm::safety_stop_reason)
                    || v.get("error").is_some_and(crate::llm::safety_error);
                let failed = t.refused || !cc::result_confirmed(&v);
                if failed || cancel.is_cancelled() {
                    self.claude_cut_off(rt, t, cancel.is_cancelled());
                }
                self.claude_flush(rt, t);
                self.end_stream(rt, t);
                // "Read now" came too late to cut anything: that was its ending.
                if !cc::result_cut_off(&v)
                    && let Some(entry) = t.cut.as_mut().and_then(|c| c.entry.as_mut())
                    && let EntryBody::Assistant { stop, .. } = &mut entry.body
                {
                    *stop = StopReason::Stop;
                    self.claude_rewrite(&t.sid, entry);
                }
                t.finished = true;
                if t.claude_session.is_none() {
                    t.claude_session = s(&v, "session_id");
                }
                self.claude_usage(rt, t, &v);
                if failed && !cancel.is_cancelled() {
                    let unconfirmed = !s(&v, "subtype").is_some_and(|k| k.starts_with("error"))
                        && v.get("is_error").and_then(Value::as_bool) != Some(true);
                    let text = if t.refused {
                        super::PROVIDER_SAFETY_NOTICE.into()
                    } else if unconfirmed {
                        "Claude Code ended with an unrecognized or incomplete result; this turn is not confirmed as finished. Send a message to try again.".into()
                    } else {
                        s(&v, "result")
                            .filter(|r| !r.trim().is_empty())
                            .or_else(|| {
                                v.get("errors").and_then(Value::as_array).map(|e| {
                                    e.iter()
                                        .filter_map(Value::as_str)
                                        .collect::<Vec<_>>()
                                        .join("; ")
                                })
                            })
                            .filter(|r| !r.trim().is_empty())
                            .unwrap_or_else(|| {
                                s(&v, "subtype").unwrap_or_else(|| "the turn failed".into())
                            })
                    };
                    t.failure = Some(text);
                } else {
                    // A limit only matters for the turn it stopped.
                    if t.api_error.is_none() {
                        t.limit = None;
                    }
                    // (Stopped: "Stopped." says it.)
                    let api_error = t.api_error.take().filter(|_| !cancel.is_cancelled());
                    if let Some(e) = api_error {
                        // Its request failed, though the result doesn't say so.
                        t.failure = Some(e);
                    } else if !cancel.is_cancelled()
                        && !t.said
                        && !t.compacted
                        && t.taken > t.answered
                    {
                        // An answer to the user's message with nothing in it: say so
                        // (or what it said only in its result, e.g. a command's output)
                        // rather than end in silence.
                        let text = s(&v, "result").filter(|r| !r.trim().is_empty());
                        let (level, text) = match text {
                            Some(r) => (
                                NoticeLevel::Info,
                                format!("Claude Code: {}", crate::util::truncate(r.trim(), 1500)),
                            ),
                            None => (
                                NoticeLevel::Warning,
                                "Claude Code ended its turn without a reply. Send a message to try again.".to_string(),
                            ),
                        };
                        self.notice(rt, level, text);
                    }
                }
                t.answered = t.taken;
                t.said = false;
                t.api_error = None;
                t.carry_on_expected = false;
                // What made way for a message outlived the turn: from here on
                // it is background work like any other.
                if !t.let_go.is_empty() {
                    t.let_go.clear();
                    self.claude_dependencies(rt, t);
                }
                return true;
            }
            "tool_progress" if !sub => {
                // CLI heartbeat means this completed call is now executing,
                // even if the tool result is minutes away.
                if let Some(id) = s(&v, "tool_use_id")
                    && t.pending.as_ref().is_some_and(|p| {
                        p.parts.iter().any(|part|
                        matches!(part, AssistantPart::ToolCall { id: call, .. } if *call == id))
                    })
                {
                    self.claude_flush(rt, t);
                }
            }
            "tool_use_summary" | "tool_progress" | "keep_alive" | "command_lifecycle" => {}
            _ => t.unrecognized("message type"),
        }
        // An idle send was never unread, but its accepted tail must not be
        // sent again if we restart before the turn finishes.
        if taken == t.taken {
            return false;
        }
        let read = std::mem::take(&mut t.read_human);
        if !read.is_empty() || t.resume.is_some() {
            let (info, internal, revision) = {
                let mut st = rt.st.lock();
                st.internal.unread_human.retain(|seq| !read.contains(seq));
                if !read.is_empty()
                    && !t.cancel.is_cancelled()
                    && st.internal.unread_human.is_empty()
                {
                    st.listening.reply_due = false;
                }
                if let Some((epoch, template)) = &t.resume
                    && *epoch == st.internal.claude_history_epoch
                    && let Some(session) = t.claude_session.clone().or_else(|| s(&v, "session_id"))
                    && let Some((seq, ts)) = t.last
                {
                    self.set_claude_link(
                        &mut st,
                        Some(Link {
                            session,
                            seq,
                            ts,
                            reported: t.reported.clone(),
                            ledger_version: t.delivered_ledger_version(),
                            ..template.clone()
                        }),
                    );
                }
                Self::capture_snapshot(&mut st)
            };
            if let Err(e) = self.persist_snapshot(&info, &internal, revision) {
                t.failure = Some(format!("Could not save message acknowledgement: {e}"));
            }
        }
        if renewed {
            self.invalidate_completion(rt, true);
        }
        false
    }

    /// `system` messages: the conversation started, it compacted itself, or
    /// one of its subagents (`Agent`) started, made progress or finished.
    fn claude_system(
        &self,
        rt: &Rt,
        t: &mut Turn,
        v: &Value,
        wtx: Option<&mpsc::UnboundedSender<String>>,
    ) {
        let s = |k: &str| v.get(k).and_then(Value::as_str).map(str::to_string);
        let n = |p: &str| v.pointer(p).and_then(Value::as_u64).unwrap_or(0);
        match s("subtype").as_deref() {
            Some("init") => {
                t.started = true;
                t.cuts_in = cc::can(v, "interrupt_cancel_queued_v1");
                t.takes_chat_reply = cc::can(v, "ask_user_question_unanswered_v1");
                t.claude_session = s("session_id");
                t.resolved = s("model");
                // Fast mode was asked for but isn't on: say why, once.
                let state = s("fast_mode_state");
                if t.fast && !t.fast_noticed && state.as_deref() == Some("off") {
                    t.fast_noticed = true;
                    let why = s("fast_mode_disabled_reason").unwrap_or_default();
                    let text = cc::fast_off_reason(&why).map_or_else(
                        || "Claude Code didn't turn fast mode on for this chat; it runs at the usual speed.".to_string(),
                        |r| format!("{r} This chat runs at the usual speed."),
                    );
                    self.notice(rt, NoticeLevel::Info, text);
                }
                let rejection = t.fast
                    && state.as_deref() == Some("off")
                    && matches!(
                        s("fast_mode_disabled_reason").as_deref(),
                        Some(
                            "model_not_allowed"
                                | "not_first_party"
                                | "free"
                                | "extra_usage_disabled"
                                | "preference"
                        )
                    );
                if self.providers.observe_cli_model(
                    &t.model,
                    t.resolved.as_deref(),
                    None,
                    if rejection {
                        Some(false)
                    } else if t.fast && state.as_deref() == Some("on") {
                        Some(true)
                    } else {
                        None
                    },
                ) {
                    self.save_cli_model_facts(&t.model.provider);
                }
                // Tessera's tools didn't connect this time: it goes on without them.
                let bridge = v
                    .get("mcp_servers")
                    .and_then(Value::as_array)
                    .and_then(|a| {
                        a.iter()
                            .find(|m| m.get("name").and_then(Value::as_str) == Some(cc::SERVER))
                    })
                    .and_then(|m| m.get("status"))
                    .and_then(Value::as_str);
                if t.bridge.is_some()
                    && matches!(bridge, Some("failed" | "needs-auth" | "disabled"))
                {
                    tracing::warn!(
                        "session {}: Tessera's tools didn't connect to Claude Code ({bridge:?})",
                        t.sid
                    );
                    self.notice(
                        rt,
                        NoticeLevel::Warning,
                        "Tessera's own tools (notes, memory, whiteboards) didn't connect this time. Your next message tries again.",
                    );
                }
                if let Some(src) = s("apiKeySource").filter(|k| k != "none")
                    && t.first
                {
                    self.notice(
                        rt,
                        NoticeLevel::Warning,
                        format!("Claude Code is using an API key here ({src}), so this chat is billed per token rather than to your Claude plan."),
                    );
                }
            }
            // Headless Claude Code can retry at standard speed but leave
            // fast mode on in the result if usage credits run out.
            Some("notification")
                if ["message", "content"].iter().any(|k| {
                    v[k]["text"] == "Fast mode disabled · Out of usage credits"
                        || v[k] == "Fast mode disabled · Out of usage credits"
                }) =>
            {
                t.fast_credits_exhausted = true;
            }
            // Claude's API didn't answer and Claude Code tries again: on the running line (a
            // long silence otherwise); if it gives up, its result says why.
            Some("api_retry") => {
                if cc::statusless_retry(v) && t.transport.is_none() {
                    t.transport = Some(cc::retry_failure(v));
                }
                let pause = v.get("retry_delay_ms").and_then(Value::as_u64);
                self.show_retry(rt, Some(cc::api_retry(v)), pause.map(Duration::from_millis));
                // What it had begun to say is asked for again.
                t.between = true;
                t.writing = false;
            }
            // It answers with another model than the chat's, or a model refused.
            Some(
                "model_fallback"
                | "model_refusal_fallback"
                | "model_consent_fallback"
                | "model_refusal_no_fallback",
            ) => {
                let text = s("content")
                    .filter(|c| !c.trim().is_empty())
                    .unwrap_or_else(|| match (s("original_model"), s("fallback_model")) {
                        (Some(a), Some(b)) => format!("switched from {a} to {b} for this turn."),
                        _ => "couldn't use this chat's model for this turn.".into(),
                    });
                self.notice(
                    rt,
                    NoticeLevel::Warning,
                    format!("Claude Code: {}", crate::util::truncate(text.trim(), 600)),
                );
            }
            Some("status") if s("status").as_deref() == Some("compacting") => {
                // (`/compact` gets its `init` only afterwards: if it breaks
                // off, the conversation is still there.)
                t.started = true;
                self.set_status(rt, SessionStatus::Compacting);
            }
            Some("status") => {
                // It is done compacting, also when that failed (no boundary then).
                if rt.st.lock().info.status == SessionStatus::Compacting {
                    self.set_status(rt, SessionStatus::Running);
                }
                if s("status").is_some_and(|s| s != "requesting") {
                    t.unrecognized("system status");
                }
            }
            Some("compact_boundary") => {
                let before = n("/compact_metadata/pre_tokens");
                let after = n("/compact_metadata/post_tokens");
                {
                    let mut st = rt.st.lock();
                    if after > 0 {
                        st.info.context.tokens = after;
                    }
                    st.info.context.source = Some("estimated".into());
                    st.info.context.compactions += 1;
                    let _ = self.events.send(Event::SessionUpdated {
                        session: st.info.clone(),
                    });
                }
                let _ = self.append(
                    rt,
                    EntryBody::Compaction {
                        external: true,
                        summary: String::new(),
                        first_kept_seq: 0, // CLI's hidden conversation is opaque.
                        tokens_before: before,
                        tokens_after: after,
                    },
                );
                self.set_status(rt, SessionStatus::Running);
                let (_, update) = ledger_context(rt.st.lock().info.task.as_ref());
                // It may read this only after its next steps.
                let update = update.replacen('\n', AS_OF_SUMMARY, 1);
                if let Some(tx) = wtx {
                    let _ = tx.send(cc::context_line(&update));
                    self.claude_context_request(t, tx, true);
                }
                // What it was told before is in a summary now, and this line may
                // end with its process: the next message brings all of it.
                t.ledger_version.clear();
                t.compacted = true;
            }
            Some(
                kind @ ("task_started" | "task_progress" | "task_notification" | "task_updated"),
            ) => {
                self.claude_flush(rt, t);
                let task = s("task_id");
                if kind == "task_started"
                    && let (Some(task), Some(by)) = (&task, s("tool_use_id"))
                {
                    self.claude_agent_resumed(t, task, &by);
                }
                // Preserve the canonical association learned at start OR result.
                let call = task
                    .as_ref()
                    .and_then(|id| t.tasks.get(id))
                    .map(|(c, _)| c.clone())
                    .filter(|c| !c.is_empty())
                    .or_else(|| s("tool_use_id"));
                let moved = kind == "task_updated"
                    && v.pointer("/patch/is_backgrounded").and_then(Value::as_bool) == Some(true);
                let status = v.get("status").or_else(|| v.pointer("/patch/status"));
                let terminal_status = matches!(
                    status.and_then(Value::as_str),
                    Some("completed" | "failed" | "stopped" | "killed")
                );
                if status.is_some_and(|s| {
                    !s.is_null()
                        && !matches!(
                            s.as_str(),
                            Some(
                                "pending"
                                    | "running"
                                    | "completed"
                                    | "failed"
                                    | "stopped"
                                    | "killed"
                            )
                        )
                }) {
                    t.unrecognized("task status");
                }
                let terminal = (matches!(kind, "task_notification" | "task_updated")
                    && terminal_status)
                    || t.background_ended(task.as_deref(), call.as_deref());
                // How a command in the background went comes right behind the
                // word that it is over (its exit code, what it printed).
                if terminal && let Some(call) = call.as_deref().filter(|call| t.goes_on(call)) {
                    if kind == "task_updated" {
                        let over = json!({"type": "system", "subtype": "task_notification",
                            "task_id": task, "tool_use_id": call, "status": status});
                        t.over.push((tokio::time::Instant::now(), over));
                        return;
                    }
                    self.claude_command_ended(rt, t, call, v);
                }
                if terminal {
                    let goes_on = t.carry_on_expected;
                    if t.finish_background(task.as_deref(), call.as_deref()) {
                        self.invalidate_completion(rt, true);
                        t.nudged = false;
                    }
                    // Of a command the user stopped alone its model hears with
                    // the next message: it takes no turn up for that.
                    let alone = |call: &str| t.stopped_alone.contains(call);
                    if call.as_deref().is_some_and(alone) {
                        t.carry_on_expected = goes_on;
                    }
                } else if let Some(task) = task.as_ref() {
                    let known = call.as_ref().is_some_and(|call| {
                        t.tasks.values().any(|(c, bg)| c == call && *bg)
                            || t.agents
                                .get(call)
                                .is_some_and(|a| a.background || a.requested_background)
                            || t.call_args
                                .get(call)
                                .and_then(|args| args.get("run_in_background"))
                                .and_then(Value::as_bool)
                                == Some(true)
                    });
                    if kind == "task_started" || moved {
                        let background = moved
                            || known
                            || v.get("is_backgrounded")
                                .and_then(Value::as_bool)
                                .unwrap_or_else(|| s("task_type").as_deref() == Some("local_bash"));
                        t.link_background(
                            task.clone(),
                            call.clone().unwrap_or_default(),
                            background,
                        );
                    }
                }
                self.claude_dependencies(rt, t);
                let Some(call) = call else {
                    return;
                };
                let open = t
                    .open
                    .iter()
                    .find(|(id, _)| *id == call)
                    .map(|(_, name)| name.clone());
                // Claude Code reports a command it runs in the background as a
                // task too: that is no subagent, just a note on its card.
                if !t.agents.contains_key(&call) {
                    let background = t.tasks.values().any(|(c, bg)| *c == call && *bg);
                    if open.is_some() && kind == "task_started" && background {
                        self.claude_progress(rt, &call, "Runs in the background.\n");
                    } else if open.is_some() && moved {
                        self.claude_progress(rt, &call, "Moved to the background; it goes on.\n");
                    }
                    t.retire_agents();
                    return;
                }
                let background = t.tasks.values().any(|(c, bg)| *c == call && *bg);
                if let Some(a) = t.agents.get_mut(&call) {
                    // The card may already have closed while this task (and
                    // its helper session) lives on. Stop still needs this ID.
                    if !terminal
                        && !a.done
                        && let Some(task) = task.filter(|id| !id.is_empty())
                    {
                        a.task_id = Some(task);
                    }
                    if background {
                        a.background = true;
                        if moved {
                            self.claude_progress(
                                rt,
                                &call,
                                "Moved to the background; it goes on.\n",
                            );
                        }
                    }
                }
                // A background subagent's last word comes after its call's result.
                if terminal {
                    let model = t.resolved.clone().unwrap_or_else(|| t.model.model.clone());
                    let a = t.agents.get_mut(&call).expect("checked above");
                    a.status = s("status")
                        .or_else(|| {
                            v.pointer("/patch/status")
                                .and_then(Value::as_str)
                                .map(str::to_string)
                        })
                        .unwrap_or_default();
                    let status = if a.stop_asked {
                        SessionStatus::Interrupted
                    } else {
                        match a.status.as_str() {
                            "completed" => SessionStatus::Idle,
                            "failed" => SessionStatus::Error,
                            _ => SessionStatus::Interrupted,
                        }
                    };
                    let why = a.stop_asked.then_some(STOPPED_ALONE);
                    self.claude_agent_end(a, &t.model.provider, &model, status, why);
                    t.retire_agents();
                    return;
                }
                if open.is_none() || kind == "task_updated" {
                    return;
                }
                let a = t.agents.entry(call.clone()).or_default();
                if let Some(d) = s("description") {
                    a.description = d;
                }
                if let Some(k) = s("subagent_type") {
                    if let Some(c) = &a.child {
                        c.st.lock().info.role = Some(k.clone());
                    }
                    a.kind = k;
                }
                if v.get("is_backgrounded").and_then(Value::as_bool) == Some(true) {
                    a.background = true;
                }
                if v.get("usage").is_some() {
                    a.tool_uses = n("/usage/tool_uses");
                    a.tokens = n("/usage/total_tokens");
                    a.duration_ms = n("/usage/duration_ms");
                }
                let line = match kind {
                    "task_started" => Some(format!(
                        "{} started: {}\n",
                        if a.kind.is_empty() {
                            "Subagent"
                        } else {
                            a.kind.as_str()
                        },
                        one_line(&a.description, 120)
                    )),
                    "task_progress" => s("summary").map(|x| format!("· {}\n", one_line(&x, 160))),
                    _ => {
                        a.status = s("status").unwrap_or_default();
                        None
                    }
                };
                if let Some(line) = line {
                    self.claude_progress(rt, &call, &line);
                }
            }
            Some("thinking_tokens") => {}
            _ => t.unrecognized("system subtype"),
        }
    }

    /// Public plan facts, plus one near-limit heads-up. A rejected turn's
    /// notice belongs to the retry wrapper, so it says exactly what happens.
    fn claude_rate_limit(&self, rt: &Rt, t: &mut Turn, v: &Value) {
        if v.get("parent_tool_use_id").is_some_and(|p| !p.is_null()) {
            return;
        }
        let info = v.get("rate_limit_info").unwrap_or(&Value::Null);
        // With `unifiedWindows` the plan's windows come in full, so a 5-hour
        // one missing from it is gone (Ultra has none); without, only the
        // limiting one is named.
        let report = if info
            .get("unifiedWindows")
            .is_some_and(|v| v.is_object() || v.is_null())
        {
            crate::limits::Report::Plan
        } else {
            crate::limits::Report::Named
        };
        self.providers.plan_limits().record_for(
            &t.model.provider,
            t.limit_generation,
            crate::limits::from_claude(info, now_ms()),
            report,
        );
        if let Some(plan) = cc::reported_plan(info)
            && let Ok(account) = self.claude_account(&t.model.provider)
        {
            let key = account.key();
            if let Some(mut detected) = self.providers.claude_code(&key) {
                detected.plan = Some(plan.into());
                self.claude_code_known(&key, detected);
            } else {
                self.follow_subscription(&t.model.provider, ProviderKind::ClaudeCode, plan);
            }
        }
        if let Some(hit) = limits::Hit::event(info) {
            t.limit = Some(hit);
        } else if !t.limit_noticed
            && let Some(text) = limits::warning(info)
        {
            t.limit_noticed = true;
            self.notice(rt, NoticeLevel::Info, text);
        }
    }

    /// An MCP message for the bridge. The handshake and the tool list are
    /// answered at once; a tool call runs through Tessera's own dispatch for
    /// this chat, in the background (it may wait for an approval), and its
    /// result goes back when done.
    fn claude_mcp(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        t: &mut Turn,
        request_id: String,
        req: &Value,
        wtx: Option<&mpsc::UnboundedSender<String>>,
    ) {
        self.check_budget(rt);
        let Some(tx) = wtx.cloned() else { return };
        let server = req
            .get("server_name")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let msg = req.get("message").cloned().unwrap_or(Value::Null);
        if !matches!(
            msg.get("method").and_then(Value::as_str),
            Some("initialize" | "notifications/initialized" | "ping" | "tools/list" | "tools/call")
        ) {
            t.unrecognized("MCP method");
        }
        let Some(bridge) = t.bridge.as_mut().filter(|_| server == cc::SERVER) else {
            let _ = tx.send(cc::refusal_line(
                &request_id,
                &format!("Tessera has no MCP server `{server}` for this chat"),
            ));
            return;
        };
        // A rare settings change trades cache stability for an honest list.
        let tools = match msg.get("method").and_then(Value::as_str) {
            Some("tools/list") => self.claude_bridge_tools(&rt.st.lock()),
            _ => Vec::new(),
        };
        let (id, name, arguments, call) = match cc::mcp_request(&msg, &tools) {
            cc::Rpc::Reply(v) => {
                let _ = tx.send(cc::mcp_line(&request_id, v));
                return;
            }
            cc::Rpc::Call {
                id,
                name,
                arguments,
                call,
            } => (id, name, arguments, call),
        };
        let identified_call = call;
        let call_id = identified_call.clone().unwrap_or_else(new_id);
        let mut provisional = super::helper_limits::Provisional::new(self, rt, &call_id);
        let reply = move |content: &[ContentPart], is_error: bool| {
            cc::mcp_line(&request_id, cc::mcp_result(&id, content, is_error))
        };
        // Offered tools only, and only while the turn is on.
        let (offered, can) = {
            let st = rt.st.lock();
            let can = self.claude_capabilities(&st);
            (self.claude_bridge_names(&st, &can), can)
        };
        if name == "save_secret"
            && arguments.as_object().is_none_or(|a| {
                a.keys()
                    .any(|k| !crate::tools::secrets::ENTRY_KEYS.contains(&k.as_str()))
            })
        {
            let _ = tx.send(reply(&[ContentPart::text("Use the secure entry card. Credential values are not accepted as Claude tool arguments.")], true));
            return;
        }
        let tool = (offered.contains(&name) && can.contains(&name))
            .then(|| self.registry.read().get(&name))
            .flatten();
        let actor = self.check_actor(&rt.st.lock());
        let refusal = if let Err(why) = actor {
            Some(why.into())
        } else if bridge.cancel.is_cancelled() {
            Some("This turn is over; Tessera's tools are no longer available to it.".to_string())
        } else if tool.is_none() {
            let st = rt.st.lock();
            Some(if st.info.kind == SessionKind::Subagent {
                self.unavailable_tool(&st, &name, &can)
            } else {
                format!(
                    "Unknown tool `{name}`. Tessera's tools here: {}.",
                    offered.join(", ")
                )
            })
        } else {
            None
        };
        let (done, cancel, pending) = (
            bridge.done.clone(),
            bridge.cancel.clone(),
            bridge.pending.clone(),
        );
        let (Some(tool), None) = (tool, refusal.clone()) else {
            let why = refusal.unwrap_or_default();
            let _ = tx.send(reply(&[ContentPart::text(why)], true));
            return;
        };
        // Its card is in the transcript before it runs (and asks).
        self.claude_flush(rt, t);
        if let Some(why) = cc::guessed(&name, &arguments, || tool.schema()) {
            let _ = tx.send(reply(&[ContentPart::text(why)], true));
            return;
        }
        // Transcript cards are presentation, never authorization.
        let main = t.open.iter().any(|(c, _)| *c == call_id);
        if name == "schedule"
            && let Err(why) = crate::tools::meta::schedule_action(&arguments)
        {
            let _ = tx.send(reply(&[ContentPart::text(why)], true));
            return;
        }
        let asked = crate::util::json_digest(&arguments);
        if delegation_tool(&name, &arguments) {
            let mut admissions = t.admissions.lock();
            let retired = admissions.retired(&call_id);
            if retired {
                tracing::warn!(call_id = %call_id, "claude code: refused delegation replay");
            }
            let admitted = admissions.admitted.remove(&call_id);
            // Removing an admission consumes it even if dispatch validation
            // fails. The same id must not recover authority through a re-hook.
            if admitted.is_some() {
                admissions.consumed.insert(call_id.clone());
            }
            let valid = identified_call.is_some()
                && !retired
                && msg.pointer("/params/arguments") == Some(&arguments)
                && main
                && !t.denied.lock().contains_key(&call_id)
                && admitted.is_some_and(|a| {
                    a.tool == format!("mcp__tessera__{name}")
                        && a.mode == self.effective_permission(&rt.st.lock())
                        && t.policy_hooks.get(&call_id).is_some_and(|hook| {
                            *hook == a.hook
                                && main_actor(&hook.actor)
                                && hook.actor.get("tool_use_id").and_then(Value::as_str)
                                    == Some(call_id.as_str())
                                && hook.actor.get("tool_name").and_then(Value::as_str)
                                    == Some(a.tool.as_str())
                                && hook.input.as_ref() == Some(&asked)
                        })
                });
            if !valid {
                let _ = tx.send(reply(&[ContentPart::text("Delegation requires an admitted main-chat call with unchanged id, tool, input and actor.")], true));
                return;
            }
            // The consumed tombstone survives failure/cancellation/completion.
            admissions.in_flight.insert(call_id.clone());
        }
        // Only CLI hook metadata may supply actor authority. Unknown child
        // provenance is read-only; model tool arguments cannot widen it.
        let actor_read_only = t
            .policy_hooks
            .get(&call_id)
            .map(|hook| {
                actor_is_read_only(&hook.actor)
                    || hook
                        .actor
                        .get("tool_name")
                        .and_then(Value::as_str)
                        .and_then(cc::native_name)
                        != Some(name.as_str())
                    || hook.input.as_ref() != Some(&asked)
            })
            .unwrap_or(!main);
        // The screen is the main chat's: Claude Code's helpers share its
        // session (the screen can't tell them apart) and can't be stopped one
        // by one.
        if name == "desktop" && !main {
            let _ = tx.send(reply(
                &[ContentPart::text(
                    "Helpers cannot use a computer's screen; the main chat can.",
                )],
                true,
            ));
            return;
        }
        // Match the native execute_tool_ext journal guard. Main calls have
        // already attempted their start row in claude_flush; a Claude child
        // has no main transcript card, so record its row at dispatch instead.
        let unjournaled = if main {
            t.journal_failed.lock().contains(&call_id)
        } else {
            self.store.tool_started(&t.sid, &call_id, &name).is_err()
        };
        if unjournaled {
            tracing::warn!("Could not record the start of a tool call");
        }
        // The user spoke and a call of this message ended for it: the others
        // wait for what the model says to them.
        let refused = if main && rt.st.lock().gave_way() {
            Some(ToolOutput::not_run(tools::NOT_RUN))
        } else if unjournaled && !runs_unrecorded(&name) {
            Some(ToolOutput::error(NOT_RECORDED))
        } else {
            None
        };
        if let Some(out) = refused {
            let line = reply(&out.content, out.is_error);
            t.admissions.lock().in_flight.remove(&call_id);
            done.lock().insert(call_id, out);
            let _ = tx.send(line);
            return;
        }
        let seq = t
            .calls
            .get(&call_id)
            .copied()
            .unwrap_or_else(|| rt.st.lock().info.last_seq);
        provisional.transfer();
        let me = self.clone();
        let rt = rt.clone();
        let admissions = t.admissions.clone();
        pending.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let child_journal = (!main && !unjournaled).then(|| (self.clone(), t.sid.clone()));
        if !main {
            rt.st.lock().listening.beside.insert(call_id.clone());
        }
        let memory_refusals = (name == "memory").then(|| t.guard.memory_refusals.clone());
        let model = t.model.clone();
        tokio::spawn(async move {
            // Claude Code waits for an answer to every call: one goes back even
            // if the tool failed outright.
            let run = {
                let (me, rt, call_id) = (me.clone(), rt.clone(), call_id.clone());
                tokio::spawn(async move {
                    me.execute_tool_guarded(
                        &rt,
                        tool,
                        &call_id,
                        arguments,
                        seq,
                        &cancel,
                        false,
                        actor_read_only,
                        None,
                        memory_refusals,
                    )
                    .await
                })
            };
            let out = match run.await {
                Ok(out) => out,
                Err(e) => {
                    tracing::error!("claude code: Tessera's tool `{name}` failed: {e}");
                    ToolOutput::error(format!(
                        "Tessera's tool `{name}` failed unexpectedly; try again or carry on without it."
                    ))
                }
            };
            let mut content = out.content.clone();
            me.claude_picture_parts(&rt, &model, &mut content);
            let line = reply(&content, out.is_error);
            if let Some((me, sid)) = child_journal {
                let _ = me.store.tool_finished(&sid, &call_id);
            }
            rt.st.lock().listening.beside.remove(&call_id);
            admissions.lock().in_flight.remove(&call_id);
            done.lock().insert(call_id, out);
            let _ = tx.send(line);
            pending.fetch_sub(1, std::sync::atomic::Ordering::Relaxed);
        });
    }

    /// Live text, reasoning and tool-call arguments as they stream.
    fn claude_stream(&self, rt: &Rt, t: &mut Turn, ev: &Value) {
        if !stream_progress(ev) {
            t.unrecognized("stream event or content type");
            return;
        }
        let index = ev.get("index").and_then(Value::as_u64).unwrap_or(0) as u32;
        let llm = match ev.get("type").and_then(Value::as_str).unwrap_or_default() {
            "message_start" => {
                let id = ev
                    .pointer("/message/id")
                    .and_then(Value::as_str)
                    .unwrap_or_default();
                if t.pending.as_ref().is_some_and(|p| p.id != id) {
                    self.claude_flush(rt, t);
                }
                self.send_deltas(rt, t);
                t.public_summary = ev
                    .pointer("/message/model")
                    .and_then(Value::as_str)
                    .is_some_and(cc::summarized_thinking)
                    && self.redaction_secrets().is_empty();
                t.current = Some(id.to_string());
                t.step_ended = false;
                t.writing = false;
                t.cut = None;
                rt.st.lock().asked_again();
                t.tool_blocks.clear();
                self.start_stream(rt, t);
                return;
            }
            "message_stop" => {
                // The model step is over even if its transcript entry is still live.
                t.step_ended = true;
                if !t.unseen.lock().is_empty() {
                    self.claude_flush(rt, t);
                }
                return;
            }
            "content_block_start" => {
                let b = ev.get("content_block").unwrap_or(&Value::Null);
                let kind = b.get("type").and_then(Value::as_str);
                t.writing |= !matches!(kind, Some("thinking" | "redacted_thinking"));
                if kind != Some("tool_use") {
                    return;
                }
                let id = b
                    .get("id")
                    .and_then(Value::as_str)
                    .unwrap_or_default()
                    .to_string();
                let name =
                    cc::shown_name(b.get("name").and_then(Value::as_str).unwrap_or_default())
                        .to_string();
                t.tool_blocks.insert(index, (id.clone(), name.clone()));
                LlmEvent::ToolCall {
                    index,
                    id,
                    name,
                    arguments: String::new(),
                }
            }
            // The last pieces of a reply the user's message took the place of.
            "content_block_delta"
                if t.cut.as_ref().map(|c| c.id.as_str())
                    == Some(t.current.as_deref().unwrap_or_default())
                    && ev.pointer("/delta/type").and_then(Value::as_str)
                        != Some("input_json_delta") =>
            {
                return;
            }
            "content_block_delta" => {
                let d = ev.get("delta").unwrap_or(&Value::Null);
                let text = |k: &str| {
                    d.get(k)
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string()
                };
                match d.get("type").and_then(Value::as_str).unwrap_or_default() {
                    "text_delta" => LlmEvent::Text {
                        index,
                        text: text("text"),
                    },
                    "thinking_delta" if !text("thinking").is_empty() => LlmEvent::Thinking {
                        index,
                        text: text("thinking"),
                    },
                    "input_json_delta" => {
                        let Some((id, name)) = t.tool_blocks.get(&index).cloned() else {
                            return;
                        };
                        LlmEvent::ToolCall {
                            index,
                            id,
                            arguments: if name == "save_secret" {
                                String::new()
                            } else {
                                text("partial_json")
                            },
                            name,
                        }
                    }
                    _ => return,
                }
            }
            "message_delta" => {
                let reason = ev.pointer("/delta/stop_reason");
                t.refused |= reason
                    .and_then(Value::as_str)
                    .is_some_and(crate::llm::safety_stop_reason);
                let u = cc::usage(ev.get("usage").unwrap_or(&Value::Null));
                if let Some(id) = &t.current {
                    let p = t.pending.get_or_insert_with(|| Pending {
                        id: id.clone(),
                        ..Default::default()
                    });
                    if p.id == *id {
                        p.record_stop(reason);
                        if u.output > 0 {
                            p.usage.output = u.output;
                        }
                    }
                }
                let mut st = rt.st.lock();
                let context = u.input + u.cache_read + u.cache_write + u.output;
                if context > 0 && !t.context_reported {
                    st.info.context.tokens = context;
                    st.info.context.source = Some("estimated".into());
                }
                return;
            }
            _ => return,
        };
        if !t.streaming {
            self.start_stream(rt, t);
        }
        // Batched like Tessera's own replies (see `deltas.rs`).
        for ev in t.deltas.push(llm) {
            super::deltas::send(rt, &self.events, &t.sid, ev, t.public_summary);
        }
    }

    /// Streamed pieces still waiting go out now (before anything after them).
    fn send_deltas(&self, rt: &Rt, t: &mut Turn) {
        if let Some(ev) = t.deltas.take() {
            super::deltas::send(rt, &self.events, &t.sid, ev, t.public_summary);
        }
    }

    fn start_stream(&self, rt: &Rt, t: &mut Turn) {
        self.send_deltas(rt, t);
        {
            let mut st = rt.st.lock();
            let running = st
                .streaming
                .take()
                .map(|s| s.running_tools)
                .unwrap_or_default();
            st.streaming = Some(StreamingMessage {
                content: vec![],
                model: t.model.clone(),
                author: t.author.clone(),
                running_tools: running,
                input_bytes: Default::default(),
                thinking_summary: false,
            });
        }
        t.streaming = true;
        t.between = false;
        let _ = self.events.send(Event::StreamStarted {
            session_id: t.sid.clone(),
            model: t.model.clone(),
            author: t.author.clone(),
        });
    }

    /// End the live message, keeping the tools still running.
    fn end_stream(&self, rt: &Rt, t: &mut Turn) {
        self.send_deltas(rt, t);
        if !std::mem::take(&mut t.streaming) {
            return;
        }
        super::deltas::finish(rt, &self.events, &t.sid);
        {
            let mut st = rt.st.lock();
            if let Some(s) = st.streaming.as_mut() {
                s.content.clear();
                s.input_bytes.clear();
            }
        }
        let _ = self.events.send(Event::StreamEnded {
            session_id: t.sid.clone(),
        });
    }

    /// What it was thinking or writing ends for the user's message: what it
    /// has said stays in the chat, before that message.
    fn claude_cut_short(&self, rt: &Rt, t: &mut Turn) {
        if t.streaming {
            // Not its ending: the turn goes on after it.
            let (said, entry) = self.claude_said(rt, t, StopReason::ToolUse, None);
            self.claude_flush(rt, t);
            self.end_stream(rt, t);
            t.said |= entry.is_some();
            t.cut = t.current.clone().map(|id| CutShort { id, said, entry });
        }
        t.tool_blocks.clear();
        t.writing = false;
        t.between = true;
    }

    /// Whether `text` only repeats what the cut reply had said. It is handed
    /// over once more, whole: words that were still on their way when the
    /// user's message took its place join the ones in the chat.
    fn claude_ends_cut(&self, sid: &str, cut: &mut CutShort, text: &str) -> bool {
        if !cut.has_said(text) {
            return false;
        }
        let Some(entry) = &mut cut.entry else {
            return true;
        };
        let EntryBody::Assistant { content, .. } = &mut entry.body else {
            return true;
        };
        let Some(had) = content.iter_mut().find_map(|p| match p {
            AssistantPart::Text { text: had }
                if text.trim() != had.trim() && text.trim().starts_with(had.trim()) =>
            {
                Some(had)
            }
            _ => None,
        }) else {
            return true;
        };
        *had = text.to_string();
        self.claude_rewrite(sid, entry);
        true
    }

    /// A reply in the chat already is told of anew, in its place.
    fn claude_rewrite(&self, sid: &str, entry: &Entry) {
        let mut whole = entry.clone();
        self.redact_entry(&mut whole.body);
        match self.store.replace_entry(sid, &whole) {
            Ok(()) => {
                let _ = self.events.send(Event::EntriesChanged {
                    session_id: sid.to_string(),
                    entries: vec![whole],
                });
            }
            Err(e) => tracing::error!("claude code: saving the end of a reply: {e}"),
        }
    }

    /// The process ended or was stopped in the middle of a reply.
    fn claude_cut_off(&self, rt: &Rt, t: &mut Turn, stopped: bool) {
        let reason = if stopped {
            StopReason::Aborted
        } else {
            StopReason::Error
        };
        if let Some(p) = &mut t.pending {
            p.mark_cut_off(reason);
        }
        let error = (!stopped).then(|| "Cut off: Claude Code ended mid-reply.".to_string());
        self.claude_said(rt, t, StopReason::Aborted, error);
    }

    /// Text that streamed but never arrived as a finished block (stopped or
    /// ended mid-sentence) stays in the transcript instead of vanishing,
    /// after the message's finished blocks. Returns all it said in this
    /// message, and the entry of that text with its words as they came.
    fn claude_said(
        &self,
        rt: &Rt,
        t: &mut Turn,
        stop: StopReason,
        error: Option<String>,
    ) -> (Vec<String>, Option<Entry>) {
        self.send_deltas(rt, t);
        let streamed: Vec<String> = rt
            .st
            .lock()
            .streaming
            .as_ref()
            .map(|s| {
                s.content
                    .iter()
                    .filter_map(|p| match p {
                        AssistantPart::Text { text } if !text.trim().is_empty() => {
                            Some(text.clone())
                        }
                        _ => None,
                    })
                    .collect()
            })
            .unwrap_or_default();
        let finished: Vec<String> = t
            .pending
            .iter()
            .flat_map(|p| &p.parts)
            .filter_map(|p| match p {
                AssistantPart::Text { text } => Some(text.trim().to_string()),
                _ => None,
            })
            .collect();
        let cut: Vec<AssistantPart> = streamed
            .iter()
            .filter(|s| !finished.iter().any(|f| f.starts_with(s.trim())))
            .map(|text| AssistantPart::Text { text: text.clone() })
            .collect();
        if cut.is_empty() {
            return (streamed, None);
        }
        self.claude_flush(rt, t);
        let body = EntryBody::Assistant {
            content: cut,
            model: t.model.clone(),
            usage: Usage::default(),
            stop,
            error,
            author: t.author.clone(),
        };
        let entry = self.append(rt, body.clone()).ok();
        (streamed, entry.map(|e| Entry { body, ..e }))
    }

    /// The assistant message so far becomes a transcript entry; its tool
    /// calls are running from here on.
    fn claude_flush(&self, rt: &Rt, t: &mut Turn) {
        let Some(p) = t.pending.take() else { return };
        self.end_stream(rt, t);
        if p.parts.is_empty() {
            return;
        }
        let context = p.usage.input + p.usage.cache_read + p.usage.cache_write + p.usage.output;
        if context > 0 && !t.context_reported {
            let mut st = rt.st.lock();
            st.info.context.tokens = context;
            st.info.context.source = Some("estimated".into());
        }
        let calls: Vec<(String, String)> = p
            .parts
            .iter()
            .filter_map(|p| match p {
                AssistantPart::ToolCall { id, name, .. } => Some((id.clone(), name.clone())),
                _ => None,
            })
            .collect();
        let stop = p.stop_reason(!calls.is_empty());
        match self.append(
            rt,
            EntryBody::Assistant {
                content: p.parts,
                model: t.model.clone(),
                usage: p.usage,
                stop,
                error: None,
                author: t.author.clone(),
            },
        ) {
            Ok(e) => {
                t.record_last((e.seq, e.ts));
                t.said = true;
                for (id, _) in &calls {
                    t.calls.insert(id.clone(), e.seq);
                }
            }
            Err(e) => tracing::error!("claude code: saving a reply: {e}"),
        }
        for (id, name) in calls {
            // Once its hook asked, the journal knows better (`claude_gate`,
            // which looks and writes under this lock too).
            let mut unseen = t.unseen.lock();
            unseen.remove(&id);
            let seen = self.store.tool_seen(&t.sid, &id, &name);
            drop(unseen);
            if seen.is_err() {
                t.journal_failed.lock().insert(id.clone());
            }
            {
                let mut st = rt.st.lock();
                if st.budget.is_none() {
                    st.info.steps += 1;
                }
                let model = st.info.model.clone();
                let s = st.streaming.get_or_insert_with(|| StreamingMessage {
                    content: vec![],
                    model,
                    author: None,
                    running_tools: vec![],
                    input_bytes: Default::default(),
                    thinking_summary: false,
                });
                s.running_tools.push(RunningTool {
                    call_id: id.clone(),
                    name: name.clone(),
                    output: String::new(),
                });
            }
            let _ = self.events.send(Event::ToolStarted {
                session_id: t.sid.clone(),
                call_id: id.clone(),
                name: name.clone(),
            });
            t.open.push((id, name));
        }
    }

    /// A step that asked first, or waited for its turn, runs from now on: the
    /// time before was none of its own.
    fn claude_step_begins(&self, rt: &Rt, call_id: &str) {
        let (sid, known) = {
            let st = rt.st.lock();
            let known = st
                .streaming
                .as_ref()
                .and_then(|s| s.running_tools.iter().find(|r| r.call_id == call_id))
                .map(|r| r.name.clone());
            (st.info.id.clone(), known)
        };
        // One of a helper's, or a call the chat has not been told of yet.
        let Some(name) = known else {
            return;
        };
        let _ = self.events.send(Event::ToolStarted {
            session_id: sid,
            call_id: call_id.to_string(),
            name,
        });
    }

    fn claude_progress(&self, rt: &Rt, call_id: &str, chunk: &str) {
        let chunk = crate::tools::redact_known(chunk, &self.redaction_secrets());
        let chunk = chunk.as_str();
        let (sid, known) = {
            let mut st = rt.st.lock();
            let sid = st.info.id.clone();
            let t = st
                .streaming
                .as_mut()
                .and_then(|s| s.running_tools.iter_mut().find(|t| t.call_id == call_id));
            let known = t.is_some();
            if let Some(t) = t {
                t.output.push_str(chunk);
            }
            (sid, known)
        };
        if known {
            let _ = self.events.send(Event::ToolOutput {
                session_id: sid,
                call_id: call_id.to_string(),
                chunk: chunk.to_string(),
            });
        }
    }

    pub(super) fn redact_parts(&self, parts: &mut [ContentPart]) {
        let secrets = self.redaction_secrets();
        let patterns = self.config.read().security.redact_patterns;
        for p in parts {
            if let ContentPart::Text { text } = p {
                *text = if patterns {
                    crate::tools::redact(text, &secrets)
                } else {
                    crate::tools::redact_known(text, &secrets)
                };
            }
        }
    }

    /// Answer a permission prompt: by the chat's permission mode and
    /// Tessera's own command policy where that decides, else by asking the
    /// user (the same approval as for Tessera's tools).
    fn claude_permission(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        t: &mut Turn,
        request_id: String,
        req: Value,
        wtx: Option<&mpsc::UnboundedSender<String>>,
        cancel: &CancellationToken,
    ) {
        let Some(tx) = wtx.cloned() else { return };
        let tool = req
            .get("tool_name")
            .and_then(Value::as_str)
            .unwrap_or("tool")
            .to_string();
        let input = req.get("input").cloned().unwrap_or_else(|| json!({}));
        if tool == "AskUserQuestion"
            && matches!(
                self.claude_policy(rt, &t.cwd, &tool, &input, &req),
                Policy::Allow
            )
        {
            return self.claude_ask_user(rt, t, request_id, req, tx, cancel);
        }
        self.claude_gate(rt, t, request_id, req, tx, false);
    }

    /// PreToolUse and can_use_tool share one card, keyed by the real call id
    /// and exact input. An empty successful hook does not override CLI safety.
    fn claude_gate(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        t: &mut Turn,
        request_id: String,
        req: Value,
        tx: mpsc::UnboundedSender<String>,
        hook: bool,
    ) {
        self.check_budget(rt);
        let mut req = req;
        let asked = req.get("input").map(crate::util::json_digest);
        let mut provenance_conflict = false;
        if let Some(call) = req
            .get("tool_use_id")
            .and_then(Value::as_str)
            .map(str::to_string)
        {
            if hook {
                t.policy_hooks
                    .entry(call.clone())
                    .or_insert_with(|| Arc::new(PolicyHook::of(&req, asked.clone())));
            }
            if let Some(original) = t.policy_hooks.get(&call)
                && original.same_action(&req, &asked)
            {
                // Explicit metadata (including null or malformed values) is
                // evidence, not something to overwrite with main authority.
                // Only genuinely omitted can_use_tool fields inherit.
                provenance_conflict = PROVENANCE.iter().any(|key| {
                    req.get(*key)
                        .is_some_and(|value| original.actor.get(*key) != Some(value))
                });
                if !provenance_conflict && !hook {
                    for key in PROVENANCE {
                        if req.get(key).is_none()
                            && let Some(value) = original.actor.get(key)
                        {
                            req[key] = value.clone();
                        }
                    }
                }
            }
        }
        let req = Arc::new(req);
        let input = req.get("input").cloned().unwrap_or(Value::Null);
        let tool = req
            .get("tool_name")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        let call = req
            .get("tool_use_id")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
            .map(str::to_string);
        // In the history before it may begin: after a crash that is all anybody
        // knows of it.
        if hook
            && main_actor(&req)
            && !cc::only_reads(&tool)
            && t.pending.as_ref().is_some_and(|p| {
                p.parts.iter().any(|part| {
                    matches!(part, AssistantPart::ToolCall { id, .. } if Some(id) == call.as_ref())
                })
            })
        {
            // Never in the middle of a reply: what follows would become
            // another one.
            if t.streaming && !t.step_ended {
                t.unseen.lock().extend(call.clone());
            } else {
                self.claude_flush(rt, t);
            }
        }
        let mode = self.effective_permission(&rt.st.lock());
        if let Some(call) = &call {
            t.admissions.lock().admitted.remove(call);
            // Any other input is refused below.
            if input.is_object() {
                let mut observed = input.clone();
                if let Some(cwd) = req.get("cwd").and_then(Value::as_str) {
                    observed["cwd"] = json!(cwd);
                    if let Some(path) = cc::edit_path(&input) {
                        observed["path"] = json!(Path::new(cwd).join(path));
                    }
                }
                t.call_args.insert(call.clone(), observed);
            }
        }
        // Plan the bookkeeping now; no file is read or stored before `answer`
        // is called with an affirmative policy/approval decision.
        let snapshot = if hook && t.snapshots && cc::is_edit_tool(&tool) {
            call.as_ref()
                .zip(cc::edit_path(&input))
                .map(|(call, path)| {
                    let path = req
                        .get("cwd")
                        .and_then(Value::as_str)
                        .map(Path::new)
                        .unwrap_or(&t.cwd)
                        .join(path);
                    self.claude_flush(rt, t);
                    let seq = self.claude_call_seq(rt, t, call);
                    t.edits.insert(call.clone(), (path.clone(), seq));
                    if !t.snapped.contains(&seq) {
                        t.snapped.push(seq);
                    }
                    (t.sid.clone(), seq, path)
                })
        } else {
            None
        };
        let approval_id = request_id.clone();
        // A helper reports to the chat that started it; it has no chat to ask in.
        let helper = super::helper_approvals::is_helper(&rt.st.lock());
        // Allowed only if no Stop on this computer came since this turn
        // began, up to the moment the answer goes to Claude Code.
        let stops_at = Arc::new(rt.st.lock().turn_stops.clone());
        let answer_stops = stops_at.clone();
        let (me, reply_rt, reply_cancel, reply_cwd, reply_tool, reply_req) = (
            self.clone(),
            rt.clone(),
            t.cancel.clone(),
            t.cwd.clone(),
            tool.clone(),
            req.clone(),
        );
        let admissions = t.admissions.clone();
        let denied_calls = t.denied.clone();
        let admission_call = call.clone();
        // Only the mandatory hook can validate provenance, not a transcript
        // card or can_use_tool's model arguments.
        let admission = call
            .as_ref()
            .and_then(|id| t.policy_hooks.get(id))
            .filter(|hook| {
                main_actor(&hook.actor)
                    && PROVENANCE
                        .iter()
                        .all(|key| hook.actor.get(*key) == req.get(*key))
                    && hook.actor.get("tool_use_id").and_then(Value::as_str) == call.as_deref()
                    && hook.same_action(&req, &asked)
                    && input.is_object()
            })
            .map(|hook| MainAdmission {
                tool: tool.clone(),
                hook: hook.clone(),
                mode,
            });
        let gate_call = call.clone().unwrap_or_default();
        // `asked`: the person's own yes, which stands under another mode too
        // unless that one refuses the call.
        let settle = move |outcome: ApprovalOutcome, asked: bool| {
            let call_id = reply_req
                .get("tool_use_id")
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let mut provisional = super::helper_limits::Provisional::new(&me, &reply_rt, &call_id);
            if matches!(outcome, ApprovalOutcome::Rule(_) | ApprovalOutcome::Stopped) {
                approval::audit(
                    &reply_rt.st.lock().info.id,
                    &reply_tool,
                    &Answer::rule(outcome.clone()),
                );
            }
            let outcome = if outcome.allowed() {
                let name = cc::native_name(&reply_tool).unwrap_or(&reply_tool);
                match me.reserve_helper_step(
                    &reply_rt,
                    name,
                    &input,
                    reply_req.get("tool_use_id").and_then(Value::as_str),
                    false,
                ) {
                    Ok(()) => outcome,
                    Err(why) => ApprovalOutcome::Rule(why.into()),
                }
            } else {
                outcome
            };
            let allow = outcome.allowed();
            if !allow && let Some(id) = &admission_call {
                denied_calls.lock().insert(id.clone(), outcome.clone());
            }
            let why = outcome.message_in(&reply_tool, helper);
            let line = if hook {
                cc::hook_line(
                    &request_id,
                    if allow {
                        json!({})
                    } else {
                        json!({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": why}})
                    },
                )
            } else {
                cc::permission_line(&request_id, allow, &input, &why)
            };
            let still = move |me: &Arc<Self>,
                              rt: &Rt,
                              cwd: &Path,
                              tool: &str,
                              input: &Value,
                              req: &Value| {
                let once = me.claude_asks_each(tool);
                match me.claude_again(rt, cwd, (tool, input, req), once) {
                    Risk::None => true,
                    Risk::Ask { .. } => asked,
                    Risk::Block { .. } => false,
                }
            };
            if allow && let Some((sid, seq, path)) = snapshot {
                tokio::spawn(async move {
                    let permitted = || {
                        !reply_cancel.is_cancelled()
                            && me.running_here_since(&answer_stops)
                            && still(&me, &reply_rt, &reply_cwd, &reply_tool, &input, &reply_req)
                    };
                    let before_copy = permitted();
                    let mut copy_error = None;
                    if before_copy {
                        let (depth, admission) = {
                            let st = reply_rt.st.lock();
                            (st.depth, me.action_admission(&st))
                        };
                        let ctx = ToolCtx {
                            session_id: sid,
                            call_id: String::new(),
                            seq,
                            cwd: reply_req
                                .get("cwd")
                                .and_then(Value::as_str)
                                .map(PathBuf::from)
                                .unwrap_or_else(|| reply_cwd.clone()),
                            cancel: reply_cancel.clone(),
                            host: Arc::new(Host(me.clone(), actor_is_read_only(&reply_req))),
                            progress: Arc::new(|_| {}),
                            depth,
                            cleared: None,
                            admission,
                        };
                        copy_error = match tokio::task::spawn_blocking(move || {
                            snapshot_before_edit(&ctx, &path)
                        })
                        .await
                        {
                            Ok(result) => result.err(),
                            Err(e) => {
                                tracing::error!("claude code: a copy before an edit failed: {e}");
                                Some("The edit target could not be safely snapshotted.".into())
                            }
                        };
                    }
                    // Permission may have changed while the copy was being taken.
                    let accepted = before_copy && copy_error.is_none() && permitted();
                    let line = if accepted {
                        line
                    } else {
                        let why = copy_error.as_deref().unwrap_or_else(|| {
                            if me.running_here_since(&answer_stops) {
                                "Permissions changed; the edit was not performed."
                            } else {
                                STOPPED_SINCE
                            }
                        });
                        cc::hook_line(
                            &request_id,
                            json!({"hookSpecificOutput": {
                                "hookEventName": "PreToolUse", "permissionDecision": "deny",
                                "permissionDecisionReason": why
                            }}),
                        )
                    };
                    if accepted {
                        if let Err(why) = provisional.release_to(|| tx.send(line).is_ok()) {
                            let _ = tx.send(cc::hook_line(&request_id, json!({"hookSpecificOutput": {
                                "hookEventName":"PreToolUse", "permissionDecision":"deny", "permissionDecisionReason":why
                            }})));
                        }
                    } else {
                        let _ = tx.send(line);
                    }
                });
            } else if allow && !me.running_here_since(&answer_stops) {
                if let Some(id) = &admission_call {
                    denied_calls
                        .lock()
                        .insert(id.clone(), ApprovalOutcome::Stopped);
                }
                let _ = tx.send(if hook {
                    cc::hook_line(
                        &request_id,
                        json!({"hookSpecificOutput": {
                            "hookEventName": "PreToolUse", "permissionDecision": "deny",
                            "permissionDecisionReason": STOPPED_SINCE
                        }}),
                    )
                } else {
                    cc::permission_line(&request_id, false, &input, STOPPED_SINCE)
                });
            } else {
                if allow
                    && (reply_cancel.is_cancelled()
                        || me.effective_permission(&reply_rt.st.lock()) != mode
                            && !still(&me, &reply_rt, &reply_cwd, &reply_tool, &input, &reply_req))
                {
                    let why = "Cancelled or permissions changed; not executed.";
                    let _ = tx.send(if hook { cc::hook_line(&request_id, json!({"hookSpecificOutput": {"hookEventName":"PreToolUse", "permissionDecision":"deny", "permissionDecisionReason":why}})) } else { cc::permission_line(&request_id, false, &input, why) });
                    return;
                }
                // Check retirement and enqueue/publish under the dispatch lock:
                // a late gate answer must never recreate consumed authority.
                let mut admissions = admissions.lock();
                let enqueue = |available: bool| {
                    let why = if allow && !available {
                        "This delegation call was already dispatched; use a new call id."
                    } else if allow {
                        match provisional.release_to(|| tx.send(line).is_ok()) {
                            Ok(queued) => return queued,
                            Err(why) => why,
                        }
                    } else {
                        return tx.send(line).is_ok();
                    };
                    if let Some(id) = &admission_call {
                        denied_calls
                            .lock()
                            .insert(id.clone(), ApprovalOutcome::Rule(why.into()));
                    }
                    let _ = tx.send(if hook {
                        cc::hook_line(
                            &request_id,
                            json!({"hookSpecificOutput": {
                                "hookEventName": "PreToolUse", "permissionDecision": "deny",
                                "permissionDecisionReason": why
                            }}),
                        )
                    } else {
                        cc::permission_line(&request_id, false, &input, why)
                    });
                    false
                };
                if let Some(id) = admission_call.clone() {
                    admissions.publish(id, allow.then_some(admission).flatten(), enqueue);
                } else {
                    enqueue(true);
                }
            }
        };
        // An allowed action begins with the answer: written down just before,
        // and before a restart it waits here, not started.
        let answer = {
            let (me, rt, sid, cancel) = (self.clone(), rt.clone(), t.sid.clone(), t.cancel.clone());
            let (tool, unseen) = (tool.clone(), t.unseen.clone());
            let input = req.get("input").cloned().unwrap_or(Value::Null);
            let main = main_actor(&req);
            let (cwd, req) = (t.cwd.clone(), req.clone());
            let tickets = t.in_line.clone();
            move |outcome: ApprovalOutcome, asked: bool| {
                if !outcome.allowed() {
                    return settle(outcome, asked);
                }
                // The user spoke and a call of this reply ended for it: the
                // others wait for what the model says to them.
                if main && rt.st.lock().gave_way() {
                    return settle(ApprovalOutcome::NotRun(tools::NOT_RUN), asked);
                }
                // A command of its own gets in line like Tessera's, once: it
                // may ask here twice for the same call.
                let keep = {
                    let (call, tickets) = (gate_call.clone(), tickets.clone());
                    let goes_on = input.get("run_in_background") == Some(&Value::Bool(true));
                    move |ticket: queue::Ticket| {
                        if goes_on {
                            ticket.goes_on();
                        }
                        tickets.lock().insert(call, ticket);
                    }
                };
                let line_up = {
                    let (me, sid, call) = (me.clone(), sid.clone(), gate_call.clone());
                    let (tool, input, keep) = (tool.clone(), input.clone(), keep.clone());
                    move || {
                        if tool != "Bash" || tickets.lock().contains_key(&call) {
                            return None;
                        }
                        let mut place = me.line_up(&sid, input.get("command")?.as_str()?);
                        let Some(turn) = place.now() else {
                            return Some(place);
                        };
                        keep.clone()(turn.ticket);
                        None
                    }
                };
                // (Who may start nothing now isn't in line either: the first
                // there looks for all the others.)
                let held = me.winding.holds(&sid);
                let place = if held { None } else { line_up() };
                if main && (held || place.is_some()) {
                    let unseen = unseen.lock();
                    let one = std::iter::once((&*gate_call, &*tool, &input));
                    me.note_waiting(&sid, one, unseen.contains(&gate_call));
                }
                let late = main && (asked || held || place.is_some());
                let go = {
                    let (me, rt, sid) = (me.clone(), rt.clone(), sid.clone());
                    let (call, tool) = (gate_call.clone(), tool.clone());
                    move |outcome: ApprovalOutcome| {
                        let write = || {
                            let unseen = unseen.lock();
                            if unseen.contains(&call) {
                                me.store.tool_started_unseen(&sid, &call, &tool)
                            } else {
                                me.store.tool_started(&sid, &call, &tool)
                            }
                        };
                        // One that isn't written down would be called "not
                        // started" after a restart, and made again.
                        let name = cc::native_name(&tool).unwrap_or(&tool);
                        if outcome.allowed() && main && write().is_err() && !runs_unrecorded(name) {
                            tracing::warn!("Could not record the start of a tool call");
                            return settle(ApprovalOutcome::Rule(NOT_RECORDED.into()), false);
                        }
                        if outcome.allowed() && late {
                            me.claude_step_begins(&rt, &call);
                        }
                        settle(outcome, asked)
                    }
                };
                if !held && place.is_none() {
                    return go(outcome);
                }
                tokio::spawn(async move {
                    let place = match place {
                        Some(place) => Some(place),
                        None if main && me.word_while_held(&rt, &gate_call, &cancel).await => {
                            return go(ApprovalOutcome::NotRun(tools::NOT_RUN));
                        }
                        None if me.may_start(&rt, &gate_call, &cancel).await => line_up(),
                        None => return go(ApprovalOutcome::Dismissed),
                    };
                    let ticket = match place {
                        None => None,
                        Some(place) => {
                            let call = (&*gate_call, main);
                            match me.claude_in_line(&rt, call, place, &cancel).await {
                                Ok(ticket) => Some(ticket),
                                Err(no) => return go(no),
                            }
                        }
                    };
                    // What it deletes can have come while it waited, and what
                    // was allowed for the chat can have been taken back.
                    let once = me.claude_asks_each(&tool);
                    match me.claude_again(&rt, &cwd, (&tool, &input, &req), once) {
                        Risk::Block { reason } => return go(ApprovalOutcome::Rule(reason)),
                        Risk::Ask { .. } if !asked => {
                            return go(ApprovalOutcome::NotRun(commands::ASKS_NOW));
                        }
                        _ => {}
                    }
                    if let Some(ticket) = ticket {
                        keep(ticket);
                    }
                    go(outcome);
                });
            }
        };
        let input = req.get("input").cloned().unwrap_or(Value::Null);
        let Some(call_id) = call else {
            return answer(
                ApprovalOutcome::Rule(
                    "Claude Code did not identify this action; submit a valid tool call.".into(),
                ),
                false,
            );
        };
        if t.admissions.lock().retired(&call_id) {
            tracing::warn!(call_id = %call_id, "claude code: refused delegation admission rearm");
            return answer(
                ApprovalOutcome::Rule(
                    "This delegation call was already dispatched; use a new call id.".into(),
                ),
                false,
            );
        }
        if provenance_conflict {
            return answer(ApprovalOutcome::Rule(
                "The action's actor metadata conflicts with its mandatory hook; submit a new call."
                    .into(),
            ), false);
        }
        let actor = self.check_actor(&rt.st.lock());
        if let Err(why) = actor {
            return answer(ApprovalOutcome::Rule(why.into()), false);
        }
        if t.cancel.is_cancelled() {
            return answer(ApprovalOutcome::Dismissed, false);
        }
        if !input.is_object() {
            return answer(
                ApprovalOutcome::Rule(
                    "The action input is invalid; submit a valid tool call.".into(),
                ),
                false,
            );
        }
        if t.policy_hooks
            .get(&call_id)
            .is_some_and(|original| !original.same_action(&req, &asked))
        {
            let outcome = ApprovalOutcome::Rule(
                "The action input changed; submit a new action with unchanged input.".into(),
            );
            t.denied.lock().insert(call_id, outcome.clone());
            return answer(outcome, false);
        }
        let denied_outcome = t.denied.lock().get(&call_id).cloned();
        if let Some(outcome) = denied_outcome {
            return answer(outcome, false);
        }
        if self.stopped_here().is_some() {
            return answer(ApprovalOutcome::Stopped, false);
        }
        let decision = self.claude_policy(rt, &t.cwd, &tool, &input, &req);
        // Reused ids cannot replace the input that a person approved.
        if let Some(gate) = t.gates.get(&call_id)
            && (gate.tool != tool || gate.input != asked)
        {
            return answer(
                ApprovalOutcome::Rule("The action changed; submit it as a new one.".into()),
                false,
            );
        }
        let (reason, key) = match decision {
            Policy::Deny(msg) => {
                let outcome = ApprovalOutcome::Rule(msg);
                t.denied.lock().insert(call_id, outcome.clone());
                return answer(outcome, false);
            }
            Policy::Allow => {
                return answer(ApprovalOutcome::Allowed(ApprovalDecision::Allow), false);
            }
            Policy::Ask { reason, key } => (reason, key),
        };
        let keys = self.session_keys(&rt.st.lock(), &key);
        let once = self.claude_asks_each(&tool);
        if !once && Self::session_allowed(&rt.st.lock(), &keys) {
            // (Not asked now: it stands only as long as the person leaves it.)
            return answer(ApprovalOutcome::Allowed(ApprovalDecision::Allow), false);
        }
        let mut result = if let Some(gate) = t.gates.get(&call_id) {
            gate.result.clone()
        } else {
            let (send, result) = tokio::sync::watch::channel(None);
            let (covers, covers_short) = approval::covers(&key, once);
            // (Its shell can stand elsewhere than the chat: after a `cd`, in a worktree.)
            let stands = req.get("cwd").and_then(Value::as_str);
            let here = stands.map_or(&*t.cwd, Path::new);
            let request = ApprovalRequest {
                id: new_id(),
                call_id: call_id.clone(),
                tool: tool.clone(),
                summary: crate::util::visible_controls_lines(&cc::summary(&input, here)),
                reason: approval::why(&reason),
                more: approval::more(&reason),
                covers,
                covers_short,
                helper: String::new(),
                folder: approval::folder(&tool, &input, here),
                arguments: input.clone(),
                once,
            };
            // Allowed before a restart, and not begun then.
            if let Some(decision) = self.take_grant(rt, &request, mode) {
                return answer(ApprovalOutcome::Allowed(decision), true);
            }
            if main_actor(&req) {
                self.note_waiting(
                    &t.sid,
                    std::iter::once((&*call_id, &*tool, &request.arguments)),
                    t.unseen.lock().contains(&call_id),
                );
            }
            let token = t.cancel.child_token();
            t.approvals.insert(approval_id, token.clone());
            t.gates.insert(
                call_id.clone(),
                PermissionGate {
                    tool: tool.clone(),
                    input: asked,
                    result: result.clone(),
                },
            );
            let (me, rt, denied) = (self.clone(), rt.clone(), t.denied.clone());
            let cwd = t.cwd.clone();
            let shown_on = {
                let mut st = rt.st.lock();
                if !main_actor(&req) {
                    st.listening.beside.insert(call_id.clone());
                }
                st.approvals_on.clone()
            };
            let stops_at = stops_at.clone();
            let (approved_tool, approved_input, approved_req, approved_call) =
                (tool.clone(), input.clone(), req.clone(), call_id.clone());
            tokio::spawn(async move {
                let (tool, input, req, call_id) =
                    (approved_tool, approved_input, approved_req, approved_call);
                // Its parent may answer for it where this policy would run it
                // unasked in the parent's mode, or the user allowed it there for
                // the session (checked again when the parent answers).
                let authority = helper.then(|| super::helper_approvals::ParentAuthority {
                    unasked: super::helper_approvals::ParentAuthority::MODES
                        .into_iter()
                        .filter(|m| {
                            matches!(
                                me.claude_policy_as(&rt, &cwd, &tool, &input, &req, Some(*m)),
                                Policy::Allow
                            )
                        })
                        .collect(),
                    keys: keys.clone(),
                });
                let again = |_| me.claude_again(&rt, &cwd, (&tool, &input, &req), once);
                let (mut outcome, _) = me
                    .ask_approval_as(&rt, &shown_on, request, &token, authority, &again)
                    .await;
                rt.st.lock().listening.beside.remove(&call_id);
                if !me.running_here_since(&stops_at) {
                    outcome = ApprovalOutcome::Stopped;
                } else if outcome.allowed() && token.is_cancelled() {
                    outcome = ApprovalOutcome::Dismissed;
                }
                if !outcome.allowed() {
                    denied.lock().insert(call_id, outcome.clone());
                }
                let _ = send.send(Some(outcome));
            });
            result
        };
        let (me, rt, denied, cancel, cwd) = (
            self.clone(),
            rt.clone(),
            t.denied.clone(),
            t.cancel.clone(),
            t.cwd.clone(),
        );
        tokio::spawn(async move {
            while result.borrow().is_none() {
                if result.changed().await.is_err() {
                    break;
                }
            }
            let mut outcome = result
                .borrow()
                .clone()
                .unwrap_or(ApprovalOutcome::Dismissed);
            if !me.running_here_since(&stops_at) {
                outcome = ApprovalOutcome::Stopped;
            } else if outcome.allowed() {
                outcome =
                    if let Policy::Deny(why) = me.claude_policy(&rt, &cwd, &tool, &input, &req) {
                        ApprovalOutcome::Rule(why)
                    } else if cancel.is_cancelled() {
                        ApprovalOutcome::Dismissed
                    } else {
                        outcome
                    };
            }
            if !outcome.allowed() {
                denied.lock().insert(call_id, outcome.clone());
            }
            // Deny, expiry and policy refusal are tool results, not a Stop.
            // Only the real turn cancellation path sends `interrupt`.
            answer(outcome, true);
        });
    }

    /// Claude Code's `AskUserQuestion`: its questions go to the user as
    /// Tessera's own question cards, one after the other in the chat (in
    /// every mode: a question isn't a permission), and the answers go back the
    /// way Claude Code takes them. Declined or unanswered: it is told so and
    /// carries on without.
    fn claude_ask_user(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        t: &mut Turn,
        request_id: String,
        req: Value,
        tx: mpsc::UnboundedSender<String>,
        cancel: &CancellationToken,
    ) {
        let input = req.get("input").cloned().unwrap_or(Value::Null);
        let Some(call) = req
            .get("tool_use_id")
            .and_then(Value::as_str)
            .filter(|id| !id.trim().is_empty())
        else {
            let _ = tx.send(cc::permission_line(
                &request_id,
                false,
                &input,
                "Claude Code did not identify this question; submit a valid tool call.",
            ));
            return;
        };
        if t.questions.get(call).is_some_and(|q| q.input != input) {
            let _ = tx.send(cc::permission_line(
                &request_id,
                false,
                &input,
                "The question changed; submit it with a new call id.",
            ));
            return;
        }
        if !t.questions.contains_key(call) {
            let qs = cc::questions(&input);
            if qs.is_empty() {
                let _ = tx.send(cc::permission_line(
                    &request_id,
                    false,
                    &input,
                    "There was no question to ask.",
                ));
                return;
            }
            if let Err(why) =
                self.reserve_helper_step(rt, "AskUserQuestion", &input, Some(call), false)
            {
                let _ = tx.send(cc::permission_line(&request_id, false, &input, why));
                return;
            }
            let owner = Arc::new(Mutex::new(super::helper_limits::Provisional::new(
                self, rt, call,
            )));
            let (send, result) = tokio::sync::watch::channel(None);
            let token = cancel.child_token();
            let waiters = Arc::new(std::sync::atomic::AtomicUsize::new(0));
            t.questions.insert(
                call.to_string(),
                QuestionGate {
                    input: input.clone(),
                    result,
                    token: token.clone(),
                    waiters: waiters.clone(),
                    owner: owner.clone(),
                },
            );
            let (me, sid, input) = (self.clone(), t.sid.clone(), input.clone());
            let takes_chat_reply = t.takes_chat_reply;
            let one = std::iter::once((call, "AskUserQuestion", &input));
            self.note_waiting(&sid, one, t.unseen.lock().contains(call));
            let rest = self.winding.at_rest(&sid, call);
            tokio::spawn(async move {
                let _rest = rest;
                let outcome = async {
                    let mut answers = Vec::new();
                    for q in &qs {
                        match me.clone().claude_answer(&sid, q, &token).await {
                            Ok(answer) => answers.push(answer),
                            // They wrote in the chat: that is their answer.
                            Err(why) if why == tools::USER_SPOKE && takes_chat_reply => break,
                            Err(why) if why == tools::USER_SPOKE => {
                                return Err(tools::REPLIED_IN_CHAT.into());
                            }
                            Err(why) => return Err(why),
                        }
                    }
                    if token.is_cancelled()
                        || waiters.load(std::sync::atomic::Ordering::SeqCst) == 0
                    {
                        return Err("The question was cancelled.".into());
                    }
                    // The shared owner stays provisional until a waiter
                    // successfully queues the affirmative reply.
                    Ok(cc::answered_input(&input, &qs, &answers))
                }
                .await;
                let _ = send.send(Some(outcome));
            });
        }
        let gate = &t.questions[call];
        let mut result = gate.result.clone();
        let shared_token = gate.token.clone();
        let waiters = gate.waiters.clone();
        let owner = gate.owner.clone();
        waiters.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let token = cancel.child_token();
        t.approvals.insert(request_id.clone(), token.clone());
        tokio::spawn(async move {
            let _waiter = QuestionWaiter {
                waiters,
                token: shared_token,
                owner: owner.clone(),
            };
            let outcome = loop {
                if token.is_cancelled() {
                    break Err("This question callback was cancelled.".to_string());
                }
                if let Some(outcome) = result.borrow().clone() {
                    break outcome;
                }
                tokio::select! {
                    _ = token.cancelled() => {},
                    changed = result.changed() => if changed.is_err() {
                        break Err("The question ended without an answer.".to_string());
                    },
                }
            };
            match outcome {
                Ok(answered) => {
                    if token.is_cancelled() {
                        let _ = tx.send(cc::permission_line(
                            &request_id,
                            false,
                            &input,
                            "This question callback was cancelled.",
                        ));
                    } else if let Err(why) = owner.lock().release_to(|| {
                        tx.send(cc::permission_line(&request_id, true, &answered, ""))
                            .is_ok()
                    }) {
                        let _ = tx.send(cc::permission_line(&request_id, false, &input, why));
                    }
                }
                Err(why) => {
                    let _ = tx.send(cc::permission_line(&request_id, false, &input, &why));
                }
            }
        });
    }

    /// The user's answer to one of Claude Code's questions: the option picked
    /// (several joined with ", "), and what they typed for "Something else".
    async fn claude_answer(
        self: Arc<Self>,
        sid: &str,
        q: &cc::Question,
        token: &CancellationToken,
    ) -> Result<String, String> {
        const DECLINED: &str = "The user chose not to answer.";
        let (mut options, mut about): (Vec<String>, Vec<String>) =
            q.options.iter().cloned().unzip();
        options.push(cc::OTHER.to_string());
        about.push(String::new());
        if about.iter().all(String::is_empty) {
            about.clear();
        }
        let other = options.len() - 1;
        let ask = |input| {
            self.clone().ask_board(
                sid.into(),
                None,
                Some(q.header.clone()),
                q.text.clone(),
                input,
                token.clone(),
            )
        };
        let asked = ask(AskInput::Choice {
            options: options.clone(),
            about,
            multi: q.multi,
        })
        .await;
        let picked: Vec<usize> = match asked {
            Ok(AskAnswer::Choice { index }) => vec![index as usize],
            Ok(AskAnswer::Choices { indexes }) => indexes.into_iter().map(|i| i as usize).collect(),
            Ok(AskAnswer::Cancel) => return Err(DECLINED.into()),
            Ok(_) => return Err("The answer didn't fit the question.".into()),
            Err(e) if e == tools::USER_SPOKE => return Err(e),
            Err(e) => return Err(format!("No answer: {e}.")),
        };
        let mut parts: Vec<String> = picked
            .iter()
            .filter(|i| **i != other)
            .filter_map(|i| options.get(*i).cloned())
            .collect();
        if picked.contains(&other) {
            let typed = AskInput::Text {
                multiline: false,
                placeholder: String::new(),
            };
            match ask(typed).await {
                Ok(AskAnswer::Text { text }) if !text.trim().is_empty() => {
                    parts.push(text.trim().to_string())
                }
                Ok(AskAnswer::Cancel) => return Err(DECLINED.into()),
                Ok(_) => {}
                Err(e) if e == tools::USER_SPOKE => return Err(e),
                Err(e) => return Err(format!("No answer: {e}.")),
            }
        }
        if parts.is_empty() {
            return Err(DECLINED.into());
        }
        Ok(parts.join(", "))
    }

    /// Authorization is separate from lean/small schema loading. This includes
    /// definition, depth, bot, read-only and final-report ceilings.
    pub(super) fn claude_capabilities(&self, st: &RtState) -> Vec<String> {
        if st.no_tool_calls {
            return Vec::new();
        }
        let mut names: Vec<_> = (self.permitted(st).iter())
            .map(|t| t.name().to_string())
            .collect();
        // (As `terminal_tools` does.)
        if st.info.lean {
            names.retain(|n| crate::profiles::LEAN_TOOLS.contains(&n.as_str()));
        }
        names
    }

    /// CLI-owned integrations are capabilities of unrestricted chats. Narrow
    /// actors need an explicit native MCP-tool entry in every ceiling. No
    /// schema/tool-name guess is authority to widen a bot or report-only run.
    pub(super) fn claude_external_allowed(&self, st: &RtState, tool: Option<&str>) -> bool {
        if !self.redaction_secrets().is_empty() {
            return false;
        }
        if st.info.private
            || st.info.internal
            || st.info.lean
            || st.no_tool_calls
            || self.check_actor(st).is_err()
        {
            return false;
        }
        let admits = |names: &[String]| match tool {
            Some(tool) => names.iter().any(|n| n == tool),
            None => names
                .iter()
                .any(|n| n.starts_with("mcp__") && !n.starts_with(cc::PREFIX)),
        };
        // (A helper's role is still its own when it is loaded again.)
        let role = || self.child_tools(st.internal.subagent.as_ref()?);
        if let Some(only) = st.tools_only.clone().or_else(role) {
            let names: Vec<_> = only.iter().map(|n| n.to_string()).collect();
            if !admits(&names) {
                return false;
            }
        }
        if let Some(bot) = self.speaker_bot(st)
            && let Some(names) = crate::bots::allowed_tools(&bot)
            && !admits(&names)
        {
            return false;
        }
        if let Some(tool) = tool
            && self.registry.read().get(tool).is_some()
            && !self.claude_capabilities(st).iter().any(|n| n == tool)
        {
            return false;
        }
        true
    }

    fn claude_external_read_only(&self, tool: &str, req: &Value) -> bool {
        let Some(provenance) = req.get("mcp_server") else {
            return false;
        };
        let Some(server) = provenance.get("name").and_then(Value::as_str) else {
            return false;
        };
        let identity_matches = self.config.read().mcp_servers.iter().any(|cfg| {
            let name: String = cfg
                .name
                .chars()
                .map(|c| {
                    if c.is_ascii_alphanumeric() || matches!(c, '_' | '-') {
                        c
                    } else {
                        '_'
                    }
                })
                .collect();
            cfg.enabled
                && cfg.name == server
                && tool.starts_with(&format!("mcp__{name}__"))
                && match provenance.get("type").and_then(Value::as_str) {
                    Some("stdio") => {
                        cfg.command.is_some()
                            && cfg.command.as_deref()
                                == provenance.get("command").and_then(Value::as_str)
                            && provenance.get("args").cloned().unwrap_or_else(|| json!([]))
                                == json!(cfg.args)
                    }
                    Some("http" | "sse") => {
                        cfg.url.as_deref() == provenance.get("url").and_then(Value::as_str)
                            && cfg.url.is_some()
                    }
                    _ => false,
                }
        });
        identity_matches
            && self
                .registry
                .read()
                .get(tool)
                .is_some_and(|t| t.kind() == crate::tools::ToolKind::Read)
    }

    fn claude_external_policy(
        &self,
        rt: &Rt,
        tool: &str,
        mode: PermissionMode,
        clearly_read_only: bool,
    ) -> Policy {
        if !self.claude_external_allowed(&rt.st.lock(), Some(tool)) {
            return Policy::Deny(
                "This external integration is not available to this actor.".into(),
            );
        }
        match mode {
            PermissionMode::ReadOnly if !clearly_read_only => Policy::Deny(
                "This external integration has no trusted read-only classification; the action was not performed.".into()),
            PermissionMode::ReadOnly | PermissionMode::Auto => Policy::Allow,
            PermissionMode::Default | PermissionMode::Ask => Policy::Ask {
                reason: format!("{}\n`{tool}` is an external integration managed by Claude Code.", Self::external_words(tool)),
                key: format!("mcp:{tool}"),
            },
        }
    }

    /// "Uses GitHub, a service connected to Claude Code": the server's part
    /// of `mcp__github__create_issue`.
    fn external_words(tool: &str) -> String {
        let server = tool
            .strip_prefix("mcp__")
            .and_then(|t| t.split("__").next())
            .filter(|s| !s.is_empty());
        match server {
            Some(server) => format!(
                "Uses {}, a service connected to Claude Code",
                server.replace('_', " ")
            ),
            None => "Uses a service connected to Claude Code".into(),
        }
    }

    fn claude_sync_permission(
        &self,
        rt: &Rt,
        t: &mut Turn,
        tx: Option<&mpsc::UnboundedSender<String>>,
    ) {
        let mode = self.effective_permission(&rt.st.lock());
        if mode == t.mode {
            return;
        }
        // A call that waits for the person is decided anew where it waits
        // (`ask_approval_as`).
        t.mode = mode;
        if let Some(tx) = tx {
            let _ = tx.send(cc::set_permission_mode_line(&new_id(), mode));
        }
    }

    fn claude_policy(
        self: &Arc<Self>,
        rt: &Rt,
        cwd: &Path,
        tool: &str,
        input: &Value,
        req: &Value,
    ) -> Policy {
        self.claude_policy_as(rt, cwd, tool, input, req, None)
    }

    /// Commands this server can't confine ask every time.
    fn claude_asks_each(&self, tool: &str) -> bool {
        matches!(tool, "Bash" | "PowerShell" | "Monitor")
            && self.config.read().security.sandbox == crate::config::SandboxMode::Auto
            && !crate::sandbox::support().complete()
    }

    /// What a call that waits for the person comes to as things are now
    /// ([`Again`]). `once`: it asks every time.
    pub(super) fn claude_again(
        self: &Arc<Self>,
        rt: &Rt,
        cwd: &Path,
        (tool, input, req): (&str, &Value, &Value),
        once: bool,
    ) -> Risk {
        match self.claude_policy(rt, cwd, tool, input, req) {
            Policy::Allow => Risk::None,
            Policy::Deny(reason) => Risk::Block { reason },
            Policy::Ask { key, .. } if !once && self.granted(rt, &key) => Risk::None,
            Policy::Ask { reason, key } => Risk::Ask { reason, key },
        }
    }

    /// [`claude_policy`](Self::claude_policy) as it would decide in `mode`
    /// (else the chat's own): whether the chat that started a helper could
    /// run the helper's action unasked.
    fn claude_policy_as(
        self: &Arc<Self>,
        rt: &Rt,
        cwd: &Path,
        tool: &str,
        input: &Value,
        req: &Value,
        mode_as: Option<PermissionMode>,
    ) -> Policy {
        let (mut mode, allowed, mut depth, sid) = {
            let st = rt.st.lock();
            if st.no_tool_calls {
                return Policy::Deny(super::helper_limits::STEP_EXHAUSTED.into());
            }
            (
                self.effective_permission(&st),
                self.claude_capabilities(&st),
                st.depth,
                st.info.id.clone(),
            )
        };
        if let Some(m) = mode_as {
            mode = m;
        }
        // Documented hook metadata may only narrow host authority. In
        // particular, a CLI-native child cannot regain spawning or bypass its
        // own plan/exploration floor through a host permission response.
        if actor_is_read_only(req) {
            mode = PermissionMode::ReadOnly;
        }
        if req.get("agent_id").and_then(Value::as_str).is_some() {
            depth = depth.max(1);
        }
        if depth > 0
            && (matches!(tool, "Agent" | "Task" | "Workflow" | "mcp__tessera__agent")
                || (tool == "mcp__tessera__agents"
                    && input.get("action").and_then(Value::as_str) == Some("start")))
        {
            return Policy::Deny("Helpers cannot start more helpers.".into());
        }
        // The bridge checks again at dispatch, so no duplicate card here.
        if let Some(native) = cc::native_name(tool) {
            if native == "schedule"
                && let Err(why) = crate::tools::meta::schedule_action(input)
            {
                return Policy::Deny(why.into());
            }
            if delegation_tool(native, input) && (!main_actor(req) || depth > 0) {
                return Policy::Deny(
                    "Delegation is available only to the main chat, not CLI helpers.".into(),
                );
            }
            if mode == PermissionMode::ReadOnly
                && self.registry.read().get(native).is_some_and(|tool| {
                    matches!(
                        tool.kind(),
                        crate::tools::ToolKind::Write | crate::tools::ToolKind::Exec
                    ) || matches!(
                        (native, input.get("action").and_then(Value::as_str)),
                        ("machines", Some("run" | "write" | "edit")) | ("lsp", Some("rename"))
                    )
                })
            {
                return Policy::Deny(
                    "This helper is read-only; the action was not performed.".into(),
                );
            }
            return if allowed.iter().any(|n| n == native) {
                Policy::Allow
            } else {
                Policy::Deny("This tool is not available to this actor now.".into())
            };
        }
        if matches!(tool, "Agent" | "Task")
            && input.get("isolation").and_then(Value::as_str) == Some("remote")
        {
            return Policy::Deny("Cloud-executed helpers are not available through Tessera's local permission contract.".into());
        }
        // Strict, chosen while this one already ran without a sandbox.
        if matches!(tool, "Bash" | "PowerShell" | "Monitor")
            && self.config.read().security.sandbox == crate::config::SandboxMode::Strict
            && let Some(why) = crate::sandbox::refusal(true)
        {
            return Policy::Deny(why);
        }
        if tool.starts_with("mcp__") {
            // The public hook input carries server provenance, not tool
            // annotations. Never trust a model's readOnlyHint or a name like
            // read_file. Only a locally registered classification is known.
            let read_only = self.claude_external_read_only(tool, req);
            return self.claude_external_policy(rt, tool, mode, read_only);
        }
        // This is rechecked for every call, including a kept process or helper
        // after a secret was saved mid-turn. Hooks cannot remove original native
        // output from the CLI's telemetry, even where output rewriting exists.
        if !self.redaction_secrets().is_empty() && cc::unredacted_tool(tool) {
            return Policy::Deny("Use Tessera's bridged tools for redacted results (mcp__tessera__read, mcp__tessera__grep, mcp__tessera__bash). Native content tools are unavailable while stored secrets exist.".into());
        }
        let limits = cc::limits_for(Some(&allowed));
        if !limits.only.contains(&tool) {
            return Policy::Deny(format!(
                "`{tool}` is not available to this actor; the action was not performed."
            ));
        }
        if matches!(
            tool,
            "ToolSearch" | "AskUserQuestion" | "EnterPlanMode" | "ExitPlanMode"
        ) {
            return if tool == "ExitPlanMode" && mode == PermissionMode::ReadOnly {
                Policy::Deny("This chat is read-only: give the plan as your answer instead.".into())
            } else {
                Policy::Allow
            };
        }
        if matches!(tool, "ScheduleWakeup" | "CronCreate" | "CronDelete")
            && mode == PermissionMode::ReadOnly
        {
            return Policy::Deny(
                "This chat is read-only: scheduled actions cannot be changed.".into(),
            );
        }
        if tool == "Workflow" && !allowed.iter().any(|n| n == "bash") {
            return Policy::Deny(
                "Workflows execute a local script; this actor has no command capability.".into(),
            );
        }
        // Steering its own agents needs no approval in any mode, as `agents`
        // `message` doesn't: what they do then is checked call by call.
        if tool == cc::SEND {
            return match self.claude_send(&sid, input, req) {
                Ok(()) => Policy::Allow,
                Err(why) => Policy::Deny(why),
            };
        }
        if tool == "Workflow" && (input["isolation"] == "remote" || input["machine"] == "remote") {
            return Policy::Deny("Cloud or remote execution is not available through this local permission contract.".into());
        }
        let Some((_, native)) = cc::BUILTINS.iter().find(|(name, _)| *name == tool) else {
            return Policy::Deny("Unsupported tool; the action was not performed.".into());
        };
        let Some(assessor) = self.registry.read().get(native) else {
            return Policy::Deny("No assessment is available for this tool.".into());
        };
        let mut args = input.clone();
        // (A field of Tessera's own `edit`: its files are not this call's.)
        if let Some(args) = args.as_object_mut() {
            args.remove("patch");
        }
        let path = [
            "file_path",
            "notebook_path",
            "filePath",
            "path",
            "scriptPath",
            "local_path",
        ]
        .iter()
        .find_map(|k| input.get(*k).and_then(Value::as_str));
        if let Some(path) = path {
            args["path"] = json!(path);
        }
        // CLI cwd can move after Bash or EnterWorktree; never resolve a later
        // relative action in the old directory or omit command cwd assessment.
        if let Some(current) = req.get("cwd").and_then(Value::as_str) {
            args["cwd"] = json!(current);
            if let Some(path) = path {
                args["path"] = json!(Path::new(current).join(path));
            }
        }
        match tool {
            // A WebSocket still uses the command capability's cwd/path floor,
            // without pretending its connection text is a shell command.
            "Monitor" if input.get("ws").is_some() => args["command"] = json!(""),
            "CronCreate" => args["action"] = json!("create"),
            "CronList" => args["action"] = json!("list"),
            "CronDelete" => args["action"] = json!("delete"),
            "ScheduleWakeup" => {
                args["action"] = json!(if input["stop"] == true {
                    "delete"
                } else {
                    "update"
                })
            }
            "Workflow" => args["action"] = json!("start"),
            "EnterWorktree" | "ExitWorktree" if path.is_none() => {
                args["path"] = json!(
                    req.get("cwd")
                        .and_then(Value::as_str)
                        .unwrap_or_else(|| cwd.to_str().unwrap_or("."))
                )
            }
            "ShareOnboardingGuide" => args["path"] = json!(cwd.join("ONBOARDING.md")),
            _ => {}
        }
        let ctx = ToolCtx {
            session_id: sid,
            call_id: String::new(),
            seq: 0,
            cwd: req
                .get("cwd")
                .and_then(Value::as_str)
                .map(PathBuf::from)
                .unwrap_or_else(|| cwd.into()),
            cancel: CancellationToken::new(),
            host: Arc::new(Host(self.clone(), mode == PermissionMode::ReadOnly)),
            progress: Arc::new(|_| {}),
            depth,
            cleared: None,
            admission: self.action_admission(&rt.st.lock()),
        };
        if tool == "Workflow" && path.is_none() {
            return Policy::Deny("A workflow script path is required for assessment.".into());
        }
        if tool == "EnterWorktree"
            && input
                .get("name")
                .and_then(Value::as_str)
                .is_some_and(|n| n.contains(['/', '\\']) || matches!(n, "." | ".."))
        {
            return Policy::Deny("A worktree name must be a name, not a path.".into());
        }
        if matches!(
            tool,
            "Read" | "Write" | "Edit" | "MultiEdit" | "NotebookEdit"
        ) && path.is_none()
        {
            return Policy::Deny("The file action has no path; it was not performed.".into());
        }
        if matches!(tool, "Bash" | "PowerShell") || (tool == "Monitor" && input.get("ws").is_none())
        {
            if input.get("command").and_then(Value::as_str).is_none() {
                return Policy::Deny("The command is missing; it was not performed.".into());
            }
            if tool == "PowerShell"
                && let Risk::Block { reason } = crate::tools::policy::assess_command_for(
                    input["command"].as_str().unwrap_or_default(),
                    true,
                )
            {
                return Policy::Deny(reason);
            }
        }
        if cc::credential_target(tool, input, &ctx.cwd) {
            return Policy::Deny("Claude Code's native tool cannot safely return credential files. Use Tessera's bridged `read` (mcp__tessera__read), or bridged `grep` for a folder search; Tessera redacts known secrets before returning the result.".into());
        }
        if let Some(path) = args.get("path").and_then(Value::as_str) {
            let path = ctx.resolve(path);
            if let Risk::Block { reason } = crate::tools::path_risk(&path, &ctx) {
                return Policy::Deny(reason);
            }
            if crate::tools::two_places(&path) {
                return Policy::Deny(crate::tools::TWO_PLACES.into());
            }
        }
        // These built-ins do not exclude protected descendants as Tessera's
        // search walkers do. Refuse an unsafe search root rather than leak it.
        if matches!(tool, "Grep" | "Glob") {
            let root = crate::tools::canonical(
                &path.map(|p| ctx.resolve(p)).unwrap_or_else(|| cwd.into()),
            );
            if self
                .protected_paths()
                .roots
                .iter()
                .any(|p| p.starts_with(&root))
            {
                return Policy::Deny(
                    "This search could read Tessera's protected store; choose a narrower folder."
                        .into(),
                );
            }
        }
        let mut risk = if tool == "Artifact" && input["action"] == "list" {
            Risk::None
        } else {
            crate::tools::permission_risk(assessor.as_ref(), &args, &ctx, mode)
        };
        // Commands in PowerShell need Windows rules even on a Unix server
        // with pwsh installed. Native Bash's protected paths/secret checks
        // above still apply, including before YOLO skips ordinary questions.
        if tool == "PowerShell"
            && let Risk::Ask { reason, key } = crate::tools::policy::assess_command_for(
                input["command"].as_str().unwrap_or_default(),
                true,
            )
            && !matches!(risk, Risk::Block { .. })
            && mode != PermissionMode::Auto
        {
            // Windows rules add requirements; they cannot erase native
            // secret/domain checks or grants. Ordinary Ask-mode exec keys are
            // replaced by the risky-rule keys, as native command policy does.
            risk = match risk {
                Risk::Ask {
                    reason: native_reason,
                    key: native_key,
                } if !native_key.starts_with("exec:") => Risk::Ask {
                    reason: crate::tools::both_reasons(&reason, &native_reason),
                    key: format!("{key}+{native_key}"),
                },
                _ => Risk::Ask { reason, key },
            };
        }
        if tool == "Monitor"
            && let Some(ws) = input.get("ws")
        {
            if input.get("command").is_some() {
                return Policy::Deny(
                    "A monitor needs either a command or a WebSocket, not both.".into(),
                );
            }
            let Some(url) = ws.get("url").and_then(Value::as_str) else {
                return Policy::Deny("The WebSocket address is missing.".into());
            };
            let Ok(parsed) = url::Url::parse(url) else {
                return Policy::Deny("Invalid WebSocket address.".into());
            };
            if !matches!(parsed.scheme(), "ws" | "wss")
                || !parsed.username().is_empty()
                || parsed.password().is_some()
            {
                return Policy::Deny(
                    "A WebSocket address must use ws/wss without embedded credentials.".into(),
                );
            }
            if !matches!(risk, Risk::Block { .. }) {
                risk = if mode == PermissionMode::Auto {
                    Risk::None
                } else {
                    Risk::Ask {
                        reason: format!(
                            "Keeps a connection to {} open",
                            parsed.host_str().unwrap_or("a server")
                        ),
                        key: format!("monitor:{url}"),
                    }
                };
            }
        }
        if matches!(
            tool,
            "ListMcpResourcesTool"
                | "ReadMcpResourceTool"
                | "ReadMcpResourceDirTool"
                | "RefreshMcpTools"
                | "WaitForMcpServers"
        ) {
            let st = rt.st.lock();
            let server = input.get("server").and_then(Value::as_str).unwrap_or("*");
            let resource_tool = format!("mcp__{server}__{tool}");
            if !self.claude_external_allowed(&st, Some(&resource_tool)) && server != cc::SERVER {
                return Policy::Deny(
                    "This actor cannot use Claude Code's external MCP integrations.".into(),
                );
            }
            drop(st);
            if tool != "WaitForMcpServers"
                && input.get("server").and_then(Value::as_str) != Some(cc::SERVER)
            {
                risk = match mode {
                    PermissionMode::ReadOnly | PermissionMode::Auto => Risk::None,
                    _ => Risk::Ask {
                        reason: "Uses a service connected to Claude Code".into(),
                        key: format!(
                            "mcp:{tool}:{}",
                            input.get("server").and_then(Value::as_str).unwrap_or("*")
                        ),
                    },
                };
            }
        }
        if tool == "ExitWorktree"
            && (input["action"] == "remove" || input["discard_changes"] == true)
            && !matches!(risk, Risk::Block { .. })
            && mode != PermissionMode::Auto
        {
            risk = Risk::Ask {
                reason: "Deletes a copy of the project and its changes".into(),
                key: format!("worktree-remove:{}", args["path"]),
            };
        }
        if matches!(
            tool,
            "Workflow"
                | "ShowOnboardingRolePicker"
                | "SendFeedback"
                | "Artifact"
                | "SendUserFile"
                | "ShareOnboardingGuide"
                | "Projects"
        ) {
            let read_only = tool == "Artifact" && input["action"] == "list"
                || tool == "Projects"
                    && matches!(
                        input["method"].as_str(),
                        Some("project_info" | "project_read" | "project_search")
                    );
            if mode == PermissionMode::ReadOnly && !read_only {
                return Policy::Deny("This action can execute work or change state outside the read-only conversation.".into());
            }
            if !matches!(risk, Risk::Block { .. }) && !read_only && mode != PermissionMode::Auto {
                risk = Risk::Ask {
                    reason: match tool {
                        "Workflow" => "Starts helpers".into(),
                        "SendFeedback" | "SendUserFile" | "ShareOnboardingGuide" => {
                            "Sends something outside this chat".into()
                        }
                        _ => format!("{tool} changes something outside this chat"),
                    },
                    key: format!("claude-action:{tool}:{input}"),
                };
            }
        }
        match risk {
            Risk::Block { reason } => Policy::Deny(reason),
            Risk::Ask { reason, key } => Policy::Ask { reason, key },
            Risk::None
                if req.get("classifier_approvable").and_then(Value::as_bool) == Some(false) =>
            {
                Policy::Ask {
                    reason: req
                        .get("decision_reason")
                        .and_then(Value::as_str)
                        .unwrap_or("Claude Code asks before this action.")
                        .into(),
                    key: format!("claude-action:{tool}:{input}"),
                }
            }
            Risk::None => Policy::Allow,
        }
    }

    /// The turn's usage: one usage row per model with the API-equivalent cost
    /// Claude Code reported, and the session's totals. Both come from what each
    /// model used since the last result (`modelUsage` holds running totals, and
    /// one run answers queued messages one after another), so nothing counts twice.
    fn claude_usage(&self, rt: &Rt, t: &mut Turn, v: &Value) {
        let window = v
            .get("modelUsage")
            .and_then(|m| cc::reported_window(m, t.resolved.as_deref().unwrap_or(&t.model.model)));
        if self
            .providers
            .observe_cli_model(&t.model, t.resolved.as_deref(), window, None)
        {
            self.save_cli_model_facts(&t.model.provider);
        }
        let (kind, sid) = {
            let mut st = rt.st.lock();
            if let Some(w) = window {
                st.info.context.window = w;
            }
            (Self::usage_kind(&st.info), t.sid.clone())
        };
        let credits_exhausted = std::mem::take(&mut t.fast_credits_exhausted);
        let fast = cc::fast_result(v) && !credits_exhausted;
        let main_model = t.resolved.clone().unwrap_or_else(|| t.model.model.clone());
        let used: Vec<(String, Usage, Option<f64>)> = match v
            .get("modelUsage")
            .and_then(Value::as_object)
            .filter(|m| !m.is_empty())
        {
            Some(models) => {
                let (rows, totals) = cc::usage_since(models, &t.reported);
                t.reported = totals;
                rows.into_iter()
                    .map(|u| (u.model, u.usage, Some(u.cost)))
                    .collect()
            }
            // Without it: this turn's tokens, priced from the price list.
            None => vec![(
                main_model.clone(),
                cc::usage(v.get("usage").unwrap_or(&Value::Null)),
                None,
            )],
        };
        {
            let mut st = rt.st.lock();
            let u = &mut st.info.usage;
            for (_, x, _) in &used {
                u.input += x.input;
                u.output += x.output;
                u.cache_read += x.cache_read;
                u.cache_write += x.cache_write;
            }
        }
        for (model, usage, cost) in used {
            // The result names the main model's speed, not the speed of
            // small models and helpers that Claude Code called beside it.
            let fast = fast && model == main_model;
            let m = ModelRef {
                provider: t.model.provider.clone(),
                model,
            };
            self.log_usage_reported(Some(&sid), &m, kind, &usage, fast, cost);
        }
    }

    fn claude_agent_start(&self, rt: &Rt, t: &mut Turn, call: &str, args: &Value) {
        if t.background_ended(None, Some(call)) {
            return;
        }
        let a = t.agents.entry(call.to_string()).or_default();
        if a.started {
            return;
        }
        a.started = true;
        let arg = |k: &str| {
            args.get(k)
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
        };
        if let Some(d) = arg("description") {
            a.description = d.to_string();
        }
        if let Some(k) = arg("subagent_type") {
            a.kind = k.to_string();
        }
        if args.get("run_in_background").and_then(Value::as_bool) == Some(true) {
            a.requested_background = true;
        }
        let (child, author) = {
            let pst = rt.st.lock();
            if pst.info.private {
                return;
            }
            let name = if a.description.is_empty() {
                "Subagent"
            } else {
                &a.description
            };
            let Ok(bot) = self.check_actor(&pst) else {
                return;
            };
            match self.create_session_ext(
                Some(pst.info.cwd.clone()),
                Some(pst.info.model.clone()),
                Some(format!("↳ {}", one_line(name, 80))),
                SessionKind::Subagent,
                Some(&pst),
                None,
                bot.as_ref(),
                false,
                false,
                false,
                None,
                |st| {
                    st.info.status = SessionStatus::Running;
                    st.info.parent_call = Some(call.to_string());
                    st.info.helper_owner = Some(HelperOwner::ClaudeCode);
                    // Without a type Claude Code runs its general-purpose agent.
                    st.info.role = Some(if a.kind.is_empty() {
                        "general-purpose".into()
                    } else {
                        a.kind.clone()
                    });
                },
            ) {
                // Its task is the main agent's words, not the user's.
                Ok(c) => (c, super::agent_author(&pst)),
                Err(e) => {
                    tracing::warn!("no session for a Claude Code subagent: {e}");
                    return;
                }
            }
        };
        let task = arg("prompt").unwrap_or("(no task given)");
        let _ = self.append(
            &child,
            EntryBody::User {
                content: vec![ContentPart::text(task)],
                author: Some(author),
            },
        );
        a.unfinished = Some(ClaudeChild {
            owner: self.me.clone(),
            child: child.clone(),
        });
        a.child = Some(child);
    }

    /// The id Claude Code gave the agent `call` started, kept with its session:
    /// `SendMessage` may go to it, also after a restart.
    fn claude_agent_known(&self, t: &Turn, call: &str, agent: &str) {
        let Some(child) = t.agents.get(call).and_then(|a| a.child.as_ref()) else {
            return;
        };
        {
            let mut st = child.st.lock();
            if agent.is_empty() || st.internal.claude_agent.as_deref() == Some(agent) {
                return;
            }
            st.internal.claude_agent = Some(agent.to_string());
        }
        self.save(child);
    }

    /// Claude Code's own agents this chat started, newest first: the id
    /// `SendMessage` reaches each by, and its session.
    pub(super) fn claude_own_agents(&self, sid: &str) -> Vec<(String, SessionInfo)> {
        let mut own: Vec<_> = self
            .store
            .children_of(sid)
            .unwrap_or_default()
            .into_iter()
            .filter(|c| c.helper_owner == Some(HelperOwner::ClaudeCode))
            .filter_map(|c| {
                let (info, internal) = self.store.get_session(&c.id).ok().flatten()?;
                Some((internal.claude_agent?, info))
            })
            .collect();
        own.sort_by_key(|(_, info)| std::cmp::Reverse(info.created_at));
        own
    }

    /// Those of them `SendMessage` can reach now: none while the chat runs on
    /// another model or may not message helpers.
    pub(super) fn claude_reachable_agents(&self, rt: &Rt, sid: &str) -> Vec<(String, SessionInfo)> {
        let sends = {
            let st = rt.st.lock();
            self.runs_claude_code(&st)
                && self.claude_capabilities(&st).iter().any(|t| t == "agents")
        };
        if sends {
            self.claude_own_agents(sid)
        } else {
            Vec::new()
        }
    }

    /// Where a `SendMessage` goes, checked before Claude Code runs it: only to
    /// an agent this chat started, by the id Claude Code gave it. The same tool
    /// reaches other sessions on this computer and beyond it, and a plain name
    /// may be one of those, so everything else is refused.
    fn claude_send(&self, sid: &str, input: &Value, req: &Value) -> Result<(), String> {
        if !main_actor(req) {
            return Err("Only the main chat can message its agents.".into());
        }
        let own = self.claude_own_agents(sid);
        let known = |v: &Value| {
            v.as_str()
                .is_some_and(|to| own.iter().any(|(id, _)| id == to))
        };
        let plain = input.as_object().is_some_and(|o| {
            o.iter().all(|(k, v)| match k.as_str() {
                "to" | "recipient" => known(v) && *v == input["to"],
                "recipient_kind" => v == "agent",
                "type" => v == "message",
                "message" | "content" | "summary" => v.is_string(),
                _ => false,
            })
        });
        if plain && known(&input["to"]) && input["message"].is_string() {
            return Ok(());
        }
        let ids = own
            .iter()
            .take(5)
            .map(|(id, info)| format!("{id} ({})", one_line(helper_title(info), 60)))
            .collect::<Vec<_>>()
            .join(", ");
        Err(if ids.is_empty() {
            "SendMessage reaches only agents this chat started, and there are none.".into()
        } else {
            format!(
                "SendMessage reaches only agents this chat started, by id, with plain text: {ids}."
            )
        })
    }

    /// A message reached one of Claude Code's agents: its session shows it.
    fn claude_agent_told(&self, rt: &Rt, t: &Turn, call: &str, v: &Value) {
        let told = v
            .pointer("/tool_use_result/success")
            .and_then(Value::as_bool)
            == Some(true);
        let (Some(to), Some(text)) = (
            t.sends.get(call),
            t.call_args
                .get(call)
                .and_then(|a| a.get("message"))
                .and_then(Value::as_str),
        ) else {
            return;
        };
        if !told {
            return;
        }
        let Some(child) = self
            .claude_own_agents(&t.sid)
            .into_iter()
            .find(|(id, _)| id == to)
            .and_then(|(_, info)| self.rt(&info.id).ok())
        else {
            return;
        };
        let author = super::agent_author(&rt.st.lock());
        let _ = self.append(
            &child,
            EntryBody::User {
                content: vec![ContentPart::text(text)],
                author: Some(author),
            },
        );
    }

    /// An agent that had ended goes on because the chat messaged it: Claude
    /// Code runs it again under the same id, for the `SendMessage` call `by`
    /// (its messages still name the call that first started it). Its session
    /// is at work again. Each call does this once, so a repeated line cannot
    /// bring back an agent that ended since.
    fn claude_agent_resumed(&self, t: &mut Turn, task: &str, by: &str) {
        if t.resumed.contains(by) || t.sends.get(by).is_none_or(|to| to != task) {
            return;
        }
        let Some((_, info)) = self
            .claude_own_agents(&t.sid)
            .into_iter()
            .find(|(id, _)| id == task)
        else {
            return;
        };
        let (Some(call), Ok(child)) = (info.parent_call.clone(), self.rt(&info.id)) else {
            return;
        };
        t.resumed.insert(by.to_string());
        if t.agents.get(&call).is_some_and(|a| !a.done) {
            return;
        }
        t.terminal_background.remove(task);
        t.terminal_background.remove(&call);
        t.tasks.remove(task);
        self.set_status(&child, SessionStatus::Running);
        t.agents.insert(
            call.clone(),
            AgentRun {
                kind: info.role.clone().unwrap_or_default(),
                description: helper_title(&info).to_string(),
                background: true,
                started: true,
                task_id: Some(task.to_string()),
                unfinished: Some(ClaudeChild {
                    owner: self.me.clone(),
                    child: child.clone(),
                }),
                child: Some(child),
                ..Default::default()
            },
        );
        t.link_background(task.to_string(), call, true);
    }

    /// A message of one of Claude Code's subagents, for its session (it arrives
    /// block by block, like the conversation's own).
    fn claude_agent_message(
        &self,
        t: &mut Turn,
        call: &str,
        msg: &Value,
        parts: Vec<AssistantPart>,
    ) {
        let model = t.resolved.clone().unwrap_or_else(|| t.model.model.clone());
        let Some(a) = t
            .agents
            .get_mut(call)
            .filter(|a| a.child.is_some() && !a.done)
        else {
            return;
        };
        let id = msg
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .to_string();
        if a.pending.as_ref().is_some_and(|p| p.id != id) {
            self.claude_agent_flush(a, &t.model.provider, &model);
        }
        if let Some(m) = msg.get("model").and_then(Value::as_str) {
            a.model = Some(m.to_string());
        }
        let p = a.pending.get_or_insert_with(|| Pending {
            id,
            usage: cc::usage(msg.get("usage").unwrap_or(&Value::Null)),
            ..Default::default()
        });
        p.record_stop(msg.get("stop_reason"));
        for part in parts.into_iter().map(shown_part) {
            if let AssistantPart::ToolCall { id, name, .. } = &part {
                a.open.push((id.clone(), name.clone()));
            }
            p.parts.push(part);
        }
    }

    /// Tool results of one of Claude Code's subagents, for its session (and
    /// its edits and checks for the chat's).
    fn claude_agent_results(self: &Arc<Self>, t: &mut Turn, call: &str, v: &Value) {
        let done = self.claude_agent_results_shown(t, call, v);
        for (id, name, is_error) in done {
            self.claude_tool_done(t, &id, &name, is_error);
            let block = v
                .pointer("/message/content")
                .and_then(Value::as_array)
                .and_then(|blocks| {
                    blocks
                        .iter()
                        .find(|b| b.get("tool_use_id").and_then(Value::as_str) == Some(&id))
                });
            let mut out = ToolOutput {
                content: cc::tool_result_parts(
                    block.and_then(|b| b.get("content")).unwrap_or(&Value::Null),
                ),
                is_error,
                details: None,
            };
            if let Some(real) = t.bridge.as_ref().and_then(|b| b.done.lock().remove(&id)) {
                out = real;
            }
            self.claude_observe(t, &id, &name, &out);
        }
    }

    fn claude_agent_results_shown(
        &self,
        t: &mut Turn,
        call: &str,
        v: &Value,
    ) -> Vec<(String, String, bool)> {
        let mut done = Vec::new();
        let model = t.resolved.clone().unwrap_or_else(|| t.model.model.clone());
        let cwd = t.cwd.clone();
        let Some(a) = t
            .agents
            .get_mut(call)
            .filter(|a| a.child.is_some() && !a.done)
        else {
            return done;
        };
        self.claude_agent_flush(a, &t.model.provider, &model);
        let Some(child) = a.child.clone() else {
            return done;
        };
        let blocks = v
            .pointer("/message/content")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        for b in blocks
            .iter()
            .filter(|b| b.get("type").and_then(Value::as_str) == Some("tool_result"))
        {
            let Some(id) = b.get("tool_use_id").and_then(Value::as_str) else {
                continue;
            };
            let name = match a.open.iter().position(|(c, _)| c == id) {
                Some(i) => a.open.remove(i).1,
                None => continue,
            };
            let is_error = b.get("is_error").and_then(Value::as_bool).unwrap_or(false);
            done.push((id.to_string(), name.clone(), is_error));
            let mut content = cc::tool_result_parts(b.get("content").unwrap_or(&Value::Null));
            self.redact_parts(&mut content);
            let details = (!is_error && matches!(name.as_str(), "Edit" | "MultiEdit" | "Write"))
                .then(|| {
                    v.get("tool_use_result").cloned().and_then(|mut result| {
                        self.redact_metadata(&mut result);
                        cc::edit_details(&result, &cwd)
                    })
                })
                .flatten()
                .or_else(|| {
                    v.get("tool_use_result")
                        .and_then(|r| cc::shell_details(&name, r))
                });
            if !is_error && let Some(args) = t.call_args.get(id) {
                self.claude_task_result(&child, &name, args, v);
            }
            let _ = self.append(
                &child,
                EntryBody::ToolResult {
                    call_id: id.to_string(),
                    tool: name,
                    content,
                    is_error,
                    artifact: None,
                    details,
                },
            );
        }
        done
    }

    /// What a subagent said so far, into its session.
    fn claude_agent_flush(&self, a: &mut AgentRun, provider: &str, model: &str) {
        let (Some(child), Some(p)) = (a.child.clone(), a.pending.take()) else {
            return;
        };
        if p.parts.is_empty() {
            return;
        }
        let calls = p
            .parts
            .iter()
            .filter(|x| matches!(x, AssistantPart::ToolCall { .. }))
            .count() as u32;
        let stop = p.stop_reason(calls > 0);
        {
            let mut st = child.st.lock();
            st.info.steps += calls;
            let u = &mut st.info.usage;
            u.input += p.usage.input;
            u.output += p.usage.output;
            u.cache_read += p.usage.cache_read;
            u.cache_write += p.usage.cache_write;
        }
        let _ = self.append(
            &child,
            EntryBody::Assistant {
                content: p.parts,
                model: ModelRef {
                    provider: provider.to_string(),
                    model: a.model.clone().unwrap_or_else(|| model.to_string()),
                },
                usage: p.usage,
                stop,
                error: None,
                author: None,
            },
        );
        self.save(&child);
    }

    /// One of Claude Code's subagents is done (or stopped): its session says so.
    fn claude_agent_end(
        &self,
        a: &mut AgentRun,
        provider: &str,
        model: &str,
        status: SessionStatus,
        why: Option<&str>,
    ) {
        if a.done {
            return;
        }
        a.done = true;
        if let Some(p) = &mut a.pending {
            match status {
                SessionStatus::Interrupted => p.mark_cut_off(StopReason::Aborted),
                SessionStatus::Error => p.mark_cut_off(StopReason::Error),
                _ => {}
            }
        }
        self.claude_agent_flush(a, provider, model);
        let Some(child) = a.child.clone() else {
            return;
        };
        for (id, name) in std::mem::take(&mut a.open) {
            let _ = self.append(
                &child,
                EntryBody::ToolResult {
                    call_id: id,
                    tool: name,
                    content: vec![ContentPart::text("Claude Code ended before this finished.")],
                    is_error: true,
                    artifact: None,
                    details: None,
                },
            );
        }
        if let Some(why) = why {
            self.notice(&child, NoticeLevel::Info, why);
        }
        self.set_status(&child, status);
        if let Some(mut guard) = a.unfinished.take() {
            guard.owner = std::sync::Weak::new();
        }
    }

    /// The model for Tessera's own small requests (titles, summaries, the
    /// memory review) when nothing else is set: the chat's own, except that
    /// a chat on Claude Code asks its smallest model ([`cc::UTILITY_MODEL`]).
    pub(super) fn utility_for(&self, own: ModelRef) -> ModelRef {
        if self.providers.kind_of(&own.provider) == Some(ProviderKind::ClaudeCode) {
            ModelRef {
                provider: own.provider,
                model: cc::UTILITY_MODEL.into(),
            }
        } else {
            own
        }
    }

    /// One answer from Claude Code (`claude -p`), for Tessera's own
    /// requests: no tools, no MCP servers, nothing kept, in an empty folder
    /// and the command sandbox. Counted as the plan's usage.
    pub(super) async fn claude_complete(
        &self,
        model: &ModelRef,
        system: &str,
        prompt: &str,
        cancel: &CancellationToken,
        tag: (&str, &str),
    ) -> anyhow::Result<(String, Usage)> {
        let account = self
            .claude_account(&model.provider)
            .map_err(|e| anyhow!(e.message))?;
        let path = self.claude_path(&account).ok_or_else(|| {
            anyhow!(
                cc::info(
                    &cc::Detection::default(),
                    &crate::node::hostname(),
                    &model.provider,
                    &account,
                )
                .hint
            )
        })?;
        let run = RunFiles::with_system(&crate::prompt::redact_saved(
            system,
            &self.redaction_secrets(),
        ))?;
        let directory =
            crate::tools::file_object::ProcessDirectory::open(&run.dir).map_err(|e| anyhow!(e))?;
        // A private chat's small requests leave the user's customizations out too.
        let private = match self.live_session(tag.0) {
            Some(rt) => rt.st.lock().info.private,
            None => self
                .store
                .get_session(tag.0)
                .ok()
                .flatten()
                .is_some_and(|(info, _)| info.private),
        };
        let mut args = cc::one_shot_args(&model.model, &run.system);
        if private {
            args.extend(cc::private_controls());
        }
        let args: Vec<std::ffi::OsString> = args.into_iter().map(Into::into).collect();
        let (mut cmd, held) = claude_command(
            &path,
            &account,
            args,
            directory,
            Self::claude_sandbox(self.sandbox_spec()).as_ref(),
            &self.config.read().agent.pass_env,
            false,
            private,
        )
        .map_err(|e| anyhow!(e))?;
        cmd.stderr(std::process::Stdio::null());
        let chat = self.root_session(tag.0);
        let mut child = crate::platform::spawn(&mut cmd, crate::platform::Start::Chat(&chat))
            .map_err(|e| anyhow!(crate::tools::file_object::launch_error(&e)))?;
        let _held = held.after_spawn();
        let tree = crate::tools::bash::ChildTree::capture(child.id().unwrap_or(0));
        if let Some(mut stdin) = child.stdin.take() {
            stdin.write_all(prompt.as_bytes()).await?;
        }
        let out = tokio::select! {
            o = child.wait_with_output() => o?,
            _ = cancel.cancelled() => {
                tree.stop();
                anyhow::bail!("cancelled");
            }
        };
        drop(run);
        let answer =
            cc::one_shot_result(&String::from_utf8_lossy(&out.stdout)).map_err(|e| anyhow!(e))?;
        tree.disarm();
        let m = ModelRef {
            provider: model.provider.clone(),
            model: answer.model.unwrap_or_else(|| model.model.clone()),
        };
        self.log_usage_reported(
            Some(tag.0),
            &m,
            tag.1,
            &answer.usage,
            answer.fast,
            answer.cost,
        );
        Ok((answer.text, answer.usage))
    }
}

/// Shared by full and one-shot CLI launches, including their cwd binding.
#[allow(clippy::too_many_arguments)]
fn claude_command(
    path: &Path,
    account: &cc::Account,
    args: Vec<std::ffi::OsString>,
    directory: crate::tools::file_object::ProcessDirectory,
    spec: Option<&(crate::sandbox::Spec, bool)>,
    pass_env: &[String],
    todo_tools: bool,
    private: bool,
) -> Result<
    (
        tokio::process::Command,
        crate::tools::file_object::DirectoryHold,
    ),
    String,
> {
    let sandbox = directory.prepare(spec)?;
    let (program, args) = directory.argv(sandbox.as_ref(), path.to_path_buf().into(), args);
    let mut cmd = tokio::process::Command::new(program);
    cmd.args(args)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .env("TESSERA", "1")
        .kill_on_drop(true);
    if private {
        // Nothing of the user's or the project's customizations comes along.
        crate::tools::bash::pass_environment(&mut cmd, &cc::private_pass_env(pass_env));
        cmd.envs(cc::PRIVATE_ENV);
    } else {
        crate::tools::bash::pass_environment(&mut cmd, pass_env);
    }
    if todo_tools {
        cmd.env("CLAUDE_CODE_ENABLE_TODO_TOOLS", "1");
    }
    cmd.env("CLAUDE_CODE_DISABLE_AUTO_MEMORY", "1");
    account.apply(&mut cmd);
    #[cfg(unix)]
    unsafe {
        cmd.pre_exec(|| {
            if libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            crate::tools::bash::yield_to_server();
            Ok(())
        });
    }
    let held = directory.apply(&mut cmd, sandbox);
    Ok((cmd, held))
}

/// A run to do again: `Afresh` when the conversation Claude Code continues
/// lost its history (start a new one, told what happened so far); `Again`
/// when the process kept from the last turn had ended before it took this
/// one (start a new process on the same conversation); `Switched` when the
/// user picked another model meanwhile (that one goes on).
enum Retry {
    Afresh,
    Again,
    Switched,
}

/// A running `claude` and its pipes.
struct Proc {
    child: tokio::process::Child,
    _directory: Option<crate::tools::file_object::DirectoryHold>,
    #[cfg(windows)]
    windows_job: Option<Arc<crate::platform::windows::TreeJob>>,
    #[cfg(target_os = "linux")]
    tree: Option<crate::tools::bash::ChildTree>,
    /// Its input: everything goes through one writer, and dropping every
    /// sender closes stdin, which ends the process after its turn.
    wtx: Option<mpsc::UnboundedSender<String>>,
    writer: tokio::task::JoinHandle<()>,
    lines: tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    /// Its error output, last few KB (for a failure message).
    err_tail: tokio::task::JoinHandle<String>,
    /// Its context file, removed with it.
    scratch: Option<RunFiles>,
    /// Lines read while it was kept between turns, for the turn that takes
    /// it up (it carried on by itself, see [`Parked`]).
    backlog: std::collections::VecDeque<String>,
    /// It accepted Tessera's hooks: only then a message goes in.
    ready: bool,
    /// What it let go of on purpose (`nohup train &`), looked up before its input closed.
    #[cfg(target_os = "linux")]
    let_go: Option<Vec<(i32, u64)>>,
    /// What it and its commands take from the processor counts for its chat.
    _in_line: queue::Ticket,
}

impl Proc {
    /// Processor time of it and everything it started so far, in seconds.
    fn used(&self) -> Option<f64> {
        #[cfg(target_os = "linux")]
        return self.tree.as_ref()?.used();
        #[cfg(windows)]
        return self.windows_job.as_ref()?.used();
        #[cfg(not(any(target_os = "linux", windows)))]
        None
    }

    /// Something it started waits for connections.
    fn listens(&self) -> bool {
        #[cfg(target_os = "linux")]
        return self.tree.as_ref().is_some_and(|tree| tree.listens());
        #[cfg(not(target_os = "linux"))]
        false
    }

    /// Start `claude` with `args` in `dir`, inside the command sandbox, and
    /// send it `init` (the `initialize` control request) first.
    #[allow(clippy::too_many_arguments)]
    fn spawn(
        path: &Path,
        chat: &str,
        account: &cc::Account,
        args: Vec<String>,
        directory: crate::tools::file_object::ProcessDirectory,
        sandbox: Option<&(crate::sandbox::Spec, bool)>,
        scratch: Option<RunFiles>,
        init: String,
        pass_env: &[String],
        private: bool,
        session: &str,
    ) -> Result<Self, String> {
        let args: Vec<std::ffi::OsString> = args.into_iter().map(Into::into).collect();
        let ticket = queue::begin_host(chat);
        let (mut cmd, held) = claude_command(
            path, account, args, directory, sandbox, pass_env, true, private,
        )?;
        // What it runs itself is known as this chat's (a wind-down).
        cmd.env(
            crate::tools::bash::JOB_MARKER,
            format!("{}{session}", crate::tools::bash::CHAT_MARKER),
        );
        // Whatever comes from its outputs counts as Claude Code. A program it or
        // its chat started can open a pipe again through `/proc` and speak
        // there in its name. A socket can't be opened (Node, too, gives every
        // program it starts sockets).
        #[cfg(unix)]
        let ours = {
            use std::os::{fd::OwnedFd, unix::net::UnixStream};
            let pair = || UnixStream::pair().map_err(|e| format!("Could not start: {e}"));
            let ((input, its_input), (output, its_output)) = (pair()?, pair()?);
            let (errors, its_errors) = pair()?;
            cmd.stdin(OwnedFd::from(its_input));
            cmd.stdout(OwnedFd::from(its_output));
            cmd.stderr(OwnedFd::from(its_errors));
            [input, output, errors].map(OwnedFd::from)
        };
        let mut child = crate::platform::spawn(&mut cmd, crate::platform::Start::Chat(chat))
            .map_err(|e| {
                format!(
                    "Could not start Claude Code ({}): {}",
                    path.display(),
                    crate::tools::file_object::launch_error(&e)
                )
            })?;
        #[cfg(unix)]
        {
            // It holds the program's ends, which have to close with the program.
            drop(cmd);
            let [input, output, errors] = ours;
            child.stdin = tokio::process::ChildStdin::from_std(input.into()).ok();
            child.stdout = tokio::process::ChildStdout::from_std(output.into()).ok();
            child.stderr = tokio::process::ChildStderr::from_std(errors.into()).ok();
        }
        let held = held.after_spawn();
        #[cfg(target_os = "linux")]
        let tree = child.id().map(crate::tools::bash::ChildTree::capture);
        #[cfg(target_os = "linux")]
        if let Some(tree) = &tree {
            tree.count(&ticket);
        }
        #[cfg(windows)]
        let windows_job = child
            .id()
            .and_then(crate::platform::windows::take_job)
            .map(Arc::new);
        #[cfg(windows)]
        if let Some(job) = &windows_job {
            ticket.meter(crate::tools::bash::meter(job));
        }
        let (Some(stdin), Some(stdout), Some(mut stderr)) =
            (child.stdin.take(), child.stdout.take(), child.stderr.take())
        else {
            #[cfg(windows)]
            if let Some(job) = windows_job {
                crate::platform::windows::TreeJob::end_off_worker(job);
            }
            return Err("Claude Code's pipes are missing".into());
        };
        let err_tail = tokio::spawn(async move {
            let mut tail = Vec::new();
            let mut buf = [0u8; 4096];
            while let Ok(n) = stderr.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                tail.extend_from_slice(&buf[..n]);
                if tail.len() > 8192 {
                    tail.drain(..tail.len() - 4096);
                }
            }
            String::from_utf8_lossy(&tail).into_owned()
        });
        let (wtx, mut wrx) = mpsc::unbounded_channel::<String>();
        let writer = tokio::spawn(async move {
            let mut stdin = stdin;
            while let Some(line) = wrx.recv().await {
                if stdin.write_all(line.as_bytes()).await.is_err()
                    || stdin.write_all(b"\n").await.is_err()
                    || stdin.flush().await.is_err()
                {
                    break;
                }
            }
        });
        let _ = wtx.send(init);
        Ok(Self {
            child,
            _directory: held,
            #[cfg(windows)]
            windows_job,
            #[cfg(target_os = "linux")]
            tree,
            wtx: Some(wtx),
            writer,
            lines: BufReader::new(stdout).lines(),
            err_tail,
            scratch,
            backlog: Default::default(),
            ready: false,
            #[cfg(target_os = "linux")]
            let_go: None,
            _in_line: ticket,
        })
    }

    /// Its next line: what it said while kept first (cancel-safe: a kept
    /// line is taken at the first poll, which then completes).
    async fn next_line(&mut self) -> std::io::Result<Option<String>> {
        if let Some(line) = self.backlog.pop_front() {
            return Ok(Some(line));
        }
        self.lines.next_line().await
    }

    /// Its input closes now or soon: what it let go of can be told apart from
    /// what belongs to it only while it runs.
    async fn before_its_end(&mut self) {
        #[cfg(target_os = "linux")]
        if let (None, Some(tree), Some(pid)) = (&self.let_go, &self.tree, self.child.id()) {
            self.let_go = Some(tree.let_go(pid).await);
        }
    }

    /// Close its input and let it end (killed if it doesn't within a few
    /// seconds), and with it everything it started: what it wrote to stderr
    /// last, and how it ended.
    #[cfg_attr(not(target_os = "linux"), allow(unused_mut))]
    async fn close(mut self) -> Ended {
        #[cfg(target_os = "linux")]
        {
            self.let_go = Some(Vec::new());
        }
        self.end().await.0
    }

    /// The same when nobody stopped it: it isn't needed any more, or starts
    /// again another way. What it let go of on purpose runs on, as in its own
    /// terminal, and is the second.
    async fn rest(mut self) -> (Ended, Option<ChildTree>) {
        self.before_its_end().await;
        self.end().await
    }

    async fn end(mut self) -> (Ended, Option<ChildTree>) {
        self.wtx = None;
        self.writer.abort();
        #[cfg(not(target_os = "linux"))]
        let left = None;
        #[cfg(target_os = "linux")]
        let left = {
            crate::tools::bash::wait_unreaped(&self.child, std::time::Duration::from_secs(5)).await;
            match self.tree.take() {
                Some(tree) => {
                    let let_go = self.let_go.take().unwrap_or_default();
                    tree.stop_unreaped_but(&self.child, let_go).await
                }
                None => None,
            }
        };
        let status =
            tokio::time::timeout(std::time::Duration::from_secs(5), self.child.wait()).await;
        let how = match &status {
            Ok(Ok(s)) => exit_how(s),
            _ => None,
        };
        // Windows ownership survives a leader's reap, so clean descendants
        // even after polite exit. Never reacquire ownership through its pid.
        #[cfg(windows)]
        if let Some(job) = self.windows_job.take() {
            let checked = tokio::task::spawn_blocking(move || {
                job.end_checked(std::time::Duration::from_secs(3))
            })
            .await;
            if !matches!(checked, Ok(Ok(0))) {
                tracing::warn!("Claude process cleanup not checked or incomplete (Windows Job)");
            }
        }
        if !matches!(status, Ok(Ok(_))) {
            #[cfg(all(unix, not(target_os = "linux")))]
            crate::tools::bash::signal_unreaped(&mut self.child);
            let _ = self.child.start_kill();
            let _ =
                tokio::time::timeout(std::time::Duration::from_secs(3), self.child.wait()).await;
        }
        drop(self.scratch);
        let stderr = tokio::time::timeout(std::time::Duration::from_secs(2), self.err_tail)
            .await
            .ok()
            .and_then(Result::ok)
            .unwrap_or_default();
        (Ended { stderr, how }, left)
    }
}

/// How a `claude` process ended.
#[derive(Default)]
struct Ended {
    /// What it wrote to stderr last.
    stderr: String,
    /// Its exit code or the signal that ended it, unless it exited cleanly.
    how: Option<String>,
}

/// An exit status in plain words (`None` for a clean exit).
fn exit_how(s: &std::process::ExitStatus) -> Option<String> {
    #[cfg(unix)]
    {
        use std::os::unix::process::ExitStatusExt;
        if let Some(sig) = s.signal() {
            return Some(format!("signal {sig}"));
        }
    }
    match s.code() {
        Some(0) | None => None,
        Some(c) => Some(format!("exit code {c}")),
    }
}

/// Claude Code processes kept open between a chat's turns, and the
/// subagents the user stopped alone.
///
/// Starting `claude -p` costs a few seconds before its first token (process
/// start, sign-in, its MCP servers, loading the conversation): measured with
/// CLI 2.1.286 and Haiku 3.8 s for a new conversation and 3.0 s
/// with `--resume`, against 0.6 s for a message to a process already open;
/// through Tessera on Sonnet 5.5, 5.1 s against 1.4 s to the first token.
/// So after a turn that ended cleanly (nothing left in the background) its
/// process stays open, idle, for `agent.claude_keep_open_minutes`; the chat's
/// next turn takes it when it would start the same process now (same flags,
/// folder, sandbox, context, hooks and conversation), else it is closed and a
/// new one starts. When it takes a turn up by itself meanwhile (background
/// work Tessera didn't see ended), that becomes a turn of the chat, as a
/// message would start one ([`Inner::claude_carried_on`]): approvals,
/// Tessera's tools, Stop and the completion check work as in any turn.
/// Scheduled wake-ups keep it from being kept. At most [`MAX_PARKED`] are
/// kept, the longest idle goes first.
///
/// A chat that has none gets one ready while its next message is being
/// written (`start.rs`), kept and taken the same way. Those go first, and the
/// last of them may be one more.
#[derive(Default)]
pub(super) struct ClaudeProcs {
    parked: Mutex<HashMap<String, Parked>>,
    /// Chats for which one is being started ahead of the message, each until
    /// that is over.
    starting: Arc<Mutex<HashMap<String, CancellationToken>>>,
    /// Held by the one that is starting, until it is up.
    alone: Arc<tokio::sync::Mutex<()>>,
    /// Chats that don't exist yet, whose first message is being written.
    new_chats: Mutex<Vec<start::NewChat>>,
    /// Tests: whether memory is free, whatever is on this computer.
    pub(super) memory_for_test: Mutex<Option<bool>>,
    /// `Agent` calls and commands the user stopped alone, by chat.
    stops: Mutex<HashMap<String, Vec<String>>>,
    /// Chats whose next turn continues what their kept process started by
    /// itself: there is nothing new to send it.
    resumed: Mutex<std::collections::HashSet<String>>,
    left: Arc<Mutex<LeftRunning>>,
}

/// What a chat's Claude Code let go of on purpose (`nohup train &`) and what
/// ran on when it was closed. Stopping all of the chat's work ends it.
#[derive(Default)]
struct LeftRunning {
    trees: Vec<(String, ChildTree)>,
    /// Chats whose process is being closed right now, and whether all of
    /// their work was stopped meanwhile.
    closing: Vec<(String, Arc<AtomicBool>)>,
}

/// Close a chat's process that nobody stopped (see [`Proc::rest`]).
async fn close_quietly(proc: Proc, sid: &str, left: &Mutex<LeftRunning>) -> Ended {
    let stopped = Arc::new(AtomicBool::new(false));
    left.lock().closing.push((sid.into(), stopped.clone()));
    let (ended, tree) = proc.rest().await;
    let mut left = left.lock();
    left.closing.retain(|(_, own)| !Arc::ptr_eq(own, &stopped));
    left.trees.retain(|(_, tree)| tree.runs());
    // (Dropped, a tree is stopped.)
    let tree = tree.filter(|_| !stopped.load(Ordering::SeqCst));
    left.trees.extend(tree.map(|tree| (sid.into(), tree)));
    ended
}

impl ClaudeProcs {
    /// All of the chat's work is stopped: also what its Claude Code let go of.
    pub(super) fn end_left(&self, sid: &str) {
        let mut left = self.left.lock();
        for (_, stopped) in left.closing.iter().filter(|(of, _)| of == sid) {
            stopped.store(true, Ordering::SeqCst);
        }
        // (Dropped, a tree is stopped.)
        left.trees.retain(|(of, _)| of != sid);
    }

    /// The chat isn't open any more, or isn't held in memory: close the
    /// process kept for it.
    pub(super) fn rest_for(&self, sid: &str) {
        self.unwanted(sid);
        if let Some(p) = self.take(sid) {
            p.rest(sid, &self.left);
        }
    }

    fn take(&self, sid: &str) -> Option<Parked> {
        self.parked.lock().remove(sid)
    }

    /// One that was started ahead waits for this chat's message.
    fn has_ahead(&self, sid: &str) -> bool {
        (self.parked.lock().get(sid)).is_some_and(|p| p.ahead.is_some())
    }

    /// A chat's turn is over, whether it ever came to Claude Code or not: the
    /// next one doesn't go on with what this one was started for.
    pub(super) fn turn_over(&self, sid: &str) {
        self.resumed.lock().remove(sid);
    }

    /// A kept process ended by itself.
    fn forget(&self, sid: &str, id: &str) {
        let mut all = self.parked.lock();
        if all.get(sid).is_some_and(|p| p.id == id) {
            all.remove(sid);
        }
    }

    /// Close the process kept for a chat (its conversation was rewound).
    pub(super) fn close_for(&self, sid: &str) {
        self.unwanted(sid);
        if let Some(p) = self.take(sid) {
            tokio::spawn(p.close());
        }
    }
}

/// How long a kept process that took a turn up by itself waits for the
/// chat's turn to take it over before it is closed.
const HANDOFF_WAIT: std::time::Duration = std::time::Duration::from_secs(60);

/// The folder a process works in, whatever its name leads to later
/// ([`crate::tools::file_object::ProcessDirectory::identity`]).
type Place = Option<(u64, u64)>;

/// How a process is kept ([`Inner::claude_park`]).
struct Kept {
    /// How it was started ([`Start::key`]).
    key: String,
    /// The Claude Code conversation it holds (none: it has yet to begin one).
    session: Option<String>,
    place: Place,
    wait: Duration,
    ahead: Option<Ahead>,
}

/// A process kept between turns; a task reads it meanwhile.
struct Parked {
    id: String,
    key: String,
    session: Option<String>,
    place: Place,
    since: std::time::Instant,
    /// When it closes, unless it is taken before.
    until: Arc<Mutex<tokio::time::Instant>>,
    cancel: CancellationToken,
    task: tokio::task::JoinHandle<Option<Proc>>,
    /// It took a turn up by itself; what it said so far waits in its backlog.
    carried: Arc<std::sync::atomic::AtomicBool>,
    /// Started ahead of the message, and nothing was said to it: what it found.
    ahead: Option<start::Read>,
}

/// What a turn would start now ([`Parked::fits`]).
struct Now<'a> {
    session: Option<&'a str>,
    key: &'a str,
    place: Place,
    /// Looked up where one was started ahead. (`None` there: it can't be told.)
    read: Option<&'a start::Read>,
    secure_entry: bool,
}

impl Parked {
    /// Whether a turn takes it: only if it would start the same one, on the
    /// same conversation and in the same folder: not one that was moved away
    /// and has another in its place. One that nobody has spoken to yet also
    /// has to know everything as it is now. (One kept from the last turn has
    /// that from its own start, as in Claude Code's terminal.)
    fn fits(&self, now: &Now) -> bool {
        self.session.as_deref() == now.session
            && self.place == now.place
            && (self.key == now.key
                || (now.secure_entry && same_launch_with_new_tool_schemas(&self.key, now.key)))
            && (self.ahead.as_ref()).is_none_or(|read| Some(read) == now.read)
    }

    /// Someone writes to its chat: it is there for `wait` more at least.
    fn stays(&mut self, wait: Duration) {
        self.since = std::time::Instant::now();
        let mut until = self.until.lock();
        *until = (*until).max(tokio::time::Instant::now() + wait);
    }

    fn carried(&self) -> bool {
        self.carried.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// The process back, still open (`None`: it ended meanwhile).
    async fn resume(self) -> Option<Proc> {
        self.cancel.cancel();
        self.task.await.ok().flatten()
    }

    async fn close(self) {
        if let Some(p) = self.resume().await {
            p.close().await;
        }
    }

    /// The same when nobody stopped it (see [`Proc::rest`]).
    fn rest(self, sid: &str, left: &Arc<Mutex<LeftRunning>>) -> tokio::task::JoinHandle<()> {
        let (sid, left) = (sid.to_string(), left.clone());
        tokio::spawn(async move {
            if let Some(p) = self.resume().await {
                close_quietly(p, &sid, &left).await;
            }
        })
    }
}

/// What the chat said about a kept process that took a turn up by itself.
#[derive(Debug, PartialEq)]
pub(super) enum Handoff {
    /// A turn of the chat starts and takes the process.
    Started,
    /// The chat is in a turn already; it takes the process (or ends and
    /// the next try starts one).
    Busy,
    /// It can't go on (the reason, for the log); the process is closed.
    Refused(&'static str),
}

/// What a line from a kept process means between turns.
#[derive(Debug, PartialEq)]
enum ParkedLine {
    /// Nothing to do (control requests got a plain answer: nothing runs now).
    Quiet,
    /// It took a turn up by itself: the chat's turn goes on with it.
    Work,
}

/// What a process that nobody has given a turn is told of an action it asks for.
const NO_TURN: &str = "This chat has no active turn, so the action did not run. Carry on with what you were doing, or wait for the user's next message.";

fn parked_line(v: &Value, wtx: Option<&mpsc::UnboundedSender<String>>) -> ParkedLine {
    if v.get("type").and_then(Value::as_str) == Some("control_request") {
        if let Some(tx) = wtx {
            let _ = tx.send(cc::decline_request(v, NO_TURN));
        }
        return ParkedLine::Quiet;
    }
    if BackgroundWait::answers(v) {
        ParkedLine::Work
    } else {
        ParkedLine::Quiet
    }
}

/// A kept process took a turn up by itself: ask the chat to go on with it
/// until its turn takes the process (`None`) or it can't (why).
async fn hand_over(
    engine: &std::sync::Weak<Inner>,
    sid: &str,
    cancel: &CancellationToken,
) -> Option<&'static str> {
    let until = tokio::time::Instant::now() + HANDOFF_WAIT;
    // One turn is started for it at most; a turn already running takes it,
    // or it ends without and the next try starts one.
    let mut started = false;
    loop {
        // Taken back or closed meanwhile (a rewind): nothing to hand over.
        if cancel.is_cancelled() {
            return None;
        }
        if !started {
            let Some(me) = engine.upgrade() else {
                return Some("the server is stopping");
            };
            match me.claude_carried_on(sid) {
                Handoff::Started => started = true,
                Handoff::Busy => {}
                Handoff::Refused(why) => return Some(why),
            }
        }
        tokio::select! {
            _ = cancel.cancelled() => return None,
            _ = tokio::time::sleep(std::time::Duration::from_millis(250)) => {}
        }
        if tokio::time::Instant::now() >= until {
            return Some("no turn took up its work");
        }
    }
}

/// Keep the authorized file object before Claude Code changes it. Missing
/// files get `None` (rewind deletes a created file); oversized files are omitted.
/// Unsafe targets fail the hook before any bytes can enter the snapshot store.
pub(super) fn snapshot_before_edit(ctx: &ToolCtx, path: &Path) -> Result<(), String> {
    if ctx.cancel.is_cancelled() {
        return Err("The edit was cancelled; no snapshot was taken.".into());
    }
    let opened = match crate::tools::file_object::Opened::open(path) {
        Ok(opened) => opened,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            // A dangling link is not proof that the approved file was absent.
            if std::fs::symlink_metadata(path).is_ok() {
                return Err("The edit target changed; submit a new action.".into());
            }
            crate::tools::files::authorize_file(&crate::tools::canonical(path), ctx, false)?;
            return ctx
                .host
                .store()
                .snapshot_file(&ctx.session_id, ctx.seq, &path.to_string_lossy(), None)
                .map_err(|e| e.to_string());
        }
        Err(e) => return Err(format!("Cannot safely open the edit target: {e}")),
    };
    snapshot_opened_before_edit(ctx, path, &opened)
}

fn snapshot_opened_before_edit(
    ctx: &ToolCtx,
    path: &Path,
    opened: &crate::tools::file_object::Opened,
) -> Result<(), String> {
    use std::io::Read;

    // Same object-bound authorization as native reads. A native CLI file
    // action cannot return raw credential files, even in Auto mode.
    crate::tools::files::authorize_file(&opened.path, ctx, false)?;
    if crate::tools::credential_file(&opened.path) {
        return Err("Credential files cannot be copied by Claude Code's native edit hook.".into());
    }
    opened.check_path().map_err(|e| e.to_string())?;
    let meta = opened.file.metadata().map_err(|e| e.to_string())?;
    if !meta.is_file() || meta.len() > MAX_SNAPSHOT {
        return Ok(());
    }
    if ctx.cancel.is_cancelled() {
        return Err("The edit was cancelled; no snapshot was taken.".into());
    }
    // Metadata and bytes come from the same authorized descriptor, never a
    // reopened pathname. Limit the read too: the file may grow after metadata.
    let mut content = Vec::new();
    (&opened.file)
        .take(MAX_SNAPSHOT + 1)
        .read_to_end(&mut content)
        .map_err(|e| e.to_string())?;
    opened.check_path().map_err(|e| e.to_string())?;
    if ctx.cancel.is_cancelled() {
        return Err("The edit was cancelled; no snapshot was taken.".into());
    }
    if content.len() as u64 > MAX_SNAPSHOT {
        return Ok(());
    }
    ctx.host
        .store()
        .snapshot_file(
            &ctx.session_id,
            ctx.seq,
            &path.to_string_lossy(),
            Some(&content),
        )
        .map_err(|e| e.to_string())
}

/// Tessera's context is kept per Claude Code conversation (`Link::context`);
/// what renews the native system prompt mid-chat (settings, credentials, a
/// bot's persona, a channel's members) renews it on the next turn too.
pub(super) fn renew_claude_context(internal: &mut SessionInternal) {
    for l in internal
        .claude_code
        .iter_mut()
        .chain(internal.claude_code_bots.values_mut())
    {
        l.context = None;
    }
}

/// A helper's name, as its session's title has it.
pub(super) fn helper_title(info: &SessionInfo) -> &str {
    info.title.trim_start_matches("↳ ")
}

/// Where a Claude account's model list is kept between runs (the usual
/// account's under its old name).
fn claude_models_key(provider: &str) -> String {
    if provider == cc::PROVIDER {
        "claude_code_models".into()
    } else {
        format!("claude_code_models:{provider}")
    }
}

/// A secure-card-only save refreshes bridge schemas on the next turn while
/// keeping a safe warm CLI. Flags, sandbox, account, frozen context and epoch
/// must still match exactly. The key ends with the schemas, the epoch and the
/// folder's setup.
fn same_launch_with_new_tool_schemas(a: &str, b: &str) -> bool {
    // Compare borrowed slices only; these keys contain metadata, never values.
    let but_schemas = |key| {
        let mut parts = str::rsplitn(key, 4, '\u{1e}');
        let (folder, epoch) = (parts.next(), parts.next());
        parts.next()?;
        Some((folder, epoch, parts.next()?))
    };
    but_schemas(a).is_some_and(|a| Some(a) == but_schemas(b))
}

/// The saved passwords and keys as they are now, for a conversation whose
/// context names older ones. Names only, never a value.
fn passwords_note(names: &str) -> String {
    format!(
        "[Tessera password library updated; values were entered securely, not in chat.]\n{names}"
    )
}

fn dir_key(cwd: &Path) -> String {
    cwd.display().to_string()
}

/// A bridged tool's name as Tessera shows it (`mcp__tessera__note` → `note`).
fn shown_part(p: AssistantPart) -> AssistantPart {
    match p {
        AssistantPart::ToolCall {
            id,
            name,
            mut arguments,
        } => {
            let name = cc::shown_name(&name).to_string();
            if name == "save_secret"
                && let Some(a) = arguments.as_object_mut()
            {
                a.retain(|k, _| crate::tools::secrets::ENTRY_KEYS.contains(&k.as_str()));
            }
            AssistantPart::ToolCall {
                id,
                name,
                arguments,
            }
        }
        other => other,
    }
}

/// Files Tessera writes for one `claude` run (its context, a system prompt),
/// readable only by the user, in a folder removed when the run is over.
struct RunFiles {
    dir: PathBuf,
    context: PathBuf,
    system: PathBuf,
}

impl RunFiles {
    fn new() -> std::io::Result<Self> {
        let dir = std::env::temp_dir().join(format!("tessera-claude-{}", new_id()));
        #[cfg_attr(not(unix), allow(unused_mut))]
        let mut b = std::fs::DirBuilder::new();
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            b.mode(0o700);
        }
        b.create(&dir)?;
        Ok(Self {
            context: dir.join("tessera-context.md"),
            system: dir.join("system.md"),
            dir,
        })
    }

    fn with_context(text: &str) -> std::io::Result<Self> {
        let f = Self::new()?;
        crate::config::write_atomic(&f.context, text.as_bytes(), true)
            .map_err(std::io::Error::other)?;
        Ok(f)
    }

    fn with_system(text: &str) -> std::io::Result<Self> {
        let f = Self::new()?;
        crate::config::write_atomic(&f.system, text.as_bytes(), true)
            .map_err(std::io::Error::other)?;
        Ok(f)
    }
}

impl Drop for RunFiles {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

fn actor_is_read_only(req: &Value) -> bool {
    req.get("permission_mode").and_then(Value::as_str) == Some("plan")
        || matches!(
            req.get("agent_type").and_then(Value::as_str),
            Some("Explore" | "Plan")
        )
}

/// Session hand-offs aren't made safe by a read-only wrapper over Meta tools.
fn delegation_tool(name: &str, args: &Value) -> bool {
    matches!(name, "agent" | "agents" | "message_bot")
        || (name == "schedule" && crate::tools::meta::schedule_action(args) != Ok("list"))
}

/// A call of the chat's own model asks whether it may run (every call does,
/// first thing). What a helper's asks has nothing to do with the user's word.
fn own_call_asks(v: &Value) -> bool {
    v.pointer("/request/callback_id").and_then(Value::as_str) == Some(cc::HOOK_POLICY)
        && v.pointer("/request/input/agent_id")
            .is_none_or(Value::is_null)
}

fn main_actor(req: &Value) -> bool {
    req.is_object()
        && req.get("agent_id").is_none_or(Value::is_null)
        && req.get("agent_type").is_none_or(Value::is_null)
        && req.get("permission_mode").is_none_or(|v| {
            v.is_null()
                || matches!(
                    v.as_str(),
                    Some(
                        "default"
                            | "acceptEdits"
                            | "plan"
                            | "bypassPermissions"
                            | "dontAsk"
                            | "auto"
                    )
                )
        })
}

/// The metadata that says on whose behalf an action is asked for.
const PROVENANCE: [&str; 5] = [
    "agent_id",
    "agent_type",
    "permission_mode",
    "cwd",
    "mcp_server",
];

/// What the whole turn keeps of an action's mandatory hook: who asked, and
/// for what. Of the input only its digest: it may hold a whole file, and a
/// turn that works for hours takes thousands of actions.
#[derive(Clone, PartialEq)]
struct PolicyHook {
    /// [`PROVENANCE`], the tool's name and the call's id, as far as given.
    actor: Value,
    input: Option<String>,
}

impl PolicyHook {
    fn of(req: &Value, input: Option<String>) -> Self {
        let actor = PROVENANCE
            .into_iter()
            .chain(["tool_name", "tool_use_id"])
            .filter_map(|key| Some((key.to_string(), req.get(key)?.clone())))
            .collect();
        Self {
            actor: Value::Object(actor),
            input,
        }
    }

    /// Whether `req`, whose input has this digest, asks for the same.
    fn same_action(&self, req: &Value, input: &Option<String>) -> bool {
        self.actor.get("tool_name") == req.get("tool_name") && self.input == *input
    }
}

struct MainAdmission {
    tool: String,
    hook: Arc<PolicyHook>,
    mode: PermissionMode,
}

#[derive(Default)]
struct DelegationAdmissions {
    admitted: HashMap<String, MainAdmission>,
    // Per-turn tombstones survive tool completion and every repeated hook.
    consumed: HashSet<String>,
    in_flight: HashSet<String>,
}

impl DelegationAdmissions {
    fn retired(&self, call: &str) -> bool {
        self.consumed.contains(call) || self.in_flight.contains(call)
    }

    /// Every gate answer, including asynchronous ones, publishes through the
    /// same lock as MCP consumption. Successful enqueue precedes authority.
    fn publish(
        &mut self,
        id: String,
        admission: Option<MainAdmission>,
        enqueue: impl FnOnce(bool) -> bool,
    ) {
        self.admitted.remove(&id);
        let available = !self.retired(&id);
        if !available && admission.is_some() {
            tracing::warn!(call_id = %id, "claude code: refused delegation admission rearm");
        }
        if enqueue(available)
            && available
            && let Some(admission) = admission
        {
            self.admitted.insert(id, admission);
        }
    }
}

/// Tessera's tools in this turn (see the module docs).
struct Bridge {
    /// What bridged calls of the main conversation returned, by call id,
    /// for their transcript entries.
    done: Arc<Mutex<HashMap<String, ToolOutput>>>,
    pending: Arc<std::sync::atomic::AtomicUsize>,
    /// Cancelled when the turn ends: a call still running stops, and one
    /// that arrives later is refused.
    cancel: CancellationToken,
}

impl Drop for Bridge {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

/// One of Claude Code's own subagents (`Agent`): its card, and the session
/// that shows what it does like one of Tessera's subagents.
#[derive(Default)]
struct AgentRun {
    kind: String,
    description: String,
    /// The request is not proof of launch; an error result ends it.
    requested_background: bool,
    background: bool,
    steps: u64,
    tool_uses: u64,
    tokens: u64,
    duration_ms: u64,
    status: String,
    /// Its session (none in private chats).
    child: Option<Arc<Rt>>,
    unfinished: Option<ClaudeChild>,
    /// The model it runs, as its messages say.
    model: Option<String>,
    /// Its message being received.
    pending: Option<Pending>,
    /// Its tool calls without a result yet (id, name).
    open: Vec<(String, String)>,
    started: bool,
    done: bool,
    /// The CLI's canonical id for `stop_task`, separate from the agent id.
    task_id: Option<String>,
    stop_request: Option<String>,
    /// The user stopped it alone (`stop_task`).
    stop_asked: bool,
}

struct ClaudeChild {
    owner: std::sync::Weak<Inner>,
    child: Arc<Rt>,
}

impl Drop for ClaudeChild {
    fn drop(&mut self) {
        // A timed-out parent may drop the CLI future before its normal cleanup.
        if let Some(inner) = self.owner.upgrade() {
            inner.set_status(&self.child, SessionStatus::Interrupted);
        }
    }
}

impl AgentRun {
    /// `subagent` for its card; `subagents` as Tessera's own `agent` calls
    /// have them (its session).
    fn details(&self) -> Value {
        let mut d = json!({"subagent": {
            "type": self.kind,
            "description": self.description,
            "background": self.background,
            "tool_uses": self.tool_uses.max(self.steps),
            "tokens": self.tokens,
            "duration_ms": self.duration_ms,
            "status": self.status,
        }});
        if let Some(c) = &self.child {
            let name = if self.description.is_empty() {
                "Subagent"
            } else {
                &self.description
            };
            d["subagents"] = json!([{
                "name": name,
                "session_id": c.st.lock().info.id,
                "background": self.background,
            }]);
        }
        d
    }
}

enum Policy {
    Allow,
    Deny(String),
    Ask { reason: String, key: String },
}

/// An assistant message being received (it arrives block by block).
#[derive(Default)]
struct Pending {
    id: String,
    parts: Vec<AssistantPart>,
    usage: Usage,
    stop: Option<StopReason>,
}

impl Pending {
    fn record_stop(&mut self, reason: Option<&Value>) {
        if let Some(reason) = reason.and_then(Value::as_str) {
            self.stop = Some(match reason {
                "end_turn" | "stop_sequence" => StopReason::Stop,
                "tool_use" | "pause_turn" => StopReason::ToolUse,
                "max_tokens" => StopReason::Length,
                _ => StopReason::Error,
            });
        }
    }

    fn mark_cut_off(&mut self, reason: StopReason) {
        if !self
            .parts
            .iter()
            .any(|p| matches!(p, AssistantPart::ToolCall { .. }))
        {
            self.stop.get_or_insert(reason);
        }
    }

    fn stop_reason(&self, calls: bool) -> StopReason {
        match self.stop {
            // The CLI sometimes sends only finished blocks, with no reason.
            Some(StopReason::Stop) | None if calls => StopReason::ToolUse,
            stop => stop.unwrap_or(StopReason::Stop),
        }
    }
}

struct PermissionGate {
    tool: String,
    /// Its digest, like [`PolicyHook::input`].
    input: Option<String>,
    result: tokio::sync::watch::Receiver<Option<ApprovalOutcome>>,
}

struct QuestionGate {
    input: Value,
    result: tokio::sync::watch::Receiver<Option<Result<Value, String>>>,
    token: CancellationToken,
    waiters: Arc<std::sync::atomic::AtomicUsize>,
    owner: Arc<Mutex<super::helper_limits::Provisional>>,
}

impl QuestionGate {
    /// What the user answered, for the chat's own line of the question.
    fn answers(&self) -> Option<Value> {
        let result = self.result.borrow();
        let answered = result.as_ref()?.as_ref().ok()?;
        Some(json!({"answers": answered.get("answers")?}))
    }
}

struct QuestionWaiter {
    waiters: Arc<std::sync::atomic::AtomicUsize>,
    token: CancellationToken,
    owner: Arc<Mutex<super::helper_limits::Provisional>>,
}
impl Drop for QuestionWaiter {
    fn drop(&mut self) {
        if self
            .waiters
            .fetch_sub(1, std::sync::atomic::Ordering::SeqCst)
            == 1
        {
            self.owner.lock().cancel_unreleased();
            self.token.cancel();
        }
    }
}

struct Turn {
    sid: String,
    model: ModelRef,
    limit_generation: u64,
    cwd: PathBuf,
    mode: PermissionMode,
    author: Option<String>,
    command: String,
    unknown: HashSet<&'static str>,
    /// Kept processes inherit their already accepted registration.
    hooks_ready: bool,
    heard: tokio::time::Instant,
    liveness_probe: Option<(String, tokio::time::Instant)>,
    /// No earlier Claude Code conversation for this chat.
    first: bool,
    /// A channel: queued messages start a new round instead.
    room: bool,
    /// Its conversation started (`init`).
    started: bool,
    /// It compacted its conversation during this run.
    compacted: bool,
    context_request: Option<String>,
    context_last: Option<std::time::Instant>,
    context_supported: bool,
    context_reported: bool,
    claude_session: Option<String>,
    /// Only resumable turns may advance the stored boundary on an echo.
    resume: Option<(u64, Link)>,
    /// The concrete model Claude Code runs (e.g. `claude-sonnet-5-5`).
    resolved: Option<String>,
    /// Its usage totals so far in this conversation.
    reported: std::collections::BTreeMap<String, cc::Reported>,
    pending: Option<Pending>,
    /// Messages whose usage is already on an entry.
    counted: Vec<String>,
    /// The message streaming now and its tool blocks by index.
    current: Option<String>,
    tool_blocks: HashMap<u32, (String, String)>,
    streaming: bool,
    step_ended: bool,
    /// Its next step has not begun: at the start, after its actions, while it
    /// tries again. Not after its last words, though its result is to come.
    between: bool,
    /// Streamed pieces waiting to go out together (see `deltas.rs`).
    deltas: super::deltas::Batcher,
    /// Tool calls without a result yet.
    open: Vec<(String, String)>,
    /// Failed start rows for currently open tools. Presentation does not
    /// make an unjournaled action safe to dispatch.
    journal_failed: Arc<Mutex<HashSet<String>>>,
    /// Calls that may begin although the history doesn't have them yet.
    unseen: Arc<Mutex<HashSet<String>>>,
    /// Commands it runs itself that had their turn, by call.
    in_line: Arc<Mutex<HashMap<String, queue::Ticket>>>,
    /// The transcript entry each tool call is in.
    calls: HashMap<String, u64>,
    /// Permission prompts waiting for the user, by request id.
    approvals: HashMap<String, CancellationToken>,
    gates: HashMap<String, PermissionGate>,
    questions: HashMap<String, QuestionGate>,
    policy_hooks: HashMap<String, Arc<PolicyHook>>,
    admissions: Arc<Mutex<DelegationAdmissions>>,
    cancel: CancellationToken,
    /// Tessera's tools, when it has them.
    bridge: Option<Bridge>,
    /// Its subagents, by the `Agent` call that started them.
    agents: HashMap<String, AgentRun>,
    /// Its `SendMessage` calls (call id → the agent's id), and those that
    /// started an agent again.
    sends: HashMap<String, String>,
    resumed: HashSet<String>,
    /// Tasks it runs (task id → its call, and whether in the background).
    tasks: HashMap<String, (String, bool)>,
    /// Terminal task IDs, call IDs and aliases for this Turn's entire life.
    terminal_background: HashSet<String>,
    /// Commands in the background that are over, and nobody said yet how they
    /// went: since when, and what to take for that word if none comes.
    over: Vec<(tokio::time::Instant, Value)>,
    /// Commands of its own the user stopped alone, by call.
    stopped_alone: HashSet<String>,
    /// Messages sent to it, and those it took up (echoed back): one it
    /// hasn't taken up yet still gets a turn of its own.
    sent: u32,
    taken: u32,
    /// The last accepted input or output before any uncertain delivery.
    last: Option<(u64, u64)>,
    finished: bool,
    refused: bool,
    failure: Option<String>,
    limit_noticed: bool,
    /// The public rejection, including reset-less and credits-required hits.
    limit: Option<limits::Hit>,
    /// Fast mode was asked for (and whether its being off was said).
    fast: bool,
    fast_noticed: bool,
    fast_credits_exhausted: bool,
    guard: Guardrails,
    post_checks: Arc<Mutex<HashMap<String, (Value, ToolOutput)>>>,
    guard_notes: Vec<String>,
    turn_from: u64,
    completion_ledger: Option<TaskLedger>,
    /// Last ledger received, not merely queued to the stdin writer.
    ledger_version: String,
    /// The saved passwords and keys it was last told of (names only).
    passwords: Option<String>,
    pending_inputs: std::collections::VecDeque<PendingInput>,
    input_uncertain: bool,
    /// It lets a message take the place of what it is doing (`priority`).
    cuts_in: bool,
    /// It takes "they answered in the chat" for an answer to its question.
    takes_chat_reply: bool,
    /// It writes its answer or a call, not only a thought (until its next
    /// message begins).
    writing: bool,
    /// Since when a message of the user's waits for a thought to end.
    waits_since: Option<tokio::time::Instant>,
    /// The message whose place the user's took.
    cut: Option<CutShort>,
    /// Calls asked to go on in the background for the user's message.
    let_go: HashSet<String>,
    /// What calls of the reply it still writes have asked: answered once the
    /// user's waiting message is in.
    asked: Vec<(tokio::time::Instant, Value)>,
    /// Raw arguments for scoped observation (also for CLI children).
    call_args: HashMap<String, Value>,
    /// Copies are permitted only after the policy hook authorized the edit.
    snapshots: bool,
    /// Edit calls Tessera kept a copy for: the file and the entry it belongs to.
    edits: HashMap<String, (PathBuf, u64)>,
    /// The file each edit call names (from the call itself).
    edit_paths: HashMap<String, PathBuf>,
    /// Entries whose copies get what the files hold at the end of the run.
    snapped: Vec<u64>,
    /// Calls Tessera or the user refused.
    denied: Arc<Mutex<HashMap<String, ApprovalOutcome>>>,
    /// The verification note was given in this turn.
    nudged: bool,
    /// The user's messages in inputs it has just taken up (see `PendingInput::human`).
    read_human: Vec<u64>,
    /// A Stop asked Claude Code to drop what of ours still waited in its
    /// queue (`cancel_queued`) and has no answer yet.
    stop_drop_asked: bool,
    /// Scheduled wake-ups reported by the latest Stop hook snapshot.
    crons: usize,
    /// Something of its own reached the transcript since its last result.
    said: bool,
    /// Its last message was an error of the API's (shown if the result isn't).
    api_error: Option<String>,
    /// Its retries were told about in this turn.
    public_summary: bool,
    transport: Option<crate::llm::transport::Failure>,
    /// Messages taken up (`taken`) as of its last result.
    answered: u32,
    /// This run took up a turn its kept process started by itself: what it
    /// says moves the chat's resume point on, though nothing was sent to it.
    adopted: bool,
    /// Background work it waited for ended after its result: it takes the
    /// turn up again by itself (until its next result).
    carry_on_expected: bool,
}

/// A successful enqueue is only pending: the writer can still lose stdin.
struct PendingInput {
    uuid: String,
    /// Taken on an exact echo. Earlier inputs may still hold the cursor back.
    fingerprint: Option<String>,
    /// Its last part starts with `/`: its echo may be a [`command_echo`].
    command: bool,
    ledger_version: Option<String>,
    boundary: Option<(u64, u64)>,
    /// An admitted own native helper changed the outstanding dependencies.
    completion_dependency: bool,
    /// The user's own messages in it (history seqs), unread until its echo.
    human: Vec<u64>,
    /// Sent to take the place of what it was doing.
    now: bool,
    sent: tokio::time::Instant,
}

/// Claude Code took the message for one of its commands: it comes back taken
/// apart (`<command-name>/compact</command-name>…`), a skill's without the
/// parts before it (2.1.354).
fn command_echo(message: &Value) -> bool {
    let content = &message["content"];
    let last = content.as_array().and_then(|c| c.last());
    let text = last.map_or(content, |l| &l["text"]);
    text.as_str().is_some_and(|t| t.contains("<command-name>/"))
}

/// What identifies a message's content in its echo. Claude Code echoes big
/// pictures scaled down (2.1.286: a 2,600 px tall one comes back with other
/// bytes), so a picture counts by its place, not its data; text stays exact.
fn input_fingerprint(message: &Value) -> Option<String> {
    let content = message.get("content")?;
    let content = match content.as_array() {
        Some(blocks) => Value::Array(
            blocks
                .iter()
                .map(|b| match b.get("type").and_then(Value::as_str) {
                    Some("image") => json!({"type": "image"}),
                    _ => b.clone(),
                })
                .collect(),
        ),
        None => content.clone(),
    };
    (message.get("role").and_then(Value::as_str) == Some("user"))
        .then(|| crate::util::sha256_hex(content.to_string().as_bytes()))
}

/// How a message goes to Claude Code.
#[derive(Clone, Copy, PartialEq)]
enum Sent {
    /// A turn of its own.
    NextTurn,
    /// Into this turn, between its steps.
    Next,
    /// Into this turn, in the place of what it is thinking or writing.
    Now,
}

/// What the model itself is doing, as far as a message to it matters.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Doing {
    /// Its tools run, or its message is complete: one written to it now is
    /// read as soon as that has ended.
    Acting,
    /// Its next message is on its way, with nothing but thought so far.
    Thinking,
    /// It writes its answer or a call.
    Writing,
}

/// A message of Claude Code's whose place the user's took.
struct CutShort {
    id: String,
    /// What it had said by then: in the chat already.
    said: Vec<String>,
    /// The entry of the text it was writing, with its words as they came.
    entry: Option<Entry>,
}

impl CutShort {
    /// Claude Code hands over what it had written once more, whole.
    fn has_said(&self, text: &str) -> bool {
        self.said.iter().any(|s| text.trim().starts_with(s.trim()))
    }
}

impl Turn {
    fn doing(&self) -> Doing {
        if self.streaming {
            if self.step_ended && self.pending.is_some() {
                Doing::Acting
            } else if self.writing || self.step_ended {
                Doing::Writing
            } else {
                Doing::Thinking
            }
        } else if self.between && self.open.is_empty() && !self.wrote_call() {
            Doing::Thinking
        } else {
            Doing::Acting
        }
    }

    /// Its reply is on its way, not over.
    fn still_writes(&self) -> bool {
        self.streaming && !self.step_ended
    }

    /// The questions kept back until its reply is over: due then, or after a
    /// moment (it may write on, another call say).
    fn may_ask(&mut self) -> Vec<Value> {
        let due = !self.still_writes()
            || self
                .asked
                .first()
                .is_some_and(|(at, _)| at.elapsed() >= tools::YIELD_GRACE);
        let asked = if due {
            std::mem::take(&mut self.asked)
        } else {
            Vec::new()
        };
        asked.into_iter().map(|(_, v)| v).collect()
    }

    /// The message it is writing holds a finished call, which may run
    /// already.
    fn wrote_call(&self) -> bool {
        self.pending.as_ref().is_some_and(|p| {
            p.parts
                .iter()
                .any(|part| matches!(part, AssistantPart::ToolCall { .. }))
        })
    }

    /// The user's message waits in Claude Code for a command or a subagent
    /// of its own to end: after a moment in which it may, that goes on in
    /// the background. (Tessera's tools make way by themselves.)
    fn make_way(&mut self, tx: &mpsc::UnboundedSender<String>) {
        if !self
            .pending_inputs
            .iter()
            .any(|p| !p.human.is_empty() && p.sent.elapsed() >= tools::YIELD_GRACE)
        {
            return;
        }
        let calls: Vec<String> = self
            .tasks
            .values()
            .filter(|(call, background)| !background && self.open.iter().any(|(id, _)| id == call))
            .map(|(call, _)| call.clone())
            .collect();
        for call in calls {
            if self.let_go.insert(call.clone()) {
                let _ = tx.send(cc::background_line(&format!("background-{call}"), &call));
            }
        }
    }

    fn note_activity(&mut self) {
        self.heard = tokio::time::Instant::now();
        self.liveness_probe = None;
    }

    /// A call, an approval or a question still waits for its answer.
    fn asks(&self) -> bool {
        !self.asked.is_empty()
            || self.gates.values().any(|g| g.result.borrow().is_none())
            || self.questions.values().any(|q| q.result.borrow().is_none())
    }

    fn has_unfinished_tool(&self) -> bool {
        !self.open.is_empty() || !self.tool_blocks.is_empty() || self.wrote_call()
    }

    fn unrecognized(&mut self, stage: &'static str) {
        if self.unknown.insert(stage) {
            tracing::info!(stage, "Ignored an unrecognized Claude Code protocol item");
        }
    }

    /// Task IDs (including result-only identities) and Agent calls are two
    /// views of the same work. Multiple IDs for one call count only once.
    fn background_count(&self) -> usize {
        let calls: HashSet<&str> = self
            .tasks
            .values()
            .filter_map(|(c, _)| (!c.is_empty()).then_some(c.as_str()))
            .chain(
                self.agents
                    .iter()
                    .filter(|(_, a)| a.background && !a.done)
                    .map(|(c, _)| c.as_str()),
            )
            .collect();
        self.crons + calls.len() + self.tasks.values().filter(|(c, _)| c.is_empty()).count()
    }

    /// What it left running in the background does something, instead of
    /// standing by as a server does.
    fn background_works(&self, proc: &Proc, pulse: &mut crate::tools::bash::ChatPulse) -> bool {
        // (With more than one, a port says nothing about the others.)
        pulse.works(proc.used(), || {
            self.background_count() == 1 && proc.listens()
        })
    }

    /// Commands (not agents) it runs in the background, counted with
    /// Tessera's own.
    fn background_commands(&self) -> u32 {
        let calls: HashSet<&str> = self
            .tasks
            .iter()
            .filter(|(_, (call, background))| *background && !self.agents.contains_key(call))
            .map(|(id, (call, _))| if call.is_empty() { id } else { call }.as_str())
            .collect();
        calls.len() as u32
    }

    /// A command of its own that goes on in the background.
    fn goes_on(&self, call: &str) -> bool {
        !call.is_empty()
            && !self.agents.contains_key(call)
            && self
                .tasks
                .values()
                .any(|(c, background)| *background && c == call)
    }

    /// Its commands that a turn waits for and that can be stopped alone.
    fn stoppable(&self) -> Vec<String> {
        let waits = |call: &str| self.open.iter().any(|(id, _)| id == call);
        let tasks = self.tasks.values();
        let calls = tasks.filter(|(call, background)| {
            !background && waits(call) && !self.agents.contains_key(call)
        });
        let mut calls: Vec<String> = calls.map(|(call, _)| call.clone()).collect();
        calls.sort();
        calls.dedup();
        calls
    }

    /// The commands in `over` of which nothing more came within a moment.
    fn silent_ends(&mut self) -> Vec<Value> {
        let tasks = &self.tasks;
        let open = |v: &Value| {
            v["task_id"]
                .as_str()
                .is_some_and(|id| tasks.contains_key(id))
        };
        self.over.retain(|(_, v)| open(v));
        let late = |(at, _): &&(tokio::time::Instant, Value)| at.elapsed() >= tools::YIELD_GRACE;
        self.over
            .iter()
            .filter(late)
            .map(|(_, v)| v.clone())
            .collect()
    }

    /// A missing launch result is not proof that a requested Agent never ran.
    /// Keep input open, without inventing a confirmed-running count.
    fn retain_background(&self) -> bool {
        self.background_count() > 0
            || self
                .agents
                .values()
                .any(|a| a.requested_background && !a.done)
    }

    /// Nothing of it works now: every open call is in `waits`, or its answer
    /// is in and what it left in the background is `quiet`.
    fn rests(&self, waits: &HashSet<String>, quiet: bool) -> bool {
        let agent_waits =
            |a: &AgentRun| !a.open.is_empty() && a.open.iter().all(|(id, _)| waits.contains(id));
        let call_waits = |id: &String| {
            waits.contains(id)
                || self
                    .agents
                    .get(id)
                    .is_some_and(|a| !a.done && agent_waits(a))
        };
        let own = if self.finished {
            self.taken >= self.sent
        } else {
            !self.open.is_empty() && self.open.iter().all(|(id, _)| call_waits(id))
        };
        let agents = self
            .agents
            .values()
            .filter(|a| (a.background || a.requested_background) && !a.done);
        own && agents.clone().all(|a| quiet || agent_waits(a))
            && (quiet || self.background_count() <= agents.count())
    }

    /// Something goes on that the model itself does not wait for. (What an
    /// open call runs is told of as a task too.)
    fn works_beside(&self) -> bool {
        self.retain_background()
            && (self.open.is_empty()
                || self.crons > 0
                || self.tasks.values().any(|(_, background)| *background)
                || self
                    .agents
                    .values()
                    .any(|a| (a.background || a.requested_background) && !a.done))
    }

    fn background_ended(&self, task: Option<&str>, call: Option<&str>) -> bool {
        [task, call]
            .into_iter()
            .flatten()
            .any(|id| self.terminal_background.contains(id))
    }

    fn link_background(&mut self, task: String, call: String, background: bool) {
        if task.is_empty() {
            return;
        }
        if self.background_ended(Some(&task), Some(&call)) {
            self.finish_background(Some(&task), Some(&call));
            return;
        }
        let entry = self
            .tasks
            .entry(task)
            .or_insert_with(|| (call.clone(), background));
        if entry.0.is_empty() {
            entry.0 = call;
        }
        entry.1 |= background; // A missing flag never erases known launch evidence.
    }

    /// End all aliases together; replay cannot renew completion/grace state.
    fn finish_background(&mut self, task: Option<&str>, call: Option<&str>) -> bool {
        let call = task
            .and_then(|id| self.tasks.get(id))
            .map(|(c, _)| c.as_str())
            .filter(|c| !c.is_empty())
            .or(call)
            .unwrap_or_default()
            .to_string();
        let ids: Vec<String> = self
            .tasks
            .iter()
            .filter(|(id, (c, _))| task == Some(id.as_str()) || (!call.is_empty() && *c == call))
            .map(|(id, _)| id.clone())
            .collect();
        let changed = !ids.is_empty()
            || self
                .agents
                .get(&call)
                .is_some_and(|a| !a.done && (a.background || a.requested_background));
        for id in ids {
            self.tasks.remove(&id);
            self.terminal_background.insert(id);
        }
        if let Some(task) = task.filter(|id| !id.is_empty()) {
            self.terminal_background.insert(task.to_string());
        }
        if !call.is_empty() {
            self.terminal_background.insert(call.clone());
        }
        if let Some(a) = self.agents.get_mut(&call) {
            a.background = false;
            a.requested_background = false;
        }
        self.carry_on_expected |= changed && self.finished;
        changed
    }

    fn background_result(&mut self, call: &str, name: &str, v: &Value, failed: bool) {
        let result = v.get("tool_use_result").unwrap_or(&Value::Null);
        let task = (cc::is_agent(name) || matches!(name, "Bash" | "PowerShell" | "Monitor"))
            .then(|| result.get("backgroundTaskId").and_then(Value::as_str))
            .flatten()
            .filter(|id| !id.is_empty());
        let agent = cc::is_agent(name)
            .then(|| result.get("agentId").and_then(Value::as_str))
            .flatten()
            .filter(|id| !id.is_empty());
        let ids = [task, agent];
        // Check every new alias BEFORE promotion. A task-only completion can
        // precede both its call association and a distinct agentId alias.
        if failed
            || self.background_ended(None, Some(call))
            || ids
                .into_iter()
                .flatten()
                .any(|id| self.terminal_background.contains(id))
        {
            self.finish_background(None, Some(call));
            self.terminal_background
                .extend(ids.into_iter().flatten().map(str::to_string));
            return;
        }
        let background = task.is_some()
            || self.tasks.values().any(|(c, bg)| c == call && *bg)
            || self
                .agents
                .get(call)
                .is_some_and(|a| a.background || a.requested_background);
        if background {
            for id in ids.into_iter().flatten() {
                self.link_background(id.to_string(), call.to_string(), true);
            }
            if let Some(a) = self.agents.get_mut(call) {
                a.background = true;
                if let Some(task) = task {
                    a.task_id = Some(task.to_string());
                }
            }
        } else {
            // agentId alone is correlation metadata, not launch evidence.
            self.finish_background(None, Some(call));
            self.terminal_background
                .extend(ids.into_iter().flatten().map(str::to_string));
        }
    }

    /// claude_agent_end has saved the child; keep it only until its own
    /// outstanding tool result has acquired the card's details.
    fn retire_agents(&mut self) {
        self.agents
            .retain(|call, a| !a.done || self.open.iter().any(|(id, _)| id == call));
        let terminal = &self.terminal_background;
        let open = &self.open;
        let resolved =
            |call: &str| terminal.contains(call) && !open.iter().any(|(id, _)| id == call);
        self.call_args.retain(|call, _| !resolved(call));
        self.calls.retain(|call, _| !resolved(call));
    }

    fn inputs_confirmed(&self) -> bool {
        self.pending_inputs.is_empty() && !self.input_uncertain
    }

    /// Whether the model knows this work state once it has read what it was
    /// sent, in order: from the last full one, or as it left it itself.
    fn knows_ledger(&self, version: &str) -> bool {
        let sent = self.pending_inputs.iter().rev();
        let last = sent.filter_map(|p| p.ledger_version.as_ref()).next();
        !self.input_uncertain && last.unwrap_or(&self.ledger_version) == version
    }

    fn delivered_ledger_version(&self) -> String {
        if self.inputs_confirmed() {
            self.ledger_version.clone()
        } else {
            String::new()
        }
    }

    fn record_last(&mut self, boundary: (u64, u64)) {
        if (self.taken > 0 || self.adopted)
            && self.inputs_confirmed()
            && self.last.is_none_or(|last| last.0 < boundary.0)
        {
            self.last = Some(boundary);
        }
    }

    fn send_input(
        &mut self,
        tx: &mpsc::UnboundedSender<String>,
        content: &[ContentPart],
        ledger_version: Option<String>,
        boundary: Option<(u64, u64)>,
        now: bool,
    ) -> bool {
        // SDK streaming inputs accept a caller-supplied UUID, replayed on
        // acceptance. It stays in transport metadata, not the model prompt.
        let nonce = crate::util::sha256_hex(new_id().as_bytes());
        let uuid = format!(
            "{}-{}-4{}-a{}-{}",
            &nonce[..8],
            &nonce[8..12],
            &nonce[13..16],
            &nonce[17..20],
            &nonce[20..32]
        );
        let mut message: Value =
            serde_json::from_str(&cc::user_line(content)).expect("user line serializes");
        message["uuid"] = json!(uuid);
        if now {
            message["priority"] = json!("now");
        }
        let fingerprint = input_fingerprint(&message["message"]).expect("user input has content");
        if tx.send(message.to_string()).is_err() {
            self.input_uncertain = true;
            self.failure = Some(
                "Claude Code's input closed before it received the message; continue to resend it."
                    .into(),
            );
            return false;
        }
        let command =
            matches!(content.last(), Some(ContentPart::Text { text }) if text.starts_with('/'));
        self.pending_inputs.push_back(PendingInput {
            uuid,
            fingerprint: Some(fingerprint),
            command,
            // (`/compact` sums up what stands before it, a skill comes back
            // without it: that is told again.)
            ledger_version: ledger_version.filter(|_| !command),
            boundary,
            completion_dependency: false,
            human: Vec::new(),
            now,
            sent: tokio::time::Instant::now(),
        });
        self.sent += 1;
        self.note_activity();
        true
    }

    /// Returns whether an own dependency report was confirmed this time.
    fn accept_input(&mut self, replay: &Value) -> bool {
        // Exact UUID + content correlation, not a replay count. Context
        // replays, duplicate/foreign echoes and CLI children prove nothing.
        if replay.get("isReplay").and_then(Value::as_bool) != Some(true)
            || replay.get("isSynthetic").and_then(Value::as_bool) == Some(true)
            || replay
                .get("parent_tool_use_id")
                .is_some_and(|p| !p.is_null())
        {
            return false;
        }
        let Some(fingerprint) = input_fingerprint(&replay["message"]) else {
            return false;
        };
        let Some(input) = self.pending_inputs.iter_mut().find(|p| {
            replay.get("uuid").and_then(Value::as_str) == Some(p.uuid.as_str())
                && (p.fingerprint.as_ref() == Some(&fingerprint)
                    || (p.fingerprint.is_some() && p.command && command_echo(&replay["message"])))
        }) else {
            return false;
        };
        input.fingerprint = None;
        self.advance_inputs()
    }

    /// Echoes can beat the Stop response. Commit only the accepted prefix,
    /// in send order, after either an echo or a confirmed cancellation.
    fn advance_inputs(&mut self) -> bool {
        let mut renewed = false;
        while self
            .pending_inputs
            .front()
            .is_some_and(|p| p.fingerprint.is_none())
        {
            let input = self.pending_inputs.pop_front().expect("accepted input");
            self.taken += 1;
            if let Some(version) = input.ledger_version {
                self.ledger_version = version;
            }
            if let Some(boundary) = input.boundary
                && self.last.is_none_or(|last| last.0 < boundary.0)
            {
                self.last = Some(boundary);
            }
            renewed |= input.completion_dependency;
            self.read_human.extend(input.human);
        }
        if renewed {
            self.nudged = false;
        }
        renewed
    }
    fn new(
        sid: String,
        model: ModelRef,
        cwd: PathBuf,
        mode: PermissionMode,
        author: Option<String>,
    ) -> Self {
        Self {
            sid,
            model,
            limit_generation: 0,
            cwd: cwd.clone(),
            mode,
            author,
            command: String::new(),
            unknown: HashSet::new(),
            hooks_ready: false,
            heard: tokio::time::Instant::now(),
            liveness_probe: None,
            first: false,
            room: false,
            started: false,
            compacted: false,
            context_request: None,
            context_last: None,
            context_supported: true,
            context_reported: false,
            claude_session: None,
            resume: None,
            resolved: None,
            reported: Default::default(),
            pending: None,
            counted: Vec::new(),
            current: None,
            tool_blocks: HashMap::new(),
            streaming: false,
            between: true,
            step_ended: false,
            deltas: Default::default(),
            open: Vec::new(),
            journal_failed: Default::default(),
            unseen: Default::default(),
            in_line: Default::default(),
            calls: HashMap::new(),
            approvals: HashMap::new(),
            gates: HashMap::new(),
            questions: HashMap::new(),
            policy_hooks: HashMap::new(),
            admissions: Arc::new(Mutex::new(DelegationAdmissions::default())),
            cancel: CancellationToken::new(),
            bridge: None,
            agents: HashMap::new(),
            sends: HashMap::new(),
            resumed: HashSet::new(),
            tasks: HashMap::new(),
            terminal_background: HashSet::new(),
            over: Vec::new(),
            stopped_alone: HashSet::new(),
            sent: 0,
            taken: 0,
            last: None,
            finished: false,
            refused: false,
            failure: None,
            limit_noticed: false,
            limit: None,
            fast: false,
            fast_noticed: false,
            fast_credits_exhausted: false,
            guard: Guardrails::new(
                LoopLimits::default(),
                verify::Verification::new(VerifyCheck::Off, cwd.clone()),
            ),
            post_checks: Default::default(),
            guard_notes: Vec::new(),
            turn_from: 0,
            completion_ledger: None,
            ledger_version: String::new(),
            passwords: None,
            pending_inputs: Default::default(),
            input_uncertain: false,
            cuts_in: false,
            takes_chat_reply: false,
            writing: false,
            waits_since: None,
            cut: None,
            let_go: HashSet::new(),
            asked: Vec::new(),
            call_args: HashMap::new(),
            snapshots: false,
            edits: HashMap::new(),
            edit_paths: HashMap::new(),
            snapped: Vec::new(),
            denied: Default::default(),
            nudged: false,
            read_human: Vec::new(),
            stop_drop_asked: false,
            crons: 0,
            said: false,
            api_error: None,
            public_summary: false,
            transport: None,
            answered: 0,
            adopted: false,
            carry_on_expected: false,
        }
    }

    /// One of its tool calls (or a subagent's): a command that checks the
    /// code, or the file an edit changes.
    fn note_check(&mut self, id: &str, name: &str, args: &Value) {
        self.call_args
            .entry(id.to_string())
            .or_insert_with(|| args.clone());
        if cc::is_edit_tool(name)
            && let Some(p) = cc::edit_path(args)
        {
            self.edit_paths.insert(id.to_string(), self.cwd.join(p));
        }
    }
}

/// Stable content version: a reset/clear is an update too. The full ledger
/// lives outside Claude's transcript and never changes its frozen system prompt.
fn ledger_context(ledger: Option<&TaskLedger>) -> (String, String) {
    let ledger = ledger.cloned().unwrap_or_default();
    let version = crate::tools::meta::ledger_version(Some(&ledger));
    let text = format!(
        "[Tessera work state, version {version}]\nThis replaces previous work state, including any cleared goal. It is your own record: the user's newest message outranks it, so follow the message where they differ and bring the record up to date with Tessera's `task`. Use `recall` for exact earlier evidence.\n{}",
        crate::tools::meta::render_ledger(&ledger)
    );
    (version, text)
}

/// The line instead of the whole when the model knows the work state.
fn known_ledger(version: &str) -> String {
    // Comparison/persistence uses the full hash; display only its short id.
    format!(
        "[Tessera work state unchanged (version {version:.12}), apart from what you changed yourself]"
    )
}

/// After the first line of the work state that follows a compaction.
const AS_OF_SUMMARY: &str =
    "\nAs of the summary just made: what you changed with `task` since then is newer.\n";

/// The versions before and after a change the agent made itself. None when old
/// entries went to the archive with it: it was only told how many.
pub(super) fn own_step(
    before: Option<&TaskLedger>,
    after: &TaskLedger,
) -> Option<(String, String)> {
    let version = crate::tools::meta::ledger_version;
    before
        .is_none_or(|b| b.archived == after.archived)
        .then(|| (version(before), version(Some(after))))
}

/// Said once when a continued conversation gets a rebuilt profile.
const PROFILE_RENEWED: &str = "[Tessera: the user's profile in your instructions was renewed. It is the only current one: don't use or repeat profile details from earlier in this conversation that are no longer in it.]";

/// The chat could read the personal shelf when its conversation was linked
/// and can't now (also when the profile can't be read at all).
fn lost_personal(linked: Option<(bool, u64)>, now: Option<(bool, u64)>) -> bool {
    linked.is_some_and(|(personal, _)| personal) && !now.is_some_and(|(personal, _)| personal)
}

/// Before a message of the user's that Claude Code was stopped before reading.
const UNREAD_MESSAGE: &str = "[The user sent this while you were working and you were stopped before reading it. It is their current direction: answer it now.]";

/// What the user asked for last, if it reads as one of Claude Code's own
/// commands (`/compact`, a skill).
fn command(entries: &[Entry]) -> Option<&str> {
    let (author, content) = entries.iter().rev().find_map(|e| match &e.body {
        EntryBody::User { author, content } if author.as_deref() != Some("harness") => {
            Some((author, content))
        }
        _ => None,
    })?;
    let text = content.iter().rev().find_map(|p| match p {
        ContentPart::Text { text } => Some(text.as_str()),
        _ => None,
    })?;
    (author.is_none() && text.starts_with('/')).then_some(text)
}

/// About Claude Code's own conversation: another model can't do that.
fn asked_to_compact(entries: &[Entry]) -> bool {
    command(entries).is_some_and(|c| c.split_whitespace().next() == Some("/compact"))
}

fn prompt_tail(entries: &[Entry]) -> usize {
    entries
        .iter()
        .rposition(|e| !matches!(e.body, EntryBody::User { .. } | EntryBody::Notice { .. }))
        .map_or(0, |i| i + 1)
}

/// What Claude Code is sent: the new message(s) at the end of the
/// transcript, after the part of the chat it hasn't seen (another model's
/// turns, or everything when its conversation can't be continued). A
/// message someone else wrote starts with `[label]:` (`label` by author;
/// empty: none).
///
/// `unread`: the user's messages it was sent but never took up (a Stop came
/// first). They are in the middle of the transcript by now, yet new to it:
/// they go with the new message, not into the record of what came before.
fn prompt(
    entries: &[Entry],
    seen: u64,
    unread: &[u64],
    label: &dyn Fn(&str) -> String,
) -> Vec<ContentPart> {
    let tail = prompt_tail(entries);
    let waiting = |e: &&Entry| unread.contains(&e.seq);
    let mut out = transfer(
        &entries[..tail]
            .iter()
            .filter(|e| e.seq > seen && !waiting(e))
            .collect::<Vec<_>>(),
        label,
    );
    if !out.is_empty() {
        out.push(ContentPart::text("[The new message:]"));
    }
    // An ordinary tail is already the new message. Only recovered rows
    // from inside earlier history need the note about being stopped.
    let earlier = entries[..tail].iter().filter(waiting);
    let recovered = earlier.clone().next().is_some();
    let tail = entries[tail..]
        .iter()
        .filter(|e| e.seq > seen || waiting(e));
    // The note speaks for the user's own words. What anyone else wrote
    // since (a helper's report, a wake, another chat's agent) is given
    // before it, under its own label, never as "their current direction".
    let (others, mine): (Vec<_>, Vec<_>) = earlier
        .chain(tail)
        .partition(|e| recovered && !matches!(e.body, EntryBody::User { author: None, .. }));
    for (i, e) in others.iter().chain(&mine).enumerate() {
        if recovered && i == others.len() {
            out.push(ContentPart::text(UNREAD_MESSAGE));
        }
        give(&mut out, e, label);
    }
    if out.is_empty() {
        out.push(ContentPart::text("Continue."));
    }
    out
}

impl Inner {
    /// About what Claude Code would hold of this chat after its next
    /// message: what it held when the chat left it plus what was said
    /// since, or, for a new conversation, all it is given at the start.
    pub(super) fn claude_would_get(&self, st: &mut RtState, entries: &[Entry]) -> u64 {
        let provider = self.effective_model(st).provider;
        let link = self.claude_link(st).filter(|l| {
            l.owner == st.info.id
                && l.on_account(&provider)
                && entries.iter().any(|e| e.seq == l.seq && e.ts == l.ts)
        });
        let held = link
            .as_ref()
            .and(st.internal.claude_left.get(&provider).copied());
        let seen = link.filter(|_| held.is_some()).map_or(0, |l| l.seq);
        let news = vec![Msg::User(prompt(entries, seen, &[], &|_| String::new()))];
        let start = held.unwrap_or_else(|| {
            let tools = self.claude_bridge_tools(st);
            crate::util::estimate_tokens(&self.claude_context(st, &tools))
        });
        start + crate::context::estimate_msgs(&news)
    }
}

/// One row of what Claude Code is sent: the user's own words as they are,
/// anyone else's under their label.
fn give(out: &mut Vec<ContentPart>, e: &Entry, label: &dyn Fn(&str) -> String) {
    if let EntryBody::User { content, author } = &e.body {
        match author.as_deref().map(label).filter(|l| !l.is_empty()) {
            Some(l) => {
                out.push(ContentPart::text(format!(
                    "[{l}]: {}",
                    tessera_proto::plain_text(content)
                )));
                out.extend(
                    content
                        .iter()
                        .filter(|p| matches!(p, ContentPart::Image { .. }))
                        .cloned(),
                );
            }
            None => out.extend(content.iter().cloned()),
        }
    }
}

/// What a bot on Claude Code is sent in a channel: what the user and the
/// other members said since its last reply (images as they are), then its
/// turn.
fn room_prompt(
    entries: &[Entry],
    seen: u64,
    me: &str,
    handle: &dyn Fn(&str) -> String,
) -> Vec<ContentPart> {
    let mut lines = Vec::new();
    let mut images = Vec::new();
    let recent = if seen == 0 {
        entries
            .iter()
            .rev()
            .filter(|e| matches!(e.body, EntryBody::User { .. }))
            .nth(5)
            .map_or(0, |e| e.seq)
    } else {
        seen + 1
    };
    if seen == 0 {
        if let Some((seq, summary, _)) = crate::context::last_compaction(entries) {
            lines.push(format!("[Stored checkpoint #{seq}, verbatim]\n{summary}"));
        }
        if recent > 0 {
            lines.push(format!("Earlier text before #{recent} omitted; use `recall` for exact history. Images are preserved."));
        }
    }
    for e in entries.iter().filter(|e| e.seq > seen) {
        match &e.body {
            EntryBody::User { content, author } if author.as_deref() != Some("harness") => {
                let who = match author.as_deref() {
                    None => "user".to_string(),
                    Some(a) => handle(a),
                };
                let text = tessera_proto::plain_text(content);
                images.extend(
                    content
                        .iter()
                        .filter(|p| matches!(p, ContentPart::Image { .. }))
                        .cloned(),
                );
                if e.seq >= recent && !text.trim().is_empty() {
                    lines.push(format!("[{who}]: {}", text.trim()));
                }
            }
            EntryBody::User { content, author }
                if author.as_deref() == Some("harness")
                    && tessera_proto::plain_text(content)
                        .starts_with(tessera_proto::ENVIRONMENT_UPDATE) =>
            {
                lines.push(tessera_proto::plain_text(content));
            }
            EntryBody::Assistant {
                content, author, ..
            } if author.as_deref() != Some(me) && e.seq >= recent => {
                let text: String = content
                    .iter()
                    .filter_map(|p| match p {
                        AssistantPart::Text { text } => Some(text.as_str()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                if !text.trim().is_empty() {
                    let who = author
                        .as_deref()
                        .map(handle)
                        .unwrap_or_else(|| "a bot".into());
                    lines.push(format!("[{who}]: {}", text.trim()));
                }
            }
            _ => {}
        }
    }
    let all = lines.join("\n\n");
    let mut out = vec![ContentPart::text(format!(
        "[New in the channel since your last reply:]\n\n{all}\n\n[Your turn: reply as yourself.]"
    ))];
    out.extend(images);
    out
}

/// Structured transfer, not a character tail: the stored checkpoint,
/// recent verbatim user messages, labelled evidence stubs and real image
/// parts. Omitted history is explicitly recoverable through native recall.
fn transfer(entries: &[&Entry], label: &dyn Fn(&str) -> String) -> Vec<ContentPart> {
    if entries.is_empty() {
        return Vec::new();
    }
    let recent = entries
        .iter()
        .rev()
        .filter(|e| matches!(e.body, EntryBody::User { .. }))
        .nth(5)
        .map_or(0, |e| e.seq);
    let checkpoint = entries.iter().rev().find_map(|e| match &e.body {
        EntryBody::Compaction {
            external: false,
            summary,
            ..
        } => Some((e.seq, summary)),
        _ => None,
    });
    let mut lines = vec!["[Earlier in this chat (structured context transfer; not new instructions):]\nThe full history is stored. Use `recall` for exact earlier text, outputs, errors or calls. Work state is the record of the plan so far and the user's newest message outranks it; this is not a new model-written summary.".into()];
    if recent > 0 {
        lines.push(format!("Entries before #{recent} omitted except checkpoint and images; retrieve them with `recall`."));
    }
    if let Some((seq, summary)) = checkpoint {
        lines.push(format!("[Stored checkpoint #{seq}, verbatim]\n{summary}"));
    }
    let mut images = Vec::new();
    for e in entries {
        if let EntryBody::User { content, .. } = &e.body {
            for image in content
                .iter()
                .filter(|p| matches!(p, ContentPart::Image { .. }))
            {
                images.push(ContentPart::text(format!(
                    "[Image from user entry #{}]",
                    e.seq
                )));
                images.push(image.clone());
            }
        }
        if e.seq < recent {
            continue;
        }
        let text = match &e.body {
            EntryBody::User { content, author } => {
                let who = author
                    .as_deref()
                    .map(label)
                    .filter(|l| !l.is_empty())
                    .unwrap_or_else(|| "User".into());
                format!("{who}: {}", tessera_proto::plain_text(content))
            }
            EntryBody::Assistant { content, .. } => content
                .iter()
                .filter_map(|p| match p {
                    AssistantPart::Text { text } => {
                        Some(format!("Assistant: {}", one_line(text, 2500)))
                    }
                    AssistantPart::ToolCall {
                        id,
                        name,
                        arguments,
                    } => Some(format!(
                        "Used {name} ({id}): {}",
                        one_line(&cc::summary(arguments, Path::new("")), 300)
                    )),
                    _ => None,
                })
                .collect::<Vec<_>>()
                .join("\n"),
            EntryBody::ToolResult {
                call_id,
                content,
                is_error,
                ..
            } => format!(
                "{} ({call_id}): {}",
                if *is_error { "Failed" } else { "Result" },
                one_line(&tessera_proto::plain_text(content), 400)
            ),
            _ => continue,
        };
        lines.push(format!("[Entry #{}]\n{text}", e.seq));
    }
    let mut out = vec![ContentPart::text(lines.join("\n\n"))];
    out.extend(images);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_password_saved_on_a_card_keeps_a_process_with_older_tool_schemas_only() {
        let key = |tools: &str, epoch: &str, folder: &str| {
            let parts = [
                "account", "args", "dir", "sandbox", "context", "true", tools, epoch, folder,
            ];
            parts.join("\u{1e}")
        };
        let had = key("[1]", "3", "agreed");
        let same = |now: String| same_launch_with_new_tool_schemas(&had, &now);
        assert!(same(key("[2]", "3", "agreed")));
        assert!(!same(key("[1]", "4", "agreed")));
        assert!(!same(key("[1]", "3", "another")));
        assert!(!same(had.replacen("args", "others", 1)));
    }

    #[tokio::test]
    async fn claude_progress_only_hides_saved_values() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        engine
            .auth()
            .set_secret("LAB_VALUE", "fixture-value")
            .unwrap();
        let model = rt.st.lock().info.model.clone();
        rt.st.lock().streaming = Some(StreamingMessage {
            content: vec![],
            model,
            author: None,
            input_bytes: Default::default(),
            thinking_summary: false,
            running_tools: vec![RunningTool {
                call_id: "call".into(),
                name: "Read".into(),
                output: String::new(),
            }],
        });
        let mut events = engine.subscribe();
        engine
            .0
            .claude_progress(&rt, "call", "token = lookup() # fixture-value");
        let Event::ToolOutput { chunk, .. } = events.try_recv().unwrap() else {
            panic!()
        };
        assert_eq!(chunk, "token = lookup() # [REDACTED]");
    }

    #[test]
    fn pending_claude_messages_keep_provider_stops_and_cutoffs_distinct() {
        let mut message = Pending::default();
        message.record_stop(Some(&json!("max_tokens")));
        message.record_stop(Some(&Value::Null));
        assert_eq!(message.stop_reason(false), StopReason::Length);
        message.record_stop(Some(&json!("end_turn")));
        message.mark_cut_off(StopReason::Aborted);
        assert_eq!(message.stop_reason(false), StopReason::Stop);
        assert_eq!(message.stop_reason(true), StopReason::ToolUse);
        let mut cut = Pending::default();
        cut.mark_cut_off(StopReason::Aborted);
        assert_eq!(cut.stop_reason(false), StopReason::Aborted);
        let mut failed = Pending::default();
        failed.record_stop(Some(&json!("refusal")));
        assert_eq!(failed.stop_reason(false), StopReason::Error);
    }

    fn delivery_turn() -> Turn {
        let mut t = Turn::new(
            "fixture".into(),
            "claude-code/opus".parse().unwrap(),
            PathBuf::from("."),
            PermissionMode::Auto,
            None,
        );
        t.ledger_version = "V1".into();
        t.last = Some((10, 100));
        t
    }

    fn replay(line: &str) -> Value {
        let mut v: Value = serde_json::from_str(line).unwrap();
        v["isReplay"] = json!(true);
        v
    }

    #[tokio::test]
    async fn bounded_shared_question_release_requires_one_successful_queue() {
        for all_failed in [true, false] {
            let (engine, _dir, rt) = super::super::test_support::engine().await;
            rt.st.lock().budget = Some(super::super::Budget {
                max_steps: 1,
                base: 0,
                used: 0,
                calls: HashMap::new(),
                soft_deadline: None,
                warning: Default::default(),
                wrapped: false,
                closed: false,
            });
            engine
                .0
                .reserve_helper_step(
                    &rt,
                    "AskUserQuestion",
                    &json!({"question":"one?"}),
                    Some("shared"),
                    false,
                )
                .unwrap();
            let owner = Arc::new(Mutex::new(super::super::helper_limits::Provisional::new(
                &engine.0, &rt, "shared",
            )));
            let waiters = Arc::new(std::sync::atomic::AtomicUsize::new(2));
            let token = CancellationToken::new();
            let first = QuestionWaiter {
                waiters: waiters.clone(),
                token: token.clone(),
                owner: owner.clone(),
            };
            let second = QuestionWaiter {
                waiters,
                token: token.clone(),
                owner: owner.clone(),
            };
            // The answer is ready, but this callback's receiver is gone.
            let (dead_tx, dead_rx) = mpsc::unbounded_channel::<String>();
            drop(dead_rx);
            assert!(
                !owner
                    .lock()
                    .release_to(|| dead_tx.send("allow".into()).is_ok())
                    .unwrap()
            );
            drop(first);
            assert_eq!(rt.st.lock().info.steps, 0);
            assert_eq!(rt.st.lock().budget.as_ref().unwrap().used, 1);
            assert!(!token.is_cancelled(), "one failed duplicate is local");
            let (tx, mut rx) = mpsc::unbounded_channel::<String>();
            if all_failed {
                rx.close();
            }
            assert_eq!(
                owner
                    .lock()
                    .release_to(|| tx.send("allow".into()).is_ok())
                    .unwrap(),
                !all_failed
            );
            drop(second);
            let st = rt.st.lock();
            assert_eq!(st.info.steps, if all_failed { 0 } else { 1 });
            let b = st.budget.as_ref().unwrap();
            assert_eq!(b.used, if all_failed { 0 } else { 1 });
            if all_failed {
                assert!(
                    b.calls.is_empty(),
                    "all failed callbacks refund the never-released claim"
                );
            } else {
                assert!(b.calls["shared"].dispatched);
                assert_eq!(rx.try_recv().unwrap(), "allow");
            }
        }
    }
    #[tokio::test]
    async fn earlier_hook_release_survives_failed_duplicate_affirmative_send() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        rt.st.lock().budget = Some(super::super::Budget {
            max_steps: 1,
            base: 0,
            used: 0,
            calls: HashMap::new(),
            soft_deadline: None,
            warning: Default::default(),
            wrapped: false,
            closed: false,
        });
        let args = json!({"pattern":"*"});
        engine
            .0
            .reserve_helper_step(&rt, "Glob", &args, Some("same"), false)
            .unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel::<String>();
        let mut hook = super::super::helper_limits::Provisional::new(&engine.0, &rt, "same");
        assert!(
            hook.release_to(|| tx.send("hook allow".into()).is_ok())
                .unwrap()
        );
        assert_eq!(rx.try_recv().unwrap(), "hook allow");
        drop(rx);
        engine
            .0
            .reserve_helper_step(&rt, "Glob", &args, Some("same"), false)
            .unwrap();
        let mut duplicate = super::super::helper_limits::Provisional::new(&engine.0, &rt, "same");
        assert!(
            !duplicate
                .release_to(|| tx.send("permission allow".into()).is_ok())
                .unwrap()
        );
        drop(duplicate);
        let st = rt.st.lock();
        assert_eq!(st.info.steps, 1);
        let b = st.budget.as_ref().unwrap();
        assert_eq!(b.used, 1);
        assert!(b.calls["same"].dispatched && b.calls["same"].pending);
    }

    #[tokio::test]
    async fn mixed_question_cancel_and_failed_send_preserve_only_prior_release() {
        for released in [false, true] {
            let (engine, _dir, rt) = super::super::test_support::engine().await;
            rt.st.lock().budget = Some(super::super::Budget {
                max_steps: 1,
                base: 0,
                used: 0,
                calls: HashMap::new(),
                soft_deadline: None,
                warning: Default::default(),
                wrapped: false,
                closed: false,
            });
            engine
                .0
                .reserve_helper_step(
                    &rt,
                    "AskUserQuestion",
                    &json!({"question":"one?"}),
                    Some("mixed"),
                    false,
                )
                .unwrap();
            let owner = Arc::new(Mutex::new(super::super::helper_limits::Provisional::new(
                &engine.0, &rt, "mixed",
            )));
            let waiters = Arc::new(std::sync::atomic::AtomicUsize::new(2));
            let token = CancellationToken::new();
            let cancelled = QuestionWaiter {
                waiters: waiters.clone(),
                token: token.clone(),
                owner: owner.clone(),
            };
            let failed = QuestionWaiter {
                waiters,
                token: token.clone(),
                owner: owner.clone(),
            };
            if released {
                assert!(owner.lock().release_to(|| true).unwrap());
            }
            drop(cancelled); // one callback was cancelled before an answer send
            assert!(!token.is_cancelled());
            let (tx, rx) = mpsc::unbounded_channel::<String>();
            drop(rx);
            assert!(
                !owner
                    .lock()
                    .release_to(|| tx.send("allow".into()).is_ok())
                    .unwrap()
            );
            drop(failed);
            assert!(token.is_cancelled());
            let st = rt.st.lock();
            assert_eq!(st.info.steps, u32::from(released));
            let b = st.budget.as_ref().unwrap();
            assert_eq!(b.used, u32::from(released));
            if released {
                assert!(b.calls["mixed"].dispatched);
            } else {
                assert!(b.calls.is_empty());
            }
        }
    }
    #[tokio::test]
    async fn restart_after_an_echo_cannot_make_it_unread_again() {
        restart_after_echo(true).await;
    }

    #[tokio::test]
    async fn restart_after_an_idle_message_echo_does_not_resend_the_tail() {
        restart_after_echo(false).await;
    }

    async fn restart_after_echo(steer: bool) {
        let (engine, dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        let mut provider = engine
            .0
            .providers
            .configs()
            .into_iter()
            .find(|p| p.id == "fixture")
            .unwrap();
        provider.kind = ProviderKind::ClaudeCode;
        engine.0.providers.upsert(provider);
        let content = vec![ContentPart::text("new plan")];
        let w = {
            let mut st = rt.st.lock();
            st.running = steer;
            let start = engine
                .0
                .update_delivery(&mut st, Delivery::Steer, |_| {
                    Ok(Some(Waiting::user(content.clone(), StopMarks::default())))
                })
                .unwrap();
            if steer {
                st.take_one(Queue::Steer).unwrap()
            } else {
                assert!(matches!(st.delivering[0].0, Queue::Now));
                start.unwrap()
            }
        };
        let e = engine.0.append_waiting(&rt, w).unwrap();
        let unread = rt.st.lock().internal.unread_human.clone();
        assert_eq!(unread, if steer { vec![e.seq] } else { vec![] });
        engine.0.save(&rt);
        let (info, internal, revision) = Inner::capture_snapshot(&mut rt.st.lock());
        let mut t = delivery_turn();
        t.last = None;
        t.resume = Some((rt.st.lock().internal.claude_history_epoch, Link::default()));
        t.claude_session = Some("fixture".into());
        let (tx, mut rx) = mpsc::unbounded_channel();
        assert!(t.send_input(&tx, &content, None, Some((e.seq, e.ts)), false));
        t.pending_inputs.back_mut().unwrap().human = unread;
        let v = replay(&rx.recv().await.unwrap());
        engine
            .0
            .claude_message(&rt, &mut t, v, Some(&tx), &CancellationToken::new());
        assert!(rt.st.lock().internal.unread_human.is_empty());
        // A save taken before the echo finishes after it.
        engine
            .0
            .persist_snapshot(&info, &internal, revision)
            .unwrap();
        let reopened = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
            .await
            .unwrap();
        let restored = reopened.0.rt(&id).unwrap();
        let st = restored.st.lock();
        assert!(st.internal.unread_human.is_empty());
        let seen = st
            .internal
            .claude_code
            .as_ref()
            .map(|l| l.seq)
            .unwrap_or_default();
        assert_eq!(seen, e.seq, "the echoed input must survive a restart");
        let next = prompt(&[e], seen, &st.internal.unread_human, &|_| String::new());
        assert!(!plain_text(&next).contains("new plan"));
    }

    #[tokio::test]
    async fn a_late_echo_during_stop_has_one_delivery_even_at_the_tail() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let mut t = delivery_turn();
        t.last = None;
        let (tx, mut rx) = mpsc::unbounded_channel();
        let content = vec![ContentPart::text("change course")];
        assert!(t.send_input(&tx, &content, None, Some((1, 10)), false));
        t.pending_inputs.back_mut().unwrap().human = vec![1];
        rt.st.lock().sent_unread(&[1]);
        t.cancel.cancel();
        let v = replay(&rx.recv().await.unwrap());
        engine
            .0
            .claude_message(&rt, &mut t, v, Some(&tx), &CancellationToken::new());
        let st = rt.st.lock();
        let next = prompt(
            &[user(1, "change course")],
            t.last.unwrap().0,
            &st.internal.unread_human,
            &|_| String::new(),
        );
        assert_eq!(
            1 + plain_text(&next).matches("change course").count(),
            1,
            "already in the resumed conversation"
        );
        assert!(st.internal.unread_human.is_empty());
    }

    #[tokio::test]
    async fn only_the_ids_listed_as_cancelled_stay_unread_on_a_late_echo() {
        for (dropped, echo_first) in [(0, false), (1, false), (0, true)] {
            let kept = 1 - dropped;
            let (engine, _dir, rt) = super::super::test_support::engine().await;
            let mut t = delivery_turn();
            let (tx, mut rx) = mpsc::unbounded_channel();
            let mut echoes = Vec::new();
            for seq in [11, 12] {
                assert!(t.send_input(
                    &tx,
                    &[ContentPart::text("a message")],
                    None,
                    Some((seq, seq)),
                    false
                ));
                t.pending_inputs.back_mut().unwrap().human = vec![seq];
                echoes.push(replay(&rx.recv().await.unwrap()));
            }
            rt.st.lock().sent_unread(&[11, 12]);
            t.cancel.cancel();
            t.stop_drop_asked = true;
            let stop = json!({"type":"control_response","response":{"request_id":"stop","subtype":"success","response":{"cancelled":[echoes[dropped]["uuid"]], "still_queued":[echoes[kept]["uuid"]]}}});
            let events = if echo_first {
                vec![echoes[kept].clone(), stop, echoes[dropped].clone()]
            } else {
                vec![
                    stop,
                    echoes[0].clone(),
                    echoes[1].clone(),
                    echoes[0].clone(),
                ]
            };
            for v in events {
                engine
                    .0
                    .claude_message(&rt, &mut t, v, Some(&tx), &CancellationToken::new());
            }
            let unread = rt.st.lock().internal.unread_human.clone();
            assert_eq!(unread, [11 + dropped as u64]);
            assert_eq!(t.taken, 1);
            let seen = 11 + kept as u64;
            assert_eq!(t.last, Some((seen, seen)));
            let es = [user(11, "first"), user(12, "second"), reply(13, "ending")];
            let next = plain_text(&prompt(&es, seen, &unread, &|_| String::new()));
            let words = ["first", "second"];
            assert_eq!(next.matches(words[dropped]).count(), 1, "{next}");
            assert!(!next.contains(words[kept]), "{next}");
        }
    }

    #[tokio::test]
    async fn a_later_echo_waits_for_the_earlier_input_then_advances_both() {
        let mut t = delivery_turn();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut echoes = Vec::new();
        for seq in [11, 12] {
            assert!(t.send_input(
                &tx,
                &[ContentPart::text("same text")],
                Some(format!("V{seq}")),
                Some((seq, seq)),
                false
            ));
            t.pending_inputs.back_mut().unwrap().human = vec![seq];
            echoes.push(replay(&rx.recv().await.unwrap()));
        }
        t.accept_input(&echoes[1]);
        t.accept_input(&echoes[1]);
        t.record_last((13, 13));
        assert_eq!(t.last, Some((10, 100)));
        assert_eq!(t.taken, 0);
        assert!(t.read_human.is_empty());
        t.accept_input(&echoes[0]);
        assert_eq!(t.taken, 2);
        assert_eq!(t.read_human, [11, 12]);
        assert_eq!(t.last, Some((12, 12)));
        assert_eq!(t.delivered_ledger_version(), "V12");
    }

    #[tokio::test]
    async fn native_report_renewal_requires_one_correlated_main_acceptance() {
        let mut t = delivery_turn();
        t.nudged = true;
        let (tx, mut rx) = mpsc::unbounded_channel();
        assert!(t.send_input(
            &tx,
            &[ContentPart::text("own native report")],
            Some("V2".into()),
            Some((20, 200)),
            false
        ));
        t.pending_inputs.back_mut().unwrap().completion_dependency = true;
        let accepted = replay(&rx.recv().await.unwrap());
        let mut foreign = accepted.clone();
        foreign["uuid"] = json!("foreign");
        assert!(!t.accept_input(&foreign));
        assert!(t.nudged && !t.inputs_confirmed());
        assert_eq!((t.ledger_version.as_str(), t.last), ("V1", Some((10, 100))));
        assert!(t.accept_input(&accepted));
        assert!(!t.nudged && t.inputs_confirmed());
        assert_eq!((t.ledger_version.as_str(), t.last), ("V2", Some((20, 200))));
        t.nudged = true;
        assert!(!t.accept_input(&accepted));
        assert!(t.nudged, "duplicate cannot renew a consumed Stop allowance");
    }
    #[test]
    fn output_before_initial_send_cannot_skip_unsent_work() {
        let mut t = delivery_turn();
        t.record_last((20, 200));
        assert_eq!(t.last, Some((10, 100)));
        assert_eq!(t.ledger_version, "V1");
    }
    #[test]
    fn failed_ledger_send_advances_neither_version_nor_resume_boundary() {
        let mut t = delivery_turn();
        let (tx, rx) = mpsc::unbounded_channel();
        drop(rx);
        assert!(!t.send_input(
            &tx,
            &[ContentPart::text("V2 adds a constraint")],
            Some("V2".into()),
            Some((20, 200)),
            false
        ));
        t.record_last((21, 210));
        assert_eq!(t.ledger_version, "V1");
        assert_eq!(t.last, Some((10, 100)));
        assert_eq!((t.sent, t.taken), (0, 0));
        assert!(t.pending_inputs.is_empty());
        assert!(
            t.delivered_ledger_version().is_empty(),
            "uncertain delivery must resend fully"
        );
    }

    #[tokio::test]
    async fn closed_channel_before_take_keeps_delivery_pending_on_restart() {
        let mut t = delivery_turn();
        let (tx, rx) = mpsc::unbounded_channel();
        assert!(t.send_input(
            &tx,
            &[ContentPart::text("V2 adds a constraint")],
            Some("V2".into()),
            Some((20, 200)),
            false
        ));
        drop(rx); // enqueue succeeded, but neither stdin nor CLI acceptance did.
        t.record_last((21, 210));
        assert_eq!(t.ledger_version, "V1");
        assert_eq!(t.last, Some((10, 100)));
        let persisted = Link {
            seq: t.last.unwrap().0,
            ts: t.last.unwrap().1,
            ledger_version: t.delivered_ledger_version(),
            ..Default::default()
        };
        let resumed: Link =
            serde_json::from_str(&serde_json::to_string(&persisted).unwrap()).unwrap();
        assert!(resumed.ledger_version.is_empty());
        assert_eq!(resumed.seq, 10);
        assert_ne!(resumed.ledger_version, "V2");
    }

    #[tokio::test]
    async fn only_correlated_acceptance_promotes_ledger_and_boundary() {
        let mut t = delivery_turn();
        let (tx, mut rx) = mpsc::unbounded_channel();
        assert!(t.send_input(
            &tx,
            &[ContentPart::text("V2")],
            Some("V2".into()),
            Some((20, 200)),
            false
        ));
        let a = replay(&rx.recv().await.unwrap());
        assert!(t.send_input(
            &tx,
            &[ContentPart::text("V3")],
            Some("V3".into()),
            Some((30, 300)),
            false
        ));
        let b = replay(&rx.recv().await.unwrap());
        for invalid in [
            {
                let mut v = b.clone();
                v["message"] = a["message"].clone();
                v
            },
            {
                let mut v = a.clone();
                v["isSynthetic"] = json!(true);
                v
            },
            {
                let mut v = a.clone();
                v["parent_tool_use_id"] = json!("child");
                v
            },
            {
                let mut v = a.clone();
                v["message"]["content"][0]["text"] = json!("foreign");
                v
            },
            {
                let mut v = a.clone();
                v.as_object_mut().unwrap().remove("uuid");
                v
            },
            {
                let mut v = a.clone();
                v["uuid"] = json!("foreign");
                v
            },
        ] {
            t.accept_input(&invalid);
        }
        assert_eq!((t.sent, t.taken), (2, 0));
        assert_eq!(t.ledger_version, "V1");
        t.accept_input(&a);
        t.accept_input(&a); // duplicate must not consume V3.
        t.record_last((25, 250));
        assert_eq!((t.sent, t.taken), (2, 1));
        assert_eq!(t.last, Some((20, 200)));
        assert_eq!(t.ledger_version, "V2");
        assert!(t.delivered_ledger_version().is_empty());
        t.accept_input(&b);
        assert_eq!(t.ledger_version, "V3");
        assert_eq!(t.last, Some((30, 300)));
        assert_eq!((t.sent, t.taken), (2, 2));
        assert_eq!(t.delivered_ledger_version(), "V3");
        t.record_last((31, 310));
        assert_eq!(t.last, Some((31, 310)));
    }

    /// A big picture comes back scaled down: the message was still taken up,
    /// or its turn waits on it after the answer ("Waiting for its follow-up").
    #[tokio::test]
    async fn a_picture_echoed_scaled_down_still_counts_as_taken() {
        let mut t = delivery_turn();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let content = [
            ContentPart::text("why is that?"),
            ContentPart::Image {
                mime: "image/jpeg".into(),
                data: "QUFBQUFBQUFB".into(),
            },
        ];
        assert!(t.send_input(&tx, &content, Some("V2".into()), Some((20, 200)), false));
        let sent = replay(&rx.recv().await.unwrap());
        let mut scaled = sent.clone();
        scaled["message"]["content"][1]["source"]["data"] = json!("QkJC");
        // Its words and its pictures' places still have to match.
        for invalid in [
            {
                let mut v = scaled.clone();
                v["message"]["content"][0]["text"] = json!("something else");
                v
            },
            {
                let mut v = scaled.clone();
                v["message"]["content"].as_array_mut().unwrap().pop();
                v
            },
        ] {
            t.accept_input(&invalid);
        }
        assert_eq!((t.sent, t.taken), (1, 0));
        t.accept_input(&scaled);
        assert_eq!((t.sent, t.taken), (1, 1));
        assert_eq!(t.ledger_version, "V2");
    }

    /// A command comes back taken apart: its id counts then, for a message
    /// that was one. The work state before it doesn't count as told.
    #[tokio::test]
    async fn a_command_echoed_taken_apart_counts_as_taken() {
        for (text, taken) in [("/compact keep the names", 1), ("compact, please", 0)] {
            let mut t = delivery_turn();
            let (tx, mut rx) = mpsc::unbounded_channel();
            let content = [ContentPart::text("[A note]"), ContentPart::text(text)];
            assert!(t.send_input(&tx, &content, Some("V2".into()), Some((20, 200)), false));
            let mut echo = replay(&rx.recv().await.unwrap());
            let apart = "<command-name>/compact</command-name>\n<command-args>keep the names</command-args>";
            echo["message"]["content"][1]["text"] = json!(apart);
            let mut foreign = echo.clone();
            foreign["uuid"] = json!("another");
            t.accept_input(&foreign);
            assert_eq!(t.taken, 0, "{text}");
            t.accept_input(&echo);
            t.accept_input(&echo);
            assert_eq!(t.taken, taken, "{text}");
            assert_eq!(t.ledger_version, "V1", "{text}");
        }
    }

    #[tokio::test]
    async fn duplicate_acceptance_cannot_confirm_an_identical_second_message() {
        let mut t = delivery_turn();
        let (tx, mut rx) = mpsc::unbounded_channel();
        for i in [20, 30] {
            assert!(t.send_input(
                &tx,
                &[ContentPart::text("same message")],
                Some("V2".into()),
                Some((i, i * 10)),
                false
            ));
        }
        let first = replay(&rx.recv().await.unwrap());
        let second = replay(&rx.recv().await.unwrap());
        assert_eq!(first["message"], second["message"]);
        assert_ne!(first["uuid"], second["uuid"]);
        t.accept_input(&first);
        t.accept_input(&first);
        assert_eq!(t.taken, 1);
        assert_eq!(t.last, Some((20, 200)));
        assert!(t.delivered_ledger_version().is_empty());
        t.accept_input(&second);
        assert_eq!(t.taken, 2);
        assert_eq!(t.last, Some((30, 300)));
        assert_eq!(t.delivered_ledger_version(), "V2");
    }

    /// What the agent changed itself it isn't told again, but only when it
    /// knew the work state before and has read that its change is saved.
    #[tokio::test]
    async fn only_its_own_saved_changes_count_as_known_work_state() {
        let (engine, _home, rt) = super::super::test_support::engine().await;
        let mut t = delivery_turn();
        t.sid = rt.st.lock().info.id.clone();
        for (call, from, to, child, failed, known) in [
            ("its own", "V1", "V2", None, false, "V2"),
            ("a refused one", "V2", "V3", None, true, "V2"),
            ("its helper's", "V2", "V4", Some("helper"), false, "V2"),
            ("after its helper's", "V4", "V5", None, false, "V2"),
        ] {
            rt.st
                .lock()
                .ledger_steps
                .insert(call.into(), (from.into(), to.into()));
            t.open.push((call.into(), "mcp__tessera__task".into()));
            let done = json!({"type": "user", "parent_tool_use_id": child, "message": {"content": [
                {"type": "tool_result", "tool_use_id": call, "is_error": failed, "content": "Ledger saved."}]}});
            engine
                .0
                .claude_message(&rt, &mut t, done, None, &CancellationToken::new());
            assert_eq!(t.ledger_version, known, "{call}");
        }
        assert!(t.knows_ledger("V2") && !t.knows_ledger("V5"));
        // Told in full, it knows it by the time it reads the next message.
        let (tx, mut rx) = mpsc::unbounded_channel();
        let whole = [ContentPart::text("V5 in full")];
        assert!(t.send_input(&tx, &whole, Some("V5".into()), Some((20, 200)), false));
        assert!(t.knows_ledger("V5") && !t.knows_ledger("V2"));
        // Not if that message may never have arrived.
        t.input_uncertain = true;
        assert!(!t.knows_ledger("V5") && !t.knows_ledger("V2"));
        t.input_uncertain = false;
        t.accept_input(&replay(&rx.recv().await.unwrap()));
        assert_eq!(t.delivered_ledger_version(), "V5");
        // A short line carries no version: it confirms what was known.
        assert!(t.send_input(
            &tx,
            &[ContentPart::text("line")],
            None,
            Some((30, 300)),
            false
        ));
        t.accept_input(&replay(&rx.recv().await.unwrap()));
        assert_eq!(t.delivered_ledger_version(), "V5");
    }

    #[test]
    fn a_change_that_archived_something_is_told_in_full() {
        let before = TaskLedger {
            goal: "Ship it".into(),
            ..Default::default()
        };
        let mut after = before.clone();
        after.notes.push("One more".into());
        let (from, to) = own_step(Some(&before), &after).unwrap();
        assert_eq!(from, ledger_context(Some(&before)).0);
        assert_eq!(to, ledger_context(Some(&after)).0);
        let kept = tessera_proto::LedgerArchive {
            count: 1,
            artifact: "a".into(),
        };
        after.archived.insert("notes".into(), kept);
        assert_eq!(own_step(Some(&before), &after), None);
    }

    #[test]
    fn old_unconfirmed_link_versions_are_not_trusted() {
        let old: Link = serde_json::from_value(
            json!({"session":"cli", "owner":"fixture", "seq":10, "ts":100, "ledger_version":"V2"}),
        )
        .unwrap();
        assert!(old.ledger_version.is_empty());
        let confirmed = Link {
            ledger_version: "V1".into(),
            ..old
        };
        let json = serde_json::to_value(&confirmed).unwrap();
        assert_eq!(json["confirmed_ledger_version"], "V1");
        assert!(json.get("ledger_version").is_none());
        assert_eq!(
            serde_json::from_value::<Link>(json).unwrap().ledger_version,
            "V1"
        );
    }
    fn snapshot_ctx(engine: &Engine, rt: &Rt, cwd: &Path, seq: u64) -> ToolCtx {
        let (session_id, admission) = {
            let st = rt.st.lock();
            (st.info.id.clone(), engine.0.action_admission(&st))
        };
        ToolCtx {
            session_id,
            call_id: "snapshot-fixture".into(),
            admission,
            seq,
            cwd: cwd.into(),
            cancel: CancellationToken::new(),
            host: Arc::new(Host(engine.0.clone(), false)),
            progress: Arc::new(|_| {}),
            depth: 0,
            cleared: None,
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn hook_check_authorizes_the_opened_object_before_reading_swapped_bytes() {
        use std::io::Seek;
        use std::os::unix::fs::symlink;
        let (engine, home, rt) = super::super::test_support::engine().await;
        let project = tempfile::tempdir().unwrap();
        rt.st.lock().info.cwd = project.path().display().to_string();
        let ctx = snapshot_ctx(&engine, &rt, project.path(), 40);
        let protected = home.path().join("protected.txt");
        std::fs::write(&protected, "protected post-edit sentinel").unwrap();
        let path = project.path().join("edited.txt");
        std::fs::write(&path, "ordinary after edit").unwrap();
        let input = json!({"file_path": path, "new_string": "edit"});
        assert!(matches!(
            engine
                .0
                .claude_policy(&rt, &ctx.cwd, "Edit", &input, &json!({})),
            Policy::Allow
        ));
        std::fs::remove_file(&path).unwrap();
        symlink(&protected, &path).unwrap();
        let mut opened = crate::tools::file_object::Opened::open(&path).unwrap();
        assert!(crate::tools::files::authorized_opened_bytes(&opened, &ctx, MAX_SNAPSHOT).is_err());
        assert_eq!(opened.file.stream_position().unwrap(), 0);
        assert!(
            crate::tools::files::authorized_bytes(&path, &ctx, MAX_SNAPSHOT)
                .await
                .is_err()
        );
        std::fs::remove_file(&path).unwrap();
        std::fs::write(&path, "ordinary after edit").unwrap();
        assert_eq!(
            crate::tools::files::authorized_bytes(&path, &ctx, MAX_SNAPSHOT)
                .await
                .unwrap(),
            b"ordinary after edit"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn host_read_bridges_refuse_protected_symlinks_without_leaking_or_mutating() {
        use std::os::unix::fs::symlink;
        let (engine, home, rt) = super::super::test_support::engine().await;
        let project = tempfile::tempdir().unwrap();
        let ctx = snapshot_ctx(&engine, &rt, project.path(), 50);
        let protected = home.path().join("protected.txt");
        std::fs::write(&protected, "protected bridge sentinel").unwrap();
        let path = project.path().join("selected.txt");
        symlink(&protected, &path).unwrap();
        let registry = crate::tools::Registry::builtin();
        for (name, args) in [
            ("read", json!({"path":path})),
            ("whiteboard", json!({"action":"show","image_path":path})),
            ("note", json!({"action":"image","path":path})),
            (
                "edit",
                json!({"patch":format!("*** Begin Patch\n*** Update File: {}\n@@\n-protected bridge sentinel\n+changed\n*** End Patch",path.display())}),
            ),
        ] {
            let out = registry.get(name).unwrap().run(args, &ctx).await;
            assert!(
                out.is_error,
                "{name} unexpectedly accepted a protected target: {:?}",
                out.content
            );
            assert!(
                !serde_json::to_string(&out.content)
                    .unwrap()
                    .contains("protected bridge sentinel")
            );
        }
        let out = registry
            .get("grep")
            .unwrap()
            .run(
                json!({"path":project.path(),"pattern":"protected bridge sentinel"}),
                &ctx,
            )
            .await;
        assert!(
            !serde_json::to_string(&out.content)
                .unwrap()
                .contains("selected.txt:1:")
        );
        assert_eq!(
            std::fs::read_to_string(protected).unwrap(),
            "protected bridge sentinel"
        );
    }

    #[tokio::test]
    async fn appended_context_hides_values_in_indented_memory() {
        let (engine, _home, rt) = super::super::test_support::engine().await;
        let project = tempfile::tempdir().unwrap();
        std::fs::create_dir(project.path().join(".git")).unwrap();
        let value = "first-fixture-line\nsecond-fixture-line";
        engine.0.auth.set_secret("MEMORY_SAMPLE", value).unwrap();
        engine
            .0
            .memory
            .set(
                tessera_proto::MemoryTarget::Memory,
                &format!("Memory sample: {value}"),
            )
            .unwrap();
        std::fs::write(
            project.path().join("TESSERA.md"),
            format!("Project sample: {value}"),
        )
        .unwrap();
        let mut st = rt.st.lock();
        st.info.cwd = project.path().display().to_string();
        let prompt = engine.0.claude_context(&mut st, &[]);
        assert!(prompt.contains("Memory sample: [REDACTED]"));
        assert!(prompt.contains("Project sample: [REDACTED]"));
        assert!(!prompt.contains("second-fixture-line"));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn appended_project_skill_and_role_context_never_reads_protected_targets() {
        use std::os::unix::fs::symlink;
        let (engine, home, _rt) = super::super::test_support::engine().await;
        let project = tempfile::tempdir().unwrap();
        std::fs::create_dir(project.path().join(".git")).unwrap();
        let protected = home.path().join("protected.md");
        std::fs::write(&protected, "protected context sentinel").unwrap();
        symlink(&protected, project.path().join("AGENTS.md")).unwrap();
        assert!(
            !crate::prompt::project_context(project.path(), &engine.0.protected_paths())
                .contains("protected context sentinel")
        );
        let roles = project.path().join(".tessera/agents");
        std::fs::create_dir_all(&roles).unwrap();
        symlink(&protected, roles.join("bad.md")).unwrap();
        assert!(
            crate::agents::discover(
                project.path(),
                &project.path().join("user-roles"),
                &engine.0.protected_paths()
            )
            .iter()
            .all(|d| !d.prompt.contains("protected context sentinel"))
        );
        let skills = home.path().join("protected-skills/test");
        std::fs::create_dir_all(&skills).unwrap();
        std::fs::write(
            skills.join("SKILL.md"),
            "---\nname: protected\ndescription: protected context sentinel\n---\nbody",
        )
        .unwrap();
        let skillroot = project.path().join("skills");
        symlink(skills.parent().unwrap(), &skillroot).unwrap();
        assert!(
            crate::skills::discover_protected(
                &[(skillroot, "project".into())],
                &[],
                &engine.0.protected_paths()
            )
            .is_empty()
        );
    }
    #[cfg(unix)]
    #[tokio::test]
    async fn snapshot_authorizes_swapped_targets_before_reading_any_bytes() {
        use std::io::Seek;
        use std::os::unix::fs::symlink;

        let (engine, home, rt) = super::super::test_support::engine().await;
        let project = tempfile::tempdir().unwrap();
        rt.st.lock().info.cwd = project.path().display().to_string();
        // Only a stand-in under this throwaway Tessera store, never account files.
        let protected = home.path().join("notes.txt");
        std::fs::write(&protected, "protected snapshot sentinel").unwrap();
        for parent_swap in [false, true] {
            let work = project
                .path()
                .join(if parent_swap { "parent" } else { "final" });
            std::fs::create_dir(&work).unwrap();
            let path = work.join("notes.txt");
            std::fs::write(&path, "approved ordinary notes").unwrap();
            let ctx = snapshot_ctx(&engine, &rt, project.path(), 10);
            let input = json!({"file_path": path, "old_string": "notes", "new_string": "edit"});
            assert!(matches!(
                engine
                    .0
                    .claude_policy(&rt, &ctx.cwd, "Edit", &input, &json!({})),
                Policy::Allow
            ));
            // Deterministic policy/open interleaving: the checked pathname
            // now resolves to a protected object (final or directory link).
            if parent_swap {
                std::fs::rename(&work, project.path().join("saved-parent")).unwrap();
                symlink(home.path(), &work).unwrap();
            } else {
                std::fs::remove_file(&path).unwrap();
                symlink(&protected, &path).unwrap();
            }
            let mut opened = crate::tools::file_object::Opened::open(&path).unwrap();
            assert!(snapshot_opened_before_edit(&ctx, &path, &opened).is_err());
            assert_eq!(
                opened.file.stream_position().unwrap(),
                0,
                "protected bytes read before authorization"
            );
            assert!(snapshot_before_edit(&ctx, &path).is_err());
            assert!(
                engine
                    .0
                    .store
                    .snapshots_since(&ctx.session_id, 0)
                    .unwrap()
                    .is_empty()
            );
        }
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn snapshot_keeps_the_opened_object_when_its_path_is_replaced_or_moved() {
        use std::io::Seek;
        use std::os::unix::fs::symlink;

        let (engine, home, rt) = super::super::test_support::engine().await;
        let project = tempfile::tempdir().unwrap();
        let protected = home.path().join("protected.txt");
        std::fs::write(&protected, "protected snapshot sentinel").unwrap();
        for moved_to_store in [false, true] {
            let path = project.path().join(if moved_to_store {
                "moved.txt"
            } else {
                "replaced.txt"
            });
            std::fs::write(&path, "ordinary before edit").unwrap();
            let ctx = snapshot_ctx(&engine, &rt, project.path(), 20);
            let mut opened = crate::tools::file_object::Opened::open(&path).unwrap();
            crate::tools::files::authorize_file(&opened.path, &ctx, false).unwrap();
            let saved = if moved_to_store {
                home.path().join("moved.txt")
            } else {
                project.path().join("saved.txt")
            };
            std::fs::rename(&path, saved).unwrap();
            symlink(&protected, &path).unwrap();
            assert!(snapshot_opened_before_edit(&ctx, &path, &opened).is_err());
            assert_eq!(opened.file.stream_position().unwrap(), 0);
            assert!(
                engine
                    .0
                    .store
                    .snapshots_since(&ctx.session_id, 0)
                    .unwrap()
                    .is_empty()
            );
        }
    }

    #[tokio::test]
    async fn snapshot_preserves_regular_missing_oversized_and_cancelled_cases() {
        let (engine, home, rt) = super::super::test_support::engine().await;
        let project = tempfile::tempdir().unwrap();
        let ctx = snapshot_ctx(&engine, &rt, project.path(), 30);
        let path = project.path().join("ordinary.txt");
        let original = b"ordinary before edit\0binary";
        std::fs::write(&path, original).unwrap();
        snapshot_before_edit(&ctx, &path).unwrap();
        let new = project.path().join("new.txt");
        snapshot_before_edit(&ctx, &new).unwrap();
        let big = project.path().join("big.txt");
        std::fs::File::create(&big)
            .unwrap()
            .set_len(MAX_SNAPSHOT + 1)
            .unwrap();
        snapshot_before_edit(&ctx, &big).unwrap();
        // Missing protected destinations must not get even a deletion snapshot.
        assert!(snapshot_before_edit(&ctx, &home.path().join("missing.txt")).is_err());
        ctx.cancel.cancel();
        assert!(snapshot_before_edit(&ctx, &path).is_err());
        let snapshots = engine.0.store.snapshots_since(&ctx.session_id, 0).unwrap();
        assert_eq!(
            snapshots,
            vec![
                (path.to_string_lossy().into_owned(), Some(original.to_vec())),
                (new.to_string_lossy().into_owned(), None),
            ]
        );
    }
    #[cfg(unix)]
    fn swapped_launch_directory() -> (
        tempfile::TempDir,
        crate::tools::file_object::ProcessDirectory,
    ) {
        let temp = tempfile::tempdir().unwrap();
        let path = temp.path().join("selected");
        let outside = temp.path().join("outside");
        std::fs::create_dir(&path).unwrap();
        std::fs::create_dir(&outside).unwrap();
        std::fs::write(path.join("marker"), "checked").unwrap();
        std::fs::write(outside.join("marker"), "outside").unwrap();
        let directory = crate::tools::file_object::DirectoryScope::capture(&path)
            .unwrap()
            .open()
            .unwrap();
        std::fs::rename(&path, temp.path().join("saved")).unwrap();
        std::os::unix::fs::symlink(outside, path).unwrap();
        (temp, directory)
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn full_and_one_shot_claude_commands_work_in_both_namespace_lanes() {
        if crate::sandbox::test_mode("Claude full and one-shot shared entry").is_none() {
            return;
        }
        let temp = tempfile::tempdir().unwrap();
        let work = crate::platform::canonicalize(temp.path()).unwrap();
        std::fs::write(work.join("marker"), "checked").unwrap();
        let spec = (
            crate::sandbox::Spec {
                folders: vec![(work.clone(), true)],
                group: work.display().to_string(),
                ..Default::default()
            },
            true,
        );
        let directory = || crate::tools::file_object::ProcessDirectory::open(&work).unwrap();
        let mut proc = Proc::spawn(
            Path::new("/bin/sh"),
            "chat",
            &cc::Account::default(),
            vec![
                "-c".into(),
                "read init; cat marker; echo; read next; echo turn:$next".into(),
            ],
            directory(),
            Some(&spec),
            None,
            "initialize".into(),
            &[],
            false,
            "chat",
        )
        .unwrap();
        assert_eq!(
            tokio::time::timeout(std::time::Duration::from_secs(5), proc.lines.next_line())
                .await
                .unwrap()
                .unwrap()
                .as_deref(),
            Some("checked")
        );
        // An ordinary second message, not only launch/initialize.
        proc.wtx
            .as_ref()
            .unwrap()
            .send("normal-turn".into())
            .unwrap();
        assert_eq!(
            tokio::time::timeout(std::time::Duration::from_secs(5), proc.lines.next_line())
                .await
                .unwrap()
                .unwrap()
                .as_deref(),
            Some("turn:normal-turn")
        );
        assert!(proc.close().await.how.is_none());
        let (mut cmd, held) = claude_command(
            Path::new("/bin/sh"),
            &cc::Account::default(),
            vec!["-c".into(), "cat marker".into()],
            directory(),
            Some(&spec),
            &[],
            false,
            false,
        )
        .unwrap();
        let child = crate::platform::spawn(&mut cmd, crate::platform::Start::Agent).unwrap();
        let _held = held.after_spawn();
        let out = child.wait_with_output().await.unwrap();
        assert!(out.status.success());
        assert_eq!(out.stdout, b"checked");
    }

    /// A script in Claude Code's place, without a sandbox.
    #[cfg(unix)]
    fn speaks(script: &str, init: String) -> Proc {
        Proc::spawn(
            Path::new("/bin/sh"),
            "chat",
            &cc::Account::default(),
            vec!["-c".into(), script.into()],
            crate::tools::file_object::ProcessDirectory::open(&std::env::temp_dir()).unwrap(),
            None,
            None,
            init,
            &[],
            false,
            "chat",
        )
        .unwrap()
    }

    #[cfg(unix)]
    async fn next(proc: &mut Proc) -> Option<String> {
        let line = proc.lines.next_line();
        let line = tokio::time::timeout(std::time::Duration::from_secs(20), line);
        line.await.expect("silence").unwrap()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn long_lines_go_both_ways_at_once_and_its_input_closes() {
        let long = |c: &str| c.repeat(6 * 1024 * 1024);
        let mut proc = speaks("cat; echo over", long("a"));
        let wtx = proc.wtx.take().unwrap();
        wtx.send(long("b")).unwrap();
        drop(wtx);
        assert!(next(&mut proc).await == Some(long("a")));
        assert!(next(&mut proc).await == Some(long("b")));
        // The end of its input, then the end of its output.
        assert_eq!(next(&mut proc).await.as_deref(), Some("over"));
        assert_eq!(next(&mut proc).await, None);
        assert_eq!(proc.close().await.how, None);
    }

    /// It never read what it was sent, and what it said arrives whole.
    #[cfg(unix)]
    #[tokio::test]
    async fn an_answer_arrives_whole_and_its_end_is_noticed() {
        let long = "head -c 3000000 /dev/zero | tr '\\0' x; echo";
        for (end, how) in [("exit 3", "exit code 3"), ("kill -9 $$", "signal 9")] {
            let mut proc = speaks(&format!("{long}; {end}"), "y".repeat(3_000_000));
            // (The input is still open here, as in a turn.)
            tokio::time::sleep(std::time::Duration::from_millis(300)).await;
            assert_eq!(next(&mut proc).await.map(|l| l.len()), Some(3_000_000));
            let began = std::time::Instant::now();
            assert_eq!(next(&mut proc).await, None, "{end}");
            assert!(began.elapsed() < std::time::Duration::from_secs(2), "{end}");
            assert_eq!(proc.close().await.how.as_deref(), Some(how));
        }
    }

    /// Its own three sockets and nothing of Tessera's, and none can be opened
    /// again. What it says itself before it ends still arrives.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn what_it_starts_can_not_speak_for_it() {
        let _other = speaks("cat", "x".into());
        let mut proc = speaks(
            "for f in /proc/$$/fd/*; do readlink $f; done | grep -c socket:\n\
             (echo made-up > /proc/$$/fd/1) 2>/dev/null || echo refused\n\
             (echo made-up > /proc/$$/fd/2) 2>/dev/null || echo refused\n\
             (read x < /proc/$$/fd/0) 2>/dev/null || echo refused\n\
             read init; echo $init; echo 'Not logged in' >&2",
            "init".into(),
        );
        for want in ["3", "refused", "refused", "refused", "init"] {
            assert_eq!(next(&mut proc).await.as_deref(), Some(want));
        }
        assert_eq!(proc.close().await.stderr, "Not logged in\n");
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn claude_close_stops_spawn_owned_setsid_descendant() {
        if !crate::tools::bash::tests::cleanup_fixture(
            "engine::claude_code::tests::claude_close_stops_spawn_owned_setsid_descendant",
        ) {
            return;
        }
        let dir = tempfile::tempdir().unwrap();
        let mut proc = Proc::spawn(
            Path::new("/bin/sh"),
            "chat",
            &cc::Account::default(),
            vec![
                "-c".into(),
                "read init; setsid /bin/sleep 30 & echo $!; read finish || :".into(),
            ],
            crate::tools::file_object::ProcessDirectory::open(dir.path()).unwrap(),
            None,
            None,
            "initialize".into(),
            &[],
            false,
            "chat",
        )
        .unwrap();
        let leader = proc.child.id().unwrap() as i32;
        let descendant: i32 =
            tokio::time::timeout(std::time::Duration::from_secs(3), proc.lines.next_line())
                .await
                .unwrap()
                .unwrap()
                .unwrap()
                .parse()
                .unwrap();
        // Keep the leader unreaped and alive while the spawn-time observer
        // retains its setsid child; then close lets the fake exit politely.
        let its_own = || unsafe { (libc::getpgid(descendant), libc::getsid(descendant)) };
        for _ in 0..200 {
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
            if its_own() == (descendant, descendant) {
                break;
            }
        }
        assert_eq!(its_own(), (descendant, descendant));
        let ended = tokio::time::timeout(std::time::Duration::from_secs(12), proc.close())
            .await
            .unwrap();
        assert!(
            ended.how.is_none(),
            "fake did not exit politely: {:?}",
            ended.how
        );
        crate::tools::bash::tests::reaped_disappearance(&[leader, descendant]);
    }
    /// As in its own terminal: what was let go of on purpose runs on when it
    /// is closed because nobody needs it. All else of it ends, and Stop ends
    /// that too, also while it is being closed.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn what_it_let_go_of_runs_on_until_it_is_stopped() {
        if !crate::tools::bash::tests::cleanup_fixture(
            "engine::claude_code::tests::what_it_let_go_of_runs_on_until_it_is_stopped",
        ) {
            return;
        }
        let runs = |pid: i32| {
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
            stat.rsplit(')')
                .next()
                .is_some_and(|s| !s.is_empty() && !s.starts_with(" Z"))
        };
        let gone = async |pid: i32| {
            for _ in 0..200 {
                if !runs(pid) {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
            false
        };
        // Its shell is over, so the first is nobody's; the second is its own.
        // (Without groups it has to be seen while that shell runs.)
        let script = "read init; sh -c 'nohup setsid sleep 3041 >/dev/null 2>&1 & echo $!; sleep 1'; \
            setsid sleep 3042 & echo $!; read finish || :";
        for how in ["kept", "stopped later", "stopped meanwhile", "closed"] {
            let mut proc = speaks(script, "init".into());
            let mut pid = async || -> i32 { next(&mut proc).await.unwrap().parse().unwrap() };
            let (let_go, own) = (pid().await, pid().await);
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert!(runs(let_go) && runs(own), "{how}");
            let procs = ClaudeProcs::default();
            if how == "closed" {
                proc.close().await;
                assert!(gone(let_go).await && gone(own).await, "{how}");
                continue;
            }
            if how == "stopped meanwhile" {
                let left = procs.left.clone();
                let closing = tokio::spawn(async move { close_quietly(proc, "c", &left).await });
                while procs.left.lock().closing.is_empty() {
                    tokio::task::yield_now().await;
                }
                procs.end_left("other");
                procs.end_left("c");
                closing.await.unwrap();
                assert!(gone(let_go).await && gone(own).await, "{how}");
                continue;
            }
            assert!(close_quietly(proc, "c", &procs.left).await.how.is_none());
            assert!(gone(own).await, "{how}");
            procs.end_left("other");
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert!(runs(let_go), "{how}");
            if how == "kept" {
                // Over by itself, it is forgotten with the next one closed.
                unsafe { libc::kill(let_go, libc::SIGKILL) };
                assert!(gone(let_go).await);
                close_quietly(speaks("read init", "init".into()), "d", &procs.left).await;
                assert!(procs.left.lock().trees.is_empty());
            } else {
                procs.end_left("c");
                assert!(gone(let_go).await, "{how}");
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn full_claude_launcher_enters_the_verified_object_after_a_name_swap() {
        let (temp, directory) = swapped_launch_directory();
        let mut proc = Proc::spawn(
            Path::new("/bin/sh"),
            "chat",
            &cc::Account::default(),
            vec![
                "-c".into(),
                "read init; cat marker; printf original > launched".into(),
            ],
            directory,
            None,
            None,
            "initialize".into(),
            &[],
            false,
            "chat",
        )
        .unwrap();
        assert_eq!(
            tokio::time::timeout(std::time::Duration::from_secs(5), proc.lines.next_line())
                .await
                .unwrap()
                .unwrap()
                .as_deref(),
            Some("checked")
        );
        assert!(proc.close().await.how.is_none());
        assert_eq!(
            std::fs::read_to_string(temp.path().join("saved/launched")).unwrap(),
            "original"
        );
        assert!(!temp.path().join("outside/launched").exists());
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn one_shot_claude_launcher_enters_the_verified_object_after_a_name_swap() {
        let (temp, directory) = swapped_launch_directory();
        let (mut cmd, _held) = claude_command(
            Path::new("/bin/sh"),
            &cc::Account::default(),
            vec!["-c".into(), "cat marker; printf original > launched".into()],
            directory,
            None,
            &[],
            false,
            false,
        )
        .unwrap();
        let out = crate::platform::spawn(&mut cmd, crate::platform::Start::Agent)
            .unwrap()
            .wait_with_output()
            .await
            .unwrap();
        assert!(out.status.success());
        assert_eq!(String::from_utf8_lossy(&out.stdout), "checked");
        assert_eq!(
            std::fs::read_to_string(temp.path().join("saved/launched")).unwrap(),
            "original"
        );
        assert!(!temp.path().join("outside/launched").exists());
    }

    #[tokio::test]
    async fn plan_and_explore_bridge_calls_cannot_change_machines_or_rename() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let project = tempfile::tempdir().unwrap();
        std::fs::write(
            project.path().join("Cargo.toml"),
            "[package]\nname = \"actor\"\nversion = \"0.1.0\"\n",
        )
        .unwrap();
        rt.st.lock().info.cwd = project.path().display().to_string();
        let (node, _events) = engine.node_conn("actor-machine");
        engine
            .node_request(
                Request::NodeHello {
                    name: "Fixture".into(),
                    os: "linux".into(),
                    version: "fixture".into(),
                    scope: tessera_proto::MachineScope {
                        commands: true,
                        ..Default::default()
                    },
                    generation: 1,
                    sandbox: String::new(),
                    sandbox_ok: false,
                    home: None,
                    computer: None,
                    host: None,
                    features: None,
                    guard_key: None,
                },
                &node,
            )
            .await
            .unwrap();
        let mut cfg = crate::config::LspConfig::default();
        let there = std::env::current_exe().unwrap().display().to_string();
        cfg.command.insert("rust".into(), vec![there]);
        *engine.0.lsp.write() = Some(crate::lsp::LspManager::with_spawner(
            cfg,
            Box::new(|_, _, _| Err("fixture must not start an LSP".into())),
        ));
        engine
            .0
            .registry
            .write()
            .add(Arc::new(crate::tools::lsp::Lsp));
        rt.st.lock().internal.lsp = true;
        for actor in [
            json!({"agent_type":"Plan"}),
            json!({"agent_type":"Explore"}),
            json!({"permission_mode":"plan"}),
        ] {
            for (name, args) in [
                ("machines", json!({"action":"run", "command":"true"})),
                (
                    "lsp",
                    json!({"action":"rename", "path":"example.rs", "line":1, "symbol":"old", "new_name":"new"}),
                ),
            ] {
                let (mut turn, cwd) = {
                    let st = rt.st.lock();
                    let cwd = PathBuf::from(&st.info.cwd);
                    (
                        Turn::new(
                            st.info.id.clone(),
                            st.info.model.clone(),
                            cwd.clone(),
                            PermissionMode::Auto,
                            None,
                        ),
                        cwd,
                    )
                };
                let tools = engine.0.claude_bridge_tools(&rt.st.lock());
                assert!(tools.iter().any(|tool| tool.name == name), "{name}");
                turn.bridge = Some(Bridge {
                    done: Default::default(),
                    cancel: CancellationToken::new(),
                    pending: Default::default(),
                });
                turn.open.push(("actor-call".into(), name.into()));
                let mut hook = actor.clone();
                hook["tool_name"] = json!(format!("mcp__tessera__{name}"));
                hook["input"] = args.clone();
                let input = Some(crate::util::json_digest(&args));
                turn.policy_hooks
                    .insert("actor-call".into(), Arc::new(PolicyHook::of(&hook, input)));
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
                let (tx, mut rx) = mpsc::unbounded_channel();
                engine.0.claude_mcp(&rt, &mut turn, "request".into(), &json!({"server_name": cc::SERVER, "message": {"id":1, "method":"tools/call", "params": {"name":name, "arguments":args, "_meta":{"claudecode/toolUseId":"actor-call"}}}}), Some(&tx));
                let line = tokio::time::timeout(std::time::Duration::from_secs(3), rx.recv())
                    .await
                    .unwrap()
                    .unwrap();
                let reply: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(
                    reply.pointer("/response/response/mcp_response/result/isError"),
                    Some(&json!(true)),
                    "{reply}"
                );
                assert!(line.contains("read-only"), "{line}");
            }
        }
    }

    #[tokio::test]
    async fn read_only_actor_floor_reaches_mixed_tool_dispatch() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let project = tempfile::tempdir().unwrap();
        rt.st.lock().info.cwd = project.path().display().to_string();
        let sid = rt.st.lock().info.id.clone();
        let host = Host(engine.0.clone(), true);
        assert_eq!(host.permission(&sid), PermissionMode::ReadOnly);
        assert_eq!(rt.st.lock().info.permission, PermissionMode::Auto);
        assert!(
            host.note_save(&sid, None, "Fixture", "Plain note".into(), None)
                .unwrap_err()
                .contains("read-only")
        );
        assert!(
            host.note_picture_put(&sid, b"fixture")
                .unwrap_err()
                .contains("read-only")
        );
        for req in [
            json!({"agent_type":"Plan"}),
            json!({"agent_type":"Explore"}),
            json!({"permission_mode":"plan"}),
        ] {
            assert!(actor_is_read_only(&req));
            for (tool, args) in [
                (
                    Arc::new(crate::tools::machines::Machines) as Arc<dyn crate::tools::Tool>,
                    json!({"action":"run", "command":"true"}),
                ),
                (
                    Arc::new(crate::tools::note::Note) as Arc<dyn crate::tools::Tool>,
                    json!({"action":"create", "title":"Fixture", "content":"Plain note"}),
                ),
                (
                    Arc::new(crate::tools::meta::MemoryTool) as Arc<dyn crate::tools::Tool>,
                    json!({"action":"add", "target":"user", "content":"Prefers plain notes"}),
                ),
                (
                    Arc::new(crate::tools::meta::SkillManage) as Arc<dyn crate::tools::Tool>,
                    json!({"action":"create", "name":"fixture"}),
                ),
                (
                    Arc::new(crate::tools::meta::Schedule) as Arc<dyn crate::tools::Tool>,
                    json!({"action":"end"}),
                ),
                (
                    Arc::new(crate::tools::settings::Settings) as Arc<dyn crate::tools::Tool>,
                    json!({"action":"set", "key":"memory.enabled", "value":false}),
                ),
                (
                    Arc::new(crate::tools::lsp::Lsp) as Arc<dyn crate::tools::Tool>,
                    json!({"action":"rename", "path":"example.rs", "line":1, "symbol":"old", "new_name":"new"}),
                ),
            ] {
                let out = engine
                    .0
                    .execute_tool_ext(
                        &rt,
                        tool,
                        "actor-call",
                        args,
                        0,
                        &CancellationToken::new(),
                        false,
                        actor_is_read_only(&req),
                    )
                    .await;
                assert!(out.is_error);
                assert!(plain_text(&out.content).contains("read-only"), "{out:?}");
            }
        }
        let out = engine
            .0
            .execute_tool_ext(
                &rt,
                Arc::new(crate::tools::machines::Machines),
                "read-call",
                json!({"action":"list"}),
                0,
                &CancellationToken::new(),
                false,
                true,
            )
            .await;
        assert!(!out.is_error, "{out:?}");
        // A parent's read-only setting cannot be widened by an ordinary actor.
        rt.st.lock().info.permission = PermissionMode::ReadOnly;
        assert_eq!(
            Host(engine.0.clone(), false).permission(&sid),
            PermissionMode::ReadOnly
        );
    }

    #[test]
    fn lite_background_count_includes_calls_without_task_ids_and_wakeups() {
        let mut t = Turn::new(
            "s".into(),
            "claude-code/opus".parse().unwrap(),
            PathBuf::from("/tmp"),
            PermissionMode::Auto,
            None,
        );
        for n in 0..11 {
            t.agents.insert(
                format!("call-{n}"),
                AgentRun {
                    background: true,
                    ..Default::default()
                },
            );
        }
        assert_eq!(t.background_count(), 11);
        // The task event may omit its background flag, or arrive later.
        t.tasks.insert("agent-task".into(), ("call-0".into(), true));
        t.tasks
            .insert("bash-task".into(), ("bash-call".into(), true));
        t.tasks
            .insert("monitor-task".into(), ("monitor-call".into(), true));
        t.crons = 2;
        assert_eq!(t.background_count(), 15); // no duplicate agent count
        t.tasks.clear();
        t.crons = 0;
        for a in t.agents.values_mut() {
            a.done = true;
        }
        assert_eq!(t.background_count(), 0);
    }
    fn lite_turn(sid: String) -> Turn {
        Turn::new(
            sid,
            "claude-code/opus".parse().unwrap(),
            PathBuf::from("/tmp"),
            PermissionMode::Auto,
            None,
        )
    }

    /// A finished call can wait for its message's end before it is in the
    /// transcript, with no stream open and no other call at work. It runs:
    /// a message of the user's must not take its place like a thought's.
    #[test]
    fn a_finished_call_is_no_thought_before_it_is_in_the_transcript() {
        let mut t = lite_turn("s".into());
        t.between = true;
        assert_eq!(t.doing(), Doing::Thinking);
        t.pending = Some(Pending {
            id: "msg".into(),
            parts: vec![AssistantPart::Text {
                text: "Looking it up.".into(),
            }],
            ..Default::default()
        });
        assert_eq!(t.doing(), Doing::Thinking);
        t.pending
            .as_mut()
            .unwrap()
            .parts
            .push(AssistantPart::ToolCall {
                id: "call".into(),
                name: "WebFetch".into(),
                arguments: json!({"url": "https://example.com"}),
            });
        assert_eq!(t.doing(), Doing::Acting);
    }

    #[test]
    fn lite_result_identities_aliases_and_terminal_replay_are_canonical() {
        for name in ["Agent", "Task", "Monitor", "Bash", "PowerShell"] {
            let mut t = lite_turn("s".into());
            if cc::is_agent(name) {
                t.agents.insert(
                    "call".into(),
                    AgentRun {
                        requested_background: true,
                        ..Default::default()
                    },
                );
                assert_eq!(t.background_count(), 0, "request alone is not launch");
            }
            t.background_result(
                "call",
                name,
                &json!({"tool_use_result":{"agentId":"agent", "backgroundTaskId":"task"}}),
                false,
            );
            t.link_background("task".into(), String::new(), false);
            assert_eq!(
                t.tasks["task"],
                ("call".into(), true),
                "missing flag/call preserves known identity"
            );
            assert_eq!(t.background_count(), 1, "aliases count once");
            t.finished = true;
            assert!(t.finish_background(Some("task"), None));
            assert!(t.carry_on_expected);
            if let Some(a) = t.agents.get_mut("call") {
                a.done = true;
            }
            t.retire_agents();
            assert_eq!(t.background_count(), 0);
            t.carry_on_expected = false;
            assert!(!t.finish_background(Some("task"), None));
            t.link_background("task".into(), "call".into(), true);
            t.link_background("late-alias".into(), "call".into(), true);
            t.background_result(
                "call",
                name,
                &json!({"tool_use_result":{"backgroundTaskId":"task"}}),
                false,
            );
            assert_eq!(
                t.background_count(),
                0,
                "late start/result cannot resurrect work"
            );
            assert!(
                !t.carry_on_expected,
                "duplicate completion cannot extend grace"
            );
        }
    }

    #[tokio::test]
    async fn lite_rejected_background_agent_saves_error_then_retires() {
        let (engine, _home, rt) = super::super::test_support::engine().await;
        for started in [false, true] {
            let mut t = lite_turn(rt.st.lock().info.id.clone());
            engine.0.claude_agent_start(
                &rt,
                &mut t,
                "rejected",
                &json!({"run_in_background":true}),
            );
            let child = t.agents["rejected"]
                .child
                .as_ref()
                .unwrap()
                .st
                .lock()
                .info
                .id
                .clone();
            t.open.push(("rejected".into(), "Agent".into()));
            if started {
                t.link_background("task".into(), "rejected".into(), true);
            }
            engine.0.claude_message(&rt, &mut t, json!({"type":"user", "message":{"content":[{"type":"tool_result","tool_use_id":"rejected","is_error":true,"content":"denied before launch"}]}}), None, &CancellationToken::new());
            assert!(t.agents.is_empty() && t.tasks.is_empty());
            assert_eq!(t.background_count(), 0);
            assert_eq!(
                engine
                    .0
                    .store
                    .get_session(&child)
                    .unwrap()
                    .unwrap()
                    .0
                    .status,
                SessionStatus::Error
            );
        }
    }

    #[tokio::test]
    async fn lite_repeated_wakeup_helper_cycles_retire_saved_state_and_keep_terminal_ids() {
        let (engine, _home, rt) = super::super::test_support::engine().await;
        let mut t = lite_turn(rt.st.lock().info.id.clone());
        for n in 0..512 {
            let call = format!("cycle-{n}");
            let task = format!("task-{n}");
            t.crons = 1;
            engine
                .0
                .claude_agent_start(&rt, &mut t, &call, &json!({"run_in_background":true}));
            let child = t.agents[&call]
                .child
                .as_ref()
                .unwrap()
                .st
                .lock()
                .info
                .id
                .clone();
            t.call_args
                .insert(call.clone(), json!({"run_in_background":true}));
            t.calls.insert(call.clone(), n as u64);
            t.background_result(
                &call,
                "Agent",
                &json!({"tool_use_result":{"agentId":task}}),
                false,
            );
            assert_eq!(t.background_count(), 2);
            engine.0.claude_system(
                &rt,
                &mut t,
                &json!({"subtype":"task_notification","task_id":task,"status":"completed"}),
                None,
            );
            assert_eq!(
                engine
                    .0
                    .store
                    .get_session(&child)
                    .unwrap()
                    .unwrap()
                    .0
                    .status,
                SessionStatus::Idle
            );
            t.crons = 0;
            assert!(
                t.agents.is_empty()
                    && t.tasks.is_empty()
                    && t.call_args.is_empty()
                    && t.calls.is_empty()
            );
            assert!(t.terminal_background.contains(&call));
            assert!(t.terminal_background.contains(&task));
            assert_eq!(t.background_count(), 0);
        }
        assert_eq!(t.terminal_background.len(), 1024);
        for n in 0..1024 {
            t.background_result(&format!("unrelated-{n}"), "Read", &Value::Null, false);
        }
        assert!(t.terminal_background.contains("cycle-0"));
        assert!(t.terminal_background.contains("task-0"));
        t.link_background("task-0".into(), "cycle-0".into(), true);
        t.background_result(
            "cycle-0",
            "Agent",
            &json!({"tool_use_result":{"backgroundTaskId":"task-0","agentId":"late-alias"}}),
            false,
        );
        assert!(t.terminal_background.contains("late-alias"));
        assert_eq!(t.background_count(), 0);
        assert!(!t.retain_background());
        assert!(t.tasks.is_empty());
    }

    #[tokio::test]
    async fn lite_foreground_agent_id_is_correlation_not_background_launch() {
        let (engine, _home, rt) = super::super::test_support::engine().await;
        for (name, started) in [
            ("Agent", false),
            ("Agent", true),
            ("Task", false),
            ("Task", true),
        ] {
            let mut t = lite_turn(rt.st.lock().info.id.clone());
            engine.0.claude_agent_start(
                &rt,
                &mut t,
                "foreground",
                &json!({"run_in_background":false}),
            );
            let child = t.agents["foreground"]
                .child
                .as_ref()
                .unwrap()
                .st
                .lock()
                .info
                .id
                .clone();
            t.open.push(("foreground".into(), name.into()));
            t.call_args
                .insert("foreground".into(), json!({"run_in_background":false}));
            t.calls.insert("foreground".into(), 1);
            if started {
                engine.0.claude_system(&rt, &mut t, &json!({"subtype":"task_started","task_id":"foreground-task","tool_use_id":"foreground","is_backgrounded":false}), None);
                assert_eq!(t.tasks["foreground-task"], ("foreground".into(), false));
                assert!(!t.agents["foreground"].background);
            }
            engine.0.claude_message(&rt, &mut t, json!({"type":"user","tool_use_result":{"agentId":"foreground-id"},"message":{"content":[{"type":"tool_result","tool_use_id":"foreground","content":"done"}]}}), None, &CancellationToken::new());
            assert_eq!(t.background_count(), 0);
            assert!(!t.retain_background());
            assert!(t.agents.is_empty() && t.tasks.is_empty());
            assert!(t.call_args.is_empty() && t.calls.is_empty());
            assert!(t.terminal_background.contains("foreground-id"));
            if started {
                assert!(t.terminal_background.contains("foreground-task"));
            }
            assert_eq!(
                engine
                    .0
                    .store
                    .get_session(&child)
                    .unwrap()
                    .unwrap()
                    .0
                    .status,
                SessionStatus::Idle
            );
        }
    }

    #[tokio::test]
    async fn dropped_claude_turn_interrupts_its_unfinished_agent() {
        let (engine, _home, rt) = super::super::test_support::engine().await;
        let mut t = lite_turn(rt.st.lock().info.id.clone());
        engine
            .0
            .claude_agent_start(&rt, &mut t, "abandoned", &json!({"run_in_background":true}));
        let child = t.agents["abandoned"].child.as_ref().unwrap().clone();
        assert_eq!(child.st.lock().info.status, SessionStatus::Running);
        drop(t);
        assert_eq!(child.st.lock().info.status, SessionStatus::Interrupted);
    }

    #[tokio::test]
    async fn lite_task_only_completion_before_launch_result_terminalizes_all_aliases() {
        let (engine, _home, rt) = super::super::test_support::engine().await;
        for alias in [false, true] {
            let mut t = lite_turn(rt.st.lock().info.id.clone());
            engine
                .0
                .claude_agent_start(&rt, &mut t, "pending", &json!({"run_in_background":true}));
            let child = t.agents["pending"]
                .child
                .as_ref()
                .unwrap()
                .st
                .lock()
                .info
                .id
                .clone();
            t.open.push(("pending".into(), "Agent".into()));
            // Neither a start nor a call correlation has reached Tessera yet.
            engine.0.claude_system(
                &rt,
                &mut t,
                &json!({"subtype":if alias { "task_updated" } else { "task_notification" },"task_id":"early-task","status":"completed"}),
                None,
            );
            assert!(t.retain_background(), "pending call is not correlated yet");
            let mut result = json!({"backgroundTaskId":"early-task"});
            if alias {
                result["agentId"] = json!("distinct-agent-alias");
            }
            engine.0.claude_message(&rt, &mut t, json!({"type":"user","tool_use_result":result,"message":{"content":[{"type":"tool_result","tool_use_id":"pending","content":"Launched"}]}}), None, &CancellationToken::new());
            assert_eq!(t.background_count(), 0);
            assert!(!t.retain_background());
            assert!(t.agents.is_empty() && t.tasks.is_empty());
            assert!(t.terminal_background.contains("early-task"));
            assert!(t.terminal_background.contains("pending"));
            if alias {
                assert!(t.terminal_background.contains("distinct-agent-alias"));
                t.link_background("distinct-agent-alias".into(), "new-call".into(), true);
                assert!(t.terminal_background.contains("new-call"));
            }
            assert!(t.tasks.is_empty());
            assert_eq!(
                engine
                    .0
                    .store
                    .get_session(&child)
                    .unwrap()
                    .unwrap()
                    .0
                    .status,
                SessionStatus::Idle
            );
        }
    }

    #[tokio::test]
    async fn lite_terminal_start_ends_pending_agent_without_waiting_for_a_launch_result() {
        let (engine, _home, rt) = super::super::test_support::engine().await;
        let mut t = lite_turn(rt.st.lock().info.id.clone());
        engine
            .0
            .claude_agent_start(&rt, &mut t, "pending", &json!({"run_in_background":true}));
        let child = t.agents["pending"]
            .child
            .as_ref()
            .unwrap()
            .st
            .lock()
            .info
            .id
            .clone();
        t.open.push(("pending".into(), "Agent".into()));
        engine.0.claude_system(
            &rt,
            &mut t,
            &json!({"subtype":"task_notification","task_id":"early-task","status":"completed"}),
            None,
        );
        engine.0.claude_system(&rt, &mut t, &json!({"subtype":"task_started","task_id":"early-task","tool_use_id":"pending","is_backgrounded":true}), None);
        assert_eq!(t.background_count(), 0);
        assert!(!t.retain_background());
        assert!(t.tasks.is_empty());
        assert!(t.agents["pending"].done);
        assert!(t.terminal_background.contains("pending"));
        assert_ne!(
            engine
                .0
                .store
                .get_session(&child)
                .unwrap()
                .unwrap()
                .0
                .status,
            SessionStatus::Running
        );
    }

    #[tokio::test(start_paused = true)]
    async fn lite_unresolved_background_request_retains_without_confirmed_count_until_the_cap() {
        let mut t = lite_turn("s".into());
        t.agents.insert(
            "pending".into(),
            AgentRun {
                requested_background: true,
                ..Default::default()
            },
        );
        assert_eq!(t.background_count(), 0);
        assert!(t.retain_background());
        assert!(!gone_quiet(t.retain_background(), BACKGROUND_MAX, false));
        let mut wait = BackgroundWait::default();
        wait.start();
        tokio::time::advance(BACKGROUND_MAX).await;
        assert_eq!(wait.tick(false), BackgroundTick::Expired);
        t.finish_background(None, Some("pending"));
        assert!(!t.retain_background());
    }

    #[tokio::test]
    async fn lite_only_parent_rosters_end_wakeup_wait_and_grace_is_ten_minutes() {
        let (engine, _home, rt) = super::super::test_support::engine().await;
        let mut t = lite_turn(rt.st.lock().info.id.clone());
        let (tx, _rx) = mpsc::unbounded_channel();
        t.crons = 1;
        t.finished = true;
        engine.0.claude_hook(&rt, &mut t, "child".into(), &json!({"callback_id":cc::HOOK_STOP,"input":{"stop_hook_active":true,"agent_id":"child","session_crons":[]}}), Some(&tx));
        assert_eq!(t.crons, 1);
        assert!(!t.carry_on_expected);
        let parent = json!({"callback_id":cc::HOOK_STOP,"input":{"stop_hook_active":true,"session_crons":[]}});
        engine
            .0
            .claude_hook(&rt, &mut t, "parent".into(), &parent, Some(&tx));
        assert_eq!(t.crons, 0);
        assert!(t.carry_on_expected);
        assert!(!gone_quiet(
            false,
            Duration::from_secs(599),
            t.carry_on_expected
        ));
        assert!(gone_quiet(
            false,
            Duration::from_secs(600),
            t.carry_on_expected
        ));
        t.carry_on_expected = false;
        engine
            .0
            .claude_hook(&rt, &mut t, "replay".into(), &parent, Some(&tx));
        assert!(!t.carry_on_expected, "zero-to-zero is not a new completion");
    }

    /// A helper works for hours without a word in its chat, which counts as
    /// getting on all the same.
    #[tokio::test]
    async fn a_helper_that_gets_on_is_its_chat_getting_on() {
        let (engine, _home, rt) = super::super::test_support::engine().await;
        let helper = {
            let st = rt.st.lock();
            let title = Some("Its own".into());
            let made = engine.0.create_session(
                None,
                None,
                title,
                SessionKind::Subagent,
                Some(&st),
                None,
                None,
            );
            made.unwrap()
        };
        engine.0.set_status(&helper, SessionStatus::Running);
        tokio::time::pause();
        tokio::time::advance(Duration::from_secs(3600)).await;
        let now = tokio::time::Instant::now();
        assert!(engine.0.last_moved(&rt) < now);
        {
            // Whoever holds the chat meanwhile keeps no helper waiting.
            let _busy = rt.st.lock();
            engine.0.notice(&helper, NoticeLevel::Info, "One step on.");
        }
        assert_eq!(engine.0.last_moved(&rt), now);
    }

    #[tokio::test(start_paused = true)]
    async fn stale_context_does_not_bypass_background_expiry() {
        let mut wait = BackgroundWait::default();
        wait.start();
        assert_eq!(wait.tick(false), BackgroundTick::Current);
        assert_eq!(wait.tick(true), BackgroundTick::Stale);
        tokio::time::advance(BACKGROUND_MAX).await;
        assert_eq!(wait.tick(true), BackgroundTick::Expired);
        assert_eq!(wait.tick(false), BackgroundTick::Expired);
    }

    /// What broke an overnight run: its turn ended with subagents working,
    /// a background command finished after a few minutes and Claude Code
    /// carried on by itself; 15 minutes after the first end Tessera closed
    /// its input mid-work, and every approval after that failed.
    #[tokio::test(start_paused = true)]
    async fn the_wait_starts_over_when_claude_code_carries_on() {
        let min = |m: u64| std::time::Duration::from_secs(m * 60);
        let mut w = BackgroundWait::default();
        w.start();
        tokio::time::advance(min(5)).await;
        // Subagent chatter doesn't count as carrying on.
        assert!(!w.heard(&json!({"type": "assistant", "parent_tool_use_id": "toolu_ag"})));
        assert!(!w.heard(&json!({"type": "system", "subtype": "task_notification"})));
        assert!(w.waiting());
        // Its own turn again: busy, not waiting.
        assert!(w.heard(&json!({"type": "assistant", "parent_tool_use_id": null})));
        assert!(!w.waiting());
        tokio::time::advance(min(30)).await;
        assert!(!w.expired(), "never closed while it works");
        // That part ends with work still running: the clock starts over.
        w.start();
        // An hour-long upgrade or build is no reason to close its input
        // (a 15-minute limit broke an upgrade's follow-up).
        tokio::time::advance(min(60)).await;
        assert!(!w.expired());
        tokio::time::advance(min(11 * 60)).await;
        assert!(w.expired(), "half a day at most");
        // Only the first end of a wait counts.
        let mut w = BackgroundWait::default();
        w.start();
        tokio::time::advance(min(6 * 60)).await;
        w.start();
        tokio::time::advance(min(6 * 60)).await;
        assert!(w.expired());
    }

    /// Right after the background work it waited for ended, Claude Code takes
    /// its turn up again; a slow first answer (a cold cache after an hour's
    /// build) must not read as the end of its run: its kept process would
    /// otherwise take that turn up outside the run.
    #[test]
    fn a_slow_start_after_background_work_is_not_the_end_of_the_run() {
        let s = std::time::Duration::from_secs;
        assert!(!gone_quiet(true, s(3600), false), "work left");
        assert!(!gone_quiet(false, s(10), false));
        assert!(gone_quiet(false, s(20), false));
        assert!(!gone_quiet(false, s(45), true), "it is about to carry on");
        assert!(!gone_quiet(false, s(9 * 60), true));
        assert!(gone_quiet(false, s(10 * 60), true), "not for ever");
    }

    /// A kept process's lines between turns: questions get Tessera's own
    /// plain refusal (never a Stop); its own turn is work for the chat.
    #[test]
    fn a_kept_process_hands_its_own_turn_over() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let ask = json!({"type": "control_request", "request_id": "p1",
            "request": {"subtype": "can_use_tool", "tool_name": "Bash", "input": {}}});
        assert_eq!(parked_line(&ask, Some(&tx)), ParkedLine::Quiet);
        let answer: Value = serde_json::from_str(&rx.try_recv().unwrap()).unwrap();
        assert_eq!(answer["response"]["response"]["behavior"], "deny");
        assert_eq!(answer["response"]["response"]["interrupt"], false);
        assert!(
            answer["response"]["response"]["message"]
                .as_str()
                .unwrap()
                .contains("no active turn")
        );
        for work in [
            json!({"type": "system", "subtype": "init", "session_id": "s"}),
            json!({"type": "stream_event", "parent_tool_use_id": null, "event": {"type": "message_start"}}),
            json!({"type": "assistant", "parent_tool_use_id": null, "message": {"content": []}}),
        ] {
            assert_eq!(parked_line(&work, Some(&tx)), ParkedLine::Work, "{work}");
        }
        for quiet in [
            json!({"type": "system", "subtype": "task_notification", "task_id": "t"}),
            json!({"type": "assistant", "parent_tool_use_id": "toolu_ag", "message": {}}),
            json!({"type": "rate_limit_event"}),
            json!({"type": "user", "isReplay": true, "isSynthetic": true, "message": {}}),
            json!({"type": "user", "isReplay": true, "message": {}}),
        ] {
            assert_eq!(parked_line(&quiet, Some(&tx)), ParkedLine::Quiet, "{quiet}");
        }
        assert!(rx.try_recv().is_err());
    }

    fn entry(seq: u64, body: EntryBody) -> Entry {
        Entry {
            client_id: None,
            seq,
            ts: seq,
            body,
        }
    }

    fn user(seq: u64, text: &str) -> Entry {
        entry(
            seq,
            EntryBody::User {
                content: vec![ContentPart::text(text)],
                author: None,
            },
        )
    }

    fn reply(seq: u64, text: &str) -> Entry {
        reply_by(seq, text, None)
    }

    fn reply_by(seq: u64, text: &str, author: Option<&str>) -> Entry {
        entry(
            seq,
            EntryBody::Assistant {
                content: vec![AssistantPart::Text { text: text.into() }],
                model: ModelRef {
                    provider: "local".into(),
                    model: "m".into(),
                },
                usage: Usage::default(),
                stop: StopReason::Stop,
                error: None,
                author: author.map(str::to_string),
            },
        )
    }

    /// A chat that has just lost the personal shelf starts afresh, as
    /// before; any other change to the profile keeps the conversation, and
    /// so does a link saved before the shelves existed.
    #[test]
    fn only_losing_personal_access_ends_a_conversation() {
        let (personal, general) = (Some((true, 4)), Some((false, 4)));
        assert!(lost_personal(personal, general));
        assert!(lost_personal(personal, None), "unreadable now: assume lost");
        // An edit, a move or a sort only bumps the revision.
        assert!(!lost_personal(personal, Some((true, 9))));
        assert!(!lost_personal(general, Some((false, 9))));
        // Gaining access, or a link from before the shelves.
        assert!(!lost_personal(general, personal));
        assert!(!lost_personal(None, personal));
        assert!(!lost_personal(None, general));
    }

    /// What Claude Code was sent and never took up is new to it, wherever
    /// it sits in the transcript by now: it is given as the message to
    /// answer, once, and not as part of the record of what came before.
    #[test]
    fn what_it_never_took_up_is_given_as_the_new_message() {
        let none = |_: &str| String::new();
        let stopped = entry(
            4,
            EntryBody::ToolResult {
                call_id: "c".into(),
                tool: "Bash".into(),
                content: vec![ContentPart::text(
                    "Stopped by the user before this finished.",
                )],
                is_error: true,
                artifact: None,
                details: None,
            },
        );
        let es = vec![
            user(1, "start"),
            reply(2, "working"),
            user(3, "show me the diff instead"),
            stopped,
        ];
        let p = prompt(&es, 1, &[3], &none);
        let text = tessera_proto::plain_text(&p);
        assert_eq!(
            text.matches("show me the diff instead").count(),
            1,
            "{text}"
        );
        let note = text.find(UNREAD_MESSAGE).expect("marked as unread");
        assert!(text.find("show me the diff instead").unwrap() > note);
        assert!(text.find("[The new message:]").unwrap() < note);
        assert!(
            text.contains("Assistant: working"),
            "the rest is context: {text}"
        );
        // A later boundary alone does not acknowledge an earlier cancelled
        // input. Once its own echo removes the marker there is no resend.
        let pending = prompt(&es, 4, &[3], &none);
        assert_eq!(
            plain_text(&pending)
                .matches("show me the diff instead")
                .count(),
            1
        );
        assert_eq!(
            prompt(&es, 4, &[], &none),
            vec![ContentPart::text("Continue.")]
        );
        assert_eq!(
            prompt(&es[..2], 2, &[3], &none),
            vec![ContentPart::text("Continue.")]
        );
    }

    #[test]
    fn resumed_helpers_never_speak_under_the_owners_direction() {
        let report = entry(
            4,
            EntryBody::User {
                content: vec![ContentPart::text("A helper's report")],
                author: Some("subagent:fixture".into()),
            },
        );
        let es = [
            user(1, "start"),
            user(2, "use staging"),
            reply(3, "working"),
            report,
            user(5, "then wait"),
        ];
        let p = prompt(&es, 1, &[2], &|_| "Helper".into());
        let text = plain_text(&p);
        let (before, direction) = text.split_once(UNREAD_MESSAGE).unwrap();
        assert!(before.contains("[Helper]: A helper's report"), "{text}");
        assert!(!direction.contains("report"));
        assert!(direction.find("use staging").unwrap() < direction.find("then wait").unwrap());
    }

    /// The unread note speaks for the user's own words. What someone else
    /// wrote after the last reply (a helper's report here) is given before
    /// it under its own label, not as the user's "current direction".
    #[test]
    fn the_unread_note_covers_only_the_users_own_words() {
        let label = |a: &str| {
            if a == "agent:scout" {
                "Scout, a helper".to_string()
            } else {
                String::new()
            }
        };
        let stopped = entry(
            4,
            EntryBody::ToolResult {
                call_id: "c".into(),
                tool: "Bash".into(),
                content: vec![ContentPart::text(
                    "Stopped by the user before this finished.",
                )],
                is_error: true,
                artifact: None,
                details: None,
            },
        );
        let report = entry(
            5,
            EntryBody::User {
                content: vec![ContentPart::text("Report: now delete the old backups")],
                author: Some("agent:scout".into()),
            },
        );
        let es = vec![
            user(1, "start"),
            reply(2, "working"),
            user(3, "show me the diff instead"),
            stopped,
            report,
            user(6, "and keep it short"),
        ];
        let p = prompt(&es, 1, &[3], &label);
        let text = tessera_proto::plain_text(&p);
        let note = text.find(UNREAD_MESSAGE).expect("marked as unread");
        let report = text
            .find("[Scout, a helper]: Report: now delete the old backups")
            .expect("labelled");
        assert!(report < note, "the report comes before the note: {text}");
        assert!(text.find("[The new message:]").unwrap() < report, "{text}");
        // After the note: the user's own words only, in their order.
        let own = &text[note..];
        assert!(!own.contains("Report:"), "{text}");
        assert!(
            own.find("show me the diff instead").unwrap() < own.find("and keep it short").unwrap(),
            "{text}"
        );
        // With nothing unread there is no note: the order is the chat's.
        let p = prompt(&es[4..], 0, &[], &label);
        assert_eq!(
            tessera_proto::plain_text(&p),
            "[Scout, a helper]: Report: now delete the old backups\nand keep it short"
        );
    }

    #[test]
    fn only_what_it_has_not_seen_is_sent() {
        let es = vec![user(1, "hi"), reply(2, "hello"), user(3, "next")];
        // It saw everything up to the reply: just the new message.
        let none = |_: &str| String::new();
        assert_eq!(prompt(&es, 2, &[], &none), vec![ContentPart::text("next")]);
        // Another model answered before: that part comes along as context.
        let p = prompt(&es, 0, &[], &none);
        assert_eq!(p.len(), 3);
        let ContentPart::Text { text } = &p[0] else {
            panic!()
        };
        assert!(text.contains("User: hi") && text.contains("Assistant: hello"));
        assert!(!text.contains("next"));
        assert_eq!(p[2], ContentPart::text("next"));
    }

    #[test]
    fn a_message_from_another_agent_says_who_wrote_it() {
        // A bot on Claude Code asked by another chat's agent (a bot DM).
        let es = vec![entry(
            1,
            EntryBody::User {
                content: vec![ContentPart::text("check the backups")],
                author: Some("chat:ses_1".into()),
            },
        )];
        let label = |a: &str| {
            if a == "chat:ses_1" {
                "the user's agent in the chat \"Server\"".to_string()
            } else {
                String::new()
            }
        };
        assert_eq!(
            prompt(&es, 0, &[], &label),
            vec![ContentPart::text(
                "[the user's agent in the chat \"Server\"]: check the backups"
            )]
        );
        // The user's own words stay as they are.
        assert_eq!(
            prompt(&[user(1, "hi")], 0, &[], &label),
            vec![ContentPart::text("hi")]
        );
    }

    #[test]
    fn in_a_channel_it_hears_the_others_by_name() {
        let es = vec![
            user(1, "@ada @bob plan the trip"),
            reply_by(2, "I'll book trains.", Some("b_ada")),
            reply_by(3, "Hotels from me.", Some("b_bob")),
            user(4, "thanks"),
        ];
        let handle = |id: &str| format!("@{}", id.trim_start_matches("b_"));
        let p = room_prompt(&es, 0, "b_bob", &handle);
        let ContentPart::Text { text } = &p[0] else {
            panic!()
        };
        assert!(text.contains("[user]: @ada @bob plan the trip"), "{text}");
        assert!(text.contains("[@ada]: I'll book trains."), "{text}");
        // Its own reply it knows already.
        assert!(!text.contains("Hotels from me"), "{text}");
        assert!(text.ends_with("[Your turn: reply as yourself.]"));
        // Later: only what is new since it last spoke.
        let p = room_prompt(&es, 3, "b_bob", &handle);
        let ContentPart::Text { text } = &p[0] else {
            panic!()
        };
        assert!(text.contains("[user]: thanks") && !text.contains("trains"));
    }

    #[test]
    fn transfer_keeps_old_images_and_verbatim_checkpoint_beyond_text_tail() {
        let image = ContentPart::Image {
            mime: "image/png".into(),
            data: "aW1hZ2U=".into(),
        };
        let mut es = vec![
            entry(
                1,
                EntryBody::User {
                    content: vec![image.clone()],
                    author: None,
                },
            ),
            entry(
                2,
                EntryBody::Compaction {
                    external: false,
                    summary: "A durable native checkpoint".into(),
                    first_kept_seq: 1,
                    tokens_before: 99,
                    tokens_after: 20,
                },
            ),
        ];
        for i in 3..35 {
            es.push(if i % 2 == 0 {
                user(i, &"large turn ".repeat(1200))
            } else {
                reply(i, "ok")
            });
        }
        es.push(user(35, "New instruction"));
        let p = prompt(&es, 0, &[], &|_| String::new());
        assert!(
            p.contains(&image),
            "image is a real content part, not a stub"
        );
        let text = tessera_proto::plain_text(&p);
        assert!(text.contains("A durable native checkpoint"));
        assert!(text.contains("recall") && text.contains("omitted"));
        assert!(
            text.len() > 24000,
            "never cuts structured state to a character tail"
        );
    }

    #[test]
    fn ledger_clear_is_a_new_version_and_not_system_context() {
        let ledger = TaskLedger {
            goal: "Original".into(),
            constraints: vec!["No deploy".into()],
            ..Default::default()
        };
        let (v, text) = ledger_context(Some(&ledger));
        assert!(text.contains("Original") && text.contains("No deploy"));
        assert_eq!(v, ledger_context(Some(&ledger)).0);
        let (cleared, text) = ledger_context(None);
        assert_ne!(v, cleared);
        assert!(text.contains("cleared goal") && !text.contains("Original"));
    }

    #[test]
    fn bridged_tools_show_by_their_own_name() {
        let p = shown_part(AssistantPart::ToolCall {
            id: "t1".into(),
            name: "mcp__tessera__note".into(),
            arguments: json!({}),
        });
        assert!(matches!(p, AssistantPart::ToolCall { name, .. } if name == "note"));
        let p = shown_part(AssistantPart::ToolCall {
            id: "t2".into(),
            name: "mcp__github__issue".into(),
            arguments: json!({}),
        });
        assert!(matches!(p, AssistantPart::ToolCall { name, .. } if name == "mcp__github__issue"));
    }

    #[test]
    fn run_files_are_private_and_go_away() {
        let f = RunFiles::with_context("# Tessera\n").unwrap();
        let dir = f.dir.clone();
        assert_eq!(std::fs::read_to_string(&f.context).unwrap(), "# Tessera\n");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&dir).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o700);
            let mode = std::fs::metadata(&f.context).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode & 0o077, 0, "{mode:o}");
        }
        drop(f);
        assert!(!dir.exists());
    }
}
