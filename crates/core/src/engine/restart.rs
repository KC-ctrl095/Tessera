//! Going on after a restart: what became of the calls that were open, which
//! of them Tessera itself carries on with, the approvals that still wait,
//! and starting many chats again without doing it all at once.
//!
//! The rule for calls: one that is known not to have started is done now,
//! once; one that had started is never repeated by Tessera, the agent hears
//! that its result is unknown. "Known" is what the journal says
//! (`Store::tools_waiting`), never the absence of something.
use super::restart_waits::Waited;
use super::*;
use crate::store::{HeldAsk, RunningCommand, SessionInternal, ToolRun};
use std::time::Duration;

/// The calls of the last reply, where Tessera itself goes on with those that
/// hadn't started.
pub(super) struct HeldCalls {
    seq: u64,
    calls: Vec<OpenCall>,
}

/// What happens to the turn that the restart cut off.
#[derive(Clone, Copy, PartialEq)]
enum CutTurn {
    /// It goes on, and Tessera has run its open calls.
    WithCalls,
    /// It goes on.
    Alone,
    /// It was stopped before it went on.
    Ended,
}

/// The call waits for others and does nothing itself: work of a helper or a
/// bot, a command's end, the user's answer.
pub(super) fn only_waits(tool: &str, args: &Value) -> bool {
    let action = args.get("action").and_then(Value::as_str);
    match tool {
        "job" => action == Some("wait"),
        _ => sends_others(tool) || asks_user(tool, args),
    }
}

/// It gives helpers or a bot their work first.
fn sends_others(tool: &str) -> bool {
    matches!(tool, "agent" | "message_bot")
}

fn asks_user(tool: &str, args: &Value) -> bool {
    let action = args.get("action").and_then(Value::as_str);
    matches!(
        (tool, action),
        ("whiteboard", Some("ask")) | ("browser", Some("needs_user"))
    )
}

/// Doing it a second time changes nothing.
fn repeatable(tool: &str, args: &Value) -> bool {
    matches!(tool, "read" | "grep" | "glob" | "recall" | "skill" | "docs") || asks_user(tool, args)
}

/// An approval shown again keeps its hour, but never less than ten minutes:
/// nobody could answer while the server was away.
pub(super) fn deadline_of(asked_at: u64) -> tokio::time::Instant {
    let left = approval::WAIT
        .saturating_sub(Duration::from_millis(now_ms().saturating_sub(asked_at)))
        .max(Duration::from_secs(600));
    tokio::time::Instant::now() + left
}

/// What exactly was asked: a grant counts for nothing else.
fn asked(request: &ApprovalRequest) -> String {
    let mut arguments = request.arguments.clone();
    // Claude Code words this anew each time; it changes nothing.
    if matches!(
        request.tool.as_str(),
        "Bash" | "PowerShell" | "bash" | "bash_readonly" | "machines"
    ) && let Some(args) = arguments.as_object_mut()
    {
        args.remove("description");
    }
    let what = json!([
        request.tool,
        arguments,
        request.summary,
        request.reason,
        request.more,
        request.folder,
        request.once
    ]);
    crate::util::sha256_hex(what.to_string().as_bytes())
}

/// This start of the computer, where the system says it.
fn boot_id() -> Option<String> {
    #[cfg(target_os = "linux")]
    {
        let id = std::fs::read_to_string("/proc/sys/kernel/random/boot_id").ok()?;
        Some(id.trim().to_string()).filter(|id| !id.is_empty())
    }
    #[cfg(not(target_os = "linux"))]
    {
        None
    }
}

struct OpenCall {
    id: String,
    name: String,
    args: Value,
    what: String,
    /// None: it has its result.
    state: Option<State>,
    /// The helpers or the bot it waited for.
    waited: Option<Waited>,
    /// An earlier restart answered it, and its turn waited on for them.
    waits_on: bool,
    /// An earlier restart cut it off or kept it from starting: its result says
    /// what is known.
    cut_before: bool,
}

impl OpenCall {
    fn rested(&self) -> bool {
        matches!(self.state, Some(State::NotStarted { .. })) || only_waits(&self.name, &self.args)
    }
}

#[derive(Clone, Copy, PartialEq)]
enum State {
    /// Its result was lost.
    Lost,
    /// It had begun.
    Uncertain,
    /// Nothing is known.
    Unknown,
    /// It had not begun. `whole`: its arguments are known exactly.
    NotStarted { whole: bool },
}

impl Inner {
    /// Whether calls written down as waiting really never started. If the
    /// computer itself went down the last moments may be missing, also that a
    /// call had begun after all: then those lines go, for good. Called once,
    /// by the serving process.
    pub(super) fn restart_proof(&self, planned: bool) -> Result<()> {
        const KEY: &str = "boot";
        let now = boot_id();
        let before = self.store.kv_get(KEY)?;
        // Without a word from the system only a stop on purpose is sure to
        // have written everything.
        if !planned && (now.is_none() || now != before) {
            self.store.forget_waiting()?;
            self.power_cut
                .store(true, std::sync::atomic::Ordering::Relaxed);
        }
        if let Some(now) = now.filter(|now| before.as_ref() != Some(now)) {
            self.store.kv_set(KEY, &now)?;
        }
        Ok(())
    }

    fn call_state(&self, session: &str, call: &str) -> State {
        match self.store.tool_run_state(session, call) {
            Ok(Some(ToolRun::Finished)) => State::Lost,
            Ok(Some(ToolRun::Started)) => State::Uncertain,
            Ok(Some(ToolRun::Waiting { whole })) => State::NotStarted { whole },
            // A missing or unreadable row cannot prove the tool never ran.
            _ => State::Unknown,
        }
    }

    /// Write down that these calls haven't started (`unseen`: the history
    /// doesn't have them yet). A failed write proves nothing later, which is
    /// the careful side.
    pub(super) fn note_waiting<'a>(
        &self,
        session: &str,
        calls: impl Iterator<Item = (&'a str, &'a str, &'a Value)>,
        unseen: bool,
    ) {
        let calls: Vec<_> = calls
            .map(|(id, name, args)| {
                let mut shown = args.clone();
                self.redact_call_arguments(&mut shown);
                (id, name, shown == *args)
            })
            .collect();
        if (self.store.tools_waiting(session, &calls, unseen)).is_err() {
            tracing::warn!("Could not record tool calls that wait");
        }
    }

