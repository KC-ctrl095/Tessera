//! A small idle runtime cache; persistence, not the cache, owns a chat.
use super::*;
use std::sync::atomic::{AtomicU64, Ordering};

const IDLE_LIMIT: usize = 128;
const IDLE_MS: u64 = 5 * 60 * 1000;

impl Inner {
    pub(super) fn load_gate(&self, id: &str) -> Arc<Mutex<()>> {
        let mut loads = self.loading.lock();
        loads.retain(|_, gate| gate.strong_count() > 0);
        if let Some(gate) = loads.get(id).and_then(std::sync::Weak::upgrade) {
            return gate;
        }
        let gate = Arc::new(Mutex::new(()));
        loads.insert(id.to_string(), Arc::downgrade(&gate));
        gate
    }

    pub(super) fn maintain_sessions(&self) {
        let now = now_ms();
        let next = self.next_eviction.load(Ordering::Relaxed);
        if now >= next
            && self
                .next_eviction
                .compare_exchange(next, now + 60_000, Ordering::Relaxed, Ordering::Relaxed)
                .is_ok()
        {
            let left = self.evict_idle(IDLE_LIMIT, now.saturating_sub(IDLE_MS));
            // The next step gives freed memory back, but these chats rest:
            // that may be tomorrow.
            if self.store.tidy_histories() || left > 0 {
                self.give_back.look();
            }
        }
    }

    pub(super) fn evict_idle(&self, limit: usize, idle_before: u64) -> usize {
        // Admission paths can already hold one of these locks. Never wait for
        // it during maintenance, and never follow map -> state lock ordering.
        let Some(background) = self.background.try_lock() else {
            return 0;
        };
        let mut pinned = HashSet::new();
        for (parent, agents) in background.iter() {
            if agents.iter().any(|a| !a.done) {
                pinned.insert(parent.clone());
            }
            pinned.extend(
                agents
                    .iter()
                    .filter(|a| !a.done)
                    .map(|a| a.session_id.clone()),
            );
        }
        drop(background);
        let Some(approvals) = self.approvals.try_lock() else {
            return 0;
        };
        pinned.extend(approvals.values().map(|p| p.shown_on.clone()));
        drop(approvals);
        let mut candidates: Vec<_> = self
            .sessions
            .lock()
            .iter()
            .map(|(id, rt)| (id.clone(), rt.clone()))
            .collect();
        candidates.sort_by_key(|(_, rt)| rt.used.load(Ordering::Relaxed));
        let mut removed = 0;
        for (id, rt) in candidates {
            if pinned.contains(&id) {
                continue;
            }
            let Some(st) = rt.st.try_lock() else {
                continue;
            };
            if st.running || st.cancel.is_some() || st.streaming.is_some()
                || !st.steer.is_empty() || !st.followups.is_empty() || !st.send_now.is_empty() || !st.delivering.is_empty()
                || st.info.private || st.info.working_for.is_some()
                // Written for the chat's next message, and only kept here.
                || st.pre.is_some()
                // Keep receiving exit updates after the chat's turn has finished.
                || st.info.background_jobs.is_some()
                || matches!(st.info.status, SessionStatus::Running | SessionStatus::AwaitingApproval | SessionStatus::Compacting)
                // A child reads this exact ceiling; don't replace its owner
                // with a reloaded runtime until all children let it go.
                || Arc::strong_count(&st.permission_ceiling) > 1
                // Session-local tool ceilings outside persisted helper specs
                // cannot be reconstructed safely, so keep those runtimes. (One
                // of Claude Code's own helpers may use no tool at all, each
                // time it is loaded.)
                || (st.tools_only.is_some()
                    && st.internal.subagent.is_none()
                    && st.info.helper_owner != Some(HelperOwner::ClaudeCode))
            {
                continue;
            }
            let mut map = self.sessions.lock();
            let old = rt.used.load(Ordering::Relaxed) <= idle_before;
            if (!old && map.len() <= limit)
                || Arc::strong_count(&rt) != 2
                || !map
                    .get(&id)
                    .is_some_and(|current| Arc::ptr_eq(current, &rt))
            {
                continue;
            }
            // Clean per-session resources before allowing a fresh lookup;
            // otherwise cleanup could revoke a new runtime's resources.
            self.files.forget_session(&id);
            if let Some(lsp) = self.lsp.read().as_ref() {
                lsp.forget_session(&id);
            }
            self.claude.rest_for(&id);
            map.remove(&id);
            drop(map);
            drop(st);
            removed += 1;
        }
        removed
    }
}

