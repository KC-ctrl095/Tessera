//! For `examples/files_cost.rs`: a chat's tools as the engine gives them, without a model that asks for them.

use super::*;

impl Engine {
    /// What the tools of a new chat that works in `project` get.
    pub fn tools_at(&self, project: &Path) -> ToolCtx {
        let place = Some(project.display().to_string());
        let mode = Some(PermissionMode::Default);
        let rt = self
            .0
            .create_session(place, None, None, SessionKind::Chat, None, mode, None)
            .unwrap();
        ToolCtx {
            session_id: rt.st.lock().info.id.clone(),
            call_id: "cost".into(),
            seq: 0,
            cwd: project.to_path_buf(),
            cancel: CancellationToken::new(),
            host: Arc::new(Host(self.0.clone(), false)),
            progress: Arc::new(|_| {}),
            depth: 0,
            cleared: None,
            admission: Default::default(),
        }
    }
}
