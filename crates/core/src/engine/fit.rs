//! A chat fits the model it is on, whatever model that is and however long
//! the chat: how much of a model's window a chat uses ([`Inner::room_cap`])
//! and how long a reply may get ([`Inner::reply_cap`]), the meter that
//! belongs to the model from the moment it is picked, and the checkpoint
//! written ahead when the chat is too long for a model of the user's own
//! (`compaction.rs` writes it, and any other when the next message is sent).

use std::time::Duration;

use super::*;
use crate::config::ModelTuning;

/// Where a prompt nearly fills the window, a reply still gets this much to
/// say something (the server stops it at the window's real end).
const LEAST_REPLY: u64 = 1_024;
/// How long a request that switches the model waits for the exact count (it
/// answers with a quick estimate then, and the count follows).
const COUNT_WAIT: Duration = Duration::from_millis(150);
/// A switch is final after this long: only then is work started for it.
const SETTLED: Duration = Duration::from_secs(3);
/// About what the system prompt and tools take, until they are counted.
const FIXED: u64 = 8_000;
/// `ContextStats::source` once the checkpoint written ahead is what the
/// next message goes with. It is not saved with the chat, so a chat loaded
/// again with it counts afresh.
pub(super) const PREPARED: &str = "prepared";

impl RtState {
    /// Stop, or the chat is deleted: nothing more is prepared for its
    /// model. What is ready stays. True when a summary was being written.
    pub(super) fn end_fitting(&mut self) -> bool {
        self.fitting = None;
        self.pre.take_if(|p| p.writing()).is_some()
    }

    /// What a request is built from, to count one outside the lock.
    pub(super) fn counting_copy(&self) -> RtState {
        RtState {
            info: self.info.clone(),
            permission_ceiling: self.permission_ceiling.clone(),
            parent_ceiling: self.parent_ceiling.clone(),
            folder: Default::default(),
            prompt_helpers: self.prompt_helpers,
            prompt_personal: self.prompt_personal,
            prompt_before: self.prompt_before.clone(),
            ledger_steps: Default::default(),
            internal: self.internal.clone(),
            running: false,
            cancel: None,
            foreground_helper_batches: 0,
            claude_coupled_work: false,
            claude_commands: 0,
            claude_wakes: 0,
            claude_background: Vec::new(),
            claude_ended: Vec::new(),
            held_calls: None,
            awaits: Vec::new(),
            got_going: None,
            moved: tokio::time::Instant::now(),
            in_line: None,
            turn_stops: StopMarks::default(),
            next_turn_stops: None,
            voice_turn: false,
            continues_turn: false,
            streaming: None,
            steer: Vec::new(),
            followups: Vec::new(),
            send_now: Vec::new(),
            delivering: Vec::new(),
            listening: Default::default(),
            recent_waiting_sends: Vec::new(),
            recent_ids: Vec::new(),
            budget: None,
            depth: self.depth,
            approvals_on: self.approvals_on.clone(),
            reviewing: None,
            tools_only: self.tools_only.clone(),
            no_tool_calls: self.no_tool_calls,
            speaker: self.speaker.clone(),
            bot_depth: self.bot_depth,
            bot_receipt: None,
            agent_list: self.agent_list.clone(),
            pre: None,
            fitting: None,
            here: CancellationToken::new(),
            recount_due: false,
            counting: true,
            repeated: false,
            claude_limit_notified: false,
            claude_limit_window: None,
            work_span: None,
            now: Default::default(),
            rewinding: false,
            files_shown: Default::default(),
            voice_link_epoch: CancellationToken::new(),
        }
    }
}

impl Inner {
    // ---- how much of a model a chat uses ----------------------------------

    /// The most of `model`'s window a chat works in, as `[context]
    /// max_tokens` (0: the automatic cap): what the user set for the model,
    /// else for all of them, else all of a window on their own server.
    pub(super) fn room_cap(&self, model: &ModelRef, room: Option<u64>, max_tokens: u64) -> u64 {
        match room {
            Some(0) => u64::MAX,
            Some(n) => n.max(ModelTuning::MIN_ROOM),
            None if max_tokens == 0 && self.providers.own_server(&model.provider) => u64::MAX,
            None => max_tokens,
        }
    }

