//! What the user says while the agent works reaches it within seconds, and
//! nothing that runs is stopped for it. A pure wait ends for it, a long
//! command goes on as a job, and a thought gives way to it: the model is
//! asked again, now with the message. What the model already writes (its
//! answer, a call) is finished first, unless they ask for it to be read now.
//! The chat's own Stop hands the turn to what the user said instead of
//! parking it.
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use super::*;

#[derive(Default)]
pub(super) struct Listening {
    pub jobs: Arc<tools::bash::TurnJobs>,
    /// The chat's own Stop ended this turn (not Send now, which is a handoff
    /// already, and not a Stop of the whole computer).
    pub stopped_by_user: bool,
    /// Stop was pressed again while the stopped turn still wound down (a
    /// Claude Code process gets seconds to end): stop means stop, nothing
    /// is handed the turn and what waits stays as cards.
    pub stop_again: bool,
    /// Stores a `memory` save found no room in this turn, with no save to
    /// that store since: what the user is told when the turn ends.
    pub memory_full: Vec<(MemoryTarget, String)>,
    /// A single handoff is owed for a message still waiting when Stop won.
    /// A late acceptance changes the resume point, not the need to answer.
    pub reply_due: bool,
    /// How many messages the user has sent this chat's agent while it worked.
    said: u64,
    /// As many of them as Claude Code has, while it runs the turn (`None`:
    /// Tessera's own loop does, and reads them with the results). It hands a
    /// message to the model with a call's result only if it has it by then:
    /// written 20 ms after a refusal, it waited for the next step or for the
    /// end of the turn, and the model gave up on a message it could not see
    /// (2.1.354). So nothing ends for one still on its way.
    given: Option<u64>,
    /// The count the reply at work was asked with (see `tools::Ear`).
    heard: u64,
    /// The count a wait of that reply ended early for.
    ended: u64,
    /// The calls of Claude Code's own helpers that run or ask now: they
    /// share its chat, but what the user says there is not for them.
    pub beside: HashSet<String>,
    /// The waiting message the user wants read now: what the model is
    /// writing ends for it too, not only a thought. By id, so it says
    /// nothing about any other message.
    read_now: Option<String>,
    /// A reply ended for the user's message: what it had written stays, and
    /// the loop asks again, with the message.
    pub cut_short: bool,
    /// This step reads what the user has just said: they wait for it.
    pub answers: bool,
    /// Since when an approval or a question has been open to the person:
    /// meanwhile the turn doesn't work, and its clock stands still.
    asked_at: Option<Instant>,
    /// For how long one was open already when this start of the server took
    /// the chat up (ms): counted when the wait is over.
    before: u64,
    /// For how long that was (ms): the next result says so.
    waited: u64,
    /// The same for the whole turn.
    turn_waited: Duration,
}

/// Chats a person speaks in to a working agent: their own chats, forks
/// included, and a bot's hand-off chats ("Your chats → @bot", where a
/// person may write too; another bot's message there has an author and never
/// counts). Not rooms, helpers or Tessera's internal chats.
pub(super) fn spoken_to(info: &SessionInfo) -> bool {
    !info.internal
        && match info.kind {
            SessionKind::Chat => true,
            SessionKind::Channel => info.bot_id.is_some(),
            _ => false,
        }
}

impl Listening {
    pub(super) fn restored(internal: &SessionInternal) -> Self {
        Self {
            reply_due: !internal.unread_human.is_empty(),
            ..Default::default()
        }
    }
}

impl RtState {
    /// The user sent the working agent a message meant for now.
    pub(super) fn user_spoke(&mut self) {
        self.listening.said += 1;
    }

    /// What `tools::Ear` asks: only a chat a person speaks in, and only a
    /// person's message (no author) counts.
    pub(super) fn user_word(&self) -> crate::tools::UserWord {
        let waiting = self.steer.iter().any(|w| w.author.is_none());
        crate::tools::UserWord {
            said: self.listening.said,
            given: self.listening.given.unwrap_or(self.listening.said),
            heard: self.listening.heard,
            unread: spoken_to(&self.info)
                && self.depth == 0
                && (waiting || !self.internal.unread_human.is_empty()),
        }
    }

