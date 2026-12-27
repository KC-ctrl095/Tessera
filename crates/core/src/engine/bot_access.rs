//! Resolve bot identities by id at permission boundaries, never by handle.
use super::*;

pub(super) const REMOVED: &str =
    "This chat belonged to a bot that was removed. You can still read it.";

impl Inner {
    pub(super) fn bot_by_id(&self, id: &str) -> Option<Bot> {
        self.bots.read().iter().find(|b| b.id == id).cloned()
    }

    pub(super) fn checked_speaker(&self, st: &RtState) -> Result<Option<Bot>, &'static str> {
        let id = st.speaker.as_ref().or(st.info.bot_id.as_ref());
        id.map(|id| self.bot_by_id(id).ok_or(REMOVED)).transpose()
    }

    pub(super) fn check_actor(&self, st: &RtState) -> Result<Option<Bot>, &'static str> {
        let bot = self.checked_speaker(st)?;
        if st.internal.delegated_recall.as_ref().is_some_and(|r| {
            let bots = self.bots.read();
            r.senders.iter().any(|id| !bots.iter().any(|b| &b.id == id))
        }) {
            return Err(REMOVED);
        }
        Ok(bot)
    }

    pub(super) fn check_bot_chat(&self, st: &RtState) -> Result<(), ApiError> {
        self.checked_speaker(st).map(|_| ()).map_err(bad)
    }

    pub(super) fn stop_removed_bot(&self, bot: &str) {
        // Running and private chats need not be in the persisted lists.
        let mut affected = HashMap::new();
        for rt in self.live_sessions() {
            let st = rt.st.lock();
            if st.info.bot_id.as_deref() == Some(bot)
                || st.speaker.as_deref() == Some(bot)
                || st
                    .internal
                    .delegated_recall
                    .as_ref()
                    .is_some_and(|r| r.senders.iter().any(|s| s == bot))
            {
                affected.insert(st.info.id.clone(), rt.clone());
            }
        }
        // Idle or archived chats can still have durable queued messages.
        for archived in [false, true] {
            match self.store.list_sessions(archived) {
                Ok(sessions) => {
                    for s in sessions
                        .into_iter()
                        .filter(|s| s.bot_id.as_deref() == Some(bot))
                    {
                        if !affected.contains_key(&s.id)
                            && let Ok(rt) = self.rt(&s.id)
                        {
                            affected.insert(s.id, rt);
                        }
                    }
                }
                Err(e) => tracing::warn!("Could not list the removed bot's chats: {e}"),
            }
        }
        for (id, rt) in affected {
            let belongs = {
                let mut st = rt.st.lock();
                let belongs = st.info.bot_id.as_deref() == Some(bot);
                if belongs {
                    st.permission_ceiling.revoke();
                    st.voice_link_epoch.cancel();
                    st.send_now.clear();
                    st.steer.clear();
                    st.followups.clear();
                    st.delivering.clear();
                    st.next_turn_stops = None;
                    self.queue_changed(&st);
                }
                if let Some(c) = &st.cancel {
                    c.cancel();
                }
                if let Some(c) = &st.reviewing {
                    c.cancel();
                }
                belongs
            };
            self.dismiss_approvals_for(&id);
            self.claude.close_for(&id);
            if belongs {
                self.stop_job_wakes(&id);
                self.stop_background(&id, None);
                self.stop_bot_handoffs(&id);
                crate::tools::bash::stop_session_jobs(&id);
                self.claude.end_left(&id);
            }
        }
        // Also what it started where the chat is not its own (a channel).
        crate::tools::bash::stop_actor_jobs(bot);
    }
}