    /// The longest reply `model` gives on the user's own server: what they
    /// set, else what the server states or its window leaves room for
    /// (`providers/facts.rs`). Elsewhere the provider's own limit.
    pub(super) fn reply_limit(&self, model: &ModelRef, info: &ModelInfo) -> u64 {
        match self.config.read().tuning_for(model).reply {
            Some(n) if self.providers.own_server(&model.provider) => {
                n.max(ModelTuning::MIN_REPLY).min(info.context_window)
            }
            _ => info.max_output,
        }
    }

    /// The reply limit sent with a request of about `prompt` tokens (`None`:
    /// left to the provider): never more than the window still has room for.
    pub(super) fn reply_cap(&self, model: &ModelRef, info: &ModelInfo, prompt: u64) -> Option<u64> {
        if !self.providers.bounds_output(&model.provider) {
            return None;
        }
        // The prompt is an estimate: leave it some way to be wrong.
        let left = info
            .context_window
            .saturating_sub(prompt + prompt / 10 + 512)
            .max(LEAST_REPLY);
        Some(self.reply_limit(model, info).min(left)).filter(|n| *n > 0)
    }

    /// The model lists with the room each model has, and what is automatic.
    pub(super) fn with_rooms(&self, mut infos: Vec<ProviderInfo>) -> Vec<ProviderInfo> {
        let (cfg, max_tokens) = {
            let c = self.config.read();
            (c.clone(), c.context.max_tokens)
        };
        for p in &mut infos {
            if p.kind == ProviderKind::ClaudeCode {
                continue;
            }
            let own = self.providers.own_server(&p.id);
            for m in &mut p.models {
                let r = ModelRef {
                    provider: p.id.clone(),
                    model: m.id.clone(),
                };
                let tuning = cfg.tuning_for(&r);
                let window = |room| {
                    let cfg = crate::config::ContextConfig {
                        max_tokens: self.room_cap(&r, room, max_tokens),
                        ..Default::default()
                    };
                    context::working_window(m.context_window, &cfg)
                };
                m.room = Some(ModelRoom {
                    tokens: window(tuning.room),
                    automatic: window(None),
                    set: tuning.room,
                    reply: own.then_some(ReplyRoom {
                        automatic: m.max_output,
                        set: tuning.reply,
                    }),
                });
            }
        }
        infos
    }

    /// `SetModelRoom`: `[tuning."provider/model"] room` (0: all of the
    /// window; nothing: automatic). Open chats on the model use it at once.
    pub(super) async fn set_model_room(
        self: &Arc<Self>,
        provider: &str,
        model: &str,
        tokens: Option<u64>,
    ) -> ApiResult {
        if tokens.is_some_and(|n| n != 0 && n < ModelTuning::MIN_ROOM) {
            return Err(bad("a chat needs room for at least 8,192 tokens"));
        }
        self.tune_model(provider, model, |t| t.room = tokens)?;
        let _ = self.refresh_windows().await;
        let _ = self.events.send(Event::ProvidersChanged);
        Ok(Value::Null)
    }

    /// `SetModelReply`: `[tuning."provider/model"] reply` (nothing:
    /// automatic). The next request on the model asks for it.
    pub(super) fn set_model_reply(
        &self,
        provider: &str,
        model: &str,
        tokens: Option<u64>,
    ) -> ApiResult {
        if tokens.is_some_and(|n| n < ModelTuning::MIN_REPLY) {
            return Err(bad("a reply needs at least 1,024 tokens"));
        }
        if !self.providers.own_server(provider.trim()) {
            return Err(bad(
                "only models on your own server take a reply length; this one's service decides it",
            ));
        }
        self.tune_model(provider, model, |t| t.reply = tokens)?;
        let _ = self.events.send(Event::ProvidersChanged);
        Ok(Value::Null)
    }