    /// What a call left without a result is answered with.
    pub(super) fn cut_off_result(&self, session: &str, call: &str) -> (String, Option<bool>) {
        match self.call_state(session, call) {
            State::NotStarted { .. } => (
                "Not started: Tessera restarted before this call began. Nothing of it happened, so it is safe to do it now if it is still needed.".into(),
                Some(false),
            ),
            State::Lost | State::Uncertain => (
                "Interrupted: the harness stopped before saving this call's result. It may or may not have completed. Check the actual state before retrying anything with side effects.".into(),
                Some(true),
            ),
            State::Unknown => (
                "Interrupted: Tessera could not confirm whether this call ran. Check the actual state before retrying anything with side effects.".into(),
                None,
            ),
        }
    }

    /// The calls of the agent's last reply, and what became of them.
    fn open_calls(&self, session: &str) -> (u64, Vec<OpenCall>) {
        let (seq, mut calls) = self.saved_calls(session);
        // Claude Code asks for a call before the end of its reply, which is
        // when the history gets it. Without its arguments only the agent can
        // make it again.
        for (id, name) in self.store.unseen(session).unwrap_or_default() {
            if !calls.iter().any(|c| c.id == id) {
                let state = match self.call_state(session, &id) {
                    State::NotStarted { .. } => State::NotStarted { whole: false },
                    began => began,
                };
                calls.push(OpenCall {
                    what: format!("a `{name}` call you had just made"),
                    state: Some(state),
                    id,
                    name,
                    args: Value::Null,
                    waited: None,
                    waits_on: false,
                    cut_before: false,
                });
            }
        }
        (seq, calls)
    }

    /// The calls of its last reply without a result, as words.
    pub(super) fn cut_off_in(&self, session: &str) -> Option<String> {
        let (_, calls) = self.saved_calls(session);
        let open = calls.into_iter().filter(|c| c.state.is_some());
        let open: Vec<_> = open.map(|c| c.what).collect();
        (!open.is_empty()).then(|| open.join(" and "))
    }

    fn saved_calls(&self, session: &str) -> (u64, Vec<OpenCall>) {
        let from = self.store.last_assistant_seq(session).unwrap_or(0);
        let entries = self
            .store
            .entries(session, from.saturating_sub(1))
            .unwrap_or_default();
        let Some(i) = entries
            .iter()
            .rposition(|e| matches!(e.body, EntryBody::Assistant { .. }))
        else {
            return (0, Vec::new());
        };
        let EntryBody::Assistant { content, .. } = &entries[i].body else {
            return (0, Vec::new());
        };
        // Its result, and whether a restart wrote it (`recover_interrupted`;
        // Claude Code's own results can say "interrupted" too).
        let answered: HashMap<&str, Option<&Value>> = entries[i..]
            .iter()
            .filter_map(|e| match &e.body {
                EntryBody::ToolResult {
                    call_id, details, ..
                } => Some((
                    call_id.as_str(),
                    details
                        .as_ref()
                        .filter(|d| d["interrupted"] == true && d.get("started").is_some()),
                )),
                _ => None,
            })
            .collect();
        let calls = content
            .iter()
            .filter_map(|p| match p {
                AssistantPart::ToolCall {
                    id,
                    name,
                    arguments,
                } => Some((id, name, arguments)),
                _ => None,
            })
            .map(|(id, name, args)| {
                let summary = self
                    .registry
                    .read()
                    .get(name)
                    .map(|t| t.summary(args))
                    .unwrap_or_default();
                let result = answered.get(id.as_str());
                let waits = result.copied().flatten().map(|d| d["waits"] == true);
                OpenCall {
                    id: id.clone(),
                    name: name.clone(),
                    args: args.clone(),
                    what: if summary.trim().is_empty() {
                        format!("`{name}`")
                    } else {
                        format!("`{name}` {}", one_line(&summary, 120))
                    },
                    state: result.is_none().then(|| self.call_state(session, id)),
                    waited: (result.is_none())
                        .then(|| self.waited_for(session, id))
                        .flatten(),
                    waits_on: waits == Some(true),
                    cut_before: waits == Some(false),
                }
            })
            .collect();
        (entries[i].seq, calls)
    }

    /// What became of the tool calls of the agent's last step when the
    /// harness stopped, so a resumed agent verifies instead of repeating
    /// something that may already have happened.
    #[cfg(test)]
    pub(super) fn recovery_trace(&self, rt: &Rt) -> String {
        let id = rt.st.lock().info.id.clone();
        let (_, calls) = self.open_calls(&id);
        self.trace_of(rt, &calls, CutTurn::Alone)
    }

