//! A restart and work done for others. A call that waited for helpers or a
//! bot is never made again: who had finished hands over what it found, who
//! was at work goes on, and the turn waits for them as the call did. A
//! report that was done but not delivered yet is delivered.

use super::subagents::ChildOutcome;
use super::*;
use crate::store::AskedBy;

/// What an open call waited for.
pub(super) struct Waited {
    /// Those still at work: conversation and name.
    pub going: Vec<(String, String)>,
    /// What the others found.
    pub reports: String,
}

impl Waited {
    pub(super) fn result(&self) -> String {
        let mut out =
            String::from("Tessera restarted while this call waited. Don't make it again.");
        if !self.going.is_empty() {
            let names: Vec<&str> = self.going.iter().map(|(_, n)| n.as_str()).collect();
            out.push_str(&format!(
                " Still at work, each answers in a message below: {}.",
                names.join(", ")
            ));
        }
        out.push_str(&self.reports);
        out
    }
}

impl Inner {
    /// The helpers and the bot `call` of `chat` waited for.
    pub(super) fn waited_for(&self, chat: &str, call: &str) -> Option<Waited> {
        let mut out = Waited {
            going: Vec::new(),
            reports: String::new(),
        };
        let helpers: Vec<SessionInfo> = self
            .store
            .children_of(chat)
            .unwrap_or_default()
            .into_iter()
            .filter(|c| {
                c.parent_call.as_deref() == Some(call)
                    && c.helper_owner == Some(HelperOwner::Tessera)
            })
            .collect();
        let batch = helpers.len();
        for c in helpers {
            let name = one_line(c.title.trim_start_matches("↳ "), 60);
            if self.going_on.lock().contains(&c.id) {
                out.going.push((c.id, name));
                continue;
            }
            let Ok(Some((_, internal))) = self.store.get_session(&c.id) else {
                continue;
            };
            out.reports.push_str(&self.finished_report(
                chat,
                &c.id,
                &name,
                &internal.attempts,
                batch,
            ));
        }
        let asked: Vec<(String, AskedBy)> = self
            .asked
            .lock()
            .iter()
            .filter(|(_, a)| a.work.session_id == chat && a.work.call_id == call)
            .cloned()
            .collect();
        for (dm, ask) in asked {
            let Ok(Some((info, internal))) = self.store.get_session(&dm) else {
                continue;
            };
            let name = self.bot_name(info.bot_id.as_deref());
            if self.going_on.lock().contains(&dm) {
                out.going.push((dm, name));
                continue;
            }
            let attempt = internal
                .attempts
                .last()
                .filter(|a| a.from_seq >= ask.work.from_seq);
            let (Ok(text) | Err(text)) = self.bot_answer(chat, &dm, attempt);
            out.reports.push_str(&format!(
                "\n\n## {name}\n{}",
                self.fit_reply(chat, text.trim())
            ));
        }
        (!out.going.is_empty() || !out.reports.is_empty()).then_some(out)
    }

    fn bot_name(&self, id: Option<&str>) -> String {
        id.and_then(|id| self.all_bots().into_iter().find(|b| b.id == id))
            .map_or_else(|| "the bot".into(), |b| format!("@{}", b.handle))
    }

    /// The bots at work for `chat` that this start continues.
    pub(super) fn bots_going_on(&self, chat: &str) -> Vec<String> {
        let going = self.going_on.lock().clone();
        let mut asked = self.asked.lock().clone();
        asked.retain(|(dm, a)| !a.done && a.work.session_id == chat && going.contains(dm));
        // (Reading a chat may list another one here.)
        (asked.iter())
            .filter_map(|(dm, _)| self.store.get_session(dm).ok().flatten())
            .map(|(info, _)| self.bot_name(info.bot_id.as_deref()))
            .collect()
    }

