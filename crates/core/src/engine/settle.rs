//! What a start of the server has to see to in the chats: whose turn was cut
//! off, who goes on by itself, whose words an older version kept in another
//! way. A server may hold tens of thousands of them, so a start looks only at
//! those that were in the middle of something. `awake` says which, and stands
//! beside each chat from every save on.
//!
//! An older Tessera doesn't write that. After one, a start looks at the chats
//! that surely or probably have something to do before the server opens, and at
//! the others behind the open port, a few at a time (`settle_the_rest`) or when
//! somebody reads one (`Store::get_session`), whichever comes first: nobody ever
//! works with a chat that wasn't settled.
use std::cell::RefCell;
use std::time::{Duration, Instant};

use parking_lot::ReentrantMutex;

use super::*;
use crate::config::ResumeOnRestart;
use crate::store::Settled;

/// How many chats a step behind the open port settles, and how long it may take
/// for them: whoever reads one that is still to be settled waits for that.
const AT_ONCE: usize = 32;
const STEP: Duration = Duration::from_millis(100);
/// Between two steps. A slow disk is left alone longer.
const REST: Duration = Duration::from_millis(125);
const MOST_REST: Duration = Duration::from_secs(5);

/// The store key that says that no chat's name has a password in it.
const NAMES_VEILED: &str = "names_veiled";

/// What the lists know of a chat says that something of it was under way.
pub(crate) fn at_work(info: &SessionInfo) -> bool {
    in_a_turn(info)
        || info.helper_queued
        || info.local_model_wait.is_some()
        || info.waiting.is_some()
        || !chat_now::rests(&info.now)
}

fn in_a_turn(info: &SessionInfo) -> bool {
    matches!(
        info.status,
        SessionStatus::Running | SessionStatus::AwaitingApproval | SessionStatus::Compacting
    )
}

/// Whether a start has something to do for this chat: all that `settle` acts on,
/// and what others need of it then. What is forgotten here is never taken up
/// again, so a debug build looks at every start whether those at rest really are
/// (`resting_chats_rest`). Two things stand elsewhere, and a start asks for them
/// there: messages that wait (`Store::to_settle`), and whom a planned stop cut off.
pub(crate) fn awake(info: &SessionInfo, internal: &SessionInternal) -> bool {
    let helper = internal.subagent.as_ref().is_some_and(|spec| {
        // (Its kept work: what no helper has any more is thrown away by a list
        // of all of them, see `prune_worktrees`.)
        let kept = spec.worktree.as_ref().is_some_and(|wt| {
            wt.result.is_some() || wt.status == crate::worktree::WorktreeStatus::Active
        });
        spec.queued || spec.report_due || kept
    });
    at_work(info)
        || helper
        // (What it waits for outlasts a restart. There are 32 of them at most.)
        || internal.wake.is_some()
        || !internal.commands.is_empty()
        || internal.asked_by.is_some()
        || internal.attempts.iter().any(|a| a.outcome.is_none())
        || internal.report_wake.is_some()
        || internal.claude_dependencies
        || unnamed(info, internal)
        || dated(info).is_some()
}

/// Lists show names before their chats are settled: one with a password in it
/// can't wait.
pub(crate) fn names_a_password(info: &SessionInfo) -> bool {
    security::dotted(info.title.clone()) != info.title
}

/// The name of a scheduled run without the date it ended in.
fn dated(info: &SessionInfo) -> Option<&str> {
    (info.kind == SessionKind::Job).then(|| title::without_date(&info.title))?
}

/// A chat whose first turn never finished (stopped by a restart) was never
/// named: it takes its first message's words. So does one that was called after
/// a helper's report.
fn unnamed(info: &SessionInfo, internal: &SessionInternal) -> bool {
    info.kind == SessionKind::Chat && (!internal.titled || title::from_a_report(&info.title))
}

