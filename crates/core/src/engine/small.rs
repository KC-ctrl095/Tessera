//! Model profiles and small model mode in the engine (see `profiles.rs`):
//! when a session starts in small model mode, what it is offered, the one
//! switch to its other tools, plan reminders, the one-call tool check, and
//! what each request to a model carries for its profile. Also the lean start
//! (`[agent] lean_tools`), which offers every chat the same switch.

use std::collections::{HashMap, HashSet};
use std::sync::Arc;

use serde_json::Value;
use tessera_proto::*;
use tokio_util::sync::CancellationToken;

use super::{ApiResult, Inner, Rt, RtState, bad, calls, internal, is_room};
use crate::config::ModelTuning;
use crate::llm::{LlmRequest, Msg, ToolSpec};
use crate::profiles::{self, LeanStart, Small};

/// How often each skill was loaded (the store's key-value table).
const SKILL_USES_KEY: &str = "skill_uses";

/// Where the tool check's results are kept (the store's key-value table).
const CHECKS_KEY: &str = "model_checks";

/// How long a check that told nothing (cut off, an error, a busy server)
/// waits before it is tried again.
const RETRY_CHECK_MS: u64 = 6 * 3600 * 1000;

/// The tool check's result for one model (`ok: None`: inconclusive).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct Checked {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ok: Option<bool>,
    at: u64,
}

impl Inner {
    fn checks(&self) -> HashMap<String, Checked> {
        self.store
            .kv_get(CHECKS_KEY)
            .ok()
            .flatten()
            .and_then(|v| serde_json::from_str(&v).ok())
            .unwrap_or_default()
    }

    /// `model` didn't use a tool in its check.
    fn check_failed(&self, checks: &HashMap<String, Checked>, model: &ModelRef) -> bool {
        self.tool_check_key(model)
            .and_then(|key| checks.get(&key))
            .is_some_and(|c| c.ok == Some(false))
    }

    fn tool_check_key(&self, model: &ModelRef) -> Option<String> {
        let endpoint = self.providers.local_endpoint(model)?;
        Some(format!("{endpoint}/{}", model.model))
    }

    fn tool_check_idle(&self, sid: &str, endpoint: &str) -> bool {
        let sessions: Vec<_> = self.sessions.lock().values().cloned().collect();
        !sessions.iter().any(|other| {
            let st = other.st.lock();
            st.info.id != sid
                && st.running
                && self
                    .providers
                    .local_endpoint(&self.effective_model(&st))
                    .as_deref()
                    == Some(endpoint)
        })
    }

    /// Whether chats on `model` start in small model mode now.
    fn small_for(&self, model: &ModelRef, checks: &HashMap<String, Checked>) -> bool {
        let setting = self.config.read().tuning_for(model).small;
        profiles::small_mode(
            setting.unwrap_or_default(),
            self.providers.kind_of(&model.provider),
            self.providers.own_server(&model.provider),
            &self.providers.profile(model),
            self.check_failed(checks, model),
        )
    }

    /// Small model mode for `st`, decided whenever its prompt is built (and
    /// frozen with it): `base` is everything it may use. Never in private
    /// chats, channels, Tessera's own background sessions or Claude Code;
    /// tools the agent turned on stay on.
    pub(super) fn decide_small(&self, st: &RtState, base: &[ToolSpec]) -> Option<Small> {
        if st.info.private || st.info.internal || is_room(&st.info) {
            return None;
        }
        let model = self.effective_model(st);
        if !self.small_for(&model, &self.checks()) {
            return None;
        }
        let has = |n: &str| base.iter().any(|t| t.name == n);
        Some(Small {
            more: st.internal.small.as_ref().is_some_and(|s| s.more),
            keep: self.small_kept_tools(st, base),
            examples: profiles::EXAMPLE_TOOLS.iter().all(|&t| has(t)),
            replace_only: self.providers.profile(&model).edits == profiles::EditForm::Replace,
        })
    }

