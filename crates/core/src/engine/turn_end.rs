//! Finalization consumes only admitted work whose Stop provenance is still
//! valid. The chat's own Stop hands the turn to what the user said for now;
//! a Stop of the computer and failures leave earlier work queued for them.
use super::*;

impl RtState {
    pub(super) fn stop_turn_requires_all(&self) -> bool {
        self.foreground_helper_batches != 0 || self.claude_coupled_work
    }

    pub(super) fn cancel_turn(&mut self) {
        if let Some(cancel) = &self.cancel {
            cancel.cancel();
            if self.info.kind == SessionKind::Subagent && self.info.status == SessionStatus::Idle {
                self.info.status = SessionStatus::Interrupted;
            }
        }
    }

    /// What it does now was stopped and hasn't ended yet: to be kept (see
    /// `SessionInternal::stopped`).
    pub(super) fn note_stop(&mut self) -> bool {
        let cancelled = self.cancel.as_ref().is_some_and(|c| c.is_cancelled());
        self.internal.stopped = self.running && cancelled;
        self.internal.stopped
    }

    /// Install the token in the same state transition that claims the chat.
    pub(super) fn install_cancel(&mut self) -> CancellationToken {
        let cancel = CancellationToken::new();
        self.cancel = Some(cancel.clone());
        // An earlier turn's Stop is not this one's.
        self.internal.stopped = false;
        cancel
    }

    /// The token a chat has since `claim_for_resume`.
    pub(super) fn claimed_cancel(&mut self) -> CancellationToken {
        (self.cancel.clone()).unwrap_or_else(|| self.install_cancel())
    }