/// What the last stop of the server cut off.
#[derive(Default)]
pub(super) struct Interrupted {
    /// The chats that go on by themselves.
    pub resume: Vec<String>,
    /// Those with commands that wait again for their turn.
    pub waiting: Vec<String>,
    pub worktrees: Vec<crate::worktree::WorktreeState>,
    /// The chats of helpers that were cut off.
    parents: HashSet<String>,
}

/// How this server started, for every chat it settles.
#[derive(Default)]
struct Start {
    resume: bool,
    /// The last stop was on purpose.
    clean: bool,
    goes_on: bool,
    mode: ResumeOnRestart,
    /// Whom that stop cut off.
    planned: HashSet<String>,
    /// Chats with a message that waits.
    queued: HashSet<String>,
    /// Names from before each was looked through for passwords, once.
    look: bool,
}

#[derive(Default)]
pub(super) struct Settling {
    /// One thread settles at a time. These are at it, or wait to be written: what
    /// it reads of them itself is what stands there.
    gate: ReentrantMutex<RefCell<HashSet<String>>>,
    start: Mutex<Arc<Start>>,
    /// Nobody has taken this up yet.
    found: Mutex<Interrupted>,
    /// Chats to settle behind the open port, in this order.
    later: Mutex<Vec<String>>,
}

impl Inner {
    /// From here on a chat is settled before anybody reads it.
    pub(super) fn settle_before_reading(self: &Arc<Self>) {
        let me = Arc::downgrade(self);
        self.store.unsettled.settled_by(move |id| {
            (me.upgrade()).map_or(Ok(()), |me| {
                me.settle_all(std::slice::from_ref(&id)).map(drop)
            })
        });
    }

    /// Mark sessions that were running when the harness stopped. Returns
    /// those that continue by themselves (`agent.resume_on_restart`, only
    /// when `resume` is allowed): scheduled jobs and chats running in `auto`
    /// permission by default. Interactive chats wait for the user.
    pub(super) fn mark_interrupted(&self, resume: bool) -> Result<Interrupted> {
        let mode = self.config.read().agent.resume_on_restart;
        // What a planned stop cut off continues whatever the setting (that is
        // for crashes and reboots): all that was at work, also what began
        // after the stop had written its list.
        let mut clean = false;
        let planned: HashSet<String> = if resume {
            let list = std::fs::read_to_string(self.planned_restart_file()).ok();
            clean = list.is_some();
            let ids = list
                .and_then(|j| serde_json::from_str::<Vec<String>>(&j).ok())
                .unwrap_or_default();
            ids.into_iter().collect()
        } else {
            HashSet::new()
        };
        if resume {
            self.restart_proof(clean)?;
        }
        let chats = self.store.to_settle(&planned)?;
        let start = Start {
            resume,
            clean,
            goes_on: clean || mode != ResumeOnRestart::Off,
            mode,
            planned,
            queued: chats.queued,
            look: self.store.kv_get(NAMES_VEILED)?.is_none(),
        };
        *self.settling.start.lock() = Arc::new(start);
        #[cfg(debug_assertions)]
        self.resting_chats_rest()?;
        (self.store.unsettled).are(chats.now.iter().chain(&chats.later).cloned());
        let mut now = &chats.now[..];
        while !now.is_empty() {
            now = &now[self.settle_all(&now[..now.len().min(AT_ONCE)])?..];
        }
        let mut found = std::mem::take(&mut *self.settling.found.lock());
        // Even an idle parent loses the dependency its old mark relied on.
        for id in found.parents.drain() {
            if let Some((info, mut internal)) = self.store.get_session(&id)? {
                reset_interrupted_completion(&mut internal);
                self.store.put_session(&info, &internal)?;
            }
        }
        if !self.store.unsettled.any() {
            self.store.kv_set(NAMES_VEILED, "1")?;
        }
        *self.settling.later.lock() = chats.later;
        // Forgotten only now: this start may have failed on the way (a full
        // disk), and the next one has to know them too.
        if resume {
            let _ = std::fs::remove_file(self.planned_restart_file());
        }
        Ok(found)
    }

