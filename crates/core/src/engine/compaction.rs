//! Context compaction: the stages are described in `context.rs`.
//!
//! Only stage 2, the summariser, is slow (minutes for a big model and a long
//! history), so it runs ahead of time: when a request crosses the trigger and
//! the cheap stages can't free enough (or before, when that is already
//! certain), the checkpoint is written in the background while the agent
//! keeps working, and it is swapped in at the next step once ready. The
//! agent waits only if the context reaches its hard limit first. Stopping a
//! turn mid-compaction commits nothing: a half-written checkpoint is never
//! saved.

use std::time::Instant;

use super::*;

/// Start the checkpoint early, at this share of the trigger, when the cheap
/// stages can't possibly free enough by the time the trigger is reached.
const EARLY: f64 = 0.85;

/// A checkpoint being written ahead of time (or written and not yet used).
pub(super) struct PreCheckpoint {
    /// The compaction it continues (that entry's seq; 0 when there is none).
    base: u64,
    /// It summarises the history before this seq; the verbatim tail starts here.
    upto: u64,
    /// Written while the chat waits for its next message, after it was
    /// switched to a model it is too long for (`fit.rs`).
    idle: bool,
    cancel: CancellationToken,
    /// `None` while it is being written, then the checkpoint, a normal
    /// failure (try on the blocking path), or a provider safety stop.
    rx: tokio::sync::watch::Receiver<Option<Result<Option<String>, SummaryError>>>,
}

impl PreCheckpoint {
    /// The chat is being fitted to its model right now, between turns.
    pub(super) fn fitting(&self) -> bool {
        self.idle && self.writing()
    }

    pub(super) fn writing(&self) -> bool {
        self.rx.borrow().is_none()
    }
}

impl Drop for PreCheckpoint {
    fn drop(&mut self) {
        self.cancel.cancel();
    }
}

/// No model could summarise: what the user must know of it.
const ROUGH_SUMMARY: &str = "The older part of this chat couldn't be summarised, so the agent only has a rough outline of it. The chat itself is complete.";

/// An edit of the history that frees enough without a checkpoint.
enum Trim {
    /// Stage 0: earlier reasoning is no longer replayed.
    Reasoning { freed: u64 },
    /// Stage 1: tool output before `point` becomes references.
    Output { point: u64, freed: u64 },
}

/// The cheap edit that brings `estimate` well below the trigger, if one
/// does. Reasoning first: it is usually the bulk of a long tool loop, and
/// dropping it loses no facts (calls and results stay).
fn cheap_trim(
    entries: &[Entry],
    internal: &SessionInternal,
    estimate: u64,
    budget: &context::Budget,
    cal: f64,
    pictures: &context::PictureTokens<'_>,
) -> Option<Trim> {
    let enough = |freed: u64| estimate.saturating_sub(freed) < budget.trigger * 3 / 4;
    let freed = (context::replayed_thinking(entries, internal) as f64 * cal) as u64;
    if freed > 0 && enough(freed) {
        return Some(Trim::Reasoning { freed });
    }
    let (point, saved) = context::prune_point(entries, internal, budget.keep_recent, pictures);
    let freed = (saved as f64 * cal) as u64;
    (point > internal.pruned_until && enough(freed)).then_some(Trim::Output { point, freed })
}

/// How one region is summarised.
#[derive(Clone)]
struct SummaryJob {
    sid: String,
    model: ModelRef,
    fast: bool,
    /// Summarise entries with `from <= seq < cut`.
    from: u64,
    cut: u64,
    /// The checkpoint so far (the region before `from`).
    previous: Option<String>,
    ledger: Option<TaskLedger>,
    focus: Option<String>,
    /// Size to aim for, in tokens.
    target: u64,
    /// Transcript tokens per summariser call.
    chunk: u64,
    /// `model` is the chat's own: no other takes over when it fails, and
    /// what it can't summarise is listed roughly.
    last: bool,
}

#[derive(Clone)]
enum SummaryError {
    Cancelled,
    Refused,
}

impl SummaryError {
    fn into_error(self) -> anyhow::Error {
        match self {
            Self::Cancelled => anyhow!("cancelled"),
            Self::Refused => anyhow!(crate::llm::LlmError::new(
                ErrorKind::SafetyStop,
                PROVIDER_SAFETY_NOTICE
            )),
        }
    }
}

/// Shows "Compacting" while the agent really waits for the summariser.
struct ShowCompacting<'a> {
    inner: &'a Inner,
    rt: &'a Rt,
    previous: SessionStatus,
}

impl<'a> ShowCompacting<'a> {
    fn new(inner: &'a Inner, rt: &'a Rt) -> Self {
        let previous = rt.st.lock().info.status;
        inner.set_status(rt, SessionStatus::Compacting);
        Self {
            inner,
            rt,
            previous,
        }
    }
}

impl Drop for ShowCompacting<'_> {
    fn drop(&mut self) {
        self.inner.set_status(
            self.rt,
            if self.previous == SessionStatus::Compacting {
                SessionStatus::Idle
            } else {
                self.previous
            },
        );
    }
}

/// The history was edited (the start of the prompt changes anyway): the
/// ledger shown beside the checkpoint catches up at no extra cache cost.
pub(super) fn history_edited(st: &mut RtState) {
    st.internal.ledger_shown = Some(st.info.task.clone().unwrap_or_default());
}

impl Inner {
    pub(super) fn compact_budget(
        &self,
        rt: &Rt,
        model: &ModelRef,
        info: &ModelInfo,
    ) -> context::Budget {
        let cfg = self.context_cfg(model, info.context_window);
        let mut budget = context::budget(info.context_window, self.reply_limit(model, info), &cfg);
        if let Some(ceiling) = self.adaptive_ceiling(model, info, cfg)
            && let Some(learned) = rt
                .st
                .lock()
                .internal
                .checkpoint_headrooms
                .iter()
                .find(|h| &h.model == model)
        {
            budget.trigger = budget.trigger.max(learned.trigger.min(ceiling));
        }
        budget
    }

    fn adaptive_ceiling(
        &self,
        model: &ModelRef,
        info: &ModelInfo,
        mut cfg: crate::config::ContextConfig,
    ) -> Option<u64> {
        if cfg.budget == 0
            || self
                .config
                .read()
                .tuning_for(model)
                .context_budget
                .is_some()
        {
            return None;
        }
        cfg.budget = 0;
        Some(context::budget(info.context_window, self.reply_limit(model, info), &cfg).trigger)
    }