    /// The full history matters here: a checkpoint can leave the last use
    /// of a tool outside the conversation the model sees now.
    fn small_kept_tools(&self, st: &RtState, base: &[ToolSpec]) -> Vec<String> {
        let mut remaining: HashSet<&str> = base
            .iter()
            .map(|t| t.name.as_str())
            .filter(|n| *n == "whiteboard" || !profiles::CORE_TOOLS.contains(n))
            .collect();
        if remaining.is_empty() || st.info.last_seq == 0 {
            return Vec::new();
        }
        let Ok(entries) = self.store.history(&st.info.id) else {
            return Vec::new();
        };
        let mut keep = Vec::new();
        let mut record = |name: &str| {
            if remaining.remove(name) {
                keep.push(name.to_owned());
            }
        };
        for entry in entries.iter().rev() {
            match &entry.body {
                EntryBody::Assistant { content, .. } => {
                    for part in content {
                        if let AssistantPart::ToolCall { name, .. } = part {
                            record(name);
                        }
                    }
                }
                EntryBody::ToolResult {
                    tool,
                    content,
                    is_error: false,
                    ..
                } if tool == "skill" => {
                    for part in content {
                        if let ContentPart::Text { text } = part
                            && text.starts_with("[skill ")
                            && let Some((_, body)) = text.split_once('\n')
                        {
                            for name in
                                body.split(|c: char| !(c.is_alphanumeric() || c == '_' || c == '-'))
                            {
                                record(name);
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        keep.sort_unstable();
        keep
    }

    /// The small model mode `st` froze, while it applies (not after the chat
    /// moved to Claude Code, which runs its own harness).
    pub(super) fn small_state<'a>(&self, st: &'a RtState) -> Option<&'a Small> {
        let s = st.internal.small.as_ref()?;
        (self.providers.kind_of(&self.effective_model(st).provider)
            != Some(ProviderKind::ClaudeCode))
        .then_some(s)
    }

    /// `specs` as a small-mode session is offered them: the core tools (all
    /// once turned on) in their simple forms. A session given an explicit
    /// list (an agent type, the memory review) keeps all of it.
    pub(super) fn small_tools(&self, st: &RtState, specs: Vec<ToolSpec>) -> Vec<ToolSpec> {
        match self.small_state(st) {
            Some(s) if st.tools_only.is_some() && !s.more => profiles::small_specs(
                specs,
                &Small {
                    more: true,
                    ..s.clone()
                },
            ),
            Some(s) => profiles::small_specs(specs, s),
            None => specs,
        }
    }

    /// `specs` as `st` is offered them: [`small_tools`](Self::small_tools),
    /// and `read` without `paths` where `[tuning] read_paths = false`.
    pub(super) fn shaped_tools(&self, st: &RtState, specs: Vec<ToolSpec>) -> Vec<ToolSpec> {
        let mut specs = self.small_tools(st, specs);
        let model = self.effective_model(st);
        if self.config.read().tuning_for(&model).read_paths == Some(false)
            && let Some(read) = specs.iter_mut().find(|t| t.name == "read")
        {
            if let Some(p) = read.parameters["properties"].as_object_mut() {
                p.remove("paths");
            }
            read.parameters["required"] = serde_json::json!(["path"]);
            read.description = read
                .description
                .replace("Read text files", "Read a text file");
        }
        specs
    }

    /// A call in small model mode's flat `edit` form, normalized again against
    /// its full schema (line numbers copied from a read dropped, types
    /// fixed). Other calls come back as they are. The stored call keeps the
    /// form the model sent, so its history matches the tools it is offered.
    pub(super) fn full_shape(&self, tool: &Arc<dyn crate::tools::Tool>, args: Value) -> Value {
        let name = tool.name();
        if name != "edit" {
            return args;
        }
        let expanded = profiles::expand_flat(name, args.clone());
        if expanded == args {
            return args;
        }
        let spec = ToolSpec {
            name: name.into(),
            description: String::new(),
            parameters: tool.schema(),
        };
        let mut parts = [AssistantPart::ToolCall {
            id: String::new(),
            name: name.into(),
            arguments: expanded,
        }];
        calls::normalize(&mut parts, std::slice::from_ref(&spec));
        let [part] = parts;
        match part {
            AssistantPart::ToolCall { arguments, .. } => arguments,
            _ => args,
        }
    }

    /// Why a small-mode `edit` that arrived with nothing to change can't run,
    /// in the words of the form it was offered. A model server drops
    /// argument names a tool doesn't list: a model that sent the full
    /// forms (`lines`, `replace`) got back "Provide `lines` or `replace`
    /// edits", sent them again, and looped until the loop guard stopped
    /// it (bench/, hard tier: 7-15 such errors per 18 runs).
    pub(super) fn empty_small_edit(
        &self,
        rt: &Rt,
        tool: &Arc<dyn crate::tools::Tool>,
        args: &Value,
    ) -> Option<String> {
        if tool.name() != "edit" {
            return None;
        }
        let replace_only = self.small_state(&rt.st.lock())?.replace_only;
        let given = |k: &str| match args.get(k) {
            None | Some(Value::Null) => false,
            Some(Value::Array(a)) => !a.is_empty(),
            Some(Value::String(s)) => !s.is_empty(),
            Some(_) => true,
        };
        if ["replace", "lines", "patch"].iter().any(|k| given(k)) {
            return None;
        }
        Some(profiles::empty_edit_hint(args, replace_only))
    }

    /// The worked examples a small-mode conversation opens with, if any.
    pub(super) fn small_examples(&self, st: &RtState) -> Vec<Msg> {
        match self.small_state(st) {
            Some(s) if s.examples => {
                let model = self.effective_model(st);
                profiles::examples(self.config.read().tuning_for(&model).read_paths != Some(false))
            }
            _ => Vec::new(),
        }
    }

    /// Turn the other tools on for a small-mode session (or a lean start),
    /// and the tools of MCP servers that wait until first used, from its
    /// next step (see [`ToolHost::more_tools`](crate::tools::ToolHost::more_tools)).
    /// The tool list changes once, so the prompt cache misses once. `None`:
    /// nothing was kept off.
    pub(super) fn enable_more_tools(&self, session_id: &str) -> Option<bool> {
        let rt = self.rt(session_id).ok()?;
        let (applies, turned_on) = {
            let mut st = rt.st.lock();
            let mut applies = false;
            let mut turned_on = false;
            if let Some(l) = st.internal.mcp_later.as_mut()
                && !l.off.is_empty()
            {
                let off = std::mem::take(&mut l.off);
                l.on.extend(off);
                applies = true;
                turned_on = true;
            }
            let more = if self.small_state(&st).is_some() {
                st.internal.small.as_mut().map(|s| &mut s.more)
            } else if self.lean_start_state(&st).is_some() {
                st.internal.lean_start.as_mut().map(|l| &mut l.more)
            } else {
                None
            };
            if let Some(more) = more {
                applies = true;
                turned_on |= !std::mem::replace(more, true);
            }
            (applies, turned_on)
        };
        if turned_on {
            self.save(&rt);
        }
        applies.then_some(turned_on)
    }

    /// MCP servers whose tools wait until first used in `st` (`mcp.rs`),
    /// decided with its prompt and frozen with it: not in channels, Claude
    /// Code chats or sessions given an explicit tool list. Servers turned on
    /// stay on.
    pub(super) fn decide_mcp_later(&self, st: &RtState) -> Option<crate::mcp::Later> {
        if is_room(&st.info) || st.tools_only.is_some() || self.runs_claude_code(st) {
            return None;
        }
        let on = st
            .internal
            .mcp_later
            .as_ref()
            .map(|l| l.on.clone())
            .unwrap_or_default();
        let mcp: Vec<ToolSpec> = self
            .base_tool_specs(st)
            .into_iter()
            .filter(|t| t.name.starts_with("mcp__"))
            .collect();
        if mcp.is_empty() {
            // After a restart the servers may not be connected yet. Keep
            // the saved on-list until their tools arrive too.
            return (!on.is_empty()).then_some(crate::mcp::Later {
                off: Vec::new(),
                on,
            });
        }
        // The window the chat works in (a hosted 1M model works in 262k),
        // not the model's.
        let model = self.effective_model(st);
        let window = self
            .providers
            .model_info(&model)
            .map(|i| i.context_window)
            .filter(|w| *w > 0)
            .unwrap_or(128_000);
        let window = crate::context::working_window(window, &self.context_cfg(&model, window));
        let servers = self.config.read().mcp_servers.clone();
        let off: Vec<String> = crate::mcp::deferred(&servers, &mcp, window)
            .into_iter()
            .filter(|s| !on.contains(s))
            .collect();
        // Servers turned on stay on through every later prompt build.
        (!off.is_empty() || !on.is_empty()).then_some(crate::mcp::Later { off, on })
    }

    /// MCP servers connected after chats had built their prompts (just after
    /// start): those prompts are built again at their next step, so which
    /// servers' tools wait (and the prompt's line about them) takes them in.
    /// Their tool list changes then anyway, so the prompt cache misses no
    /// more than it would. Not for Claude Code chats.
    pub(super) fn mcp_connected(&self) {
        for rt in self.live_sessions() {
            let mut st = rt.st.lock();
            if st.internal.system_prompt.is_some() && !self.runs_claude_code(&st) {
                st.internal.system_prompt = None;
                st.internal.bot_prompts.clear();
            }
        }
    }

    /// `specs` without the tools of MCP servers that wait (`st`'s frozen
    /// decision; not once the chat moved to Claude Code).
    pub(super) fn mcp_later_tools(&self, st: &RtState, mut specs: Vec<ToolSpec>) -> Vec<ToolSpec> {
        let Some(l) = st.internal.mcp_later.as_ref().filter(|l| !l.off.is_empty()) else {
            return specs;
        };
        if self.runs_claude_code(st) {
            return specs;
        }
        let servers = self.config.read().mcp_servers.clone();
        let small = self.small_state(st);
        specs.retain(|t| {
            !t.name.starts_with("mcp__")
                || small.is_some_and(|s| s.keep.contains(&t.name))
                || crate::mcp::server_of(&t.name, &servers)
                    .is_none_or(|s| !l.off.iter().any(|o| o == s))
        });
        specs
    }

    /// The prompt's line about the MCP servers whose tools wait.
    pub(super) fn mcp_later_prompt_line(&self, st: &RtState) -> Option<String> {
        let l = st.internal.mcp_later.as_ref()?;
        let small = self.small_state(st);
        let mcp: Vec<ToolSpec> = self
            .base_tool_specs(st)
            .into_iter()
            .filter(|t| {
                t.name.starts_with("mcp__") && small.is_none_or(|s| !s.keep.contains(&t.name))
            })
            .collect();
        crate::mcp::later_line(&l.off, &mcp, &self.config.read().mcp_servers)
    }

    /// A call to a tool of an MCP server that waits until first used turns
    /// that server's tools on (`false`: not such a call).
    fn mcp_turned_on_by_call(&self, rt: &Rt, name: &str) -> bool {
        if !name.starts_with("mcp__") {
            return false;
        }
        {
            let mut st = rt.st.lock();
            if st.no_tool_calls || !self.base_tool_specs(&st).iter().any(|t| t.name == name) {
                return false;
            }
            let servers = self.config.read().mcp_servers.clone();
            let Some(server) = crate::mcp::server_of(name, &servers) else {
                return false;
            };
            let Some(l) = st.internal.mcp_later.as_mut() else {
                return false;
            };
            let Some(i) = l.off.iter().position(|s| s == server) else {
                return false;
            };
            let server = l.off.remove(i);
            l.on.push(server);
        }
        self.save(rt);
        true
    }

    /// A call to a tool small model mode or a lean start keeps off turns
    /// them all on (waiting MCP tools too), one to a tool of an MCP server
    /// that waits until first used that server's. The call then runs like
    /// any other: only the next request lists the new tools, so what the
    /// model server has read so far stays valid. `false`: not such a call.
    pub(super) fn turned_on_by_call(&self, rt: &Rt, name: &str) -> bool {
        self.kept_off_turned_on(rt, name) || self.mcp_turned_on_by_call(rt, name)
    }

    /// [`turned_on_by_call`](Self::turned_on_by_call) for small model mode
    /// and a lean start.
    fn kept_off_turned_on(&self, rt: &Rt, name: &str) -> bool {
        let id = {
            let st = rt.st.lock();
            let more = match (self.small_state(&st), self.lean_start_state(&st)) {
                (Some(s), _) => s.more,
                (None, Some(l)) => l.more,
                (None, None) => return false,
            };
            if more || st.no_tool_calls || !self.base_tool_specs(&st).iter().any(|t| t.name == name)
            {
                return false;
            }
            st.info.id.clone()
        };
        self.enable_more_tools(&id).is_some()
    }

    pub(super) fn small_tools_hint(&self, rt: &Rt) -> &'static str {
        let st = rt.st.lock();
        if st.tools_only.is_none() && self.small_state(&st).is_some_and(|s| !s.more) {
            " If a tool you need is off, call `docs` with topic `tools`."
        } else {
            ""
        }
    }

    /// A lean start for `st` (`[agent] lean_tools`), decided with its
    /// prompt after small model mode and frozen with it: not where small
    /// model mode applies, nor in private chats, channels, Tessera's own
    /// background sessions, terminal chats (their own lean set already),
    /// sessions given an explicit tool list or Claude Code. Tools the agent
    /// turned on stay on.
    pub(super) fn decide_lean_start(&self, st: &RtState) -> Option<LeanStart> {
        if !self.config.read().agent.lean_tools
            || st.internal.small.is_some()
            || st.info.lean
            || st.info.private
            || st.info.internal
            || is_room(&st.info)
            || st.tools_only.is_some()
            || self.providers.kind_of(&self.effective_model(st).provider)
                == Some(ProviderKind::ClaudeCode)
        {
            return None;
        }
        Some(LeanStart {
            more: st.internal.lean_start.is_some_and(|l| l.more),
        })
    }

    /// The lean start `st` froze, while it applies (not after the chat moved
    /// to Claude Code, nor under small model mode).
    pub(super) fn lean_start_state(&self, st: &RtState) -> Option<LeanStart> {
        let l = st.internal.lean_start?;
        (self.small_state(st).is_none()
            && self.providers.kind_of(&self.effective_model(st).provider)
                != Some(ProviderKind::ClaudeCode))
        .then_some(l)
    }

    /// `specs` as a lean start offers them (see `profiles::lean_start_specs`).
    pub(super) fn lean_start_tools(&self, st: &RtState, specs: Vec<ToolSpec>) -> Vec<ToolSpec> {
        match self.lean_start_state(st) {
            Some(l) => profiles::lean_start_specs(specs, &l),
            None => specs,
        }
    }

    /// The prompt's line about the tools a lean start keeps off for now.
    pub(super) fn lean_start_prompt_line(&self, st: &RtState) -> Option<String> {
        if self.lean_start_state(st)?.more {
            return None;
        }
        let base = self.base_tool_specs(st);
        let names: Vec<&str> = base.iter().map(|t| t.name.as_str()).collect();
        profiles::lean_start_line(&names)
    }

    /// The `skill` tool loaded `name`: one more use (a capped skills index
    /// lists the most used first).
    pub(super) fn count_skill_use(&self, name: &str) {
        let _ = self.store.kv_update(SKILL_USES_KEY, |old| {
            let mut uses = decode_skill_uses(old);
            let count = uses.entry(name.to_string()).or_default();
            *count = count.saturating_add(1);
            Ok(serde_json::to_string(&uses)?)
        });
    }

    pub(super) fn skill_uses(&self) -> HashMap<String, u64> {
        decode_skill_uses(self.store.kv_get(SKILL_USES_KEY).ok().flatten())
    }

    /// The plan reminder added to a small-mode turn's results every few
    /// steps while the task ledger has open steps (appended, never in the
    /// prompt's start, so caches hold).
    pub(super) fn plan_note(&self, rt: &Rt, step: u32) -> Option<String> {
        if step == 0 || !step.is_multiple_of(profiles::PLAN_EVERY) {
            return None;
        }
        let st = rt.st.lock();
        self.small_state(&st)?;
        profiles::plan_line(st.info.task.as_ref()?)
    }

    /// Identical failing calls before the next is refused in this turn.
    pub(super) fn repeat_limit(&self, rt: &Rt) -> Option<u32> {
        self.small_state(&rt.st.lock())
            .map(|_| profiles::SMALL_REPEAT_LIMIT)
    }

    /// What a request of `rt`'s to `model` carries beside the conversation:
    /// the model card's sampling values unless `[tuning] sampling = false`,
    /// the user's own values, and one call per reply in small model mode
    /// (`[tuning] parallel_tool_calls` over it). Several calls per reply
    /// halved a 27B model's requests on long tasks, but it then got tasks
    /// that follow a written spec wrong far more often (bench/: 6 of 14
    /// runs passed with them, 19 of 20 without): its reads go together
    /// through `read {paths}` instead.
    pub(super) fn request_tuning(&self, rt: &Rt, model: &ModelRef) -> profiles::Tuning {
        let t = self.config.read().tuning_for(model);
        let single = self.small_state(&rt.st.lock()).is_some();
        profiles::Tuning {
            card_sampling: t.sampling.unwrap_or(true),
            sampling: profiles::Sampling::of(&t),
            parallel_calls: t.parallel_tool_calls.or(single.then_some(false)),
        }
    }

    /// Whether a reply's calls after a failed change are held back (and
    /// identical calls in one reply run once): small model mode (where
    /// several calls per reply were turned on), unless
    /// `[tuning] reply_guard = false`.
    pub(super) fn reply_guard(&self, rt: &Rt) -> bool {
        let model = self.effective_model(&rt.st.lock());
        self.small_state(&rt.st.lock()).is_some()
            && self.config.read().tuning_for(&model).reply_guard != Some(false)
    }

    /// `[context]` for a chat on `model` (window `window`), with the room
    /// it has there ([`room_cap`](Self::room_cap)) and the length
    /// its profile says it still works well with (`[tuning] context_budget`
    /// over it; 0: none).
    pub(super) fn context_cfg(
        &self,
        model: &ModelRef,
        window: u64,
    ) -> crate::config::ContextConfig {
        let (mut cfg, tuning) = {
            let c = self.config.read();
            (c.context.clone(), c.tuning_for(model))
        };
        cfg.max_tokens = self.room_cap(model, tuning.room, cfg.max_tokens);
        cfg.budget = match tuning.context_budget {
            Some(n) => n,
            None if self.providers.kind_of(&model.provider) == Some(ProviderKind::ClaudeCode) => 0,
            // The user said how much of the window to use.
            None if tuning.room.is_some() => 0,
            None => self
                .providers
                .profile(model)
                .context_budget(window)
                .unwrap_or(0),
        };
        cfg
    }

    /// Tokens past which `st`'s old tool output is replaced with references
    /// in one batch, well before compaction (`[tuning] observation_budget`;
    /// by default [`profiles::OBSERVE_AT`] in small model mode; 0: off).
    pub(super) fn observation_budget(&self, st: &RtState, model: &ModelRef) -> u64 {
        match self.config.read().tuning_for(model).observation_budget {
            Some(n) => n,
            None if self.small_state(st).is_some() => profiles::OBSERVE_AT,
            None => 0,
        }
    }

    /// The model lists with each model's small model mode filled in.
    pub(super) fn with_small_modes(&self, mut infos: Vec<ProviderInfo>) -> Vec<ProviderInfo> {
        let checks = self.checks();
        let cfg = self.config.read().clone();
        for p in &mut infos {
            let own = self.providers.own_server(&p.id);
            for m in &mut p.models {
                let r = ModelRef {
                    provider: p.id.clone(),
                    model: m.id.clone(),
                };
                m.small_mode = cfg.tuning_for(&r).small.unwrap_or_default();
                m.small = profiles::small_mode(
                    m.small_mode,
                    Some(p.kind),
                    own,
                    &self.providers.profile(&r),
                    self.check_failed(&checks, &r),
                );
            }
        }
        infos
    }

    /// `SetModelSmall`: saved as `[tuning."provider/model"] small` (`Auto`
    /// removes it). Open chats keep their mode until their next checkpoint.
    pub(super) fn set_model_small(
        &self,
        provider: &str,
        model: &str,
        mode: SmallMode,
    ) -> ApiResult {
        self.tune_model(provider, model, |t| {
            t.small = (mode != SmallMode::Auto).then_some(mode);
        })?;
        let _ = self.events.send(Event::ProvidersChanged);
        Ok(Value::Null)
    }

    /// Change what is set for one model (`[tuning."provider/model"]`) and
    /// save it; an entry that says nothing any more goes.
    pub(super) fn tune_model(
        &self,
        provider: &str,
        model: &str,
        change: impl FnOnce(&mut ModelTuning),
    ) -> Result<ModelRef, ApiError> {
        let (provider, model) = (provider.trim(), model.trim());
        if provider.is_empty() || model.is_empty() || provider.contains('/') {
            return Err(bad("name the model as a provider id and a model id"));
        }
        let key = format!("{provider}/{model}");
        let mut c = self.config.write();
        let entry = c.tuning.entry(key.clone()).or_default();
        change(entry);
        if *entry == ModelTuning::default() {
            c.tuning.remove(&key);
        }
        c.save(&self.paths).map_err(internal)?;
        Ok(ModelRef {
            provider: provider.into(),
            model: model.into(),
        })
    }

    /// The one-call tool check: the first time a model on the user's own
    /// server is used for a chat, it is asked once, with one tool, "What time
    /// is it? Use the tool." (well under 1k tokens). A model that answers in
    /// text instead (or calls something else) is noted, the chat tells the
    /// user in plain words, and the model runs in small model mode from then
    /// on. Only when nothing else of Tessera's is waiting on that server,
    /// only for the model being used, and only once (`[tuning] check = false`
    /// skips it).
    pub(super) async fn check_model_once(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        cancel: &CancellationToken,
    ) {
        let (sid, model, skip) = {
            let st = rt.st.lock();
            // A long chat's prompt, cached on a one-slot server, isn't
            // pushed out for it: the check waits for a new or short chat.
            let skip = st.depth > 0
                || st.info.internal
                || is_room(&st.info)
                || st.info.context.tokens > 8_000;
            (st.info.id.clone(), self.effective_model(&st), skip)
        };
        if skip || self.config.read().tuning_for(&model).check == Some(false) {
            return;
        }
        let Some(endpoint) = self.providers.local_endpoint(&model) else {
            return;
        };
        let key = format!("{endpoint}/{}", model.model);
        if !self.tool_check_idle(&sid, &endpoint) {
            return;
        }
        {
            let mut running = self.model_checks.lock();
            if running.contains(&key)
                || self.checks().get(&key).is_some_and(|c| {
                    c.ok.is_some() || crate::util::now_ms() < c.at + RETRY_CHECK_MS
                })
            {
                return;
            }
            running.insert(key.clone());
        }
        struct Claimed<'a>(&'a Inner, &'a str);
        impl Drop for Claimed<'_> {
            fn drop(&mut self) {
                self.0.model_checks.lock().remove(self.1);
            }
        }
        let _claim = Claimed(self, &key);
        let tools = profiles::check::tools();
        let req = LlmRequest {
            model: model.model.clone(),
            system: profiles::check::SYSTEM.into(),
            messages: vec![Msg::User(vec![ContentPart::text(profiles::check::PROMPT)])],
            tools: tools.clone(),
            thinking: self.quickest_thinking(&model),
            max_output: Some(1024),
            cache_key: "util-check".into(),
            fast: false,
            daybreak: false,
            no_tool_calls: false,
        };
        let tuning = profiles::Tuning {
            parallel_calls: Some(false),
            ..self.request_tuning(rt, &model)
        };
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let asked = self.providers.stream_tuned_if(
            &model,
            &req,
            &tuning,
            &tx,
            cancel,
            (true, crate::providers::Work::Once, || {
                !cancel.is_cancelled()
                    && self.providers.local_endpoint(&model).as_deref() == Some(endpoint.as_str())
                    && self.tool_check_idle(&sid, &endpoint)
            }),
        );
        let ok = match tokio::time::timeout(std::time::Duration::from_secs(180), asked).await {
            Ok(Ok(None)) => return, // busy after slot acquisition: not an attempted check
            Ok(Ok(Some(r))) if r.stop != StopReason::Aborted && !cancel.is_cancelled() => {
                let mut logged = r.usage.clone();
                logged.cost_usd = self.billed_price(&model, r.fast).map(|p| p.cost(&logged));
                self.log_usage(Some(&sid), &model, "other", &logged, r.fast);
                let mut content = r.content;
                calls::recover_text_calls(&mut content, &tools);
                calls::normalize(&mut content, &tools);
                if profiles::check::passed(&content) {
                    Some(true)
                } else if r.stop == StopReason::Length {
                    // Still thinking at the limit: tells nothing.
                    None
                } else {
                    Some(false)
                }
            }
            Ok(Err(e)) => {
                tracing::info!("tool check of {key} could not run: {e}");
                None
            }
            _ => None,
        };
        if cancel.is_cancelled() {
            return;
        }
        tracing::info!("tool check of {key}: {ok:?}");
        {
            // Merge with checks of other models that completed while this one ran.
            let _lock = self.model_checks.lock();
            let mut checks = self.checks();
            checks.insert(
                key.clone(),
                Checked {
                    ok,
                    at: crate::util::now_ms(),
                },
            );
            if let Ok(v) = serde_json::to_string(&checks) {
                let _ = self.store.kv_set(CHECKS_KEY, &v);
            }
        }
        if ok == Some(false) {
            let name = self
                .providers
                .model_info(&model)
                .map_or_else(|| model.model.clone(), |i| i.name);
            self.notice(
                rt,
                NoticeLevel::Warning,
                profiles::check::failed_notice(&name),
            );
            let _ = self.events.send(Event::ProvidersChanged);
        }
    }
}

fn decode_skill_uses(value: Option<String>) -> HashMap<String, u64> {
    value
        .and_then(|v| serde_json::from_str(&v).ok())
        .unwrap_or_default()
}

#[cfg(test)]
#[tokio::test]
async fn parallel_skill_reads_do_not_lose_counts() {
    let (engine, _dir, _) = super::test_support::engine().await;
    let turns = std::sync::Barrier::new(8);
    std::thread::scope(|scope| {
        for worker in 0..8 {
            let turns = &turns;
            let inner = &engine.0;
            scope.spawn(move || {
                let name = if worker % 2 == 0 { "plants" } else { "birds" };
                for _ in 0..64 {
                    turns.wait();
                    inner.count_skill_use(name);
                }
            });
        }
    });
    let uses = engine.0.skill_uses();
    assert_eq!(uses.get("plants"), Some(&256));
    assert_eq!(uses.get("birds"), Some(&256));
}