    /// Settles those of these chats that aren't yet, as many as it gets to: how
    /// many of them it needn't be asked for again.
    fn settle_all(&self, ids: &[impl AsRef<str>]) -> Result<usize> {
        let began = Instant::now();
        let at_it = self.settling.gate.lock();
        let start = self.settling.start.lock().clone();
        let (mut settled, mut done) = (Vec::new(), 0);
        let mut outcome = Ok(());
        for id in ids.iter().map(AsRef::as_ref) {
            // (While it is settled its own row is read again.)
            if self.store.unsettled.has(id) && at_it.borrow_mut().insert(id.to_owned()) {
                outcome = self.settle(id, &start, &mut settled);
                if outcome.is_err() {
                    at_it.borrow_mut().remove(id);
                    break;
                }
            }
            done += 1;
            if began.elapsed() >= STEP {
                break;
            }
        }
        outcome.and(self.keep_settled(&mut settled))?;
        Ok(done)
    }

    /// Only with this in the database may anybody read them.
    fn keep_settled(&self, settled: &mut Vec<Settled>) -> Result<()> {
        let kept = self.store.put_settled(settled);
        let at_it = self.settling.gate.lock();
        for chat in settled.drain(..) {
            if kept.is_ok() {
                self.store.unsettled.is_settled(&chat.id);
            }
            at_it.borrow_mut().remove(&chat.id);
        }
        kept
    }

    /// Its last stop is seen to, and its words are as this version keeps them.
    /// Most chats rest: those are written together (`settled`).
    fn settle(&self, id: &str, start: &Start, settled: &mut Vec<Settled>) -> Result<()> {
        let Some((mut info, mut internal, known)) = self.store.stored(id)? else {
            settled.push(Settled::gone(id));
            return Ok(());
        };
        let as_read = (
            serde_json::to_string(&info)?,
            serde_json::to_string(&internal)?,
        );
        let mut found = Interrupted::default();
        self.tidy(start, &mut info, &mut internal, &mut found);
        let changed = |info: &SessionInfo, internal: &SessionInternal| -> Result<_> {
            Ok((
                serde_json::to_string(info)? != as_read.0,
                Some(serde_json::to_string(internal)?).filter(|state| *state != as_read.1),
            ))
        };
        let (new_info, new_state) = changed(&info, &internal)?;
        let rests =
            !awake(&info, &internal) && !start.planned.contains(id) && !start.queued.contains(id);
        if rests {
            settled.push(Settled {
                id: id.to_owned(),
                known,
                awake: false,
                info: new_info.then_some(info),
                state: new_state,
            });
        } else {
            // (What goes on here may read any chat.)
            self.keep_settled(settled)?;
            if new_info || new_state.is_some() {
                self.store.put_session(&info, &internal)?;
            }
            self.see_to(id, start, info, internal, &mut found)?;
            let Some((info, internal, _)) = self.store.stored(id)? else {
                settled.push(Settled::gone(id));
                return Ok(());
            };
            settled.push(Settled {
                id: id.to_owned(),
                known,
                awake: awake(&info, &internal),
                info: None,
                state: None,
            });
        }
        let mut all = self.settling.found.lock();
        all.resume.append(&mut found.resume);
        all.waiting.append(&mut found.waiting);
        all.worktrees.append(&mut found.worktrees);
        all.parents.extend(found.parents);
        Ok(())
    }