    /// The user's messages so far, for [`Self::gave`].
    pub(super) fn said(&self) -> u64 {
        self.listening.said
    }

    /// Claude Code has the first `said` of them now (see `Listening::given`).
    pub(super) fn gave(&mut self, said: Option<u64>) {
        self.listening.given = said;
    }

    #[cfg(test)]
    pub(super) fn sent_unread(&mut self, seqs: &[u64]) {
        if !seqs.is_empty() {
            self.internal.unread_human.extend(seqs);
            self.listening.reply_due = true;
        }
    }

    pub(super) fn user_word_heard(&mut self, said: u64) {
        self.listening.ended = self.listening.ended.max(said);
    }

    /// The model is asked again: what the waits of its last reply ended for
    /// ends none of the next one's, nor does what Claude Code has read.
    pub(super) fn asked_again(&mut self) {
        if self.internal.unread_human.is_empty() {
            let read = self.listening.given.unwrap_or(0);
            self.listening.ended = self.listening.ended.max(read);
        }
        self.listening.heard = self.listening.ended;
    }

    /// A call of the reply at work ended for the user's message: the calls
    /// after it wait for what the model says to that.
    pub(super) fn gave_way(&self) -> bool {
        self.listening.ended > self.listening.heard
    }

    /// The user wants the waiting message `id` read now: their word once
    /// more, also for an approval that opened after the message was sent.
    pub(super) fn read_now(&mut self, id: &str) {
        self.listening.read_now = Some(id.to_string());
        self.user_spoke();
    }

    /// Whether a message of the user's may take the place of what the model
    /// is doing: thinking (or not answering yet), or `writing` something
    /// the user will see or that will be done.
    pub(super) fn cuts_in(&self, writing: bool) -> bool {
        spoken_to(&self.info)
            && self.depth == 0
            && self.steer.iter().any(|w| {
                w.author.is_none()
                    && w.stops == self.turn_stops
                    && (!writing || self.listening.read_now.as_deref() == Some(&w.id))
            })
    }

    /// Counts the time the person was waited for. Called where that may
    /// begin or end, and before anything is written that tells of it.
    pub(super) fn count_wait(&mut self) {
        let now = Instant::now();
        let asking = self.info.status == SessionStatus::AwaitingApproval;
        let since = std::mem::replace(&mut self.listening.asked_at, asking.then_some(now));
        let waited = since.map_or(Duration::ZERO, |at| now - at);
        let mut ms = waited.as_millis() as u64;
        // Not yet as the card is shown again: another start may still come.
        if since.is_some() || !asking {
            ms += std::mem::take(&mut self.listening.before);
        }
        self.info.waited_ms += ms;
        // The same for the clock in the lists.
        if let Some(since) = &mut self.info.now.since {
            *since += ms;
        }
        self.listening.waited += ms;
        self.listening.turn_waited += waited;
    }

    pub(super) fn waited_before(&mut self, ms: u64) {
        self.listening.before = ms;
    }

    /// The result about to be written says how long the person was waited
    /// for since the one before it: that is no part of the time worked.
    pub(super) fn tell_wait(&mut self, details: &mut Option<Value>) {
        self.count_wait();
        let waited = std::mem::take(&mut self.listening.waited);
        if waited > 0 && details.is_none() {
            *details = Some(json!({}));
        }
        if let Some(o) = details.as_mut().and_then(Value::as_object_mut) {
            o.remove("waited_ms");
            if waited > 0 {
                o.insert("waited_ms".into(), json!(waited));
            }
        }
    }

    /// A turn begins or is over: how long it waited for its person.
    pub(super) fn forget_waits(&mut self) -> Duration {
        self.listening.waited = 0;
        self.info.waited_ms = 0;
        std::mem::take(&mut self.listening.turn_waited)
    }