    fn trace_of(&self, rt: &Rt, calls: &[OpenCall], turn: CutTurn) -> String {
        let (goes_on, ended) = (turn == CutTurn::WithCalls, turn == CutTurn::Ended);
        let (id, unattended) = {
            let st = rt.st.lock();
            (
                st.info.id.clone(),
                st.info.kind != SessionKind::Chat || st.info.permission == PermissionMode::Auto,
            )
        };
        let mut s = String::from(
            "[Harness restarted] The Tessera server restarted while you were working.",
        );
        s.push_str(if ended {
            " The user stopped that turn."
        } else if unattended {
            " This session runs unattended, so it continues on its own."
        } else {
            " This chat continues on its own."
        });
        if calls.is_empty() {
            s.push_str(" No tool call was in flight.");
        } else {
            s.push_str(" Your last tool calls:");
            let label = |c: &OpenCall| match c.state {
                _ if c.waited.is_some() || c.waits_on => {
                    "waited for others' work, which goes on without it: don't make it again"
                }
                None if c.cut_before => "cut off by an earlier restart, see its result",
                None => "completed",
                Some(State::NotStarted { .. }) if goes_on => {
                    "had not started; its result is from after the restart"
                }
                Some(_) if goes_on => "cut off; its result is from after the restart",
                Some(State::Lost) => "finished, but its result was lost (it probably took effect)",
                Some(State::Uncertain) => {
                    "UNCERTAIN, it was running when the server stopped and may or may not have taken effect"
                }
                Some(State::Unknown) => {
                    "UNCERTAIN, there is no record of whether it started, so it may or may not have taken effect"
                }
                Some(State::NotStarted { .. }) => {
                    "was not started, nothing of it happened: do it now if it is still needed"
                }
            };
            for c in calls {
                s.push_str(&format!("\n- {}: {}", label(c), c.what));
            }
        }
        if calls.iter().any(|c| {
            c.cut_before
                || c.waited.is_none()
                    && c.state
                        .is_some_and(|s| !goes_on && !matches!(s, State::NotStarted { .. }))
        }) {
            s.push_str("\nCheck the real state (files, git, services, what may still run) before redoing anything uncertain, and never repeat an external action (push, deploy, publish, send, pay, delete) unless you have confirmed it did not happen.");
        }
        if self.power_cut.load(std::sync::atomic::Ordering::Relaxed) {
            s.push_str("\nTessera went off without warning, maybe with the whole computer, so the last moments before that may be missing here: you may have done more than this conversation shows. Before you do the next step, look whether it is already done, above all if it sends, pays, pushes, publishes or deletes something.");
        }
        s.push_str(&self.helpers_go_on(&id));
        s.push_str(&self.commands_ended(rt));
        // Tessera's own turns have it as the call's result.
        if self.runs_claude_code(&rt.st.lock()) {
            for w in calls.iter().filter_map(|c| c.waited.as_ref()) {
                s.push_str(&w.reports);
            }
        }
        if ended {
            return s;
        }
        s.push_str("\nThen continue the task; if it cannot continue safely, stop and report why.");
        // Claude Code's subagents end with its process: they continue only if
        // it resumes them (their work so far is kept).
        s.push_str(&self.claude_agents_stopped(rt, &id));
        s
    }

    /// Helpers of this chat that this start continues.
    fn helpers_go_on(&self, session: &str) -> String {
        let mut names: Vec<String> = {
            let going = self.going_on.lock();
            self.store
                .children_of(session)
                .unwrap_or_default()
                .into_iter()
                .filter(|c| going.contains(&c.id))
                .map(|c| one_line(c.title.trim_start_matches("↳ "), 60))
                .collect()
        };
        names.extend(self.bots_going_on(session));
        if names.is_empty() {
            return String::new();
        }
        format!(
            "\nThese go on by themselves and report here when they are done; don't start or ask them again: {}.",
            names.join(", ")
        )
    }

    /// The chat's commands in the background that ended with the server
    /// (said once).
    fn commands_ended(&self, rt: &Rt) -> String {
        let mut st = rt.st.lock();
        let mut said = ended_note(&take_ended(&mut st.internal.commands));
        let waits = st.internal.commands.iter().filter(|c| c.waits.is_some());
        let waits: Vec<String> = waits.map(|c| format!("\n- {}: {}", c.id, c.what)).collect();
        if !waits.is_empty() {
            said.push_str("\nThese commands still wait for a free processor and start by themselves; don't start them again:");
            said.push_str(&waits.concat());
        }
        said
    }

    /// What became of a chat's background commands when the server stopped.
    /// True: some certainly hadn't begun, and wait for their turn again.
    pub(super) fn commands_after(
        &self,
        id: &str,
        commands: &mut [RunningCommand],
        goes_on: bool,
    ) -> bool {
        for c in commands.iter_mut() {
            let state = c.waits.as_ref().map(|_| self.call_state(id, &c.id));
            let waits = goes_on && state == Some(State::NotStarted { whole: true });
            if !waits && !c.ended && matches!(state, Some(State::NotStarted { .. })) {
                c.what.push_str(" (this one had not begun)");
            }
            c.ended |= !waits;
        }
        commands.iter().any(|c| !c.ended)
    }

    /// A chat that doesn't go on by itself hears it too, without a turn: it
    /// reads it when it works next.
    /// True if there was something to tell.
    pub(super) fn tell_commands_ended(&self, id: &str, internal: &mut SessionInternal) -> bool {
        let commands = take_ended(&mut internal.commands);
        if commands.is_empty() {
            return false;
        }
        let _ = self.store.append(
            id,
            harness(format!(
                "[Harness restarted] The Tessera server restarted.{}",
                ended_note(&commands)
            )),
        );
        true
    }

    /// An idle chat whose accepted message had not begun its turn yet, or
    /// waited for a compaction only (`goes_on`).
    pub(super) fn lost_its_turn(&self, info: &SessionInfo, goes_on: bool) -> bool {
        info.status == SessionStatus::Idle
            && !info.archived
            && self
                .store
                .queued(&info.id)
                .ok()
                .flatten()
                .is_some_and(|q| queues::delivering(&q, goes_on))
    }

    /// Cut off while a turn was not under way: the user asked an idle chat
    /// to compact.
    pub(super) fn only_compacted(&self, info: &SessionInfo) -> bool {
        info.status == SessionStatus::Compacting
            && self
                .store
                .last_assistant_seq(&info.id)
                .and_then(|seq| self.store.entries(&info.id, seq.saturating_sub(1)))
                .is_ok_and(|entries| {
                    entries
                        .iter()
                        .rev()
                        .find(|e| !matches!(e.body, EntryBody::Notice { .. }))
                        .is_some_and(|e| {
                            matches!(&e.body, EntryBody::Assistant { stop, .. } if *stop != StopReason::ToolUse)
                        })
                })
    }

    /// The run of a schedule that was made but not booked yet: the schedule
    /// is still due and starts it, so this one doesn't go on as well.
    pub(super) fn job_starts_again(&self, info: &SessionInfo) -> bool {
        if info.kind != SessionKind::Job {
            return false;
        }
        let Ok(entries) = self.store.entries(&info.id, 0) else {
            return false;
        };
        let [first] = &entries[..] else { return false };
        let EntryBody::User {
            author: Some(author),
            ..
        } = &first.body
        else {
            return false;
        };
        self.store.jobs().is_ok_and(|jobs| {
            jobs.iter().any(|j| {
                author.strip_prefix("job:") == Some(j.id.as_str())
                    && j.last_session.as_deref() != Some(info.id.as_str())
                    && j.enabled
                    && j.next_run.is_some_and(|t| t <= now_ms())
            })
        })
    }