    /// The turn goes on when those its open calls waited for are done (or it
    /// is stopped): their reports are in its queue then.
    pub(super) async fn wait_again(self: &Arc<Self>, rt: &Rt, cancel: &CancellationToken) {
        let (chat, awaits) = {
            let mut st = rt.st.lock();
            (st.info.id.clone(), std::mem::take(&mut st.awaits))
        };
        if awaits.is_empty() {
            return;
        }
        rt.st.lock().got_going = None;
        let _rest = self.winding.at_rest(&chat, "");
        // The call is over that waited for them. The chat's line still says
        // for whom it waits.
        let helper = |id: &String| {
            let kind = self.rt(id).map(|rt| rt.st.lock().info.kind);
            kind.is_ok_and(|kind| kind == SessionKind::Subagent)
        };
        let call = if awaits.iter().any(helper) {
            "agent"
        } else {
            "message_bot"
        };
        (rt.st.lock()).now_calls(std::iter::once(("", call, &Value::Null)));
        self.save(rt);
        let host = Host(self.clone(), false);
        let ear = tools::Ear::on(&host, &chat);
        loop {
            let ended = self.turn_ended.notified();
            tokio::pin!(ended);
            ended.as_mut().enable();
            if !awaits.iter().any(|id| self.works_for(&chat, id)) {
                break;
            }
            tokio::select! {
                _ = cancel.cancelled() => break,
                // The user's word comes first here too.
                _ = ear.spoke_on(&host, &chat) => break,
                _ = &mut ended => {}
            }
        }
        rt.st.lock().now_waited();
        self.save(rt);
    }

    fn works_for(&self, chat: &str, id: &str) -> bool {
        let undelivered = self
            .background
            .lock()
            .get(chat)
            .is_some_and(|list| list.iter().any(|a| a.session_id == id && !a.done));
        undelivered || self.rt(id).is_ok_and(|rt| rt.st.lock().running)
    }

    /// The server stopped between the end of this work and its report.
    pub(super) fn report_is_due(&self, info: &SessionInfo, internal: &SessionInternal) -> bool {
        !info.private
            && match info.kind {
                SessionKind::Subagent => internal.subagent.as_ref().is_some_and(|s| s.report_due),
                _ => internal
                    .asked_by
                    .as_ref()
                    .is_some_and(|a| a.done && !a.waits),
            }
    }

    /// Deliver it, unless it had arrived and only the note of that is missing.
    pub(super) fn deliver_late(self: &Arc<Self>, rt: &Arc<Rt>) {
        let (info, internal) = {
            let st = rt.st.lock();
            (st.info.clone(), st.internal.clone())
        };
        if !self.report_is_due(&info, &internal) {
            return;
        }
        let ended = self
            .store
            .entries(&info.id, info.last_seq.saturating_sub(1))
            .ok()
            .and_then(|e| e.last().map(|e| e.ts))
            .unwrap_or(0);
        if info.kind == SessionKind::Subagent {
            let Some(parent) = info.parent_id.clone() else {
                return;
            };
            if !self.heard_from(&parent, &format!("subagent:{}", info.id), ended) {
                let name = internal.subagent.map(|s| s.name).unwrap_or_default();
                let (result, _) = self.child_result(rt);
                let out = ChildOutcome::late(result, internal.turn_marks);
                self.deliver_finished(&parent, &info.id, &name, out);
            }
        } else if let Some(ask) = internal.asked_by {
            let heard = info
                .bot_id
                .as_deref()
                .is_some_and(|b| self.heard_from(&ask.work.session_id, b, ended));
            if !heard {
                rt.st.lock().turn_stops = internal.turn_marks;
                self.deliver_bot_reply(rt, ask.work, internal.attempts.last().cloned());
            }
        }
        self.nothing_due(rt);
    }

    /// The report of this work has reached its chat.
    pub(super) fn reported(&self, rt: &Rt) {
        // Not when it was given more to do meanwhile.
        if !rt.st.lock().running {
            self.nothing_due(rt);
        }
    }

    fn nothing_due(&self, rt: &Rt) {
        {
            let mut st = rt.st.lock();
            match st.internal.subagent.as_mut() {
                Some(s) => s.report_due = false,
                None => st.internal.asked_by = None,
            }
        }
        self.save(rt);
    }

    fn heard_from(&self, chat: &str, author: &str, since: u64) -> bool {
        let waits = self.rt(chat).is_ok_and(|rt| {
            let st = rt.st.lock();
            st.steer
                .iter()
                .chain(&st.followups)
                .any(|w| w.author.as_deref() == Some(author))
        });
        waits
            || self.store.entries(chat, 0).is_ok_and(|entries| {
                entries.iter().rev().take_while(|e| e.ts >= since).any(|e| {
                    matches!(&e.body, EntryBody::User { author: a, .. } if a.as_deref() == Some(author))
                })
            })
    }
}