    /// What ended with the server goes, and what an older version kept in
    /// another way is put right.
    fn tidy(
        &self,
        start: &Start,
        info: &mut SessionInfo,
        internal: &mut SessionInternal,
        found: &mut Interrupted,
    ) {
        let id = info.id.clone();
        if start.resume && self.commands_after(&id, &mut internal.commands, start.goes_on) {
            found.waiting.push(id.clone());
        }
        self.commands_cut_off(&id, info, &internal.commands);
        // Pending attempts, including setup interrupted before Running,
        // get one immutable restart terminal and boundary.
        // There are no slots or waiters yet, including for old terminal rows
        // saved with a stale flag. Continued helpers rejoin the queue afresh.
        info.helper_queued = false;
        info.local_model_wait = None;
        info.waiting = None;
        // The power went just as its wait was over: nothing brings it back.
        if internal.wake.is_some()
            && (self.store.job_wakes()).is_ok_and(|all| all.iter().all(|(chat, ..)| *chat != id))
        {
            internal.wake = None;
        }
        chat_now::after_restart(info, internal);
        // Others ask a bot only in a channel. (In older versions a branch
        // of one took that along.)
        if info.kind == SessionKind::Chat {
            internal.asked_by = None;
        }
        if let Some(spec) = internal.subagent.as_mut() {
            spec.queued = false;
            found.worktrees.extend(spec.worktree.clone());
        }
        for a in &mut internal.attempts {
            a.finish(
                crate::store::AttemptOutcome::Interrupted,
                info.last_seq,
                None,
            );
        }
        // Kept with its marks by an older version ("## Why the lower bed").
        let plain = crate::util::plain_preview(&info.preview, "", 140);
        if !plain.is_empty() {
            info.preview = plain;
        }
        let named = if let Some(name) = dated(info) {
            Some((name.to_string(), false))
        } else if unnamed(info, internal) {
            let entries = self.store.entries(&id, 0).ok();
            let first = entries.and_then(|es| title::first(&es));
            first.map(|first| (self.veiled(first.name()), first.only_files))
        } else {
            None
        };
        if let Some((name, by_file)) = named {
            info.title = name;
            internal.titled = true;
            internal.titled_by_file = by_file;
        } else if start.look {
            info.title = self.veiled(std::mem::take(&mut info.title));
        }
    }

