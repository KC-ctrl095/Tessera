//! What the person allowed for the rest of a chat ("Allow … in this chat"):
//! kept with the chat, listed in its Permissions, and taken back there.
//! Taken back counts for the very next call, also one that waits its turn.

use super::*;
use sha2::Digest;

/// How much of what a card asked is kept to say later what was allowed.
const ASKED: usize = 300;

/// How many ended approvals are remembered for an answer that comes late.
const SETTLED: usize = 100;

/// A mode whose choice ends what was allowed for the whole chat.
pub(super) fn asks_more(mode: PermissionMode) -> bool {
    matches!(mode, PermissionMode::Ask | PermissionMode::ReadOnly)
}

/// What came of an approval nobody can answer any more.
pub(super) struct Settled {
    id: String,
    shown_on: String,
    outcome: ApprovalOutcome,
    who: String,
}

/// The bot a key belongs to (channels), and the key itself.
fn owner(key: &str) -> (Option<&str>, &str) {
    key.strip_prefix("bot:")
        .and_then(|rest| rest.split_once(':'))
        .map_or((None, key), |(bot, key)| (Some(bot), key))
}

/// What a device names one of them by. It says nothing about the key.
fn name_of(session: &str, key: &str) -> String {
    let hash = sha2::Sha256::digest(format!("{session}\n{key}").as_bytes());
    hash.iter().take(8).map(|b| format!("{b:02x}")).collect()
}

impl Inner {
    /// What "Allow in this chat" remembers for an approval `key` in
    /// this chat: each part of it ([`crate::tools::key_parts`]), and in a
    /// channel under the speaking bot's name, so one bot's answer never
    /// covers another bot's actions.
    pub(super) fn session_keys(&self, st: &RtState, key: &str) -> Vec<String> {
        let bot = is_room(&st.info).then(|| self.speaker_id(st)).flatten();
        crate::tools::key_parts(key)
            .into_iter()
            .map(|k| match &bot {
                Some(b) => format!("bot:{b}:{k}"),
                None => k,
            })
            .collect()
    }

    /// The user already allowed all of `keys` for this session.
    pub(super) fn session_allowed(st: &RtState, keys: &[String]) -> bool {
        keys.iter().all(|k| st.internal.allowed.contains(k))
    }

    /// Whether the person already allowed everything `key` is about in this
    /// chat.
    pub(super) fn granted(&self, rt: &Rt, key: &str) -> bool {
        let st = rt.st.lock();
        Self::session_allowed(&st, &self.session_keys(&st, key))
    }

    /// What a yes for the whole chat to `request` would allow from then on.
    /// Nothing, where the card doesn't offer it or says something else.
    pub(super) fn offered(
        &self,
        st: &RtState,
        request: &ApprovalRequest,
        key: &str,
    ) -> Vec<String> {
        let words = (request.covers.clone(), request.covers_short.clone());
        if request.once || approval::covers(key, false) != words {
            return Vec::new();
        }
        self.session_keys(st, key)
    }

    /// `asked`: what the card showed, to say later what was allowed.
    pub(super) fn allow_for_session(&self, st: &mut RtState, keys: Vec<String>, asked: &str) {
        let asked = one_line(
            &crate::tools::redact_known(asked, &self.redaction_secrets()),
            ASKED,
        );
        for k in keys {
            if !st.internal.allowed.contains(&k) {
                if !asked.is_empty() {
                    st.internal.allowed_asked.insert(k.clone(), asked.clone());
                }
                st.internal.allowed.push(k);
            }
        }
        self.show_allowed(st);
    }