    /// Why `p` can't be sent although all the room there is was made.
    pub(super) fn too_long(&self, rt: &Rt, p: &Prepared) -> String {
        let (name, window) = self
            .providers
            .model_info(&p.model)
            .map_or((p.model.model.clone(), 0), |i| (i.name, i.context_window));
        let cal = rt.st.lock().internal.calibration(&p.model);
        let longest = p
            .request
            .messages
            .iter()
            .filter(|m| matches!(m.said(), Said::User(_)))
            .map(|m| {
                (context::estimate_request("", &[], std::slice::from_ref(m)) as f64 * cal) as u64
            })
            .max()
            .unwrap_or(0);
        let (what, tokens) = if longest > window / 2 {
            ("One message in this chat", longest)
        } else {
            ("The latest part of this chat", p.estimate.calibrated(cal))
        };
        format!(
            "{what} is too long for {name}: it takes about {}k tokens, and the model can read {}k.",
            tokens.div_ceil(1000),
            window / 1000
        )
    }

    // ---- the meter -------------------------------------------------------

    /// The window `st`'s chat works in, as its model's facts and the
    /// settings are now. True when that changed it.
    pub(super) fn take_window(&self, st: &mut RtState) -> bool {
        let Some(info) = self.providers.model_info(&st.info.model) else {
            return false;
        };
        let window = self.working_window(&st.info.model, info.context_window);
        std::mem::replace(&mut st.info.context.window, window) != window
    }

    /// Every loaded chat's window after a model's facts or the settings
    /// changed (Claude Code reports its own). A chat's lock can be held for
    /// a while (a big one being saved): never waited for on a thread others
    /// need.
    pub(super) fn refresh_windows(&self) -> tokio::task::JoinHandle<()> {
        let me = self.me.clone();
        tokio::task::spawn_blocking(move || {
            let Some(me) = me.upgrade() else { return };
            for rt in me.live_sessions() {
                let changed = {
                    let mut st = rt.st.lock();
                    me.providers.kind_of(&st.info.model.provider) != Some(ProviderKind::ClaudeCode)
                        && me.take_window(&mut st)
                };
                if changed {
                    me.save(&rt);
                }
            }
        })
    }

    /// Facts about models arrive all the time (a server says what window it
    /// runs one with, a price list, a setting): the chats follow.
    pub(super) async fn follow_model_facts(engine: Weak<Inner>) {
        let Some(mut events) = engine.upgrade().map(|e| e.events.subscribe()) else {
            return;
        };
        loop {
            match events.recv().await {
                Ok(Event::ProvidersChanged) | Err(broadcast::error::RecvError::Lagged(_)) => {
                    let Some(engine) = engine.upgrade() else {
                        return;
                    };
                    let windows = engine.refresh_windows();
                    drop(engine);
                    let _ = windows.await;
                }
                Ok(_) => {}
                Err(broadcast::error::RecvError::Closed) => return,
            }
        }
    }

    /// A chat just loaded: what an older version saved, and what was only
    /// true while it was in memory, put right.
    pub(super) fn restore_context(&self, st: &mut RtState) {
        if let Some(ratio) = st.internal.old_calibration.take() {
            let model = st.info.model.model.clone();
            st.internal.calibrations.entry(model).or_insert(ratio);
        }
        st.info.context.preparing = false;
        if self.providers.kind_of(&st.info.model.provider) == Some(ProviderKind::ClaudeCode) {
            return;
        }
        self.take_window(st);
        if st.info.context.source.as_deref() == Some(PREPARED) {
            st.info.context.tokens = self.quick_count(st);
            st.info.context.source = Some("estimated".into());
        }
    }

    /// `st` just moved from the model `was` to the one it is on now: the
    /// window is the new model's, the chat is estimated anew for it (never
    /// from what `was` counted), and what was prepared for `was`, or still
    /// waits for it, stops. The exact count follows ([`recount`](Self::recount)).
    pub(super) fn context_moved(&self, st: &mut RtState, was: &ModelRef) {
        st.pre = None;
        st.fitting = None;
        std::mem::take(&mut st.here).cancel();
        let claude =
            |m: &ModelRef| self.providers.kind_of(&m.provider) == Some(ProviderKind::ClaudeCode);
        if claude(was) && st.internal.claude_code.is_some() {
            st.internal
                .claude_left
                .insert(was.provider.clone(), st.info.context.tokens);
        }
        self.take_window(st);
        st.info.context.compactions = 0;
        st.info.context.tokens = self.quick_count(st);
        st.info.context.source = Some("estimated".into());
        st.recount_due = true;
    }