    /// The user's own waiting steers with `marks`, oldest first. They were
    /// sent before the Stop, so they come before anything sent after it.
    pub(super) fn take_user_steers(&mut self, marks: &StopMarks) -> Vec<Waiting> {
        let mut rows = Vec::new();
        let mut i = 0;
        while i < self.steer.len() {
            if self.steer[i].author.is_none() && self.steer[i].stops == *marks {
                rows.push(self.steer.remove(i));
            } else {
                i += 1;
            }
        }
        self.delivering
            .extend(rows.iter().cloned().map(|w| (Queue::Steer, w)));
        rows
    }
}

impl Inner {
    /// [`RtState::read_now`] for a message that has left the queue: Claude
    /// Code has it and has not taken it up. `id` is the one its app sent it
    /// with. The word comes with that message, so nothing waits for it to be
    /// handed over. False when it was read already.
    pub(super) fn read_given_now(&self, st: &mut RtState, id: Option<&str>) -> bool {
        let unread = id.is_some()
            && st.internal.unread_human.iter().any(|seq| {
                let entry = self.store.entry(&st.info.id, *seq).ok().flatten();
                entry.is_some_and(|e| e.client_id.as_deref() == id)
            });
        if unread {
            st.user_spoke();
            st.listening.given = st.listening.given.map(|given| given + 1);
        }
        unread
    }

