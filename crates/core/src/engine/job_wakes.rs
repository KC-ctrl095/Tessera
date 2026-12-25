//! One-shot wakes, kept independently of the in-memory shell output registry.
use super::*;
use crate::tools::bash::{JobCondition, JobWake};

impl Inner {
    pub(super) fn arm_job_wake(
        &self,
        id: &str,
        wake: JobWake,
        cancel: &CancellationToken,
    ) -> Result<(), String> {
        let _gate = self.wake_gate.lock();
        let rt = self.rt(id).map_err(|e| e.message)?;
        let (marks, cwd) = {
            let st = rt.st.lock();
            if st.info.private
                || st.info.kind != SessionKind::Chat
                || st.depth != 0
                || wake.actor.is_some()
                || self.speaker_id(&st) != wake.actor
                || st.info.internal
                || st.info.archived
                || st.info.working_for.is_some()
                || self.effective_permission(&st) == PermissionMode::ReadOnly
            {
                return Err("Wakes are available in regular, active chats only.".into());
            }
            (st.turn_stops.clone(), PathBuf::from(&st.info.cwd))
        };
        if cancel.is_cancelled() || !self.running_here_since(&marks) {
            return Err("The chat stopped; no wake was saved.".into());
        }
        if let JobCondition::File { path } = &wake.condition
            && !self.wake_file_allowed(&cwd, path)
        {
            return Err(
                "Choose a path inside the chat folder, outside protected locations.".into(),
            );
        }
        self.store
            .put_job_wake(id, &wake, &marks)
            .map_err(|e| e.to_string())?;
        self.wake_set(
            id,
            Some(match wake.condition {
                JobCondition::After { at } => ("Waiting".into(), Some(at)),
                JobCondition::File { .. } => ("Waiting for a file".into(), None),
                _ => (chat_now::FOR_A_COMMAND.into(), None),
            }),
        );
        self.sched.notify_one();
        Ok(())
    }

    pub(super) fn stop_job_wakes(&self, id: &str) {
        let _gate = self.wake_gate.lock();
        if let Err(e) = self.store.remove_job_wake(id) {
            tracing::warn!("could not cancel job wake: {e}");
        }
        self.wake_set(id, None);
    }

    fn wake_file_allowed(&self, cwd: &Path, path: &Path) -> bool {
        // Recheck the existing ancestor too when the watched path is absent.
        let base = crate::tools::canonical(cwd);
        !self.protected_paths().covers(&base)
            && !self.other_chats_upload("", &base)
            && path != base
            && path.starts_with(&base)
            && !path
                .components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
            && path.ancestors().take_while(|p| *p != base).all(|p| {
                let actual = crate::tools::canonical(p);
                actual.starts_with(&base)
                    && !self.protected_paths().covers(&actual)
                    && !self.other_chats_upload("", &actual)
                    && !crate::tools::credential_file(&actual)
            })
    }

    pub(super) fn deliver_job_wakes(self: &Arc<Self>) -> bool {
        let Ok(rows) = self.store.job_wakes() else {
            return false;
        };
        for (id, wake, marks) in &rows {
            let _gate = self.wake_gate.lock();
            if !self
                .store
                .job_wake_is_current(id, &wake.id)
                .unwrap_or(false)
            {
                continue;
            }
            let Ok(rt) = self.rt(id) else {
                continue;
            };
            let (info, read_only, actor) = {
                let st = rt.st.lock();
                (
                    st.info.clone(),
                    self.effective_permission(&st) == PermissionMode::ReadOnly,
                    self.speaker_id(&st),
                )
            };
            let stale = !self.running_here_since(marks)
                || info.kind != SessionKind::Chat
                || actor != wake.actor
                || info.archived
                || read_only
                || info.working_for.is_some();
            let result = if stale {
                None
            } else {
                match &wake.condition {
                    JobCondition::File { path } if !self.wake_file_allowed(Path::new(&info.cwd), path) =>
                        Some("File watch cancelled: its path no longer stays inside this chat's folder.".into()),
                    _ => crate::tools::bash::wake_result(id, wake, now_ms()),
                }
            };
            if !stale && result.is_none() {
                continue;
            }
            // Claim before delivery: a crash here may lose a wake, but will not
            // start a second turn on a result already acted on.
            if self.store.remove_job_wake(id).is_err() {
                continue;
            }
            self.wake_set(id, None);
            let Some(result) = result else {
                continue;
            };
            let text = format!(
                "[Background wake] {}",
                crate::tools::redact(&result, &self.redaction_secrets())
            );
            let report = Waiting {
                client_id: None,
                burst_count: None,
                report: None,
                voice: false,
                id: new_id(),
                content: vec![ContentPart::text(text)],
                author: Some("job-wake".into()),
                stops: marks.clone(),
            };
            if matches!(self.append_or_steer(&rt, report), Ok(Some(_)))
                && self.running_here_since(marks)
            {
                self.clone().resume_at(rt, Some(marks.clone()));
            }
        }
        !rows.is_empty()
    }
}