    /// What goes on, and what the chat is told of what doesn't.
    fn see_to(
        &self,
        id: &str,
        start: &Start,
        mut info: SessionInfo,
        mut internal: SessionInternal,
        found: &mut Interrupted,
    ) -> Result<()> {
        if start.resume
            && let Some((_, marks)) = &internal.report_wake
        {
            // The server cannot restore the gathering timer. Claim the
            // idle lead before the scheduler can start a second run.
            if start.goes_on
                && info.status == SessionStatus::Idle
                && !info.archived
                && self.running_here_since(marks)
            {
                found.resume.push(id.to_owned());
            } else {
                internal.report_wake = None;
                self.store.put_session(&info, &internal)?;
            }
        }
        if internal.claude_dependencies {
            // CLI background commands have no child session and leave an
            // Idle parent. Their runtime roster cannot survive a restart.
            internal.claude_dependencies = false;
            reset_interrupted_completion(&mut internal);
            self.store.put_session(&info, &internal)?;
        }
        // Nothing is left to do for it but what was sent meanwhile, which
        // waited for the compaction only.
        if self.only_compacted(&info) {
            info.status = SessionStatus::Idle;
            internal.goes_on = self.lost_its_turn(&info, true);
            self.store.put_session(&info, &internal)?;
        }
        if start.resume && start.goes_on && self.lost_its_turn(&info, internal.goes_on) {
            found.resume.push(id.to_owned());
        }
        if start.resume
            && let Some(ask) = &internal.asked_by
        {
            self.asked.lock().push((id.to_owned(), ask.clone()));
        }
        // Another program (the command line) looked in between the stop
        // and this start, and marked it already.
        let marked_meanwhile =
            info.status == SessionStatus::Interrupted && start.planned.contains(id);
        if !in_a_turn(&info) && !marked_meanwhile {
            if start.resume && start.goes_on && self.report_is_due(&info, &internal) {
                found.resume.push(id.to_owned());
            }
            if self.tell_commands_ended(id, &mut internal)
                && let Some((now, _)) = self.store.get_session(id)?
            {
                self.store.put_session(&now, &internal)?;
            }
        } else {
            let asked = info.status == SessionStatus::AwaitingApproval;
            info.status = SessionStatus::Interrupted;
            if let Some(parent) = &info.parent_id {
                found.parents.insert(parent.clone());
            }
            reset_interrupted_completion(&mut internal);
            self.store.put_session(&info, &internal)?;
            if let Some(spec) = internal.subagent.as_mut() {
                spec.interrupted_by_restart = true;
                self.store.put_session(&info, &internal)?;
            }
            self.cut_off.lock().insert(id.to_owned());
            let unattended = info.kind == SessionKind::Job
                || (info.kind == SessionKind::Chat && info.permission == PermissionMode::Auto);
            // A subagent at work when an update stopped the server goes on
            // too, and reports to its chat as it would have (not Claude
            // Code's: Claude Code resumes those itself; not a memory review).
            let helper = info.kind == SessionKind::Subagent
                && (info.parent_id.is_none()
                    || (info.parent_call.is_some() && internal.subagent.is_none())
                    || info.internal);
            let auto = start.resume
                && !info.private
                // How deep it was in bots asking bots isn't known (data
                // from before that was written down).
                && !(info.kind == SessionKind::Channel
                    && internal.delegated_recall.is_some()
                    && internal.asked_by.is_none())
                && !helper
                && !internal.stopped
                // Cut off again and again before it got anywhere: it may
                // be what stops the server.
                && internal.cut_offs < 3
                && !self.job_starts_again(&info)
                && (start.clean
                    || internal.goes_on
                    || match start.mode {
                        ResumeOnRestart::Off => false,
                        ResumeOnRestart::All => true,
                        ResumeOnRestart::Unattended => unattended,
                    });
            // Before its turn came nothing of it can have stopped the server.
            let began = !internal.goes_on;
            internal.goes_on = auto;
            if !auto {
                internal.cut_offs = 0;
            } else if began && !asked && !start.clean && !self.only_rested(id) {
                internal.cut_offs += 1;
            }
            if auto {
                // Whoever waited for its answer gets it as a message, and
                // is owed one from here on.
                if let Some(ask) = internal.asked_by.as_mut().filter(|a| !a.done) {
                    ask.waits = false;
                    info.working_for.get_or_insert_with(|| ask.work.clone());
                }
                // Still at work for the next start, should this one end
                // before the chat's turn comes.
                info.status = SessionStatus::Running;
                self.going_on.lock().insert(id.to_owned());
            }
            self.store.put_session(&info, &internal)?;
            // Work that goes on by itself shows that it does.
            if !auto {
                chat_now::cut_off(&mut info.now);
                self.store.put_session(&info, &internal)?;
                let text = if info.kind == SessionKind::Subagent {
                    "Cut off by a restart."
                } else {
                    "Cut off by a restart. Send a message to continue."
                };
                let _ = self.store.append(
                    id,
                    EntryBody::Notice {
                        level: NoticeLevel::Warning,
                        text: text.into(),
                        learned: Vec::new(),
                    },
                );
                self.tell_commands_ended(id, &mut internal);
                if let Some((now, _)) = self.store.get_session(id)? {
                    info = now;
                    self.store.put_session(&info, &internal)?;
                }
            }
            if auto {
                found.resume.push(id.to_owned());
            } else if info.kind == SessionKind::Job {
                self.job_run_finished(
                    id,
                    "interrupted",
                    "The server stopped while it ran; open its chat to continue.",
                );
            }
            if !auto && info.working_for.is_some() {
                self.handoff_cut_off(&mut info, &internal);
                self.store.put_session(&info, &internal)?;
            }
        }
        Ok(())
    }