    /// Prepare `rt` to go on with what this start found: its open calls go
    /// on inside the turn, or are answered now.
    pub(super) fn take_up(&self, rt: &Rt) -> Result<()> {
        let (id, native, stopped) = {
            let st = rt.st.lock();
            (
                st.info.id.clone(),
                !self.runs_claude_code(&st) && !is_room(&st.info),
                st.cancel.as_ref().is_some_and(|c| c.is_cancelled()),
            )
        };
        if let Some(since) = self.rests_since(rt, &id) {
            (rt.st.lock()).waited_before(now_ms().saturating_sub(since));
        }
        let (seq, calls) = self.open_calls(&id);
        rt.st.lock().awaits = calls
            .iter()
            .flat_map(|c| {
                let again = c.waits_on.then(|| self.waited_for(&id, &c.id)).flatten();
                let waited = c.waited.as_ref().or(again.as_ref());
                waited.map_or_else(Vec::new, |w| w.going.clone())
            })
            .map(|(id, _)| id)
            .collect();
        let open: Vec<&OpenCall> = calls.iter().filter(|c| c.state.is_some()).collect();
        // In order, as the agent meant them: behind one whose end is unknown
        // nothing is done without the agent.
        let goes_on = native
            && !stopped
            && !open.is_empty()
            && open.iter().all(|c| {
                c.state == Some(State::NotStarted { whole: true }) || repeatable(&c.name, &c.args)
            });
        if goes_on {
            rt.st.lock().held_calls = Some(HeldCalls { seq, calls });
            return Ok(());
        }
        let turn = if stopped {
            CutTurn::Ended
        } else {
            CutTurn::Alone
        };
        self.answer_open(rt, &calls, turn)
    }

    /// Since when the chat has only waited, if a card was open when the server
    /// stopped: for the person, then for the server. (Never since before its
    /// last step: a result has told what it waited until then.)
    fn rests_since(&self, rt: &Rt, id: &str) -> Option<u64> {
        let asked = {
            let internal = &rt.st.lock().internal;
            let open = internal.asks.iter().filter(|a| a.allowed.is_none());
            let questions = internal.asked.iter().filter(|n| n.kind == "question");
            let asked = open.map(|a| a.asked_at);
            asked.chain(questions.map(|n| n.since)).min()?
        };
        let reply = self.store.last_assistant_seq(id).unwrap_or(0);
        let entries = self.store.entries(id, reply.saturating_sub(1));
        let last = entries.unwrap_or_default().into_iter().rfind(|e| {
            matches!(
                e.body,
                EntryBody::Assistant { .. } | EntryBody::ToolResult { .. }
            )
        });
        Some(last.map_or(asked, |e| asked.max(e.ts)))
    }

    /// The open calls are not made: say what became of them.
    fn answer_open(&self, rt: &Rt, calls: &[OpenCall], turn: CutTurn) -> Result<()> {
        self.answer_cut_off(rt);
        let trace = self.trace_of(rt, calls, turn);
        self.append(rt, harness(trace))?;
        self.told_unseen(rt);
        Ok(())
    }

    /// The agent has read of the calls that never got into its history. Only
    /// after the words are kept: heard twice is better than never.
    pub(super) fn told_unseen(&self, rt: &Rt) {
        let id = rt.st.lock().info.id.clone();
        if let Err(e) = self.store.told_unseen(&id) {
            tracing::warn!("keeping what chat {id} was told: {e}");
        }
    }

    /// Calls held for a turn end with it, however it ended: a later one never
    /// runs them, nor waits for whom they waited for.
    pub(super) fn drop_held(&self, rt: &Rt) {
        let held = {
            let mut st = rt.st.lock();
            st.awaits.clear();
            st.held_calls.take()
        };
        if let Some(held) = held
            && let Err(e) = self.answer_open(rt, &held.calls, CutTurn::Ended)
        {
            tracing::error!("saving what became of held calls: {e}");
        }
    }

    /// The chat was moved to Claude Code meanwhile, which hears of the held
    /// calls and makes them itself.
    pub(super) fn hand_over_held(&self, rt: &Rt) -> Result<()> {
        let held = rt.st.lock().held_calls.take();
        held.map_or(Ok(()), |held| {
            self.answer_open(rt, &held.calls, CutTurn::Alone)
        })
    }

    /// What the user has said since the server stopped comes first: what it
    /// left open waits for what the model says to that.
    fn hears_first(self: &Arc<Self>, rt: &Rt) {
        let (host, chat) = (Host(self.clone(), false), rt.st.lock().info.id.clone());
        if tools::Ear::on(&host, &chat).hears(&host, &chat) {
            self.close_left_asks(&chat);
        }
    }

    /// The calls a restart kept from starting, then the word on it.
    pub(super) async fn go_on_with_held(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        cancel: &CancellationToken,
        guard: &mut Guardrails,
    ) -> Result<()> {
        let Some(held) = rt.st.lock().held_calls.take() else {
            return Ok(());
        };
        // It may wait for the user now: the next chat needn't.
        rt.st.lock().got_going = None;
        let open = held.calls.iter().filter(|c| c.state.is_some());
        let open = open.map(|c| (c.id.clone(), c.name.clone(), c.args.clone()));
        let (open, notes): (Vec<_>, _) = (open.collect(), ToolNotes::default());
        // (One that only waits gives way by itself, but not before it has sent
        // somebody off.)
        if (open.first())
            .is_some_and(|(_, name, args)| sends_others(name) || !only_waits(name, args))
        {
            self.hears_first(rt);
        }
        let calls = open.iter();
        let calls = calls.map(|(id, name, args)| (&**id, &**name, args));
        rt.st.lock().now_calls(calls);
        self.save(rt);
        self.run_tools(rt, open, held.seq, cancel, guard, notes)
            .await;
        let trace = self.trace_of(rt, &held.calls, CutTurn::WithCalls);
        self.append(rt, harness(trace)).map(drop)
    }

    // ---- approvals ------------------------------------------------------