    /// The person's answer to a card (`respond_approval`).
    pub(super) fn answer_approval(
        &self,
        request_id: &str,
        decision: ApprovalDecision,
        device: Option<&str>,
    ) -> ApiResult {
        let pending = {
            let mut all = self.approvals.lock();
            // An expired card is closed below whatever the answer; only a
            // live one that is over 15 minutes old turns "for this
            // session" away (and stays open for Allow once).
            if all.get(request_id).is_some_and(|p| {
                decision == ApprovalDecision::AllowSession
                    && p.one_time_only()
                    && tokio::time::Instant::now() < p.deadline
            }) {
                return Err(bad(
                    "This approval is over 15 minutes old. Choose Allow once instead.",
                ));
            }
            all.remove(request_id)
        };
        let Some(p) = pending else {
            return self.answered_late(request_id, decision, device);
        };
        if tokio::time::Instant::now() >= p.deadline {
            let _ = p.tx.send(Answer::rule(ApprovalOutcome::Expired));
            return Err(ApiError::new(
                ErrorCode::NotFound,
                "that approval expired; this action was not approved",
            ));
        }
        let outcome = match decision {
            ApprovalDecision::Allow | ApprovalDecision::AllowSession => {
                ApprovalOutcome::Allowed(decision)
            }
            ApprovalDecision::Deny => ApprovalOutcome::Declined,
        };
        let who = device.unwrap_or("local-client").to_string();
        self.approval_settled(request_id, &p.shown_on, &outcome, &who);
        let answer = Answer { outcome, who };
        let rt = (decision == ApprovalDecision::AllowSession)
            .then(|| self.live_session(&p.acting_on))
            .flatten();
        let Some(rt) = rt else {
            let _ = p.tx.send(answer);
            return Ok(Value::Null);
        };
        {
            // For the whole chat: kept in one go with the answer, so a
            // stricter mode chosen right after ends it.
            let mut st = rt.st.lock();
            if self.effective_permission(&st) != PermissionMode::ReadOnly {
                self.allow_for_session(&mut st, p.grants, &p.request.summary);
            }
            let _ = p.tx.send(answer);
        }
        self.save(&rt);
        // Another card may have asked about the same.
        self.settles.notify_waiters();
        Ok(Value::Null)
    }

    /// Remember what came of an approval (what the person said stands).
    pub(super) fn approval_settled(
        &self,
        id: &str,
        shown_on: &str,
        outcome: &ApprovalOutcome,
        who: &str,
    ) {
        let mut all = self.settled.lock();
        if all.iter().any(|s| s.id == id) {
            return;
        }
        if all.len() == SETTLED {
            all.pop_front();
        }
        all.push_back(Settled {
            id: id.into(),
            shown_on: shown_on.into(),
            outcome: outcome.clone(),
            who: who.into(),
        });
    }

    /// Two devices answered at the same moment, or it was over already: say
    /// what came of it. An answer that says the same is no mistake.
    fn answered_late(
        &self,
        request_id: &str,
        decision: ApprovalDecision,
        device: Option<&str>,
    ) -> ApiResult {
        let gone = || ApiError::new(ErrorCode::NotFound, "that approval is no longer pending");
        let (shown_on, outcome, who) = {
            let all = self.settled.lock();
            let s = all.iter().find(|s| s.id == request_id).ok_or_else(gone)?;
            (s.shown_on.clone(), s.outcome.clone(), s.who.clone())
        };
        if !self.device_sees(&shown_on, device) {
            return Err(gone());
        }
        let same = match (&outcome, decision) {
            (ApprovalOutcome::Allowed(_), ApprovalDecision::Allow) => true,
            (ApprovalOutcome::Allowed(d), ApprovalDecision::AllowSession) => *d == decision,
            (o, ApprovalDecision::Deny) => !o.allowed(),
            _ => false,
        };
        // (Nobody's answer decided it: whoever pressed is told so.)
        if same && who != "rule" {
            return Ok(Value::Null);
        }
        let by = if who.starts_with("parent:") {
            "by the chat it helps".to_string()
        } else {
            // (A device that was removed since has no name any more.)
            let rows = self.store.device_rows(None).unwrap_or_default();
            let known = (rows.into_iter().map(|(d, _)| d))
                .find(|d| d.id == who && device != Some(d.id.as_str()));
            known.map_or_else(
                || "by you".to_string(),
                |d| format!("on {}", crate::util::visible_controls(&d.name)),
            )
        };
        let said = match outcome {
            ApprovalOutcome::Allowed(_) if who == "rule" => {
                "Already allowed: this chat may do it now.".into()
            }
            ApprovalOutcome::Allowed(_) => format!("Already allowed {by}."),
            ApprovalOutcome::Declined | ApprovalOutcome::DeclinedByParent => {
                format!("Already denied {by}.")
            }
            ApprovalOutcome::UserWrote | ApprovalOutcome::NotRun(_) => {
                "Not done: you wrote in the chat instead.".into()
            }
            ApprovalOutcome::Expired => "Not done: it waited too long for an answer.".into(),
            ApprovalOutcome::Rule(_) => "Not done: this chat may not do it any more.".into(),
            ApprovalOutcome::Stopped | ApprovalOutcome::Dismissed => {
                "Not done: the work was stopped.".into()
            }
        };
        Err(ApiError::new(ErrorCode::Conflict, said))
    }