    /// Of a chat at rest nothing is seen to any more. So that nothing is
    /// forgotten in `awake`: a start of a debug build looks at them all the same.
    #[cfg(debug_assertions)]
    fn resting_chats_rest(&self) -> Result<()> {
        let start = Start::default();
        for (mut info, mut internal) in self.store.resting()? {
            let as_read = serde_json::to_string(&(&info, &internal))?;
            let due = awake(&info, &internal) || self.report_is_due(&info, &internal);
            let mut found = Interrupted::default();
            self.tidy(&start, &mut info, &mut internal, &mut found);
            let still = serde_json::to_string(&(&info, &internal))?;
            assert!(
                !due && still == as_read,
                "at rest: {as_read}\nand yet: {still}"
            );
        }
        Ok(())
    }

    /// Behind the open port: the chats a start left for later, a few at a time.
    /// What stops in the middle goes on with the next start.
    pub(super) fn settle_the_rest(
        self: &Arc<Self>,
        mut worktrees: Vec<crate::worktree::WorktreeState>,
        new_results: Arc<crate::store::ResultRefs>,
    ) {
        let me = Arc::downgrade(self);
        let runtime = tokio::runtime::Handle::current();
        let later = std::mem::take(&mut *self.settling.later.lock());
        let work = move || {
            let mut ahead = me.upgrade().and_then(|me| me.store.reads_ahead());
            let (mut left, mut failed) = (&later[..], false);
            let mut rest = REST;
            while !left.is_empty() {
                std::thread::sleep(rest);
                let Some(me) = me.upgrade() else { return };
                if me.stopping.load(std::sync::atomic::Ordering::SeqCst) {
                    return;
                }
                let began = Instant::now();
                let some = &left[..left.len().min(AT_ONCE)];
                // From a slow disk it comes here, not while a chat waits.
                let some = match &mut ahead {
                    Some(ahead) => &some[..ahead.read(some, STEP).clamp(1, some.len())],
                    None => some,
                };
                left = match me.settle_all(some) {
                    Ok(done) => &left[done..],
                    Err(e) => {
                        tracing::warn!("a chat of an older version is not settled: {e:#}");
                        failed = true;
                        // The one it is stuck at waits for the next start.
                        let stuck = some.iter().position(|id| me.store.unsettled.has(id));
                        &left[stuck.map_or(some.len(), |at| at + 1)..]
                    }
                };
                worktrees.append(&mut me.take_up_late(&runtime));
                rest = (began.elapsed() * 20).clamp(REST, MOST_REST);
            }
            let Some(me) = me.upgrade() else { return };
            if failed {
                return;
            }
            if let Err(e) = me.store.kv_set(NAMES_VEILED, "1") {
                tracing::warn!("could not note that all chats are settled: {e:#}");
            }
            me.prune_worktrees(&runtime, worktrees, new_results);
        };
        let named = std::thread::Builder::new().name("settle-chats".into());
        if let Err(e) = named.spawn(work) {
            tracing::warn!("the chats of an older version are settled when they are read: {e}");
        }
    }

    /// Hardly ever: a chat that nobody used for long goes on by itself after all.
    fn take_up_late(
        self: &Arc<Self>,
        runtime: &tokio::runtime::Handle,
    ) -> Vec<crate::worktree::WorktreeState> {
        let found = std::mem::take(&mut *self.settling.found.lock());
        let _on = runtime.enter();
        let chats = self.claim_for_resume(found.resume);
        for id in found.waiting {
            self.line_up_again(&id);
        }
        if !chats.is_empty() {
            self.taking_up
                .store(true, std::sync::atomic::Ordering::Relaxed);
            runtime.spawn(self.clone().start_again(chats));
        }
        found.worktrees
    }

    /// Kept work of helpers that no helper has any more goes. `worktrees` are
    /// those of all helpers there are.
    pub(super) fn prune_worktrees(
        &self,
        runtime: &tokio::runtime::Handle,
        worktrees: Vec<crate::worktree::WorktreeState>,
        new_results: Arc<crate::store::ResultRefs>,
    ) {
        if worktrees.is_empty() {
            return;
        }
        let sandbox = self.sandbox_spec();
        runtime.spawn(async move {
            crate::worktree::prune_results_at_start(worktrees, &new_results, sandbox.as_ref())
                .await;
        });
    }
}