    /// The same question, asked before the restart.
    pub(super) fn held_ask(
        &self,
        rt: &Rt,
        request: &ApprovalRequest,
        mode: PermissionMode,
    ) -> Option<HeldAsk> {
        let st = rt.st.lock();
        st.internal
            .asks
            .iter()
            .find(|a| a.request.call_id == request.call_id && a.request.tool == request.tool)
            // Its own id: the stored question itself, shown again.
            .filter(|a| {
                a.mode == mode && (a.request.id == request.id || a.arguments == asked(request))
            })
            .cloned()
    }

    /// Claude Code asks for an action the user allowed before the restart:
    /// that yes, once. (Its conversation goes on under new call ids.)
    pub(super) fn take_grant(
        &self,
        rt: &Rt,
        request: &ApprovalRequest,
        mode: PermissionMode,
    ) -> Option<ApprovalDecision> {
        let what = asked(request);
        let decision = {
            let mut st = rt.st.lock();
            let i = st.internal.asks.iter().position(|a| {
                a.told
                    && a.request.call_id != request.call_id
                    && a.mode == mode
                    && a.arguments == what
            })?;
            st.internal.asks[i].allowed?;
            // Used up in the journal first: a yes that comes back with the
            // next start is not offered again (`claude_held_asks`).
            let was = &st.internal.asks[i].request;
            (self.store)
                .tool_started(&st.info.id, &was.call_id, &was.tool)
                .ok()?;
            st.internal.asks.remove(i).allowed
        };
        self.save(rt);
        decision
    }

    /// Show Claude Code's open approvals again and tell it the answers: the
    /// process that asked is gone, its conversation goes on without the call.
    pub(super) async fn claude_held_asks(
        self: &Arc<Self>,
        rt: &Rt,
        cancel: &CancellationToken,
    ) -> Result<()> {
        let (asks, shown_on, cwd) = {
            let st = rt.st.lock();
            let cwd = PathBuf::from(&st.info.cwd);
            (st.internal.asks.clone(), st.approvals_on.clone(), cwd)
        };
        if !asks.is_empty() {
            rt.st.lock().got_going = None;
            self.hears_first(rt);
        }
        let sid = rt.st.lock().info.id.clone();
        for ask in asks {
            // Offered again only if it can't have begun: of any other the
            // agent has read that it may have taken effect.
            let state = self.call_state(&sid, &ask.request.call_id);
            let not_started = matches!(state, State::NotStarted { .. });
            if !not_started && (ask.allowed.is_some() || state != State::Unknown) {
                (rt.st.lock().internal.asks).retain(|a| a.request.id != ask.request.id);
                self.save(rt);
                continue;
            }
            let what = format!(
                "`{}` {}",
                ask.request.tool,
                one_line(&ask.request.summary, 200)
            );
            let outcome = match ask.allowed {
                Some(d) => ApprovalOutcome::Allowed(d),
                None => {
                    let asked = ask.request.clone();
                    let (tool, args) = (asked.tool.clone(), asked.arguments.clone());
                    let (once, call) = (asked.once, asked.call_id.clone());
                    let req = json!({"tool_name": tool, "tool_use_id": call});
                    // Asked by one of Tessera's own tools, or by Claude Code
                    // for one of its own.
                    let own = self.registry.read().get(&tool);
                    let ctx = self.ctx_after_restart(rt, &cwd, call, cancel);
                    let again = |mode| match &own {
                        Some(own) => self.tool_again(rt, own.as_ref(), &args, &ctx, once, mode),
                        None => self.claude_again(rt, &cwd, (&tool, &args, &req), once),
                    };
                    self.ask_approval_as(rt, &shown_on, asked, cancel, None, &again)
                        .await
                        .0
                }
            };
            let text = match outcome {
                ApprovalOutcome::Allowed(_) if not_started => format!(
                    "[Harness restarted] Approved, and not run yet: {what}. Make exactly this call again; it won't be asked again."
                ),
                ApprovalOutcome::Allowed(_) => format!(
                    "[Harness restarted] Approved: {what}. If it has not taken effect yet, make exactly this call again; it won't be asked again."
                ),
                ApprovalOutcome::Stopped | ApprovalOutcome::Dismissed if cancel.is_cancelled() => {
                    return Ok(());
                }
                // They wrote instead: it reads that next.
                ApprovalOutcome::UserWrote => format!(
                    "[Harness restarted] Not run yet: {what}. The user wrote in the chat instead of answering: read that first."
                ),
                no => format!(
                    "[Harness restarted] {what}: {}",
                    no.message(&ask.request.tool)
                ),
            };
            if let Some(a) = (rt.st.lock().internal.asks.iter_mut())
                .find(|a| a.request.id == ask.request.id && a.allowed.is_some())
            {
                a.told = true;
            }
            self.append(rt, harness(text))?;
        }
        Ok(())
    }

    /// Where a call from before the restart would run: enough to say what it
    /// would need, nothing is started with it.
    fn ctx_after_restart(
        self: &Arc<Self>,
        rt: &Rt,
        cwd: &Path,
        call: String,
        cancel: &CancellationToken,
    ) -> ToolCtx {
        let (sid, depth) = {
            let st = rt.st.lock();
            (st.info.id.clone(), st.depth)
        };
        ToolCtx {
            session_id: sid,
            call_id: call,
            seq: 0,
            cwd: cwd.to_path_buf(),
            cancel: cancel.clone(),
            host: Arc::new(Host(self.clone(), false)),
            progress: Arc::new(|_| {}),
            depth,
            cleared: None,
            admission: crate::tools::admission::ActionAdmission::denied(),
        }
    }

    /// Keep the question with the chat, and that its call has not started.
    /// True: the journal had it as begun (it asks from inside).
    pub(super) fn ask_waits(
        &self,
        rt: &Rt,
        request: &ApprovalRequest,
        mode: PermissionMode,
        restored: bool,
    ) -> bool {
        // A web page's approval is for the page as it was then.
        if request.tool == "browser" || request.call_id.is_empty() {
            return false;
        }
        let sid = rt.st.lock().info.id.clone();
        let began = matches!(
            self.store.tool_run_state(&sid, &request.call_id),
            Ok(Some(ToolRun::Started))
        );
        if began {
            self.note_waiting(
                &sid,
                std::iter::once((&*request.call_id, &*request.tool, &request.arguments)),
                false,
            );
        }
        if !restored {
            let mut shown = request.clone();
            self.redact_call_arguments(&mut shown.arguments);
            let secrets = self.redaction_secrets();
            shown.summary = crate::tools::redact_known(&shown.summary, &secrets);
            shown.reason = crate::tools::redact_known(&shown.reason, &secrets);
            shown.more = crate::tools::redact_known(&shown.more, &secrets);
            let ask = HeldAsk {
                arguments: asked(request),
                request: shown,
                asked_at: now_ms(),
                mode,
                allowed: None,
                told: false,
            };
            let mut st = rt.st.lock();
            st.internal
                .asks
                .retain(|a| a.request.call_id != request.call_id);
            st.internal.asks.push(ask);
        }
        began
    }