pub(super) fn used_now() -> AtomicU64 {
    AtomicU64::new(now_ms())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test(start_paused = true)]
    async fn an_expired_card_rejects_a_reply_before_the_waiter_gets_scheduled() {
        for decision in [
            ApprovalDecision::Allow,
            ApprovalDecision::AllowSession,
            ApprovalDecision::Deny,
        ] {
            let (engine, _dir, rt) = super::super::test_support::engine().await;
            let id = rt.st.lock().info.id.clone();
            let (tx, rx) = oneshot::channel();
            engine.0.approvals.lock().insert(
                "late".into(),
                Pending {
                    shown_on: id.clone(),
                    acting_on: id.clone(),
                    deadline: tokio::time::Instant::now() + approval::WAIT,
                    tx,
                    authority: None,
                    grants: Vec::new(),
                    request: ApprovalRequest {
                        id: "late".into(),
                        call_id: "fixture".into(),
                        tool: "bash".into(),
                        summary: "fixture".into(),
                        reason: "fixture".into(),
                        arguments: json!({}),
                        more: String::new(),
                        covers: String::new(),
                        covers_short: String::new(),
                        helper: String::new(),
                        folder: String::new(),
                        once: false,
                    },
                },
            );
            tokio::time::advance(approval::WAIT).await;
            let result = engine
                .handle(
                    Request::RespondApproval {
                        session_id: id,
                        request_id: "late".into(),
                        decision,
                    },
                    None,
                )
                .await;
            assert!(result.is_err());
            assert_eq!(rx.await.unwrap().outcome, ApprovalOutcome::Expired);
            assert!(!engine.0.approvals.lock().contains_key("late"));
        }
    }
    #[tokio::test]
    async fn idle_runtime_cache_pressure_is_bounded() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        drop(rt);
        for _ in 0..IDLE_LIMIT + 1 {
            engine
                .0
                .create_session(None, None, None, SessionKind::Chat, None, None, None)
                .unwrap();
        }
        assert_eq!(engine.0.sessions.lock().len(), IDLE_LIMIT + 2);
        assert_eq!(engine.0.evict_idle(IDLE_LIMIT, 0), 2);
        assert_eq!(engine.0.sessions.lock().len(), IDLE_LIMIT);
    }

    #[tokio::test]
    async fn concurrent_loaders_do_not_publish_pre_eviction_permissions() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        drop(rt);
        assert_eq!(engine.0.evict_idle(0, u64::MAX), 1);
        let gate = engine.0.load_gate(&id);
        assert!(Arc::ptr_eq(&gate, &engine.0.load_gate(&id)));
        let loading = gate.lock();
        let inner = engine.0.clone();
        let sid = id.clone();
        let (entered, wait) = std::sync::mpsc::channel();
        let loader = std::thread::spawn(move || {
            entered.send(()).unwrap();
            inner.rt(&sid).unwrap().st.lock().info.permission
        });
        wait.recv().unwrap();
        // The loader is fenced before it can read stale Auto state, even if
        // another runtime was downgraded and evicted while it waited.
        let (mut info, internal) = engine.0.store.get_session(&id).unwrap().unwrap();
        info.permission = PermissionMode::ReadOnly;
        engine.0.store.put_session(&info, &internal).unwrap();
        drop(loading);
        assert_eq!(loader.join().unwrap(), PermissionMode::ReadOnly);
        drop(gate);
        engine.0.load_gate("another");
        assert!(
            engine.0.loading.lock().len() <= 1,
            "finished load gates do not accumulate"
        );
    }

    #[tokio::test]
    async fn inactive_runtimes_are_evicted_and_reload_persisted_state() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        rt.st.lock().internal.system_prompt = Some("Kept prompt".into());
        engine.0.save(&rt);
        assert_eq!(
            engine.0.evict_idle(0, u64::MAX),
            0,
            "held Arc pins work and readers"
        );
        drop(rt);
        assert_eq!(engine.0.evict_idle(0, u64::MAX), 1);
        assert!(engine.0.live_session(&id).is_none());
        let reloaded = engine.0.rt(&id).unwrap();
        assert_eq!(
            reloaded.st.lock().internal.system_prompt.as_deref(),
            Some("Kept prompt")
        );
        assert_eq!(reloaded.st.lock().info.id, id);
    }

    #[tokio::test]
    async fn a_finished_helper_leaves_memory_and_comes_back_under_its_chats_limits() {
        let (engine, _dir, parent) = super::super::test_support::engine().await;
        let project = tempfile::tempdir().unwrap();
        let chat = {
            let mut st = parent.st.lock();
            st.info.cwd = project.path().display().to_string();
            st.info.permission = PermissionMode::Auto;
            engine.0.publish_permission(&st);
            st.info.id.clone()
        };
        engine.0.save(&parent);
        let child = engine.0.start_lock_order_test_child(&parent);
        let id = child.st.lock().info.id.clone();
        drop((parent, child));
        assert_eq!(
            engine.0.evict_idle(0, u64::MAX),
            0,
            "it works: neither it nor its chat goes"
        );
        let tools = |id: &str| -> Vec<String> {
            let rt = engine.0.rt(id).unwrap();
            let specs = engine.0.base_tool_specs(&rt.st.lock());
            specs.into_iter().map(|t| t.name).collect()
        };
        let had = tools(&id);
        assert!(had.iter().any(|t| t == "bash"));
        {
            let rt = engine.0.rt(&id).unwrap();
            {
                let mut st = rt.st.lock();
                st.running = false;
                st.cancel = None;
                st.info.status = SessionStatus::Idle;
            }
            engine.0.save(&rt);
        }
        // The helper first: as long as it is there, it reads its chat's limits.
        let gone = || {
            (
                engine.0.live_session(&chat).is_none(),
                engine.0.live_session(&id).is_none(),
            )
        };
        while engine.0.evict_idle(0, u64::MAX) > 0 {}
        assert_eq!(gone(), (true, true));
        // Its chat allows less now: that counts for the helper as it comes back.
        {
            let rt = engine.0.rt(&chat).unwrap();
            {
                let mut st = rt.st.lock();
                st.info.permission = PermissionMode::ReadOnly;
                engine.0.publish_permission(&st);
            }
            engine.0.save(&rt);
        }
        while engine.0.evict_idle(0, u64::MAX) > 0 {}
        assert_eq!(gone(), (true, true));
        assert!(!tools(&id).iter().any(|t| t == "bash"));
        // And what is changed while both are there counts at once, as before.
        {
            let rt = engine.0.rt(&chat).unwrap();
            let mut st = rt.st.lock();
            st.info.permission = PermissionMode::Auto;
            engine.0.publish_permission(&st);
        }
        assert_eq!(tools(&id), had);
    }

    /// Freed memory goes back with the steps of the chats. These take none:
    /// neither one that leaves, nor one that stays while nobody reads it.
    #[tokio::test]
    async fn what_chats_at_rest_leave_goes_back_without_a_step() {
        for leaves in [true, false] {
            let (engine, _dir, rt) = super::super::test_support::engine().await;
            let me = &engine.0;
            let id = rt.st.lock().info.id.clone();
            let maintain = || {
                me.next_eviction.store(0, Ordering::Relaxed);
                me.maintain_sessions();
                me.give_back.looked()
            };
            me.store.history(&id).unwrap();
            assert!(!maintain(), "it was used just now");
            let stays = (!leaves).then(|| rt.clone());
            if leaves {
                rt.used.store(1, Ordering::Relaxed);
            } else {
                Store::later(std::time::Duration::from_secs(15 * 60));
            }
            drop(rt);
            assert!(maintain());
            assert_eq!(me.live_session(&id).is_none(), leaves);
            drop(stays);
        }
    }

    #[tokio::test]
    async fn a_helper_that_comes_back_keeps_its_role_and_asks_where_its_chat_asks() {
        let (engine, _dir, parent) = super::super::test_support::engine().await;
        let project = tempfile::tempdir().unwrap();
        let chat = {
            let mut st = parent.st.lock();
            st.info.cwd = project.path().display().to_string();
            st.info.permission = PermissionMode::Auto;
            engine.0.publish_permission(&st);
            // Another chat asked this one: that is where its cards are seen.
            st.approvals_on = "the asking chat".into();
            st.info.id.clone()
        };
        engine.0.save(&parent);
        let child = engine.0.start_lock_order_test_child(&parent);
        let id = {
            let mut st = child.st.lock();
            let role = st.internal.subagent.as_mut().unwrap();
            role.tools = Some(vec!["read".into(), "grep".into()]);
            st.running = false;
            st.cancel = None;
            st.info.status = SessionStatus::Idle;
            st.info.id.clone()
        };
        engine.0.save(&child);
        drop(child);
        assert_eq!(engine.0.evict_idle(0, u64::MAX), 1, "the helper alone");

        let rt = engine.0.rt(&id).unwrap();
        {
            let st = rt.st.lock();
            let specs = engine.0.base_tool_specs(&st);
            let mut may: Vec<_> = specs.into_iter().map(|t| t.name).collect();
            may.sort_unstable();
            assert_eq!(may, ["grep", "read"]);
            // Nor may Claude Code bring its own along.
            let own = |st: &RtState| engine.0.claude_external_allowed(st, None);
            assert!(!own(&st) && own(&parent.st.lock()));
        }
        drop(rt);
        let sent = engine.0.message_child(&chat, &id, "Go on with the rest.");
        assert!(sent.is_ok(), "{sent:?}");
        let rt = engine.0.live_session(&id).unwrap();
        assert_eq!(rt.st.lock().approvals_on, "the asking chat");
        engine.0.stop_background(&chat, None);
    }

    #[tokio::test]
    async fn a_helper_of_claude_codes_own_leaves_memory_and_still_has_no_tools() {
        let (engine, _dir, parent) = super::super::test_support::engine().await;
        let id = {
            let st = parent.st.lock();
            let rt = engine
                .0
                .create_session(
                    None,
                    None,
                    Some("Its own".into()),
                    SessionKind::Subagent,
                    Some(&st),
                    None,
                    None,
                )
                .unwrap();
            let mut st = rt.st.lock();
            st.info.helper_owner = Some(HelperOwner::ClaudeCode);
            st.tools_only = Some(Vec::new());
            st.no_tool_calls = true;
            let id = st.info.id.clone();
            drop(st);
            engine.0.save(&rt);
            id
        };
        assert_eq!(engine.0.evict_idle(0, u64::MAX), 1);
        assert!(engine.0.live_session(&id).is_none());
        let rt = engine.0.rt(&id).unwrap();
        let st = rt.st.lock();
        assert!(st.no_tool_calls);
        assert!(engine.0.base_tool_specs(&st).is_empty());
    }

    #[tokio::test]
    async fn running_queued_approval_and_report_dependencies_pin_runtimes() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let id = rt.st.lock().info.id.clone();
        rt.st.lock().running = true;
        drop(rt);
        assert_eq!(engine.0.evict_idle(0, u64::MAX), 0);
        {
            let rt = engine.0.rt(&id).unwrap();
            let mut st = rt.st.lock();
            st.running = false;
            st.followups.push(Waiting::user(
                vec![ContentPart::text("waiting")],
                StopMarks::default(),
            ));
        }
        assert_eq!(engine.0.evict_idle(0, u64::MAX), 0);
        engine.0.rt(&id).unwrap().st.lock().followups.clear();
        let (tx, _rx) = oneshot::channel();
        engine.0.approvals.lock().insert(
            "approval".into(),
            Pending {
                shown_on: id.clone(),
                acting_on: id.clone(),
                deadline: tokio::time::Instant::now() + approval::WAIT,
                tx,
                authority: None,
                grants: Vec::new(),
                request: ApprovalRequest {
                    id: "approval".into(),
                    call_id: "call".into(),
                    tool: "fixture".into(),
                    summary: "Fixture".into(),
                    reason: "Fixture".into(),
                    arguments: json!({}),
                    more: String::new(),
                    covers: String::new(),
                    covers_short: String::new(),
                    helper: String::new(),
                    folder: String::new(),
                    once: false,
                },
            },
        );
        assert_eq!(engine.0.evict_idle(0, u64::MAX), 0);
        engine.0.approvals.lock().clear();
        engine.0.background.lock().insert(
            id.clone(),
            vec![BgAgent {
                name: "helper".into(),
                session_id: "helper".into(),
                started: std::time::Instant::now(),
                cancel: CancellationToken::new(),
                batch: 0,
                done: false,
                stopped: false,
            }],
        );
        assert_eq!(engine.0.evict_idle(0, u64::MAX), 0);
        engine.0.background.lock().clear();
        assert_eq!(engine.0.evict_idle(0, u64::MAX), 1);
    }
}