    /// Returns once the model's reply should end for a message of the
    /// user's: while it only thinks, after a moment in which the thought may
    /// end by itself (and a second message may join the first); while it is
    /// `writing`, only for one they want read now. A chat still in line for
    /// a busy server keeps its place: its request hasn't begun.
    pub(super) async fn message_cuts_in(&self, rt: &Rt, writing: &AtomicBool) {
        let mut since: Option<tokio::time::Instant> = None;
        loop {
            {
                let st = rt.st.lock();
                let in_line = st.info.local_model_wait.is_some();
                if !in_line && st.cuts_in(true) {
                    return;
                }
                if in_line || writing.load(Ordering::Relaxed) || !st.cuts_in(false) {
                    since = None;
                } else if since
                    .get_or_insert_with(tokio::time::Instant::now)
                    .elapsed()
                    >= tools::YIELD_GRACE
                {
                    return;
                }
            }
            tokio::time::sleep(tools::Ear::EVERY).await;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn waiting(text: &str) -> Waiting {
        Waiting::user(vec![ContentPart::text(text)], StopMarks::default())
    }

    #[tokio::test]
    async fn results_tell_how_long_a_card_was_open_and_only_that() {
        let (engine, _dir, ctx, _) = super::super::test_support::listening_turn().await;
        let rt = engine.0.rt(&ctx.session_id).unwrap();
        let mut st = rt.st.lock();
        let pause = || std::thread::sleep(Duration::from_millis(30));
        let waited = |d: &Option<Value>| d.as_ref().and_then(|d| d["waited_ms"].as_u64());
        // Work, however long it takes. What a tool says of it is not Tessera's word.
        st.count_wait();
        pause();
        let mut work = Some(json!({"exit_code": 0, "waited_ms": 5}));
        st.tell_wait(&mut work);
        assert_eq!(work, Some(json!({"exit_code": 0})));
        // Two results while a card is open: each takes the time since the last.
        let open = Instant::now();
        st.info.status = SessionStatus::AwaitingApproval;
        st.count_wait();
        let (mut first, mut second) = (None, Some(json!({"exit_code": 0})));
        pause();
        st.tell_wait(&mut first);
        pause();
        st.info.status = SessionStatus::Running;
        st.count_wait();
        let open = open.elapsed().as_millis() as u64;
        pause();
        st.tell_wait(&mut second);
        let told = waited(&first).unwrap() + waited(&second).unwrap();
        assert!((60..=open).contains(&told), "{first:?} {second:?} {open}");
        assert_eq!(second.unwrap()["exit_code"], 0);
        assert_eq!(st.info.waited_ms, told);
        assert!(st.forget_waits() >= Duration::from_millis(told));
        assert_eq!(st.info.waited_ms, 0);
        // Details that are no object stay what they are.
        let mut list = Some(json!(["a"]));
        st.info.status = SessionStatus::AwaitingApproval;
        st.count_wait();
        pause();
        st.tell_wait(&mut list);
        assert_eq!(list, Some(json!(["a"])));
    }

    #[cfg(all(target_os = "linux", debug_assertions))]
    #[tokio::test]
    async fn stop_at_final_admission_ends_the_transferred_process() {
        transferred_process_at_admission(true, false).await;
    }

    #[cfg(all(target_os = "linux", debug_assertions))]
    #[tokio::test]
    async fn stop_at_final_admission_ends_a_child_after_its_shell_exits() {
        if tools::bash::tests::cleanup_fixture(
            "engine::listening::tests::stop_at_final_admission_ends_a_child_after_its_shell_exits",
        ) {
            transferred_process_at_admission(true, true).await;
        }
    }

    #[cfg(all(target_os = "linux", debug_assertions))]
    #[tokio::test]
    async fn a_later_stop_leaves_the_released_process_running() {
        transferred_process_at_admission(false, false).await;
    }

    #[cfg(all(target_os = "linux", debug_assertions))]
    async fn transferred_process_at_admission(stop: bool, child: bool) {
        use tokio::time::{Duration, sleep, timeout};

        use crate::tools::{Tool, bash::Bash};

        let (engine, dir, ctx, speak) = super::super::test_support::listening_turn().await;
        let id = ctx.session_id.clone();
        let rt = engine.0.rt(&id).unwrap();
        let cancel = rt.st.lock().cancel.clone().unwrap();
        let command = if child {
            "sleep 60 >/dev/null 2>&1 & echo $! > command.pid; while [ ! -e release ]; do sleep .05; done"
        } else {
            "echo $$ > command.pid; exec sleep 60"
        };
        let (out, ()) = tokio::join!(
            Bash.run(json!({"command":command,"timeout":60}), &ctx),
            async {
                sleep(Duration::from_millis(300)).await;
                speak("Wait");
            }
        );
        assert!(
            plain_text(&out.content).contains(tools::USER_SPOKE),
            "{out:?}"
        );
        let pid: u32 = std::fs::read_to_string(dir.path().join("command.pid"))
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let app = axum::Router::new().fallback(axum::routing::post(|| async {
            ([("content-type", "text/event-stream")], "data: {\"choices\":[{\"delta\":{\"content\":\"I heard you.\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
        }));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let mut provider = engine
            .0
            .providers
            .configs()
            .into_iter()
            .find(|p| p.id == "fixture")
            .unwrap();
        provider.base_url = format!("http://{}/v1", listener.local_addr().unwrap());
        engine.0.providers.upsert(provider);
        let mock = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let gate = engine.hold_final_admission_for_test(&id);
        let turn = tokio::spawn(engine.0.clone().run_with_outcome(rt.clone(), cancel));
        timeout(Duration::from_secs(10), gate.reached())
            .await
            .unwrap();
        let process = PathBuf::from(format!("/proc/{pid}"));
        assert!(process.exists());
        assert_eq!(tools::bash::running_background_jobs(&id), 1);
        let _cleanup = if child {
            std::fs::write(dir.path().join("release"), "").unwrap();
            timeout(Duration::from_secs(5), async {
                while tools::bash::running_background_jobs(&id) != 0 {
                    sleep(Duration::from_millis(20)).await;
                }
            })
            .await
            .unwrap();
            assert!(process.exists(), "child outlived the shell");
            Some(tools::bash::ChildTree::capture(pid))
        } else {
            None
        };
        let abort = || {
            engine.handle(
                Request::AbortTurn {
                    session_id: id.clone(),
                },
                None,
            )
        };
        if stop {
            abort().await.unwrap();
        }
        gate.release();
        let outcome = timeout(Duration::from_secs(5), turn)
            .await
            .unwrap()
            .unwrap();
        if !stop {
            assert!(matches!(outcome, Some(Outcome::Done)));
            engine.0.append_waiting(&rt, waiting("Next turn")).unwrap();
            let next = engine.hold_final_admission_for_test(&id);
            let second = tokio::spawn(
                engine
                    .0
                    .clone()
                    .run_with_outcome(rt, CancellationToken::new()),
            );
            timeout(Duration::from_secs(10), next.reached())
                .await
                .unwrap();
            abort().await.unwrap();
            next.release();
            assert!(matches!(second.await.unwrap(), Some(Outcome::Aborted)));
            sleep(Duration::from_millis(200)).await;
            let alive = process.exists();
            crate::tools::bash::stop_session_jobs(&id);
            assert!(alive, "Stop reached back to a released generation");
        } else {
            assert!(matches!(outcome, Some(Outcome::Aborted)));
        }
        if child {
            tokio::task::spawn_blocking(move || {
                tools::bash::tests::reaped_disappearance(&[pid as i32])
            })
            .await
            .unwrap();
        }
        let ended = timeout(Duration::from_secs(5), async {
            while process.exists() {
                sleep(Duration::from_millis(20)).await;
            }
        })
        .await;
        crate::tools::bash::stop_session_jobs(&id);
        mock.abort();
        ended.expect("the transferred process survived Stop at final admission");
    }

    #[cfg(debug_assertions)]
    #[tokio::test]
    async fn switching_models_does_not_read_a_steer_until_the_provider_accepts_it() {
        for accepted in [false, true] {
            let (engine, _dir, rt) = super::super::test_support::engine().await;
            let id = rt.st.lock().info.id.clone();
            let entry = engine
                .0
                .append_waiting(&rt, waiting("new direction"))
                .unwrap();
            rt.st.lock().sent_unread(&[entry.seq]);
            let app = axum::Router::new().fallback(axum::routing::post(move || async move {
                if accepted {
                    (axum::http::StatusCode::OK, [("content-type", "text/event-stream")], "data: {\"choices\":[{\"delta\":{\"content\":\"Received\"},\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n")
                } else {
                    (axum::http::StatusCode::BAD_REQUEST, [("content-type", "application/json")], r#"{"error":{"message":"request refused"}}"#)
                }
            }));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let mut provider = engine
                .0
                .providers
                .configs()
                .into_iter()
                .find(|p| p.id == "fixture")
                .unwrap();
            provider.base_url = format!("http://{}/v1", listener.local_addr().unwrap());
            engine.0.providers.upsert(provider);
            let mock = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let gate = engine.hold_final_admission_for_test(&id);
            let turn = tokio::spawn(
                engine
                    .0
                    .clone()
                    .run_with_outcome(rt.clone(), CancellationToken::new()),
            );
            tokio::time::timeout(std::time::Duration::from_secs(10), gate.reached())
                .await
                .unwrap();
            {
                let st = rt.st.lock();
                assert_eq!(st.internal.unread_human.is_empty(), accepted);
                assert_eq!(st.listening.reply_due, !accepted);
            }
            gate.release();
            let outcome = turn.await.unwrap();
            assert_eq!(matches!(outcome, Some(Outcome::Done)), accepted);
            mock.abort();
        }
    }

    /// The check before a turn ends compares the user's newest message with
    /// the ledger's last change: spoken to after planning, the agent is
    /// asked whether the plan still holds instead of being sent to finish it.
    #[tokio::test]
    async fn the_completion_check_asks_instead_of_pushing_after_a_newer_message() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let ledger = |at: u64| TaskLedger {
            goal: "Ship it".into(),
            plan: vec![tessera_proto::PlanItem {
                text: "Deploy".into(),
                status: PlanStatus::Pending,
            }],
            updated_at: at,
            ..Default::default()
        };
        // The plan was written after the user last spoke: the usual check.
        {
            let mut st = rt.st.lock();
            st.internal.human_at = 1_000;
            st.info.task = Some(ledger(2_000));
        }
        let usual = engine.0.completion_check(&rt).expect("open work");
        assert!(usual.contains("Still open in the task ledger"), "{usual}");
        // The user spoke after it: their message outranks the plan.
        {
            let mut st = rt.st.lock();
            st.internal.completion_acknowledged = None;
            st.internal.completion_pending = None;
            st.internal.human_at = 3_000;
        }
        let asked = engine.0.completion_check(&rt).expect("still asked");
        assert!(
            asked.contains("That message wins where it changed or ended work"),
            "{asked}"
        );
        assert!(!asked.contains("keep working. Otherwise"), "{asked}");
        // A small aside ("also log the timings") replaces nothing: the
        // open items it did not mention are still the agent's to finish,
        // so it is never told to work only on what the message asks.
        assert!(
            asked.contains("Items it did not touch still stand: keep working on them."),
            "{asked}"
        );
        for gone in [
            "do not carry on with it",
            "only on what the message still asks for",
        ] {
            assert!(!asked.contains(gone), "{gone}: {asked}");
        }
    }

    /// An update restarts the server while the user's message waits unread
    /// in Claude Code: the continued turn must still read it as the new
    /// message, and the completion check must still know it is newer than
    /// the plan. Old stored chats (without the fields) load as before.
    #[tokio::test]
    async fn unread_words_and_the_newest_message_time_survive_a_restart() {
        let (engine, dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        {
            let mut st = rt.st.lock();
            st.sent_unread(&[5, 6]);
            st.internal.human_at = 4_242;
        }
        engine.0.save(&rt);
        let restarted = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
            .await
            .unwrap();
        let restored = restarted.0.rt(&id).unwrap();
        {
            let st = restored.st.lock();
            assert_eq!(st.internal.unread_human, [5, 6]);
            assert_eq!(st.internal.human_at, 4_242);
        }
        let old: SessionInternal = serde_json::from_str("{\"revision\": 3}").unwrap();
        assert!(old.unread_human.is_empty() && old.human_at == 0);
        // Nothing unread: nothing extra is stored.
        restored.st.lock().internal.unread_human.clear();
        restarted.0.save(&restored);
        let (_, stored) = restarted.0.store.get_session(&id).unwrap().unwrap();
        let json = serde_json::to_string(&stored).unwrap();
        assert!(!json.contains("unread_human"), "{json}");
    }

    /// The time is taken from the message as it enters the chat.
    #[tokio::test]
    async fn a_delivered_message_of_the_users_is_newer_than_the_plan() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let mut report = waiting("a helper's report");
        report.author = Some("subagent:fixture".into());
        engine.0.append_waiting(&rt, report).unwrap();
        assert_eq!(rt.st.lock().internal.human_at, 0, "not the user");
        let entry = engine
            .0
            .append_waiting(&rt, waiting("do this instead"))
            .unwrap();
        assert_eq!(rt.st.lock().internal.human_at, entry.ts);
        assert!(entry.ts > 0);
    }

    #[tokio::test]
    async fn a_wait_hears_each_message_once_and_only_in_the_users_own_chat() {
        let (_engine, _dir, rt) = super::super::test_support::engine().await;
        let mut st = rt.st.lock();
        st.running = true;
        assert!(!st.user_word().unread);
        // A helper's report in the same queue is not the user speaking.
        let mut report = waiting("report");
        report.author = Some("subagent:fixture".into());
        st.steer.push(report);
        assert!(!st.user_word().unread);
        assert!(admit_message(&mut st, waiting("listen"), Delivery::Steer).is_none());
        let word = st.user_word();
        assert!(word.unread && word.said == 1 && word.heard == 0);
        assert!(!st.gave_way());
        st.user_word_heard(word.said);
        // Every wait of the same reply ends for it: the model has not been
        // asked with it yet.
        let word = st.user_word();
        assert!(word.unread && word.said == 1 && word.heard == 0);
        assert!(st.gave_way());
        // Asked again, it is still unread (Claude Code takes it up later),
        // but a wait that starts now has heard it already.
        st.asked_again();
        let word = st.user_word();
        assert!(word.unread && word.said == word.heard);
        assert!(!st.gave_way());
        // A message queued for after the turn ends no wait.
        assert!(admit_message(&mut st, waiting("later"), Delivery::FollowUp).is_none());
        assert_eq!(st.user_word().said, 1);
        // Being asked again ends nothing for a message no wait has heard.
        assert!(admit_message(&mut st, waiting("and this"), Delivery::Steer).is_none());
        st.asked_again();
        let word = st.user_word();
        assert!(word.said == 2 && word.heard == 1);
        // Written to Claude Code and not taken up yet: still unread.
        st.steer.clear();
        st.internal.unread_human.push(7);
        assert!(st.user_word().unread);
        st.depth = 1;
        assert!(!st.user_word().unread, "a helper is never cut short");
    }

    /// Claude Code is handed what the user says, which takes a moment: until
    /// it has the message, nothing may end for it.
    #[tokio::test]
    async fn nothing_ends_for_a_message_claude_code_does_not_have_yet() {
        let (engine, _dir, ctx, speak) = super::super::test_support::listening_turn().await;
        let rt = engine.0.rt(&ctx.session_id).unwrap();
        let host = Host(engine.0.clone(), false);
        let hears = |ear: &tools::Ear| ear.hears(&host, &ctx.session_id);
        rt.st.lock().gave(Some(0));
        let wait = tools::Ear::on(&host, &ctx.session_id);
        speak("Wait");
        let card = tools::Ear::from_now(&host, &ctx.session_id);
        assert!(!hears(&wait) && !hears(&card));
        assert!(!rt.st.lock().gave_way());
        let said = rt.st.lock().said();
        rt.st.lock().gave(Some(said));
        // A card that opened after it was sent isn't answered by it.
        assert!(!hears(&card) && hears(&wait));
        assert!(rt.st.lock().gave_way());
        speak("No, stop");
        assert!(!hears(&card));
        let said = rt.st.lock().said();
        rt.st.lock().gave(Some(said));
        assert!(hears(&card));
        // Tessera's own loop has every message at once.
        rt.st.lock().gave(None);
        let card = tools::Ear::from_now(&host, &ctx.session_id);
        assert!(!hears(&card));
        speak("Now");
        assert!(hears(&card));
    }

    /// Nor for one that follows others it has read long ago, which no wait
    /// ended for.
    #[tokio::test]
    async fn what_claude_code_has_read_ends_no_wait_for_the_next_message() {
        let (engine, _dir, ctx, speak) = super::super::test_support::listening_turn().await;
        let rt = engine.0.rt(&ctx.session_id).unwrap();
        let host = Host(engine.0.clone(), false);
        rt.st.lock().gave(Some(0));
        speak("Staging, please");
        {
            // Handed over and read, and it is asked again with it.
            let mut st = rt.st.lock();
            st.steer.clear();
            st.gave(Some(1));
            st.asked_again();
        }
        let wait = tools::Ear::on(&host, &ctx.session_id);
        speak("And not on Friday");
        assert!(!wait.hears(&host, &ctx.session_id), "it is on its way");
        rt.st.lock().gave(Some(2));
        assert!(wait.hears(&host, &ctx.session_id));
    }

    /// A forked chat is the person's own chat too, and in a bot's hand-off
    /// chat a person's message ends a wait; another bot's does not, and a
    /// room or an internal chat never ends one. (Before, only an unforked
    /// chat could: a fork's 30-minute `job wait` ran to its end.)
    #[tokio::test]
    async fn a_fork_and_a_bots_hand_off_chat_hear_a_persons_message() {
        let (_engine, _dir, rt) = super::super::test_support::engine().await;
        let mut st = rt.st.lock();
        st.running = true;
        assert!(admit_message(&mut st, waiting("listen"), Delivery::Steer).is_none());
        st.info.parent_id = Some("the-chat-it-was-forked-from".into());
        assert!(st.user_word().unread, "a fork");
        st.info.parent_id = None;
        st.info.kind = SessionKind::Channel;
        st.info.bot_id = Some("bot-scout".into());
        assert!(st.user_word().unread, "a hand-off chat, a person's message");
        st.steer.clear();
        let mut from_bot = waiting("from another bot");
        from_bot.author = Some("bot-willow".into());
        st.steer.push(from_bot);
        assert!(!st.user_word().unread, "another bot's message");
        st.steer.clear();
        assert!(admit_message(&mut st, waiting("listen"), Delivery::Steer).is_none());
        st.info.bot_id = None;
        assert!(!st.user_word().unread, "a room");
        st.info.kind = SessionKind::Chat;
        st.info.internal = true;
        assert!(!st.user_word().unread, "an internal chat");
    }
}