    /// A yes stays until its call starts, for the mode it was given in;
    /// anything else is over.
    pub(super) fn ask_answered(
        &self,
        rt: &Rt,
        request: &str,
        outcome: &ApprovalOutcome,
        mode: PermissionMode,
    ) {
        let mut st = rt.st.lock();
        match outcome {
            ApprovalOutcome::Allowed(d) => {
                if let Some(a) = st
                    .internal
                    .asks
                    .iter_mut()
                    .find(|a| a.request.id == request)
                {
                    (a.allowed, a.mode) = (Some(*d), mode);
                }
            }
            _ => st.internal.asks.retain(|a| a.request.id != request),
        }
    }

    // ---- commands in the background ---------------------------------------

    /// Keep which commands a chat has in the background (for
    /// [`commands_ended`](Self::commands_ended)); true if that changed.
    pub(super) fn note_commands(&self, st: &mut RtState) -> bool {
        let own = crate::tools::bash::background_commands(&st.info.id);
        let claudes = st.claude_background.iter().cloned();
        let claudes = claudes.map(|c| crate::tools::bash::BackgroundJob {
            id: c.call.clone(),
            call: c.call,
            command: c.command,
            about: c.about,
            ..Default::default()
        });
        let shown =
            |text: &str| crate::tools::redact(&one_line(text, 120), &self.redaction_secrets());
        let mut now: Vec<RunningCommand> = own
            .into_iter()
            .chain(claudes)
            .map(|job| RunningCommand {
                what: shown(&job.command),
                about: shown(&job.about),
                id: job.id,
                call: job.call,
                // Nothing with a secret in it is kept.
                waits: job.waits.filter(|held| {
                    let mut shown = held.args.clone();
                    self.redact_call_arguments(&mut shown);
                    shown == held.args
                }),
                ended: false,
            })
            .chain(st.internal.commands.iter().filter(|c| c.ended).cloned())
            .collect();
        now.sort_by(|a, b| a.id.cmp(&b.id));
        let changed = now != st.internal.commands;
        st.internal.commands = now;
        changed
    }

    // ---- many at once -----------------------------------------------------

    /// Somebody opened this chat: its turn comes first.
    pub(super) fn opened_now(&self, id: &str) {
        if self.taking_up.load(std::sync::atomic::Ordering::Relaxed) {
            self.opened.lock().insert(id.to_string());
        }
    }

    /// Its open calls only waited for somebody or for their turn: it did nothing itself.
    pub(super) fn only_rested(&self, session: &str) -> bool {
        let (_, calls) = self.saved_calls(session);
        let mut open = calls.iter().filter(|c| c.state.is_some()).peekable();
        calls.iter().any(|c| c.waits_on) || (open.peek().is_some() && open.all(OpenCall::rested))
    }

