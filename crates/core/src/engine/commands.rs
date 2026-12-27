//! Commands get in line for the processor (`tools/bash/queue.rs`) before
//! their call begins. So a wait is no part of what they did: it counts
//! neither against their own time nor against a helper's, a restart knows
//! that they hadn't begun, and what holds is the chat's permission at the
//! moment they start.
//!
//! An agent doesn't sit there for long: after a while, or when the user
//! says something, its command waits on as a background job.
use std::time::Duration;

use super::*;
use crate::store::ToolRun;
use crate::tools::bash::{self, HeldCommand, InLine, queue};

/// What a chat says while it waits here, once it takes longer than a moment.
const WAITS: &str = "Waiting for a free processor";
const SAID_AFTER: Duration = Duration::from_secs(2);
/// So long a call waits for its command's turn, or as long as the command
/// itself may take if that is more.
const PATIENCE: Duration = Duration::from_secs(60);
/// One that needed no yes when it was asked for and does by its turn: what it
/// deletes can have come meanwhile.
pub(super) const ASKS_NOW: &str =
    "Not started: it needs the user's permission now. Submit it again if it is still needed.";
const SPOKE_FIRST: &str = "Not started: it waited for a free processor and the user wrote meanwhile. Read their message first, then run the command again if it is still needed.";

/// While this lives a call of the chat waits here.
pub(super) struct Waits {
    me: Arc<Inner>,
    rt: Arc<Rt>,
}

impl RtState {
    /// For how long a call has been waiting now: no time of the chat's own.
    pub(super) fn waited(&self) -> Duration {
        self.in_line.map_or(Duration::ZERO, |(_, at)| at.elapsed())
    }
}

impl Drop for Waits {
    fn drop(&mut self) {
        let mut st = self.rt.st.lock();
        if let Some((calls, _)) = &mut st.in_line
            && *calls > 1
        {
            *calls -= 1;
            return;
        }
        let waited = st.waited();
        st.in_line = None;
        let said = st.info.waiting.as_deref() == Some(WAITS);
        if said {
            st.info.waiting = None;
        }
        let helper = st.budget.as_mut().map(|b| b.extend(waited)).is_some();
        drop(st);
        if said || helper {
            self.me.save(&self.rt);
        }
    }
}

impl Inner {
    pub(super) fn waits(self: &Arc<Self>, rt: &Arc<Rt>) -> Waits {
        let helper = {
            let mut st = rt.st.lock();
            let since = (0, std::time::Instant::now());
            st.in_line.get_or_insert(since).0 += 1;
            st.budget.is_some()
        };
        if helper {
            self.save(rt);
        }
        Waits {
            me: self.clone(),
            rt: rt.clone(),
        }
    }

    /// A place in the line for a command of this chat. Nothing starts from
    /// there while the server winds down.
    pub(super) fn line_up(&self, id: &str, command: &str) -> queue::Waiting {
        let (winding, held) = (self.winding.clone(), id.to_string());
        #[cfg(debug_assertions)]
        let full = self.no_free_processor.clone();
        queue::line_up(command, &self.root_session(id), move || {
            #[cfg(debug_assertions)]
            if full.load(std::sync::atomic::Ordering::SeqCst) {
                return false;
            }
            !winding.holds(&held)
        })
    }

    /// Wait for the turn of a command, until `ends` says otherwise.
    pub(super) async fn wait_in_line<T>(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        call: &str,
        place: &mut queue::Waiting,
        ends: impl Future<Output = T>,
    ) -> Result<queue::Turn, T> {
        let id = rt.st.lock().info.id.clone();
        let _waits = self.waits(rt);
        let _rest = self.winding.at_rest(&id, call);
        let says = async {
            tokio::time::sleep(SAID_AFTER).await;
            if rt.st.lock().info.waiting.is_none() {
                self.show_waiting(rt, Some(WAITS.into()));
            }
            std::future::pending::<()>().await;
        };
        tokio::select! {
            biased;
            ended = ends => Err(ended),
            turn = place.turn() => Ok(turn),
            () = says => unreachable!("it only waits"),
        }
    }