    /// The chat's size from the stored sizes alone, without reading it.
    fn quick_count(&self, st: &RtState) -> u64 {
        let stored = self.store.context_bytes(&st.info.id).unwrap_or_default();
        // Stored text is about a tenth JSON around it.
        let text = (stored as f64 / 4.0) as u64;
        let fixed = st
            .internal
            .system_prompt
            .as_deref()
            .map_or(0, crate::util::estimate_tokens)
            .max(FIXED);
        ((text + fixed) as f64 * st.internal.calibration(&st.info.model)) as u64
    }

    /// Count the chat for the model it was switched to, and get it ready to
    /// go on there. Returns once counted, or after [`COUNT_WAIT`].
    pub(super) async fn recount(self: &Arc<Self>, rt: &Arc<Rt>) {
        let counted = self.start_recount(rt);
        let _ = tokio::time::timeout(COUNT_WAIT, counted).await;
    }

    pub(super) fn start_recount(self: &Arc<Self>, rt: &Arc<Rt>) -> oneshot::Receiver<()> {
        let (tx, rx) = oneshot::channel();
        let gone = CancellationToken::new();
        rt.st.lock().fitting = Some(gone.clone().drop_guard());
        let (me, rt) = (self.clone(), rt.clone());
        tokio::spawn(async move {
            let work = async {
                me.count(&rt).await;
                let _ = tx.send(());
                tokio::time::sleep(SETTLED).await;
                me.prepare_ahead(&rt).await;
            };
            tokio::select! {
                () = work => {}
                () = gone.cancelled() => {}
            }
        });
        rx
    }

    /// The exact count of the request the chat's model would get now,
    /// outside the lock (a long chat takes a moment to read). It holds only
    /// if nothing moved meanwhile; a turn counts by itself.
    async fn count(self: &Arc<Self>, rt: &Arc<Rt>) {
        let copy = rt.st.lock().counting_copy();
        let (model, seq) = (copy.info.model.clone(), copy.info.last_seq);
        let me = self.clone();
        let tokens = match tokio::task::spawn_blocking(move || me.count_copy(copy)).await {
            Ok(Ok(tokens)) => tokens,
            Ok(Err(e)) => return tracing::warn!("could not count a chat for {model}: {e}"),
            Err(e) => return tracing::warn!("could not count a chat for {model}: {e}"),
        };
        {
            let mut st = rt.st.lock();
            if st.running || st.info.model != model || st.info.last_seq != seq {
                return;
            }
            st.recount_due = false;
            self.take_window(&mut st);
            st.info.context.tokens = tokens;
            st.info.context.source = Some("estimated".into());
        }
        self.save(rt);
    }

    fn count_copy(&self, mut st: RtState) -> Result<u64> {
        if self.runs_claude_code(&st) {
            // (It is given some of what stands before a checkpoint, too.)
            let entries = self.store.history(&st.info.id)?;
            return Ok(self.claude_would_get(&mut st, &entries));
        }
        let entries = self.store.context_history(&st.info.id)?;
        let p = self.request_of(&mut st, &entries);
        Ok(p.estimate.calibrated(st.internal.calibration(&p.model)))
    }