    pub(super) fn finish_admission(
        &mut self,
        outcome: &Outcome,
        status: SessionStatus,
        here: &HereNow,
    ) -> Vec<Waiting> {
        // Stop may win admission after the model loop returned Done. Its
        // cancellation must override that stale outcome, but not an explicit
        // send-now handoff.
        let cancelled = self
            .cancel
            .as_ref()
            .is_some_and(CancellationToken::is_cancelled);
        // The one-second watcher need not have cancelled the token yet.
        // Read-before-lock snapshot, not Done, decides whether this turn
        // can automatically consume the work that arrived while it ended.
        let ending_live = !here.stopped && here.since(&self.turn_stops);
        let done = matches!(outcome, Outcome::Done) && !cancelled && ending_live;
        self.cancel = None;
        self.streaming = None;
        self.internal.turn_human = None;
        // A failed history write is still accepted work, not a delivered entry.
        let pending = std::mem::take(&mut self.delivering);
        let delivery_failed = !pending.is_empty() && !matches!(outcome, Outcome::Done);
        for (q, w) in pending.into_iter().rev() {
            self.queue(q).insert(0, w);
        }
        // In particular do not immediately retry a failed history write
        // for a restored Send now item. It stays queued for the user.
        let eligible = |w: &&Waiting| !delivery_failed && !here.stopped && here.since(&w.stops);
        // The chat's own Stop: the user wants the agent's attention, so what
        // they said for now is next, in the order they said it. A Stop of
        // the whole computer and a failed turn still leave it all queued.
        // Stop pressed twice: stop means stop. Neither the user's words nor
        // a message sent now take the turn; they stay as cards.
        let stop_again = std::mem::take(&mut self.listening.stop_again) && cancelled;
        let user_stop = std::mem::take(&mut self.listening.stopped_by_user)
            && cancelled
            && !stop_again
            && !matches!(outcome, Outcome::Failed(_));
        let mine = |w: &&Waiting| w.author.is_none() && eligible(w);
        let marks = user_stop
            .then(|| self.steer.iter().find(mine))
            .flatten()
            .or_else(|| {
                (!stop_again)
                    .then(|| self.send_now.iter().find(eligible))
                    .flatten()
            })
            .or_else(|| {
                done.then(|| self.steer.iter().chain(&self.followups).find(eligible))
                    .flatten()
            })
            .map(|w| w.stops.clone());
        let mut next = Vec::new();
        if let Some(marks) = &marks {
            if user_stop {
                next.extend(self.take_user_steers(marks));
            }
            next.extend(self.take_admitted(Queue::Now, marks, false));
            if done {
                next.extend(self.take_admitted(Queue::Steer, marks, false));
                next.extend(self.take_admitted(Queue::FollowUp, marks, true));
            }
        }
        // The message was waiting at Stop. Even if the CLI then echoed it,
        // it still needs an answer, but not another copy of the message.
        let reply = std::mem::take(&mut self.listening.reply_due)
            && next.is_empty()
            && user_stop
            && !delivery_failed
            && !here.stopped
            && here.since(&self.turn_stops);
        if matches!(outcome, Outcome::Failed(_)) || (!done && next.is_empty()) {
            let steer = std::mem::take(&mut self.steer);
            self.followups.splice(0..0, steer);
        }
        self.running = !next.is_empty() || reply;
        if self.running {
            self.install_cancel();
        }
        // The chat's place in the lists: it finished now.
        self.info.updated_at = self.info.updated_at.max(now_ms());
        // What the turn waited for went with it, also when it failed.
        self.info.waiting = None;
        self.info.retry_at = None;
        self.now_ends(outcome);
        self.info.status = if self.running {
            SessionStatus::Running
        } else {
            status
        };
        self.count_wait();
        self.info.waited_ms = 0;
        // Only the selected items' recorded admission can authorize the
        // next turn. Never mint fresh marks at finalization or mix epochs.
        self.next_turn_stops = if reply {
            Some(self.turn_stops.clone())
        } else {
            (!next.is_empty()).then_some(marks).flatten()
        };
        next
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn here(marks: &StopMarks) -> HereNow {
        HereNow {
            stopped: false,
            file: marks.here,
            machines: marks
                .machines
                .iter()
                .map(|(id, n)| (id.clone(), *n))
                .collect(),
        }
    }

    fn waiting(text: &str, stops: &StopMarks) -> Waiting {
        Waiting::user(vec![ContentPart::text(text)], stops.clone())
    }

    #[tokio::test]
    async fn stop_cancels_the_admitted_turn_before_its_task_runs() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        engine
            .0
            .send(
                &id,
                vec![ContentPart::text("One new turn")],
                Delivery::Auto,
                vec![],
                false,
                None,
            )
            .unwrap();
        // On a current-thread runtime the spawned turn has not polled yet.
        let token = rt
            .st
            .lock()
            .cancel
            .clone()
            .expect("admission must install a token");
        engine
            .handle(
                Request::AbortTurn {
                    session_id: id.clone(),
                },
                None,
            )
            .await
            .unwrap();
        assert!(token.is_cancelled());
        tokio::time::timeout(std::time::Duration::from_secs(5), engine.wait_idle(&id))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn manual_compaction_claims_chat_before_its_task_runs() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        let compact = || Request::Compact {
            session_id: id.clone(),
            instructions: None,
        };
        engine.handle(compact(), None).await.unwrap();
        {
            let st = rt.st.lock();
            assert!(st.running);
            assert!(st.cancel.is_some());
        }
        assert_eq!(
            engine.handle(compact(), None).await.unwrap_err().code,
            ErrorCode::Busy
        );
        tokio::time::timeout(std::time::Duration::from_secs(5), engine.wait_idle(&id))
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn noop_compaction_persists_and_publishes_idle() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        let mut updates = engine.subscribe();
        engine
            .handle(
                Request::Compact {
                    session_id: id.clone(),
                    instructions: None,
                },
                None,
            )
            .await
            .unwrap();
        let terminal = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            let mut started = false;
            loop {
                if let Event::SessionUpdated { session } = updates.recv().await.unwrap()
                    && session.id == id
                {
                    if started && session.status == SessionStatus::Idle {
                        break session;
                    }
                    started |= session.status == SessionStatus::Compacting;
                }
            }
        })
        .await
        .expect("compaction must publish Idle");
        assert_eq!(terminal.status, SessionStatus::Idle);
        assert_eq!(
            engine.0.store.get_session(&id).unwrap().unwrap().0.status,
            SessionStatus::Idle
        );
    }

    #[tokio::test]
    async fn finalization_consumes_late_followups_reports_and_bot_replies() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        // The last model-loop queue check already saw nothing. Each source
        // can still race in before the one atomic admission/idle transition.
        for author in [None, Some("subagent:fixture"), Some("bot:fixture")] {
            let here = engine.0.here_now();
            let mut st = rt.st.lock();
            st.running = true;
            assert!(st.steer.is_empty() && st.followups.is_empty());
            let mut w = waiting("late work", &st.turn_stops);
            w.author = author.map(str::to_string);
            st.queue(if author.is_some() {
                Queue::Steer
            } else {
                Queue::FollowUp
            })
            .push(w);
            engine.0.persist_queue(&st).unwrap();
            let next = st.finish_admission(&Outcome::Done, SessionStatus::Idle, &here);
            assert_eq!(next.len(), 1);
            assert!(st.running);
            assert_eq!(st.info.status, SessionStatus::Running);
            drop(st);
            engine.0.open_turn(&rt, next).unwrap();
        }
        let id = rt.st.lock().info.id.clone();
        assert_eq!(engine.0.store.entries(&id, 0).unwrap().len(), 3);
        let here = engine.0.here_now();
        assert!(
            rt.st
                .lock()
                .finish_admission(&Outcome::Done, SessionStatus::Idle, &here)
                .is_empty()
        );
        engine
            .0
            .send(
                &id,
                vec![ContentPart::text("after idle")],
                Delivery::Auto,
                vec![],
                false,
                None,
            )
            .unwrap();
        assert!(rt.st.lock().running);
    }

    #[tokio::test]
    async fn cancellation_wins_even_after_the_loop_returned_done() {
        let (_engine, _dir, rt) = super::super::test_support::engine().await;
        let marks = StopMarks::default();
        let mut st = rt.st.lock();
        st.running = true;
        let cancel = CancellationToken::new();
        cancel.cancel();
        st.cancel = Some(cancel.clone());
        st.followups.push(waiting("retained followup", &marks));
        st.steer.push(waiting("retained steer", &marks));
        assert!(
            st.finish_admission(&Outcome::Done, SessionStatus::Idle, &here(&marks))
                .is_empty()
        );
        assert!(!st.running);
        assert_eq!(queued_messages(&st).len(), 2);
        assert!(st.steer.is_empty());
        assert!(cancel.is_cancelled());
    }

    #[tokio::test]
    async fn send_now_cancellation_is_a_handoff_not_stranded_work() {
        let (_engine, _dir, rt) = super::super::test_support::engine().await;
        let marks = StopMarks::default();
        let mut st = rt.st.lock();
        st.running = true;
        let cancel = CancellationToken::new();
        cancel.cancel();
        st.cancel = Some(cancel);
        st.send_now.push(waiting("send now", &marks));
        for text in ["spoken update", "another"] {
            assert!(admit_message(&mut st, waiting(text, &marks), Delivery::Steer).is_none());
        }
        assert!(admit_message(&mut st, waiting("legacy", &marks), Delivery::Auto).is_none());
        let next = st.finish_admission(&Outcome::Done, SessionStatus::Idle, &here(&marks));
        assert_eq!(
            next.iter()
                .map(|w| plain_text(&w.content))
                .collect::<Vec<_>>(),
            ["send now", "spoken update", "another"]
        );
        assert_eq!(plain_text(&st.followups[0].content), "legacy");
        assert_eq!(st.next_turn_stops, Some(marks));
        assert!(st.running);
    }

    #[tokio::test]
    async fn a_steer_after_stop_starts_the_next_turn() {
        let (_engine, _dir, rt) = super::super::test_support::engine().await;
        let marks = StopMarks::default();
        let mut st = rt.st.lock();
        st.running = true;
        st.install_cancel().cancel();
        assert!(admit_message(&mut st, waiting("new words", &marks), Delivery::Steer).is_none());
        let next = st.finish_admission(&Outcome::Aborted, SessionStatus::Idle, &here(&marks));
        assert_eq!(next.len(), 1);
        assert_eq!(plain_text(&next[0].content), "new words");
        assert!(st.running && !st.cancel.as_ref().unwrap().is_cancelled());
        assert!(queued_messages(&st).is_empty());
    }

    /// Somebody speaks while the agent works, then presses Stop to be
    /// heard. What they said starts the next turn at once, in the order
    /// they said it; what they queued for later stays a card.
    #[tokio::test]
    async fn the_chats_own_stop_starts_what_the_user_said_meanwhile_in_order() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let marks = StopMarks::default();
        let id = rt.st.lock().info.id.clone();
        {
            let mut st = rt.st.lock();
            st.running = true;
            st.install_cancel();
            let mut report = waiting("helper report", &marks);
            report.author = Some("subagent:fixture".into());
            st.steer.push(report);
            assert!(admit_message(&mut st, waiting("later", &marks), Delivery::FollowUp).is_none());
            for text in ["first words", "second words"] {
                assert!(admit_message(&mut st, waiting(text, &marks), Delivery::Steer).is_none());
            }
        }
        engine
            .handle(
                Request::AbortTurn {
                    session_id: id.clone(),
                },
                None,
            )
            .await
            .unwrap();
        let mut st = rt.st.lock();
        // Said after the Stop, while the turn is still unwinding.
        assert!(admit_message(&mut st, waiting("third words", &marks), Delivery::Steer).is_none());
        let next = st.finish_admission(&Outcome::Aborted, SessionStatus::Idle, &here(&marks));
        assert_eq!(
            next.iter()
                .map(|w| plain_text(&w.content))
                .collect::<Vec<_>>(),
            ["first words", "second words", "third words"]
        );
        assert!(st.running && !st.cancel.as_ref().unwrap().is_cancelled());
        assert_eq!(st.info.status, SessionStatus::Running);
        assert_eq!(st.next_turn_stops, Some(marks.clone()));
        // The message for after the turn is still a card; nothing else is.
        let cards = queued_messages(&st);
        assert_eq!(cards.len(), 1);
        assert_eq!(cards[0].text, "later");
        // The turn that follows is an ordinary one: its Stop just stops.
        st.delivering.clear();
        st.cancel.as_ref().unwrap().cancel();
        st.listening.stopped_by_user = true;
        assert!(
            st.finish_admission(&Outcome::Aborted, SessionStatus::Idle, &here(&marks))
                .is_empty()
        );
        assert!(!st.running);
    }

    /// A second Stop while the stopped turn still winds down (Claude Code
    /// gets seconds to end) means stop: nothing starts, not what was said
    /// meanwhile, not what Claude Code never read, not a message sent now.
    /// All of it stays as cards.
    #[tokio::test]
    async fn a_second_stop_while_the_turn_winds_down_starts_nothing() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let marks = StopMarks::default();
        let id = rt.st.lock().info.id.clone();
        {
            let mut st = rt.st.lock();
            st.running = true;
            st.install_cancel();
            assert!(
                admit_message(&mut st, waiting("forget it", &marks), Delivery::Steer).is_none()
            );
            st.sent_unread(&[7]);
        }
        for _ in 0..2 {
            engine
                .handle(
                    Request::AbortTurn {
                        session_id: id.clone(),
                    },
                    None,
                )
                .await
                .unwrap();
        }
        let mut st = rt.st.lock();
        st.send_now.push(waiting("send now", &marks));
        assert!(
            st.finish_admission(&Outcome::Aborted, SessionStatus::Idle, &here(&marks))
                .is_empty()
        );
        assert!(!st.running, "nothing started");
        assert_eq!(st.info.status, SessionStatus::Idle);
        let cards: Vec<_> = queued_messages(&st).into_iter().map(|m| m.text).collect();
        assert_eq!(cards.len(), 2, "{cards:?}");
        // The next chat's Stop is a single one again.
        assert!(!st.listening.stop_again && !st.listening.stopped_by_user);
    }

    /// Stop no longer takes back a message that was being sent now.
    #[tokio::test]
    async fn stop_during_a_send_now_handoff_keeps_the_handoff() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let marks = StopMarks::default();
        let id = rt.st.lock().info.id.clone();
        {
            let mut st = rt.st.lock();
            st.running = true;
            st.install_cancel().cancel();
            st.send_now.push(waiting("send now", &marks));
        }
        engine
            .handle(Request::AbortTurn { session_id: id }, None)
            .await
            .unwrap();
        let mut st = rt.st.lock();
        assert_eq!(st.send_now.len(), 1, "not moved back to the queue");
        let next = st.finish_admission(&Outcome::Aborted, SessionStatus::Idle, &here(&marks));
        assert_eq!(next.len(), 1);
        assert!(st.running);
    }

    /// A Stop of the whole computer is not a wish to be heard: nothing runs
    /// there until it is resumed, and the user's words stay cards.
    #[tokio::test]
    async fn a_stop_of_the_computer_or_a_failure_still_parks_the_users_words() {
        let (_engine, _dir, rt) = super::super::test_support::engine().await;
        let marks = StopMarks::default();
        for (outcome, stopped_here) in [
            (Outcome::Aborted, true),
            (Outcome::Failed("fixture".into()), false),
        ] {
            let mut st = rt.st.lock();
            st.running = true;
            st.steer.clear();
            st.followups.clear();
            st.install_cancel().cancel();
            st.listening.stopped_by_user = true;
            st.steer.push(waiting("my words", &marks));
            st.internal.unread_human = vec![3];
            st.listening.reply_due = true;
            let mut now = here(&marks);
            now.stopped = stopped_here;
            assert!(
                st.finish_admission(&outcome, SessionStatus::Idle, &now)
                    .is_empty()
            );
            assert!(!st.running);
            assert_eq!(queued_messages(&st).len(), 1);
            assert!(!st.listening.stopped_by_user, "one Stop, one turn's end");
        }
    }

    /// Claude Code was sent the message and stopped before taking it up: it
    /// is in the chat, not in a queue. One turn starts for it; a Stop of
    /// that turn stops.
    #[tokio::test]
    async fn stop_starts_one_turn_for_what_claude_code_never_took_up() {
        let (_engine, _dir, rt) = super::super::test_support::engine().await;
        let marks = StopMarks {
            here: 2,
            ..Default::default()
        };
        let mut st = rt.st.lock();
        st.running = true;
        st.turn_stops = marks.clone();
        st.install_cancel().cancel();
        st.listening.stopped_by_user = true;
        st.sent_unread(&[41]);
        assert!(
            st.finish_admission(&Outcome::Aborted, SessionStatus::Idle, &here(&marks))
                .is_empty()
        );
        assert!(st.running, "a turn with no queue item");
        assert_eq!(st.info.status, SessionStatus::Running);
        assert_eq!(st.next_turn_stops, Some(marks.clone()));
        assert!(!st.cancel.as_ref().unwrap().is_cancelled());
        // Stopped again before it read it: no loop.
        st.cancel.as_ref().unwrap().cancel();
        st.listening.stopped_by_user = true;
        assert!(
            st.finish_admission(&Outcome::Aborted, SessionStatus::Idle, &here(&marks))
                .is_empty()
        );
        assert!(!st.running);
        // Without the user's Stop (Send now, say) nothing starts by itself.
        st.running = true;
        st.install_cancel().cancel();
        st.sent_unread(&[52]);
        assert!(
            st.finish_admission(&Outcome::Aborted, SessionStatus::Idle, &here(&marks))
                .is_empty()
        );
        assert!(!st.running);
    }

    #[tokio::test]
    async fn stop_and_failure_retain_accepted_work() {
        let (_engine, _dir, rt) = super::super::test_support::engine().await;
        let marks = StopMarks::default();
        for outcome in [Outcome::Aborted, Outcome::Failed("fixture".into())] {
            let mut st = rt.st.lock();
            st.running = true;
            st.steer.clear();
            st.followups.clear();
            st.steer.push(waiting("steer", &marks));
            st.steer.push(waiting("second", &marks));
            st.followups.push(waiting("follow", &marks));
            let next = st.finish_admission(&outcome, SessionStatus::Idle, &here(&marks));
            assert!(next.is_empty());
            assert!(!st.running);
            let cards = queued_messages(&st);
            assert_eq!(
                cards.iter().map(|m| m.text.as_str()).collect::<Vec<_>>(),
                ["steer", "second", "follow"]
            );
            assert!(cards.iter().all(|m| !m.steer && !m.interrupt));
        }
    }

    #[tokio::test]
    async fn finalization_keeps_report_and_send_now_admission_marks() {
        let (_engine, _dir, rt) = super::super::test_support::engine().await;
        let mut st = rt.st.lock();
        let old = StopMarks {
            here: 3,
            ..Default::default()
        };
        let accepted = StopMarks {
            here: 4,
            ..Default::default()
        };
        st.turn_stops = old.clone();
        let mut report = waiting("late report", &old);
        report.author = Some("subagent:fixture".into());
        st.steer.push(report);
        st.finish_admission(&Outcome::Done, SessionStatus::Idle, &here(&old));
        assert_eq!(st.next_turn_stops, Some(old.clone()));
        st.delivering.clear();
        st.next_turn_stops = Some(StopMarks {
            here: 99,
            ..Default::default()
        });
        st.send_now.push(waiting("send now", &accepted));
        st.finish_admission(&Outcome::Aborted, SessionStatus::Idle, &here(&accepted));
        assert_eq!(st.next_turn_stops, Some(accepted));
        st.delivering.clear();
        st.next_turn_stops = None;
        st.followups.push(waiting("pre-Stop user work", &old));
        let live = StopMarks {
            here: 5,
            ..Default::default()
        };
        assert!(
            st.finish_admission(&Outcome::Done, SessionStatus::Idle, &here(&live))
                .is_empty()
        );
        assert!(st.next_turn_stops.is_none());
        assert_eq!(st.followups[0].stops, old);
    }

    #[tokio::test]
    async fn done_late_followup_stop_resume_does_not_wait_for_watcher() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        crate::node::StopLatch::set(&engine.0.paths, false, 3).unwrap();
        let admitted = engine.0.stops_here();
        let cancel = CancellationToken::new();
        let id = {
            let mut st = rt.st.lock();
            st.running = true;
            st.turn_stops = admitted.clone();
            st.cancel = Some(cancel.clone());
            st.info.id.clone()
        };
        // Done has already returned, but no finalization or watcher tick yet.
        let outcome = Outcome::Done;
        engine
            .0
            .send(
                &id,
                vec![ContentPart::text("late pre-Stop followup")],
                Delivery::Auto,
                vec![],
                false,
                None,
            )
            .unwrap();
        crate::node::StopLatch::stop(&engine.0.paths, 0).unwrap();
        crate::node::StopLatch::set(&engine.0.paths, false, 0).unwrap();
        let here = engine.0.here_now(); // BEFORE the runtime lock, no await.
        assert!(!here.stopped);
        assert!(!here.since(&admitted));
        assert!(
            !cancel.is_cancelled(),
            "the regression must not rely on the watcher"
        );
        let mut st = rt.st.lock();
        assert!(
            st.finish_admission(&outcome, SessionStatus::Idle, &here)
                .is_empty()
        );
        assert!(!st.running);
        assert!(st.next_turn_stops.is_none());
        assert_eq!(st.followups.len(), 1);
        assert_eq!(st.followups[0].stops, admitted);
        assert_eq!(queued_messages(&st)[0].text, "late pre-Stop followup");
        engine.0.persist_queue(&st).unwrap();
    }

    #[tokio::test]
    async fn stopped_snapshot_refuses_done_even_with_equal_marks() {
        let (_engine, _dir, rt) = super::super::test_support::engine().await;
        let marks = StopMarks {
            here: 3,
            ..Default::default()
        };
        let mut stopped = here(&marks);
        stopped.stopped = true;
        let mut st = rt.st.lock();
        st.running = true;
        st.turn_stops = marks.clone();
        st.followups.push(waiting("work", &marks));
        st.send_now.push(waiting("send now", &marks));
        assert!(
            st.finish_admission(&Outcome::Done, SessionStatus::Idle, &stopped)
                .is_empty()
        );
        assert_eq!(queued_messages(&st).len(), 2);
        assert!(st.next_turn_stops.is_none());
    }

    #[tokio::test]
    async fn fresh_steering_cannot_restart_an_old_turn_or_mix_stop_marks() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let old = engine.0.stops_here();
        let id = {
            let mut st = rt.st.lock();
            st.running = true;
            st.cancel = Some(CancellationToken::new());
            st.turn_stops = old.clone();
            st.send_now.push(waiting("old send now", &old));
            st.steer.push(waiting("old steer", &old));
            st.followups.push(waiting("old followup", &old));
            st.info.id.clone()
        };
        crate::node::StopLatch::stop(&engine.0.paths, 0).unwrap();
        crate::node::StopLatch::set(&engine.0.paths, false, 0).unwrap();
        let fresh = engine.0.stops_here();
        engine
            .0
            .send(
                &id,
                vec![ContentPart::text("fresh steering")],
                Delivery::Steer,
                vec![],
                false,
                None,
            )
            .unwrap();
        let here = engine.0.here_now();
        let mut st = rt.st.lock();
        assert!(!st.cancel.as_ref().unwrap().is_cancelled());
        assert_eq!(st.steer.len(), 2);
        assert_eq!(st.steer[1].stops, fresh);
        assert!(
            st.finish_admission(&Outcome::Done, SessionStatus::Idle, &here)
                .is_empty()
        );
        assert!(st.next_turn_stops.is_none());
        assert!(!st.running);
        assert_eq!(queued_messages(&st).len(), 4);

        // A later explicitly admitted turn only drains work with its own marks.
        st.running = true;
        st.turn_stops = fresh.clone();
        assert!(st.take_queue(Queue::Now).is_empty());
        assert!(st.take_queue(Queue::Steer).is_empty());
        let admitted = st
            .take_one(Queue::FollowUp)
            .expect("the fresh update was kept");
        assert_eq!(plain_text(&admitted.content), "fresh steering");
        assert_eq!(admitted.stops, fresh);
        assert!(st.take_one(Queue::FollowUp).is_none());
        // Simulate committing the history entry for the one admitted update.
        assert_eq!(st.delivering.len(), 1);
        st.delivering.clear();
        assert!(
            st.finish_admission(&Outcome::Done, SessionStatus::Idle, &here)
                .is_empty()
        );
        assert_eq!(queued_messages(&st).len(), 3);
    }

    #[tokio::test]
    async fn post_resume_followup_keeps_own_marks_across_restart() {
        let (engine, dir, rt) = super::super::test_support::engine().await;
        let old = engine.0.stops_here();
        let id = {
            let mut st = rt.st.lock();
            st.running = true;
            st.cancel = Some(CancellationToken::new());
            st.info.id.clone()
        };
        engine
            .0
            .send(
                &id,
                vec![ContentPart::text("old followup")],
                Delivery::Auto,
                vec![],
                false,
                None,
            )
            .unwrap();
        crate::node::StopLatch::stop(&engine.0.paths, 0).unwrap();
        crate::node::StopLatch::set(&engine.0.paths, false, 0).unwrap();
        let fresh = engine.0.stops_here();
        engine
            .0
            .send(
                &id,
                vec![ContentPart::text("fresh followup")],
                Delivery::Auto,
                vec![],
                false,
                None,
            )
            .unwrap();
        let here = engine.0.here_now();
        {
            let mut st = rt.st.lock();
            assert!(!st.cancel.as_ref().unwrap().is_cancelled());
            assert!(
                st.finish_admission(&Outcome::Done, SessionStatus::Idle, &here)
                    .is_empty()
            );
            engine.0.persist_queue(&st).unwrap();
        }
        let restarted = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
            .await
            .unwrap();
        let restored = restarted.0.rt(&id).unwrap();
        let here = restarted.0.here_now();
        let mut st = restored.st.lock();
        assert!(!st.running);
        assert_eq!(st.followups[0].stops, old);
        assert_eq!(st.followups[1].stops, fresh);
        // A properly admitted newer turn may consume only the fresh item.
        st.running = true;
        st.turn_stops = fresh.clone();
        let next = st.finish_admission(&Outcome::Done, SessionStatus::Idle, &here);
        assert_eq!(next.len(), 1);
        assert_eq!(plain_text(&next[0].content), "fresh followup");
        assert_eq!(st.next_turn_stops, Some(fresh));
        assert_eq!(st.followups.len(), 1);
        assert_eq!(st.followups[0].stops, old);
    }
}