    /// Start the chats this server takes up again: as many at a time as it
    /// has processors, those somebody has open first, then the ones used
    /// last. Each makes room once it has got going. After two crashes in a
    /// row one after the other, so that a chat that brings the server down
    /// doesn't take the others with it.
    pub(super) async fn start_again(self: Arc<Self>, mut chats: Vec<Arc<Rt>>) {
        let cut_off = |rt: &Rt| rt.st.lock().internal.cut_offs;
        let doubtful: Vec<_> = chats.iter().filter(|c| cut_off(c) > 0).cloned().collect();
        let cores = std::thread::available_parallelism().map_or(1, usize::from);
        let room = Arc::new(Semaphore::new(if doubtful.iter().any(|c| cut_off(c) > 1) {
            1
        } else {
            cores
        }));
        chats.sort_by_key(|rt| rt.st.lock().info.updated_at);
        while !chats.is_empty() {
            let Ok(permit) = room.clone().acquire_owned().await else {
                return;
            };
            if self.stopping.load(std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            let looked_at = {
                let opened = self.opened.lock();
                chats
                    .iter()
                    .rposition(|rt| opened.contains(&rt.st.lock().info.id))
            };
            let rt = chats.remove(looked_at.unwrap_or(chats.len() - 1));
            let token = CancellationToken::new();
            rt.st.lock().got_going = Some(token.clone().drop_guard());
            tokio::spawn(async move {
                // A slow model server is no reason to keep the others waiting.
                let _ = tokio::time::timeout(Duration::from_secs(15), token.cancelled()).await;
                drop(permit);
            });
            self.resume_one(rt);
        }
        self.taking_up
            .store(false, std::sync::atomic::Ordering::Relaxed);
        self.opened.lock().clear();
        if doubtful.is_empty() {
            return;
        }
        // It has stood a minute with them all: none of them was the reason.
        let me = Arc::downgrade(&self);
        drop(self);
        tokio::time::sleep(Duration::from_secs(60)).await;
        let Some(me) = me.upgrade() else { return };
        for rt in doubtful.iter().filter(|c| cut_off(c) > 0) {
            rt.st.lock().internal.cut_offs = 0;
            me.save(rt);
        }
    }
}

/// In a channel's round that was cut off: the bots that have answered, and
/// the one that was in the middle of it.
pub(super) fn answered_in_round(entries: &[Entry]) -> (HashSet<String>, Option<String>) {
    let mut answered = HashSet::new();
    let mut at_work = None;
    for e in entries {
        match &e.body {
            EntryBody::User { author: None, .. } => {
                answered.clear();
                at_work = None;
            }
            EntryBody::Assistant {
                author: Some(bot),
                stop,
                ..
            } => {
                if *stop == StopReason::ToolUse {
                    at_work = Some(bot.clone());
                } else {
                    at_work = None;
                    answered.insert(bot.clone());
                }
            }
            _ => {}
        }
    }
    (answered, at_work)
}

pub(super) fn harness(text: String) -> EntryBody {
    EntryBody::User {
        content: vec![ContentPart::text(text)],
        author: Some("harness".into()),
    }
}

fn take_ended(commands: &mut Vec<RunningCommand>) -> Vec<RunningCommand> {
    commands.extract_if(.., |c| c.ended).collect()
}

fn ended_note(commands: &[RunningCommand]) -> String {
    if commands.is_empty() {
        return String::new();
    }
    let list: Vec<String> = commands
        .iter()
        .map(|c| format!("\n- {}: {}", c.id, c.what))
        .collect();
    format!(
        "\nThese commands you had in the background were running when the server stopped. They may or may not have taken effect: check before you start one again:{}",
        list.concat()
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    fn card() -> ApprovalRequest {
        ApprovalRequest {
            id: "one".into(),
            call_id: "call".into(),
            tool: "bash".into(),
            summary: "make all".into(),
            reason: "Changes files".into(),
            more: String::new(),
            covers: String::new(),
            covers_short: String::new(),
            helper: String::new(),
            folder: "/work".into(),
            arguments: json!({"command": "make all", "description": "Builds it"}),
            once: false,
        }
    }

    #[test]
    fn a_grant_counts_for_exactly_what_was_asked() {
        let ask = card();
        let same = ApprovalRequest {
            id: "two".into(),
            arguments: json!({"command": "make all", "description": "Builds all of it"}),
            ..ask.clone()
        };
        assert_eq!(asked(&ask), asked(&same));
        // Nor on another computer.
        let there = |a: &ApprovalRequest| {
            let mut a = a.clone();
            a.tool = "machines".into();
            asked(&a)
        };
        assert_eq!(there(&ask), there(&same));
        let other = ApprovalRequest {
            arguments: json!({"command": "make install"}),
            ..ask.clone()
        };
        let elsewhere = ApprovalRequest {
            folder: "/another".into(),
            ..ask.clone()
        };
        let why = ApprovalRequest {
            reason: "Reads files it only finds while it runs".into(),
            ..ask.clone()
        };
        for differs in [other, elsewhere, why] {
            assert_ne!(asked(&ask), asked(&differs));
        }
    }

    #[test]
    fn a_card_shown_again_can_still_be_answered() {
        let left = |asked_at| {
            deadline_of(asked_at)
                .saturating_duration_since(tokio::time::Instant::now())
                .as_secs()
        };
        assert!(left(now_ms()) > 3590);
        let long_ago = left(now_ms() - 3 * 3_600_000);
        assert!((595..=600).contains(&long_ago), "{long_ago}");
    }

    #[test]
    fn only_harmless_calls_are_done_a_second_time() {
        let ask = json!({"action": "ask"});
        assert!(repeatable("read", &json!({})) && repeatable("whiteboard", &ask));
        for (tool, args) in [
            ("bash", json!({"command": "ls"})),
            ("whiteboard", json!({"action": "show"})),
            ("message_bot", json!({})),
            ("agent", json!({})),
            ("web_fetch", json!({})),
        ] {
            assert!(!repeatable(tool, &args), "{tool}");
        }
        assert!(only_waits("agent", &json!({"wait": true})) && !only_waits("bash", &ask));
    }

    /// A start looks at every chat there is. What it asks the database is
    /// compiled once, not once for each chat.
    #[tokio::test]
    async fn a_start_with_many_chats_compiles_no_more_questions() {
        let (engine, _dir, rt) = crate::engine::test_support::engine().await;
        let me = &engine.0;
        let resting = |n: usize| {
            let st = rt.st.lock();
            let info = SessionInfo {
                id: format!("resting-{n}"),
                revision: 0,
                ..st.info.clone()
            };
            let internal = SessionInternal {
                revision: 0,
                ..st.internal.clone()
            };
            (info, internal)
        };
        for n in 0..60 {
            let (info, internal) = resting(n);
            me.store.put_session(&info, &internal).unwrap();
        }
        let compiled = me.store.count_compiled();
        assert!(me.mark_interrupted(true).unwrap().resume.is_empty());
        let compiled = compiled.load(std::sync::atomic::Ordering::Relaxed);
        assert!((1..30).contains(&compiled), "{compiled} for 61 chats");
    }

    /// Reopened after this computer had been stopped once: the message counts
    /// by the Stops it was accepted under, and its turn can be stopped.
    #[tokio::test]
    async fn a_message_that_lost_its_turn_is_claimed_with_it() {
        let (engine, _dir, rt) = crate::engine::test_support::engine().await;
        let me = &engine.0;
        crate::node::StopLatch::stop(&me.paths, 0).unwrap();
        crate::node::StopLatch::set(&me.paths, false, 0).unwrap();
        let (id, message) = {
            let mut st = rt.st.lock();
            let message = Waiting::user(vec![ContentPart::text("Hello")], me.stops_here());
            st.send_now.push(message.clone());
            st.delivering.push((Queue::Now, message.clone()));
            me.persist_queue(&st).unwrap();
            st.delivering.clear();
            (st.info.id.clone(), message)
        };
        let claimed = me.claim_for_resume(vec![id]);
        assert_eq!(claimed.len(), 1);
        let st = rt.st.lock();
        assert_eq!(st.delivering.len(), 1);
        assert_eq!(st.turn_stops, message.stops);
        assert!(st.cancel.is_some());
    }

    /// It counts for the turn it stopped, not for what the chat does next.
    #[tokio::test]
    async fn a_stop_is_kept_until_the_chat_has_something_else_to_do() {
        let (engine, _dir, rt) = crate::engine::test_support::engine().await;
        let me = &engine.0;
        let id = {
            let mut st = rt.st.lock();
            st.running = true;
            st.install_cancel();
            st.info.id.clone()
        };
        let kept = || me.store.get_session(&id).unwrap().unwrap().1.stopped;
        assert!(!kept());
        let stop = Request::Abort {
            session_id: id.clone(),
        };
        engine.handle(stop, None).await.unwrap();
        assert!(kept());
        rt.st.lock().install_cancel();
        me.save(&rt);
        assert!(!kept());
    }

    /// The server may stop again before the words about it are written.
    #[tokio::test]
    async fn a_call_outside_the_history_is_listed_until_the_chat_was_told() {
        let (engine, _dir, rt) = crate::engine::test_support::engine().await;
        let me = &engine.0;
        let id = rt.st.lock().info.id.clone();
        me.store.tool_started_unseen(&id, "early", "bash").unwrap();
        for _ in 0..2 {
            assert_eq!(me.open_calls(&id).1.len(), 1);
        }
        me.take_up(&rt).unwrap();
        let entries = me.store.entries(&id, 0).unwrap();
        let said = serde_json::to_string(&entries).unwrap();
        assert_eq!(said.matches("a `bash` call you had just made").count(), 1);
        assert!(me.open_calls(&id).1.is_empty());
    }

    /// With a card open it only waited, and while the server was away too.
    /// What a result has told of it already isn't told again.
    #[tokio::test]
    async fn the_time_a_card_was_open_before_the_restart_is_no_work() {
        for (told, open) in [(false, 600_000), (true, 0)] {
            let (engine, _dir, rt) = crate::engine::test_support::engine().await;
            let me = &engine.0;
            for (call, ago) in [("first", 600_000), ("second", 300_000)] {
                let call_id = call.into();
                let request = ApprovalRequest { call_id, ..card() };
                me.ask_waits(&rt, &request, PermissionMode::Ask, false);
                rt.st.lock().internal.asks.last_mut().unwrap().asked_at -= ago;
            }
            if told {
                // Of a call beside them.
                let result = EntryBody::ToolResult {
                    call_id: "beside".into(),
                    tool: "read".into(),
                    content: vec![],
                    is_error: false,
                    artifact: None,
                    details: Some(json!({"waited_ms": 600_000})),
                };
                let id = rt.st.lock().info.id.clone();
                me.store.append(&id, result).unwrap();
            }
            // However many starts it stays open over.
            me.take_up(&rt).unwrap();
            me.take_up(&rt).unwrap();
            let mut st = rt.st.lock();
            st.count_wait();
            let waited = st.info.waited_ms;
            assert!((open..open + 5_000).contains(&waited), "{waited} of {open}");
        }
    }

    /// Claude Code asks for a call before the reply it is in has ended, and
    /// it waits: for a yes, for its turn, for a restart.
    #[tokio::test]
    async fn a_waiting_call_outside_the_history_is_told_as_not_started() {
        let (engine, _dir, rt) = crate::engine::test_support::engine().await;
        let me = &engine.0;
        let id = rt.st.lock().info.id.clone();
        let args = json!({"command": "echo ran"});
        let one = |call| std::iter::once((call, "Bash", &args));
        me.note_waiting(&id, one("told"), true);
        // This one's reply came to its end meanwhile, and its turn was
        // stopped: nothing is left to say of it.
        me.note_waiting(&id, one("kept"), true);
        me.store.tool_seen(&id, "kept", "Bash").unwrap();
        assert!(me.call_state(&id, "kept") == State::NotStarted { whole: true });
        let calls = me.open_calls(&id).1;
        assert_eq!(calls.len(), 1);
        assert!(calls[0].state == Some(State::NotStarted { whole: false }));
        me.take_up(&rt).unwrap();
        let entries = me.store.entries(&id, 0).unwrap();
        let said = serde_json::to_string(&entries).unwrap();
        let line = "was not started, nothing of it happened: do it now if it is still needed: a `Bash` call you had just made";
        assert_eq!(said.matches(line).count(), 1, "{said}");
        assert!(!said.contains("UNCERTAIN"), "{said}");
        assert!(me.open_calls(&id).1.is_empty(), "said once");

        // It waits or asks from inside too, then begins, then ends: all the
        // while the history doesn't have it.
        let is = |state| assert!(me.open_calls(&id).1[0].state == Some(state));
        me.store.tool_started_unseen(&id, "inside", "bash").unwrap();
        me.note_waiting(&id, one("inside"), false);
        is(State::NotStarted { whole: false });
        // Without proof (the computer went down) it may have begun after all.
        me.store.forget_waiting().unwrap();
        is(State::Uncertain);
        me.store.tool_started(&id, "inside", "bash").unwrap();
        is(State::Uncertain);
        me.store.tool_finished(&id, "inside").unwrap();
        is(State::Lost);
        me.store.tool_seen(&id, "inside", "bash").unwrap();
        assert!(me.open_calls(&id).1.is_empty());
        assert!(me.call_state(&id, "inside") == State::Lost);
    }

    /// A helper stopped while it waited for its place after a restart, and
    /// given something else to do later.
    #[tokio::test]
    async fn held_calls_end_with_the_turn_they_belong_to() {
        let (engine, _dir, rt) = crate::engine::test_support::engine().await;
        let me = &engine.0;
        let args = json!({"command": "echo ran"});
        let model = rt.st.lock().info.model.clone();
        let call = AssistantPart::ToolCall {
            id: "held".into(),
            name: "bash".into(),
            arguments: args.clone(),
        };
        me.append(
            &rt,
            EntryBody::Assistant {
                content: vec![call],
                model,
                usage: Default::default(),
                stop: StopReason::ToolUse,
                error: None,
                author: None,
            },
        )
        .unwrap();
        let id = rt.st.lock().info.id.clone();
        me.note_waiting(&id, std::iter::once(("held", "bash", &args)), false);
        rt.st.lock().running = true;
        me.take_up(&rt).unwrap();
        rt.st.lock().awaits = vec!["somebody".into()];
        assert!(rt.st.lock().held_calls.is_some());
        me.end_unstarted_child(&rt, SessionStatus::Interrupted);
        assert!(rt.st.lock().held_calls.is_none() && rt.st.lock().awaits.is_empty());
        // The card has its result, and the agent hears the rest next time.
        let said = |id: &str| {
            let entries = me.store.entries(id, 0).unwrap();
            let bodies = entries.iter().map(|e| serde_json::to_string(&e.body));
            bodies.map(Result::unwrap).collect::<String>()
        };
        let all = said(&id);
        assert_eq!(all.matches("Not started: Tessera restarted").count(), 1);
        assert!(all.contains("The user stopped that turn."), "{all}");
        me.recover_interrupted(&rt);
        assert_eq!(said(&id), all);
    }
}