    /// The request a copy's chat would send now.
    pub(super) fn request_of(&self, st: &mut RtState, entries: &Arc<Vec<Entry>>) -> Prepared {
        if st.internal.ledger_shown.is_none() {
            compaction::history_edited(st);
        }
        let system = self.system_prompt(st);
        let tools = self.tool_specs(st);
        self.build_request(st, entries, system, tools)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn say(me: &Inner, rt: &Rt, i: usize) -> Entry {
        let content = vec![ContentPart::text(format!("{i} {}", "word ".repeat(1_000)))];
        me.append(
            rt,
            EntryBody::User {
                content,
                author: None,
            },
        )
        .unwrap()
    }

    fn switch(me: &Inner, rt: &Rt, to: &str) -> ContextStats {
        let mut st = rt.st.lock();
        me.switch_model(&mut st, to.parse().unwrap(), None);
        st.info.context.clone()
    }

    /// The meter for Claude Code is what it held when the chat left it plus
    /// what was said since, and native models never get its numbers.
    #[tokio::test]
    async fn the_meter_moves_to_claude_code_and_back() {
        let (engine, _dir, rt) = test_support::engine().await;
        let me = &engine.0;
        me.providers.upsert(crate::claude_code::preset());
        for i in 0..20 {
            say(me, &rt, i);
        }
        let native = switch(me, &rt, "claude-code/haiku");
        let claude = me
            .providers
            .model_info(&"claude-code/haiku".parse().unwrap());
        assert_eq!(native.window, claude.unwrap().context_window);
        me.recount(&rt).await;
        // A new conversation gets a structured hand-over, not all of it.
        let given = rt.st.lock().info.context.clone();
        assert!(
            given.tokens > 1_000 && given.tokens < native.tokens,
            "{given:?} {native:?}"
        );
        // It answered, and says what it holds.
        let last = say(me, &rt, 20);
        {
            let mut st = rt.st.lock();
            st.internal.claude_code = Some(crate::claude_code::Link {
                session: "c".into(),
                owner: st.info.id.clone(),
                seq: last.seq,
                ts: last.ts,
                ..Default::default()
            });
            st.info.context.tokens = 90_000;
            st.info.context.source = Some("reported".into());
            st.info.context.compactions = 2;
        }
        let here = switch(me, &rt, "fixture/model");
        assert_eq!(here.source.as_deref(), Some("estimated"));
        assert_eq!(here.compactions, 0);
        assert!(here.tokens > 20_000 && here.tokens < 60_000, "{here:?}");
        say(me, &rt, 21);
        switch(me, &rt, "claude-code/haiku");
        me.recount(&rt).await;
        let back = rt.st.lock().info.context.tokens;
        assert!((91_000..94_000).contains(&back), "{back}");
    }

    /// A chat whose lock is held (a big one being saved) holds up nobody
    /// else when a setting changes.
    #[tokio::test]
    async fn a_changed_setting_waits_for_a_busy_chat_out_of_the_way() {
        let (engine, _dir, rt) = test_support::engine().await;
        let me = &engine.0;
        let model = rt.st.lock().info.model.clone();
        let (held, is_held) = oneshot::channel();
        let busy = std::thread::spawn(move || {
            let _st = rt.st.lock();
            held.send(()).unwrap();
            std::thread::sleep(Duration::from_millis(600));
        });
        is_held.await.unwrap();
        let started = std::time::Instant::now();
        let others = async {
            tokio::time::sleep(Duration::from_millis(20)).await;
            started.elapsed()
        };
        let (set, waited) = tokio::join!(
            me.set_model_room(&model.provider, &model.model, Some(0)),
            others
        );
        set.unwrap();
        assert!(waited < Duration::from_millis(300), "{waited:?}");
        busy.join().unwrap();
    }

    /// An account move keeps what was counted: it is the same model. A new
    /// fact about it, or a chat loaded again, takes the window of now.
    #[tokio::test]
    async fn windows_follow_the_facts_and_a_loaded_chat() {
        let (engine, _dir, rt) = test_support::engine().await;
        let me = &engine.0;
        let id = rt.st.lock().info.id.clone();
        let mut provider = me.providers.configs().remove(0);
        provider.models[0].context_window = Some(90_000);
        me.providers.upsert(provider.clone());
        let _ = me.events.send(Event::ProvidersChanged);
        for _ in 0..100 {
            if rt.st.lock().info.context.window == 90_000 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(rt.st.lock().info.context.window, 90_000);
        // What an older version saved: one ratio, and a window gone stale.
        {
            let mut st = rt.st.lock();
            st.internal.old_calibration = Some(1.4);
            st.info.context.window = 1;
            st.info.context.source = Some(PREPARED.into());
        }
        me.save(&rt);
        me.sessions.lock().remove(&id);
        drop(rt);
        let rt = me.rt(&id).unwrap();
        let st = rt.st.lock();
        assert_eq!(st.info.context.window, 90_000);
        assert_eq!(st.info.context.source.as_deref(), Some("estimated"));
        assert_eq!(st.internal.calibration(&st.info.model), 1.4);
        assert!(st.internal.old_calibration.is_none());
    }
}