    pub(super) async fn compact(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        force: bool,
        focus: Option<&str>,
        cancel: &CancellationToken,
    ) -> Result<bool> {
        let id = rt.st.lock().info.id.clone();
        let entries = self.store.context_history(&id)?;
        // Ends when the chat moves to another model (`context_moved`): what
        // is too long for this one may fit that one whole.
        let here = CancellationToken::new();
        let (system, tools, internal, ledger, model, view) = {
            let mut st = rt.st.lock();
            // A summary the user asked for is theirs on any model.
            if st.info.status != SessionStatus::Compacting {
                st.fitting = Some(here.clone().drop_guard());
            }
            let system = self.system_prompt(&mut st);
            let view = self.view_for(&entries, &st);
            (
                system,
                self.tool_specs(&st),
                st.internal.clone(),
                st.info.task.clone(),
                self.effective_model(&st),
                view,
            )
        };
        let info = self
            .providers
            .model_info(&model)
            .ok_or_else(|| anyhow!("unknown model {model}"))?;
        let budget = self.compact_budget(rt, &model, &info);
        let cal = internal.calibration(&model);
        let pictures = self.picture_tokens(&model, &internal);
        let estimate = context::estimate_request_with(&system, &tools, &view.messages, &pictures)
            .calibrated(cal);
        if !force && estimate <= budget.trigger {
            return Ok(false);
        }
        // The system prompt and tools: in every request, whatever is compacted.
        let examples = self.small_examples(&rt.st.lock());
        let fixed = (context::estimate_request(&system, &tools, &examples) as f64 * cal) as u64;
        tokio::select! {
            biased;
            () = here.cancelled() => Ok(false),
            done = self.compact_inner(
                rt,
                &model,
                &entries,
                &internal,
                ledger.as_ref(),
                estimate,
                fixed,
                budget,
                force,
                focus,
                &here,
                cancel,
            ) => done,
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn compact_inner(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        model: &ModelRef,
        entries: &Arc<Vec<Entry>>,
        internal: &SessionInternal,
        ledger: Option<&TaskLedger>,
        estimate: u64,
        fixed: u64,
        budget: context::Budget,
        force: bool,
        focus: Option<&str>,
        here: &CancellationToken,
        cancel: &CancellationToken,
    ) -> Result<bool> {
        let cal = internal.calibration(model);
        let pictures = self.picture_tokens(model, internal);
        let trim = (!force)
            .then(|| cheap_trim(entries, internal, estimate, &budget, cal, &pictures))
            .flatten();
        if let Some(trim) = trim {
            let next = entries.last().map(|e| e.seq + 1).unwrap_or(0);
            {
                let mut st = rt.st.lock();
                // Reasoning written before an edit of the output no longer
                // matches the history it came from (Claude refuses it): it
                // stops being replayed either way.
                st.internal.thinking_before = next;
                if let Trim::Output { point, .. } = trim {
                    st.internal.pruned_until = point;
                }
                history_edited(&mut st);
            }
            self.save(rt);
            match trim {
                Trim::Reasoning { freed } => tracing::info!(
                    "context trimmed: ~{}k tokens of earlier reasoning",
                    freed / 1000
                ),
                Trim::Output { freed, .. } => tracing::info!(
                    "context trimmed: ~{}k tokens of older tool output",
                    freed / 1000
                ),
            }
            return Ok(true);
        }

        // Stage 2: fold older turns into a checkpoint.
        let previous = context::last_compaction(entries);
        let base = previous.map(|(seq, _, _)| seq).unwrap_or(0);
        let mut from = previous.map(|(_, _, f)| f).unwrap_or(0);
        let keep = if force {
            budget.keep_recent / 2
        } else {
            budget.keep_recent
        };
        let Some(cut) = context::checkpoint_cut(entries, from, keep, internal, &pictures) else {
            let (point, _) = context::prune_point(entries, internal, budget.keep_recent, &pictures);
            if point > internal.pruned_until {
                {
                    let mut st = rt.st.lock();
                    st.internal.pruned_until = point;
                    st.internal.thinking_before = entries.last().map(|e| e.seq + 1).unwrap_or(0);
                    history_edited(&mut st);
                }
                self.save(rt);
                return Ok(true);
            }
            return Ok(false);
        };
        let mut job = self.summary_job(rt, budget, focus, ledger)?;
        job.previous = previous.map(|(_, s, _)| context::core_of(s).to_string());

        // A checkpoint written ahead of time: use it, wait for it at the hard
        // limit, or start one and keep working until then.
        let hard = hard_limit(&budget);
        let pending = {
            let st = rt.st.lock();
            st.pre
                .as_ref()
                .filter(|p| p.base == base && p.upto > from)
                // Asked for by the user (or a request that didn't fit): one
                // written for the chat as it is now is what they want too.
                .filter(|p| !force || (p.idle && focus.is_none()))
                .map(|p| (p.upto, p.idle, p.rx.clone()))
        };
        if !force || pending.is_some() {
            match pending {
                Some((upto, idle, mut rx)) => {
                    let ready = rx.borrow().clone();
                    let written = match ready {
                        Some(r) => r,
                        None if !force && estimate < hard => return Ok(false),
                        None => {
                            let _shown = ShowCompacting::new(self, rt);
                            let started = Instant::now();
                            let r = tokio::select! {
                                r = rx.wait_for(Option::is_some) => r.ok().and_then(|v| v.clone()).unwrap_or(Ok(None)),
                                _ = cancel.cancelled() => return Err(anyhow!("cancelled")),
                            };
                            tracing::info!(
                                "session {}: waited {:.0?} for the checkpoint being written",
                                job.sid,
                                started.elapsed()
                            );
                            r
                        }
                    };
                    rt.st.lock().pre = None;
                    if let Some(core) = written.map_err(SummaryError::into_error)? {
                        if idle {
                            // Not while it was written: the switch alone
                            // asks no other model for anything.
                            self.start_review(rt);
                        }
                        let full = self.with_words(&job.sid, &core, upto, entries);
                        let small = || {
                            let after = after_tokens(
                                entries, internal, ledger, &full, upto, cal, &pictures,
                            );
                            // Nobody waits for a second one where only the new
                            // message came since.
                            let enough = if idle {
                                budget.trigger * 4 / 5
                            } else {
                                budget.trigger * 3 / 5
                            };
                            fixed + after <= enough
                        };
                        if upto >= cut || small() {
                            return self.commit(
                                rt, model, entries, internal, ledger, full, upto, estimate, fixed,
                                budget, here,
                            );
                        }
                        // Too much happened since: summarise only the rest.
                        job.previous = Some(core);
                        from = upto;
                    } else if !job.last {
                        // Its writer just failed: not the same again.
                        job = self.job_on(job, model.clone(), &budget);
                    }
                }
                // Not ahead on a server that takes one request at a time:
                // the agent's steps would queue behind it anyway, each one
                // pushing the other's cached prompt out.
                None if estimate < hard
                    && ahead_pays(&budget, fixed, job.target)
                    && !self.shares_server(rt, &job.model) =>
                {
                    self.start_review(rt);
                    job.from = from;
                    job.cut = cut;
                    self.start_precheckpoint(rt, entries, base, job, None);
                    return Ok(false);
                }
                None => {}
            }
        }

        // Nothing of the region summarised yet (no part of a checkpoint
        // written ahead is reused): the chat's own request covers it as is.
        let whole = from == previous.map(|(_, _, f)| f).unwrap_or(0);
        if whole {
            // Before anything is summarised away, let the memory review keep
            // what is worth keeping (a checkpoint written ahead started it).
            self.start_review(rt);
        }
        let _shown = ShowCompacting::new(self, rt);
        job.from = from;
        job.cut = cut;
        let started = Instant::now();
        let in_place = whole.then_some(&**rt);
        let (mut core, mut failed) = self
            .summarize(&job, entries, cancel, in_place)
            .await
            .map_err(SummaryError::into_error)?;
        if !job.last
            && let Some(why) = &failed
        {
            tracing::warn!("{} could not summarise ({why}); {model} does", job.model);
            job = self.job_on(job, model.clone(), &budget);
            (core, failed) = self
                .summarize(&job, entries, cancel, in_place)
                .await
                .map_err(SummaryError::into_error)?;
        }
        tracing::info!(
            "session {}: checkpoint of entries {}..{} written in {:.0?}",
            job.sid,
            job.from,
            job.cut,
            started.elapsed()
        );
        if cancel.is_cancelled() {
            return Err(anyhow!("cancelled"));
        }
        let summary = self.with_words(&job.sid, &core, cut, entries);
        let done = self.commit(
            rt, model, entries, internal, ledger, summary, cut, estimate, fixed, budget, here,
        )?;
        if done && let Some(why) = failed {
            tracing::warn!("the summariser failed ({why}); used a structured fallback checkpoint");
            self.notice(rt, NoticeLevel::Warning, ROUGH_SUMMARY);
        }
        Ok(done)
    }

    /// Below the compaction trigger, past the observation budget (see
    /// `observation_budget`): old tool output becomes references in one
    /// batch (the newest third of the budget of tool output and the last
    /// replies stay, see `context::observation_point`), and the reasoning
    /// before them is no longer replayed. Only when that frees at least a
    /// quarter of the budget, so the prompt cache misses once per batch;
    /// when it would free less, it looks again after the context grew by
    /// an eighth (`floor`). True when it trimmed.
    pub(super) fn trim_observations(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        prepared: &Prepared,
        floor: &mut u64,
    ) -> bool {
        let (id, model, cal, obs) = {
            let st = rt.st.lock();
            let model = self.effective_model(&st);
            let obs = self.observation_budget(&st, &model);
            let cal = st.internal.calibration(&model);
            (st.info.id.clone(), model, cal, obs)
        };
        let estimate = prepared.estimate.calibrated(cal);
        if obs == 0 || estimate <= obs.max(*floor) || self.runs_claude_code(&rt.st.lock()) {
            return false;
        }
        let Some(info) = self.providers.model_info(&model) else {
            return false;
        };
        if obs >= self.compact_budget(rt, &model, &info).trigger {
            return false; // compaction comes first
        }
        let Ok(entries) = self.store.context_history(&id) else {
            return false;
        };
        let internal = rt.st.lock().internal.clone();
        let (point, saved) = context::observation_point(
            &entries,
            &internal,
            obs / 3,
            &self.picture_tokens(&model, &internal),
        );
        let saved = (saved as f64 * cal) as u64;
        if point <= internal.pruned_until || saved < obs / 4 {
            *floor = estimate + obs / 8;
            return false;
        }
        // The reasoning of the replies kept stays with them (the work in
        // hand); older reasoning goes with the output it was about. Claude
        // refuses reasoning replayed over an edited history: none for it.
        let keep_reasoning =
            self.providers.kind_of(&model.provider) != Some(ProviderKind::Anthropic);
        {
            let mut st = rt.st.lock();
            st.internal.pruned_until = point;
            st.internal.thinking_before = if keep_reasoning {
                st.internal.thinking_before.max(point)
            } else {
                entries.last().map(|e| e.seq + 1).unwrap_or(0)
            };
            history_edited(&mut st);
        }
        self.save(rt);
        tracing::info!(
            "context trimmed: ~{}k tokens of older tool output",
            saved / 1000
        );
        true
    }

    /// Before the trigger: when the cheap stages can't free enough by the
    /// time it is reached (even if everything added until then could be
    /// stubbed), start writing the checkpoint now so it is ready in time.
    pub(super) fn precompact_early(self: &Arc<Self>, rt: &Arc<Rt>, prepared: &Prepared) {
        let estimate = prepared.estimate;
        let (id, model, has_pre, cal) = {
            let st = rt.st.lock();
            let model = self.effective_model(&st);
            let cal = st.internal.calibration(&model);
            (st.info.id.clone(), model, st.pre.is_some(), cal)
        };
        if has_pre || self.runs_claude_code(&rt.st.lock()) {
            return;
        }
        let Some(info) = self.providers.model_info(&model) else {
            return;
        };
        let budget = self.compact_budget(rt, &model, &info);
        let estimate = estimate.calibrated(cal);
        if (estimate as f64) < budget.trigger as f64 * EARLY || estimate > budget.trigger {
            return;
        }
        let fixed =
            (context::estimate_request(&prepared.request.system, &prepared.request.tools, &[])
                as f64
                * cal) as u64;
        let Ok(entries) = self.store.context_history(&id) else {
            return;
        };
        let internal = rt.st.lock().internal.clone();
        let thinking = (context::replayed_thinking(&entries, &internal) as f64 * cal) as u64;
        let pictures = self.picture_tokens(&model, &internal);
        let (_, saved) = context::prune_point(&entries, &internal, budget.keep_recent, &pictures);
        let saved = (saved as f64 * cal) as u64;
        let growth = budget.trigger - estimate;
        if thinking + saved + growth >= budget.trigger / 4 {
            return; // a trim may still do
        }
        let previous = context::last_compaction(&entries);
        let base = previous.map(|(seq, _, _)| seq).unwrap_or(0);
        let from = previous.map(|(_, _, f)| f).unwrap_or(0);
        let Some(cut) =
            context::checkpoint_cut(&entries, from, budget.keep_recent, &internal, &pictures)
        else {
            return;
        };
        let ledger = rt.st.lock().info.task.clone();
        let Ok(mut job) = self.summary_job(rt, budget, None, ledger.as_ref()) else {
            return;
        };
        if !ahead_pays(&budget, fixed, job.target) || self.shares_server(rt, &job.model) {
            return;
        }
        job.previous = previous.map(|(_, s, _)| context::core_of(s).to_string());
        job.from = from;
        job.cut = cut;
        self.start_review(rt);
        self.start_precheckpoint(rt, &entries, base, job, None);
    }

    /// Between turns, after a switch to a model the chat is too long for:
    /// write the checkpoint now, so the next message is answered at once.
    /// Only where the user's own server writes it (a hosted model costs
    /// money, and the switch may not be the last) and nobody else has to
    /// wait for that ([`Providers::spare_room`]), and only what the next
    /// message would do anyway. It is used, not before, when that message
    /// comes ([`compact_inner`](Self::compact_inner)).
    pub(super) async fn prepare_ahead(self: &Arc<Self>, rt: &Arc<Rt>) {
        let copy = {
            let st = rt.st.lock();
            if st.running
                || st.pre.is_some()
                || st.depth > 0
                || st.info.internal
                || is_room(&st.info)
                || self.runs_claude_code(&st)
            {
                return;
            }
            st.counting_copy()
        };
        let at = (copy.info.model.clone(), copy.info.last_seq);
        let (me, chat) = (self.clone(), rt.clone());
        let found =
            tokio::task::spawn_blocking(move || me.checkpoint_needed(&chat, copy).ok().flatten())
                .await;
        if let Ok(Some((entries, base, job))) = found {
            self.start_precheckpoint(rt, &entries, base, job, Some(at));
            self.save(rt);
        }
    }

    /// The checkpoint the next message would have to wait for.
    #[allow(clippy::type_complexity)]
    fn checkpoint_needed(
        &self,
        rt: &Rt,
        mut st: RtState,
    ) -> Result<Option<(Arc<Vec<Entry>>, u64, SummaryJob)>> {
        let entries = self.store.context_history(&st.info.id)?;
        let p = self.request_of(&mut st, &entries);
        let info = self
            .providers
            .model_info(&p.model)
            .ok_or_else(|| anyhow!("unknown model {}", p.model))?;
        let budget = self.compact_budget(rt, &p.model, &info);
        let cal = st.internal.calibration(&p.model);
        let estimate = p.estimate.calibrated(cal);
        let pictures = self.picture_tokens(&p.model, &st.internal);
        if estimate <= budget.trigger
            || cheap_trim(&entries, &st.internal, estimate, &budget, cal, &pictures).is_some()
        {
            return Ok(None);
        }
        let mut job = self.summary_job(rt, budget, None, st.info.task.as_ref())?;
        if !self.providers.spare_room(&job.model) {
            return Ok(None);
        }
        let previous = context::last_compaction(&entries);
        let base = previous.map_or(0, |(seq, _, _)| seq);
        job.from = previous.map_or(0, |(_, _, f)| f);
        job.previous = previous.map(|(_, s, _)| context::core_of(s).to_string());
        let cut = context::checkpoint_cut(
            &entries,
            job.from,
            budget.keep_recent,
            &st.internal,
            &pictures,
        );
        Ok(cut.map(|cut| {
            job.cut = cut;
            (entries, base, job)
        }))
    }

    /// The checkpoint written between turns is ready: the meter shows what
    /// the next message goes with. One that failed is dropped, and that
    /// message writes its own.
    fn prepared(&self, rt: &Rt, cancel: &CancellationToken, core: Option<&str>) {
        let (id, internal, ledger, model, upto) = {
            let mut st = rt.st.lock();
            if cancel.is_cancelled() || st.running {
                return;
            }
            let Some(upto) = st.pre.as_ref().map(|p| p.upto) else {
                return;
            };
            if core.is_none() {
                st.pre = None;
            }
            (
                st.info.id.clone(),
                st.internal.clone(),
                st.info.task.clone(),
                st.info.model.clone(),
                upto,
            )
        };
        if let Some(core) = core
            && let Ok(entries) = self.store.context_history(&id)
        {
            let cal = internal.calibration(&model);
            let pictures = self.picture_tokens(&model, &internal);
            let full = self.with_words(&id, core, upto, &entries);
            let after = after_tokens(
                &entries,
                &internal,
                ledger.as_ref(),
                &full,
                upto,
                cal,
                &pictures,
            );
            let mut copy = rt.st.lock().counting_copy();
            let system = self.system_prompt(&mut copy);
            let fixed = context::estimate_request(&system, &self.tool_specs(&copy), &[]);
            let mut st = rt.st.lock();
            if cancel.is_cancelled() || st.running {
                return;
            }
            st.info.context.tokens = after + (fixed as f64 * cal) as u64;
            st.info.context.source = Some(fit::PREPARED.into());
        }
        self.save(rt);
    }

    /// Write the checkpoint for `job` in the background. `idle`: between
    /// turns, while the chat is on that model and ends at that entry.
    fn start_precheckpoint(
        self: &Arc<Self>,
        rt: &Arc<Rt>,
        entries: &[Entry],
        base: u64,
        job: SummaryJob,
        idle: Option<(ModelRef, u64)>,
    ) {
        let (tx, rx) = tokio::sync::watch::channel(None);
        let cancel = CancellationToken::new();
        {
            let mut st = rt.st.lock();
            if let Some((model, seq)) = &idle
                && (st.running || st.info.model != *model || st.info.last_seq != *seq)
            {
                return;
            }
            st.pre = Some(PreCheckpoint {
                base,
                upto: job.cut,
                idle: idle.is_some(),
                cancel: cancel.clone(),
                rx,
            });
        }
        tracing::info!(
            "session {}: writing a checkpoint of entries {}..{} in the background",
            job.sid,
            job.from,
            job.cut
        );
        // Only what the summariser reads: the session itself isn't held.
        let read = |e: &&Entry| e.seq >= job.from && e.seq < job.cut;
        let region: Arc<Vec<Entry>> = Arc::new(entries.iter().filter(read).cloned().collect());
        let me = self.clone();
        let waiting = idle.map(|_| rt.clone());
        let checkpoint = async move {
            let started = Instant::now();
            let out = match me.summarize(&job, &region, &cancel, None).await {
                Ok((core, None)) => Ok(Some(core)),
                Ok((_, Some(why))) => {
                    tracing::warn!("session {}: background checkpoint failed: {why}", job.sid);
                    Ok(None)
                }
                Err(SummaryError::Cancelled) => return,
                Err(e) => Err(e),
            };
            tracing::info!(
                "session {}: background checkpoint ready in {:.0?}",
                job.sid,
                started.elapsed()
            );
            let core = out.as_ref().ok().cloned().flatten();
            let _ = tx.send(Some(out));
            if let Some(rt) = waiting {
                me.prepared(&rt, &cancel, core.as_deref());
            }
        };
        tokio::spawn(crate::activity::monitor(
            &crate::activity::CHECKPOINT,
            checkpoint,
        ));
    }

    fn start_review(self: &Arc<Self>, rt: &Arc<Rt>) {
        let review = {
            let st = rt.st.lock();
            st.info.kind == SessionKind::Chat
                && !st.info.private
                && st.depth == 0
                && st.internal.user_turns > st.internal.reviewed_turns
                && self.config.read().memory.enabled
                && self.config.read().agent.review_interval > 0
        };
        if review {
            tokio::spawn(self.clone().review(rt.clone()));
        }
    }

    /// The summariser and the sizes for this session's checkpoints.
    fn summary_job(
        &self,
        rt: &Rt,
        budget: context::Budget,
        focus: Option<&str>,
        ledger: Option<&TaskLedger>,
    ) -> Result<SummaryJob> {
        // A private chat is only ever sent to the model the user chose for it.
        let (sid, own, private, fast) = {
            let st = rt.st.lock();
            (
                st.info.id.clone(),
                st.info.model.clone(),
                st.info.private,
                st.info.fast,
            )
        };
        let utility = (!private)
            .then(|| self.config.read().utility_model())
            .flatten()
            .filter(|m| {
                *m != own
                    && self.providers.model_info(m).is_some()
                    && !self.providers.is_offline(&m.provider)
            });
        let last = utility.is_none();
        let job = SummaryJob {
            sid,
            model: own.clone(),
            // The agent waits on it, so it gets the chat's speed.
            fast,
            from: 0,
            cut: 0,
            previous: None,
            ledger: ledger.cloned(),
            focus: focus.map(str::to_string),
            target: 0,
            chunk: 0,
            last,
        };
        Ok(SummaryJob {
            last,
            ..self.job_on(job, utility.unwrap_or(own), &budget)
        })
    }

    /// `job` for `model`, the chat's own, to write in pieces it can take.
    fn job_on(&self, job: SummaryJob, model: ModelRef, budget: &context::Budget) -> SummaryJob {
        let window = self
            .providers
            .model_info(&model)
            .map(|m| m.context_window)
            .unwrap_or(budget.window);
        // For the chat's window, and no more than its writer can handle.
        let target = ((budget.window as f64 * 0.04).clamp(1_500.0, 6_000.0) as u64).min(window / 8);
        SummaryJob {
            model,
            target,
            chunk: chunk_for(window, target, job.ledger.as_ref()),
            last: true,
            ..job
        }
    }

    /// Summarise `job`'s region in chunks that fit the summariser, each
    /// updating the checkpoint so far, then condense it if it grew past its
    /// budget. Returns the checkpoint and, when a chunk could not be
    /// summarised (it is then listed in a structured fallback, or left to
    /// the chat's own model: [`SummaryJob::last`]), why.
    async fn summarize(
        &self,
        job: &SummaryJob,
        entries: &Arc<Vec<Entry>>,
        cancel: &CancellationToken,
        in_place: Option<&Rt>,
    ) -> Result<(String, Option<String>), SummaryError> {
        let written = match in_place {
            Some(rt) => self.checkpoint_in_place(rt, job, entries, cancel).await,
            None => None,
        };
        let (core, failed) = match written {
            Some(r) => (Some(r?), None),
            None => self.summarize_transcript(job, entries, cancel).await?,
        };
        if failed.is_some() && !job.last {
            return Ok((String::new(), failed));
        }
        let core = self
            .condensed(job, core.unwrap_or_default(), cancel)
            .await?;
        Ok((core, failed))
    }

    /// Keep checkpoints bounded however long the task runs: updates tend to
    /// accrete, so one well over budget gets a condensing pass.
    async fn condensed(
        &self,
        job: &SummaryJob,
        core: String,
        cancel: &CancellationToken,
    ) -> Result<String, SummaryError> {
        if crate::util::estimate_tokens(&core) <= job.target * 3 / 2 {
            return Ok(core);
        }
        if cancel.is_cancelled() {
            return Err(SummaryError::Cancelled);
        }
        let prompt = context::condense_prompt(&core, job.target);
        match self
            .complete_text(
                &job.model,
                context::SUMMARY_SYSTEM,
                &prompt,
                cancel,
                (&job.sid, "compaction"),
                job.fast,
                ThinkingLevel::Low,
            )
            .await
        {
            Ok(shorter) => Ok(match context::accept_summary(&shorter) {
                Ok(shorter) if shorter.len() < core.len() => shorter,
                _ => core,
            }),
            Err(_) if cancel.is_cancelled() => Err(SummaryError::Cancelled),
            Err(e) if provider_safety_stop(&e) => Err(SummaryError::Refused),
            Err(_) => Ok(core),
        }
    }

    /// Summarise `job`'s region from a transcript of it, in chunks that fit
    /// the summariser, each updating the checkpoint so far. Returns the
    /// checkpoint and, when a chunk could not be summarised (it is then
    /// listed in a structured fallback), why.
    async fn summarize_transcript(
        &self,
        job: &SummaryJob,
        entries: &[Entry],
        cancel: &CancellationToken,
    ) -> Result<(Option<String>, Option<String>), SummaryError> {
        let region: Vec<&Entry> = entries
            .iter()
            .filter(|e| e.seq >= job.from && e.seq < job.cut)
            .collect();
        let mut boundaries = Vec::new();
        let mut chunk_start = job.from;
        let mut acc = 0u64;
        for e in &region {
            let t = crate::util::estimate_tokens(&context::transcript_entry(e));
            if acc + t > job.chunk
                && acc > 0
                && matches!(e.body, EntryBody::User { .. } | EntryBody::Assistant { .. })
            {
                boundaries.push((chunk_start, e.seq));
                chunk_start = e.seq;
                acc = 0;
            }
            acc += t;
        }
        boundaries.push((chunk_start, job.cut));
        let mut core = job.previous.clone();
        let mut failed = None;
        let mut parts = std::collections::VecDeque::from(boundaries);
        while let Some((a, b)) = parts.pop_front() {
            if cancel.is_cancelled() {
                return Err(SummaryError::Cancelled);
            }
            let transcript = context::transcript(entries, a, b);
            let prompt = context::summary_prompt(
                core.as_deref(),
                job.ledger.as_ref(),
                &transcript,
                job.focus.as_deref(),
                job.target,
            );
            let mut why = String::new();
            let mut produced = None;
            let mut halves = None;
            for attempt in 0..2 {
                let p = if attempt == 0 {
                    prompt.clone()
                } else {
                    format!(
                        "{prompt}\n\nIMPORTANT: your previous answer was rejected ({why}). Follow the section format exactly."
                    )
                };
                match self
                    .complete_text(
                        &job.model,
                        context::SUMMARY_SYSTEM,
                        &p,
                        cancel,
                        (&job.sid, "compaction"),
                        job.fast,
                        ThinkingLevel::Low,
                    )
                    .await
                {
                    Ok(text) => match context::accept_summary(&text) {
                        Ok(text) => {
                            produced = Some(text);
                            break;
                        }
                        Err(e) => why = e,
                    },
                    Err(_) if cancel.is_cancelled() => return Err(SummaryError::Cancelled),
                    Err(e) if provider_safety_stop(&e) => return Err(SummaryError::Refused),
                    // Its tokens are smaller than estimated: in halves.
                    Err(e) if too_long(&e) && middle(&region, a, b).is_some() => {
                        halves = middle(&region, a, b);
                        break;
                    }
                    Err(e) => {
                        why = e.to_string();
                        if !job.last {
                            break;
                        }
                    }
                }
            }
            if let Some(half) = halves {
                parts.push_front((half, b));
                parts.push_front((a, half));
                continue;
            }
            core = Some(match produced {
                // The next part's request carries it.
                Some(text) if !parts.is_empty() => self.condensed(job, text, cancel).await?,
                Some(text) => text,
                None if !job.last => return Ok((None, Some(why))),
                None => {
                    failed = Some(why);
                    context::fallback_summary(entries, a, b, core.as_deref())
                }
            });
        }
        Ok((core, failed))
    }

    /// The checkpoint written by the chat's own model as its next reply (see
    /// [`context::checkpoint_request`]): the request its last step sent, cut
    /// where the verbatim tail starts, plus the request for the checkpoint.
    /// A server on this network that holds that prompt in its cache reads
    /// only the new request, not the whole history again. Only where that is
    /// the cheaper way: the chat's own model on such a server, its tools kept
    /// listed (`tool_choice: none`) or none at all, and little reasoning (a
    /// long think over the checkpoint costs more than reading a transcript).
    /// `None`: not used here, or no usable checkpoint came back (the
    /// transcript way writes it then).
    async fn checkpoint_in_place(
        &self,
        rt: &Rt,
        job: &SummaryJob,
        entries: &Arc<Vec<Entry>>,
        cancel: &CancellationToken,
    ) -> Option<Result<String, SummaryError>> {
        let (model, req) = {
            let mut st = rt.st.lock();
            let model = self.effective_model(&st);
            if model != job.model
                || is_room(&st.info)
                || !self.providers.bounds_output(&model.provider)
            {
                return None;
            }
            let info = self.providers.model_info(&model)?;
            let thinking = st.info.thinking;
            let light = matches!(
                thinking,
                ThinkingLevel::Off | ThinkingLevel::Minimal | ThinkingLevel::Low
            );
            if info.reasoning && !light {
                return None;
            }
            let tools = self.tool_specs(&st);
            if !tools.is_empty() && !self.providers.takes_tool_choice_none(&model) {
                return None;
            }
            let system = self.system_prompt(&mut st);
            let mut messages = self.view_before(entries, &st, Some(job.cut)).messages;
            // The previous checkpoint already carries this exact ledger.
            // Keep that cached copy, not another full copy in the nudge.
            let unchanged = st.internal.ledger_shown == job.ledger && job.previous.is_some();
            let mut nudge = context::checkpoint_request(
                job.previous.is_some(),
                if unchanged { None } else { job.ledger.as_ref() },
                job.focus.as_deref(),
                job.target,
            );
            if unchanged {
                nudge.push_str(&format!(
                    "\n{}",
                    crate::tools::meta::unchanged_ledger(&crate::tools::meta::ledger_version(
                        job.ledger.as_ref()
                    ))
                ));
            }
            messages.push(Msg::User(vec![ContentPart::text(nudge)]));
            // A chat longer than the window can't be sent whole.
            let prompt = (context::estimate_request(&system, &tools, &messages) as f64
                * st.internal.calibration(&model)) as u64;
            if prompt + job.target * 2 > info.context_window * 19 / 20 {
                return None;
            }
            let req = LlmRequest {
                model: model.model.clone(),
                system,
                messages,
                no_tool_calls: !tools.is_empty(),
                tools,
                thinking,
                max_output: self.reply_cap(&model, &info, prompt),
                cache_key: st.info.id.clone(),
                fast: st.info.fast,
                daybreak: st.info.daybreak,
            };
            (model, req)
        };
        match self
            .complete_request(&model, &req, cancel, (&job.sid, "compaction"))
            .await
        {
            Ok(text) => match context::accept_summary(&text) {
                Ok(text) => Some(Ok(context::core_of(&text).trim().to_string())),
                Err(why) => {
                    tracing::info!(
                        "session {}: the checkpoint written in place was unusable ({why}); writing it from a transcript",
                        job.sid
                    );
                    None
                }
            },
            Err(_) if cancel.is_cancelled() => Some(Err(SummaryError::Cancelled)),
            Err(e) if provider_safety_stop(&e) => Some(Err(SummaryError::Refused)),
            Err(e) => {
                tracing::warn!(
                    "session {}: the checkpoint in place failed ({e}); writing it from a transcript",
                    job.sid
                );
                None
            }
        }
    }

    /// A checkpoint of everything before `cut`: `core` and what is repeated
    /// word for word. `entries` begin where the last one does, so what that one
    /// folded is read again.
    fn with_words(&self, id: &str, core: &str, cut: u64, entries: &[Entry]) -> String {
        // (What can't be read must not keep a chat from going on.)
        let add = |all: &mut context::Appendix, e: Result<&Entry>| {
            if let Ok(e) = e {
                all.add(e);
            }
            Ok(())
        };
        let said = self.store.gather(id, ["user", "assistant"], cut, add);
        let said = said.unwrap_or_else(|e| {
            tracing::warn!("session {id}: a checkpoint without what earlier ones folded: {e:#}");
            let mut said = context::Appendix::default();
            let before = entries.iter().filter(|e| e.seq < cut);
            before.for_each(|e| said.add(e));
            said
        });
        format!("{}{}", core.trim(), said.text())
    }

    /// Append the checkpoint: the history before `cut` is folded into it.
    #[allow(clippy::too_many_arguments)]
    fn commit(
        &self,
        rt: &Rt,
        model: &ModelRef,
        entries: &[Entry],
        internal: &SessionInternal,
        ledger: Option<&TaskLedger>,
        summary: String,
        cut: u64,
        estimate: u64,
        fixed: u64,
        budget: context::Budget,
        here: &CancellationToken,
    ) -> Result<bool> {
        let cal = internal.calibration(model);
        let mut view_state = internal.clone();
        let mut after_view_tokens = after_tokens(
            entries,
            &view_state,
            ledger,
            &summary,
            cut,
            cal,
            &self.picture_tokens(model, &view_state),
        );
        let adaptive = self.providers.model_info(model).and_then(|info| {
            let cfg = self.context_cfg(model, info.context_window);
            let base =
                context::budget(info.context_window, self.reply_limit(model, &info), &cfg).trigger;
            self.adaptive_ceiling(model, &info, cfg)
                .map(|ceiling| (base, ceiling))
        });
        let trim_at = adaptive.map_or(budget.trigger, |(base, _)| base);
        // Learn only from what will actually be kept. Shrinking comes first,
        // so one oversized read batch cannot disguise itself as lasting headroom.
        let demote = if fixed.saturating_add(after_view_tokens) > trim_at * 9 / 10 {
            let over = fixed
                .saturating_add(after_view_tokens)
                .saturating_sub(trim_at / 2);
            let mut count = 0;
            let total: usize = entries
                .iter()
                .filter(|e| e.seq >= cut)
                .filter_map(|e| match &e.body {
                    EntryBody::ToolResult { content, .. } => Some(plain_text(content).len()),
                    _ => None,
                })
                .filter(|len| *len > 4_000)
                .inspect(|_| count += 1)
                .sum();
            (count > 0).then(|| {
                let target = total.saturating_sub((over as f64 * 3.6 / cal) as usize);
                let per = (target / count).clamp(2_000, 16_000);
                if view_state.demote_bytes > 0 {
                    per.min(view_state.demote_bytes)
                } else {
                    per
                }
            })
        } else {
            None
        };
        if let Some(per) = demote {
            view_state.demote_before = entries.last().map_or(0, |e| e.seq + 1);
            view_state.demote_bytes = per;
            after_view_tokens = after_tokens(
                entries,
                &view_state,
                ledger,
                &summary,
                cut,
                cal,
                &self.picture_tokens(model, &view_state),
            );
        }
        {
            let mut st = rt.st.lock();
            if here.is_cancelled() {
                return Ok(false);
            }
            st.internal.pruned_until = st.internal.pruned_until.max(cut);
            st.internal.system_prompt = None; // pick up new memory/skills at the boundary
            st.prompt_before = None; // also when it was due anyway: its notes are folded away
            st.internal.bot_prompts.clear();
            st.info.context.compactions += 1;
            history_edited(&mut st);
            // Anything written ahead of time continued the previous checkpoint.
            st.pre = None;
        }
        let entry = self.append(
            rt,
            EntryBody::Compaction {
                external: false,
                summary,
                first_kept_seq: cut,
                tokens_before: estimate,
                tokens_after: after_view_tokens,
            },
        )?;
        {
            let mut st = rt.st.lock();
            if let Some(per) = demote {
                st.internal.demote_before = entry.seq;
                st.internal.demote_bytes = per;
            }
            if let Some((base, ceiling)) = adaptive
                && let Some(trigger) = checkpoint_headroom(
                    base,
                    budget.trigger,
                    ceiling,
                    fixed.saturating_add(after_view_tokens),
                )
            {
                let learned = &mut st.internal.checkpoint_headrooms;
                learned.retain(|h| &h.model != model);
                if trigger > base {
                    learned.push(crate::store::CheckpointHeadroom {
                        model: model.clone(),
                        trigger,
                        learned_at: entry.seq,
                    });
                }
            }
        }
        self.save(rt);
        if let Some(per) = demote {
            tracing::info!(
                "large recent tool outputs shortened to about {} KB each",
                per / 1024
            );
        }
        Ok(true)
    }
}

/// Transcript tokens per call of a summariser with this window: the prompt
/// also carries the checkpoint so far and the ledger, and its answer needs
/// room too.
fn chunk_for(window: u64, target: u64, ledger: Option<&TaskLedger>) -> u64 {
    let rest = context::summary_prompt(None, ledger, "", None, target);
    let rest = crate::util::estimate_tokens(&rest)
        + crate::util::estimate_tokens(context::SUMMARY_SYSTEM)
        + target * 7 / 2;
    (window * 9 / 10)
        .saturating_sub(rest)
        .min((window as f64 * 0.55) as u64)
        .max(1_000)
}

fn too_long(e: &anyhow::Error) -> bool {
    e.downcast_ref::<crate::llm::LlmError>()
        .is_some_and(|e| e.kind == ErrorKind::ContextOverflow)
}

/// The entry halfway through `a..b`, where one can be split.
fn middle(region: &[&Entry], a: u64, b: u64) -> Option<u64> {
    let part: Vec<u64> = region
        .iter()
        .map(|e| e.seq)
        .filter(|s| (a..b).contains(s))
        .collect();
    (part.len() > 1).then(|| part[part.len() / 2])
}

fn checkpoint_headroom(base: u64, trigger: u64, ceiling: u64, retained: u64) -> Option<u64> {
    let next = if retained.saturating_mul(2) >= base {
        retained.saturating_mul(3).min(ceiling).max(base)
    } else {
        base
    };
    // Raise at half, including equality; lower only on a clear drop to
    // avoid toggling with small changes in what a checkpoint leaves behind.
    ((retained.saturating_mul(2) >= trigger && next > trigger)
        || (trigger > base && next <= trigger * 3 / 4))
        .then_some(next)
}

/// Past the trigger the agent works on while a checkpoint is written, up to
/// this: 60% of the way to the window's limit.
fn hard_limit(budget: &context::Budget) -> u64 {
    budget.trigger + budget.limit.saturating_sub(budget.trigger) * 3 / 5
}

/// Whether writing the checkpoint ahead pays off for this budget. A
/// checkpoint swapped in later keeps a longer verbatim tail (what was added
/// while it was written); in a small window that tail would leave too
/// little room before the next compaction, so it is written on the spot.
/// `fixed`: the system prompt and tools, in every request.
fn ahead_pays(budget: &context::Budget, fixed: u64, target: u64) -> bool {
    let tail = budget.keep_recent + hard_limit(budget).saturating_sub(budget.trigger);
    fixed + target + tail <= budget.trigger * 3 / 5
}

/// Estimated tokens of the view once `checkpoint` folds the history before `cut`.
fn after_tokens(
    entries: &[Entry],
    internal: &SessionInternal,
    ledger: Option<&TaskLedger>,
    checkpoint: &str,
    cut: u64,
    cal: f64,
    pictures: &context::PictureTokens<'_>,
) -> u64 {
    let mut tmp = entries.to_vec();
    tmp.push(Entry {
        client_id: None,
        seq: u64::MAX,
        ts: 0,
        body: EntryBody::Compaction {
            external: false,
            summary: checkpoint.to_string(),
            first_kept_seq: cut,
            tokens_before: 0,
            tokens_after: 0,
        },
    });
    let v = context::view_of(
        &Arc::new(tmp),
        &SessionInternal {
            pruned_until: internal.pruned_until.max(cut),
            ..internal.clone()
        },
        ledger,
    );
    context::estimate_msgs_with(&v.messages, pictures).calibrated(cal)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checkpoint_headroom_keeps_the_normal_window_reserve() {
        assert_eq!(checkpoint_headroom(32_000, 32_000, 120_000, 15_999), None);
        assert_eq!(
            checkpoint_headroom(32_000, 32_000, 120_000, 16_000),
            Some(48_000)
        );
        assert_eq!(
            checkpoint_headroom(32_000, 32_000, 120_000, 21_000),
            Some(63_000)
        );
        assert_eq!(
            checkpoint_headroom(32_000, 32_000, 40_000, 21_000),
            Some(40_000)
        );
        assert_eq!(checkpoint_headroom(32_000, 32_000, 32_000, 21_000), None);
        assert_eq!(checkpoint_headroom(32_000, 63_000, 120_000, 19_000), None);
        assert_eq!(
            checkpoint_headroom(32_000, 63_000, 120_000, 9_000),
            Some(32_000)
        );
    }
    #[tokio::test]
    async fn adaptive_budgets_are_checkpoint_and_model_specific_across_restart() {
        let (engine, home, rt) = test_support::engine().await;
        let me = &engine.0;
        let mut provider = me.providers.configs().remove(0);
        let a = ModelRef {
            provider: provider.id.clone(),
            model: "qwen3.5-30b-a3b".into(),
        };
        let b = ModelRef {
            provider: provider.id.clone(),
            model: "qwen3.5-35b-a3b".into(),
        };
        provider.models[0].id = a.model.clone();
        provider.models[0].context_window = Some(212_992);
        let mut other = provider.models[0].clone();
        other.id = b.model.clone();
        provider.models.push(other);
        me.providers.upsert(provider.clone());
        let sid = rt.st.lock().info.id.clone();
        let kept = me
            .append(
                &rt,
                EntryBody::User {
                    content: vec![ContentPart::text("Compare the drafts")],
                    author: None,
                },
            )
            .unwrap()
            .seq;
        let checkpoint = |model: &ModelRef, fixed| {
            rt.st.lock().info.model = model.clone();
            let info = me.providers.model_info(model).unwrap();
            let budget = me.compact_budget(&rt, model, &info);
            let internal = rt.st.lock().internal.clone();
            let entries = me.store.history(&sid).unwrap();
            me.commit(
                &rt,
                model,
                &entries,
                &internal,
                None,
                "Compare both drafts.".into(),
                kept,
                110_000,
                fixed,
                budget,
                &CancellationToken::new(),
            )
            .unwrap();
            me.compact_budget(&rt, model, &info).trigger
        };
        let first = checkpoint(&a, 20_000);
        let learning_point = rt.st.lock().info.last_seq;
        let second = checkpoint(&b, 24_000);
        assert!(second > first && first >= 60_000);
        let before = me
            .fork_as(&sid, Some(kept), "Before".into(), false)
            .unwrap();
        let at = me
            .fork_as(&sid, Some(learning_point), "At".into(), false)
            .unwrap();
        assert!(
            me.rt(&before.id)
                .unwrap()
                .st
                .lock()
                .internal
                .checkpoint_headrooms
                .is_empty()
        );
        assert_eq!(
            me.rt(&at.id)
                .unwrap()
                .st
                .lock()
                .internal
                .checkpoint_headrooms
                .len(),
            1
        );
        drop(rt);
        drop(engine);
        let reopened = Engine::open(Paths::at(home.path()), EngineOptions { scheduler: false })
            .await
            .unwrap();
        let me = &reopened.0;
        me.providers.upsert(provider);
        let rt = me.rt(&sid).unwrap();
        for (m, learned) in [(&b, second), (&a, first)] {
            rt.st.lock().info.model = m.clone();
            assert_eq!(
                me.compact_budget(&rt, m, &me.providers.model_info(m).unwrap())
                    .trigger,
                learned
            );
        }
        let info = me.providers.model_info(&a).unwrap();
        let budget = me.compact_budget(&rt, &a, &info);
        let state = rt.st.lock().internal.clone();
        let entries = me.store.history(&sid).unwrap();
        me.commit(
            &rt,
            &a,
            &entries,
            &state,
            None,
            "Small checkpoint.".into(),
            kept,
            first,
            8_000,
            budget,
            &CancellationToken::new(),
        )
        .unwrap();
        assert_eq!(me.compact_budget(&rt, &a, &info).trigger, 32_000);
        me.rewind(&sid, kept, false, true, false).unwrap();
        assert!(rt.st.lock().internal.checkpoint_headrooms.is_empty());
        println!(
            "Learned {first} and {second} for two models; shrank first to 32000; rewind cleared second"
        );
    }

    /// What the user wrote and the files that were changed stand in every
    /// checkpoint, also in one after the server was started again: what a model
    /// is asked with begins at the last one then.
    #[tokio::test]
    async fn words_and_files_stay_through_checkpoints_and_restarts() {
        fn said(me: &Inner, rt: &Rt, text: &str) -> u64 {
            let content = vec![ContentPart::text(text)];
            let author = None;
            me.append(rt, EntryBody::User { content, author })
                .unwrap()
                .seq
        }
        fn wrote(me: &Inner, rt: &Rt, path: &str) {
            let call = AssistantPart::ToolCall {
                id: path.into(),
                name: "write".into(),
                arguments: json!({ "path": path, "content": "x" }),
            };
            let body = EntryBody::Assistant {
                content: vec![call],
                model: rt.st.lock().info.model.clone(),
                usage: Usage::default(),
                stop: StopReason::ToolUse,
                error: None,
                author: None,
            };
            me.append(rt, body).unwrap();
        }
        fn fold(me: &Inner, rt: &Rt, cut: u64) -> String {
            let (id, model, internal) = {
                let st = rt.st.lock();
                (
                    st.info.id.clone(),
                    st.info.model.clone(),
                    st.internal.clone(),
                )
            };
            let budget = me.compact_budget(rt, &model, &me.providers.model_info(&model).unwrap());
            let entries = me.store.context_history(&id).unwrap();
            let core = me.with_words(&id, "## Goal\nOn it goes.", cut, &entries);
            let stop = CancellationToken::new();
            me.commit(
                rt, &model, &entries, &internal, None, core, cut, 9_000, 1_000, budget, &stop,
            )
            .unwrap();
            let entries = me.store.context_history(&id).unwrap();
            context::last_compaction(&entries).unwrap().1.to_string()
        }
        let (engine, home, rt) = test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        let me = &engine.0;
        said(me, &rt, "Never touch the garden plan");
        wrote(me, &rt, "first.md");
        let cut = said(me, &rt, "Now the second list");
        let first = fold(me, &rt, cut);
        assert!(first.contains("garden plan") && first.contains("first.md"));
        assert!(!first.contains("second list"));
        for (words, file) in [("A third one", "second.md"), ("The fourth", "third.md")] {
            wrote(me, &rt, file);
            let cut = said(me, &rt, words);
            let then = fold(me, &rt, cut);
            for kept in ["garden plan", "second list", "first.md", file] {
                assert_eq!(then.matches(kept).count(), 1, "{kept}: {then}");
            }
            assert!(!then.contains(words));
        }
        drop((rt, engine));
        let engine = Engine::open(Paths::at(home.path()), EngineOptions { scheduler: false })
            .await
            .unwrap();
        let me = &engine.0;
        let rt = me.rt(&id).unwrap();
        let cut = said(me, &rt, "The last one");
        let then = fold(me, &rt, cut);
        let all = ["garden plan", "second list", "A third one", "The fourth"];
        for kept in all.iter().chain(&["first.md", "second.md", "third.md"]) {
            assert_eq!(then.matches(kept).count(), 1, "{kept}: {then}");
        }
    }

    #[test]
    fn checkpoints_are_written_ahead_only_where_the_window_has_room() {
        let cfg = crate::config::ContextConfig::default();
        // gpt-6.1-sol's window (a long chat): yes.
        let big = context::budget(272_000, 128_000, &cfg);
        assert!(ahead_pays(&big, 10_000, 6_000));
        assert!(hard_limit(&big) > big.trigger && hard_limit(&big) < big.limit);
        // A local model at 128k: yes.
        assert!(ahead_pays(
            &context::budget(131_072, 8_192, &cfg),
            5_300,
            5_000
        ));
        // A 32k cap: the tail kept would leave too little room; written on the spot.
        let capped = crate::config::ContextConfig {
            max_tokens: 32_000,
            ..Default::default()
        };
        assert!(!ahead_pays(
            &context::budget(131_072, 8_192, &capped),
            5_300,
            1_500
        ));
    }
}