    /// Before a call begins: if it runs a command, get that in line and wait
    /// for its turn. `Err`: it doesn't run, and why.
    pub(super) async fn in_line(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        tool: &str,
        args: &Value,
        ctx: &ToolCtx,
    ) -> Result<Option<InLine>, &'static str> {
        let own = tool == "bash";
        if !own && tool != bash::READ_ONLY_BASH {
            return Ok(None);
        }
        let Some(command) = args.get("command").and_then(Value::as_str) else {
            return Ok(None);
        };
        let mut place = self.line_up(&ctx.session_id, command);
        if let Some(turn) = place.now() {
            return Ok(Some(InLine::Turn(turn)));
        }
        // It can wait without the call, but not in a room: whoever speaks
        // there next has other rights.
        let without = own && !is_room(&rt.st.lock().info);
        if without && args.get("background") == Some(&Value::Bool(true)) {
            let spoke = false;
            return Ok(Some(InLine::Waits { place, spoke }));
        }
        // Claude Code's calls count as begun since they were let go.
        let (sid, call) = (&*ctx.session_id, &*ctx.call_id);
        let began = matches!(
            self.store.tool_run_state(sid, call),
            Ok(Some(ToolRun::Started))
        );
        if began {
            self.note_waiting(sid, std::iter::once((call, tool, args)), false);
        }
        let ear = crate::tools::Ear::open(ctx);
        let patience = bash::foreground_timeout(args, ctx).max(PATIENCE);
        let ends = async {
            tokio::select! {
                biased;
                _ = ctx.cancel.cancelled() => None,
                _ = ear.spoke(ctx), if without => Some(true),
                _ = tokio::time::sleep(patience), if without => Some(false),
            }
        };
        let line = match self.wait_in_line(rt, call, &mut place, ends).await {
            Ok(turn) => InLine::Turn(turn),
            Err(None) => return Err("Cancelled; not executed."),
            Err(Some(spoke)) => InLine::Waits { place, spoke },
        };
        if began && self.store.tool_started(sid, call, tool).is_err() {
            return Err(NOT_RECORDED);
        }
        Ok(Some(line))
    }

    /// The same for a command Claude Code runs itself, between the answer it
    /// waits for and that answer. `main`: its own, not one of a helper of
    /// Claude Code's. The ticket is to be kept until the command ends.
    pub(super) async fn claude_in_line(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        (call, main): (&str, bool),
        mut place: queue::Waiting,
        cancel: &CancellationToken,
    ) -> Result<queue::Ticket, ApprovalOutcome> {
        let host = Host(self.clone(), false);
        let id = rt.st.lock().info.id.clone();
        let ear = crate::tools::Ear::on(&host, &id);
        let ends = async {
            tokio::select! {
                biased;
                _ = cancel.cancelled() => ApprovalOutcome::Dismissed,
                _ = ear.spoke_on(&host, &id), if main => ApprovalOutcome::NotRun(SPOKE_FIRST),
            }
        };
        let turn = self.wait_in_line(rt, call, &mut place, ends).await?;
        Ok(turn.ticket)
    }

    /// A command goes on waiting as the background job `job`.
    pub(super) fn hold_command(&self, ctx: &ToolCtx, args: &Value, job: &str) -> HeldCommand {
        self.note_waiting(&ctx.session_id, std::iter::once((job, "bash", args)), false);
        let rt = self.rt(&ctx.session_id);
        HeldCommand {
            args: args.clone(),
            cwd: ctx.cwd.clone(),
            call: ctx.call_id.clone(),
            cleared: ctx.cleared.clone(),
            stops: rt.map_or_else(|_| self.stops_here(), |rt| rt.st.lock().turn_stops.clone()),
        }
    }

    /// The turn of such a command has come. It starts by what holds now, not
    /// by what held when it was asked for.
    pub(super) fn command_starts(
        self: &Arc<Self>,
        session: &str,
        job: &str,
        held: &HeldCommand,
    ) -> Result<ToolCtx, String> {
        let rt = self.rt(session).map_err(|e| e.message)?;
        if !self.running_here_since(&held.stops) {
            return Err(STOPPED_SINCE.into());
        }
        self.helper_authorized_cwd(&rt)?;
        let (mode, depth, admission) = {
            let st = rt.st.lock();
            self.check_actor(&st)?;
            let admission = self.action_admission(&st).beyond_the_turn();
            (self.effective_permission(&st), st.depth, admission)
        };
        let ctx = ToolCtx {
            session_id: session.into(),
            call_id: held.call.clone(),
            seq: 0,
            cwd: held.cwd.clone(),
            cancel: CancellationToken::new(),
            host: Arc::new(Host(self.clone(), false)),
            progress: self.call_output(&rt, session, &held.call),
            depth,
            cleared: held.cleared.clone(),
            admission,
        };
        match crate::tools::permission_risk(&bash::Bash, &held.args, &ctx, mode) {
            Risk::Block { reason } => return Err(reason),
            Risk::Ask { key, .. } if held.cleared.as_ref() != Some(&key) => {
                // (The chat's mode is another one, or what it would delete is.)
                return Err(
                    "it needs the user's permission now. Submit it again if it is still needed."
                        .into(),
                );
            }
            _ => {}
        }
        // Whatever happens from here on, it may have begun.
        if self.store.tool_started(session, job, "bash").is_err() {
            return Err(NOT_RECORDED.into());
        }
        Ok(ctx)
    }

    /// After a restart: the commands of a chat that hadn't begun get in line
    /// again, as the same jobs.
    pub(super) fn line_up_again(self: &Arc<Self>, id: &str) {
        let Ok(rt) = self.rt(id) else { return };
        let commands = rt.st.lock().internal.commands.clone();
        let host = Arc::new(Host(self.clone(), false));
        let actor = host.session_bot(id);
        for command in commands.into_iter().filter(|c| !c.ended) {
            let Some(held) = command.waits else { continue };
            let text = held.args["command"].as_str().unwrap_or_default();
            let place = self.line_up(id, text);
            bash::wait_again((&command.id, id, actor.clone()), held, place, host.clone());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::test_support;

    async fn soon<T>(what: impl Future<Output = T>) -> T {
        tokio::time::timeout(Duration::from_secs(10), what)
            .await
            .unwrap()
    }

    /// Whoever speaks next in a room has other rights, so nothing waits on
    /// there without its call.
    #[tokio::test]
    async fn in_a_room_the_call_itself_waits() {
        for background in [false, true] {
            let (engine, _dir, ctx, speak) = test_support::listening_turn().await;
            let rt = engine.0.rt(&ctx.session_id).unwrap();
            rt.st.lock().info.kind = SessionKind::Channel;
            engine.no_free_processor_for_test(true);
            let args = json!({"command": "make all", "background": background});
            let mut line = Box::pin(engine.0.in_line(&rt, "bash", &args, &ctx));
            speak("Something else");
            let waits = tokio::time::timeout(Duration::from_millis(700), &mut line).await;
            assert!(waits.is_err(), "{background}");
            engine.no_free_processor_for_test(false);
            assert!(matches!(soon(line).await, Ok(Some(InLine::Turn(_)))));
        }
    }

    /// A helper's minutes stand still while its command waits, also when
    /// the server stops in the middle.
    #[tokio::test]
    async fn a_helper_loses_no_time_in_line() {
        let (engine, _dir, rt) = test_support::engine().await;
        test_support::admit_helper_budget(&rt);
        let deadline = std::time::Instant::now() + Duration::from_millis(150);
        let warned = now_ms() + 100;
        {
            let mut st = rt.st.lock();
            let budget = st.budget.as_mut().unwrap();
            budget.soft_deadline = Some(deadline);
            budget.warning.at_ms = Some(warned);
        }
        let waits = engine.0.waits(&rt);
        let more = engine.0.waits(&rt);
        tokio::time::sleep(Duration::from_millis(400)).await;
        engine.0.check_budget(&rt);
        assert!(!rt.st.lock().no_tool_calls, "it only waited");
        assert!(rt.st.lock().steer.is_empty(), "nor is it told to hurry");
        assert!(Inner::hard_deadline(&rt).unwrap() > deadline + Duration::from_secs(180));
        let saved = Inner::capture_snapshot(&mut rt.st.lock())
            .1
            .helper_budget
            .unwrap();
        let left = |budget: &Budget| {
            let at = budget.soft_deadline.unwrap();
            at.saturating_duration_since(std::time::Instant::now())
        };
        let again = Budget::restored(saved);
        assert!(left(&again) > Duration::from_millis(50), "after a restart");
        assert!(again.warning.at_ms.unwrap() > now_ms());
        // Two calls that wait at once lose the time once.
        drop(more);
        assert!(rt.st.lock().in_line.is_some());
        drop(waits);
        {
            let st = rt.st.lock();
            let budget = st.budget.as_ref().unwrap();
            assert!(st.in_line.is_none());
            assert!(
                (Duration::from_millis(50)..Duration::from_millis(160)).contains(&left(budget)),
                "{:?}",
                left(budget)
            );
        }
        // Its own time counts again.
        tokio::time::sleep(Duration::from_millis(200)).await;
        engine.0.check_budget(&rt);
        assert!(rt.st.lock().no_tool_calls);
    }

    /// Only the user's word to the chat itself ends a wait: a helper of
    /// Claude Code's isn't spoken to.
    #[tokio::test]
    async fn claude_codes_helpers_go_on_waiting_when_the_user_speaks() {
        let (engine, _dir, ctx, speak) = test_support::listening_turn().await;
        let rt = engine.0.rt(&ctx.session_id).unwrap();
        engine.no_free_processor_for_test(true);
        let ask = async |main: bool| {
            let place = engine.0.line_up(&ctx.session_id, "make all");
            let call = ("call", main);
            engine.0.claude_in_line(&rt, call, place, &ctx.cancel).await
        };
        speak("Something else");
        let helper = tokio::time::timeout(Duration::from_millis(900), ask(false)).await;
        assert!(helper.is_err(), "it doesn't wait any more");
        let Err(ApprovalOutcome::NotRun(why)) = soon(ask(true)).await else {
            panic!("not refused");
        };
        assert_eq!(why, SPOKE_FIRST);
        ctx.cancel.cancel();
        let stopped = soon(ask(true)).await;
        assert!(matches!(stopped, Err(ApprovalOutcome::Dismissed)));
        assert!(rt.st.lock().in_line.is_none());
    }
}