    /// The person's list follows what is really allowed.
    pub(super) fn show_allowed(&self, st: &mut RtState) {
        let names = if st.internal.allowed.is_empty() {
            Vec::new()
        } else {
            self.machine_list()
        };
        let allowed: Vec<AllowedHere> = st
            .internal
            .allowed
            .iter()
            .map(|k| {
                let (bot, key) = owner(k);
                let asked = st
                    .internal
                    .allowed_asked
                    .get(k)
                    .cloned()
                    .unwrap_or_default();
                let (mut words, covers) = approval::listed(key, &asked);
                if let Some(id) = crate::tools::machine_of_key(key) {
                    let name = names.iter().find(|m| m.id == id).map(|m| m.name.as_str());
                    words = format!("{words} on {}", name.unwrap_or("another computer"));
                }
                AllowedHere {
                    id: name_of(&st.info.id, k),
                    words,
                    covers,
                    asked,
                    bot_id: bot.map(str::to_string),
                }
            })
            .collect();
        st.info.allowed = allowed;
    }

    /// Take back what `ends` says; true if there was any.
    pub(super) fn end_allowed(&self, st: &mut RtState, ends: impl Fn(&str) -> bool) -> bool {
        let before = st.internal.allowed.len();
        st.internal.allowed.retain(|k| !ends(k));
        if st.internal.allowed.len() == before {
            return false;
        }
        let left = &st.internal.allowed;
        st.internal.allowed_asked.retain(|k, _| left.contains(k));
        self.show_allowed(st);
        true
    }

    /// What was allowed for a bot in a channel ends when it is no member.
    pub(super) fn end_allowed_of_others(&self, st: &mut RtState) {
        let members = st.info.members.clone();
        self.end_allowed(st, |k| {
            owner(k)
                .0
                .is_some_and(|bot| !members.iter().any(|m| m == bot))
        });
    }

    /// The person takes one back (`allowed` of the chat, or of one of its
    /// helpers).
    pub(super) fn take_back(&self, session_id: &str, id: &str) -> Result<SessionInfo, ApiError> {
        let rt = self.rt(session_id)?;
        let ended = {
            let mut st = rt.st.lock();
            let sid = st.info.id.clone();
            self.end_allowed(&mut st, |k| name_of(&sid, k) == id)
        };
        if ended {
            self.save(&rt);
        }
        // (Gone already, from another device: that is what was wanted.)
        let info = rt.st.lock().info.clone();
        Ok(info)
    }

    /// Everything allowed in the helpers of `parent` ends. Before the
    /// parent's own mode changes: none of them slips through in between.
    pub(super) fn end_helpers_allowed(&self, parent: &str) -> Result<(), ApiError> {
        for child in self.store.children_of(parent).map_err(internal)? {
            if child.kind == SessionKind::Subagent {
                self.end_allowed_in(&child.id, |_| true)?;
            }
        }
        Ok(())
    }

    /// What was allowed for this bot ends in every channel.
    pub(super) fn end_bot_allowed(&self, bot: &str) -> Result<(), ApiError> {
        for archived in [false, true] {
            for chat in self.store.list_sessions(archived).map_err(internal)? {
                if is_room(&chat) {
                    self.end_allowed_in(&chat.id, |k| owner(k).0 == Some(bot))?;
                }
            }
        }
        Ok(())
    }

    /// The same in a chat that need not be loaded: one without any stays out
    /// of memory.
    fn end_allowed_in(&self, id: &str, ends: impl Fn(&str) -> bool) -> Result<(), ApiError> {
        let rt = match self.live_session(id) {
            Some(rt) => rt,
            None => {
                let kept = self.store.get_session(id).map_err(internal)?;
                if !kept.is_some_and(|(_, i)| i.allowed.iter().any(|k| ends(k))) {
                    return Ok(());
                }
                self.rt(id)?
            }
        };
        let ended = self.end_allowed(&mut rt.st.lock(), ends);
        if ended {
            self.save(&rt);
        }
        Ok(())
    }
}
