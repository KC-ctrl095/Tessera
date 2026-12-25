mod common;
use common::{Reply, harness};
use tessera_proto::*;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn paged_lists_negotiate_preserve_legacy_and_filter_private_extras() {
    let h = harness(vec![], 128_000).await;
    let hello = h
        .engine
        .handle(
            Request::Hello {
                client: "test".into(),
                version: "test".into(),
            },
            None,
        )
        .await
        .unwrap();
    assert_eq!(hello["session_list_pages"], true);
    let mut ids = Vec::new();
    for n in 0..4 {
        let v = h
            .engine
            .handle(
                Request::CreateSession {
                    cwd: None,
                    model: None,
                    title: Some(format!("chat-{n}")),
                    bot_id: None,
                    private: false,
                    lean: false,
                },
                None,
            )
            .await
            .unwrap();
        ids.push(v["id"].as_str().unwrap().to_string());
    }
    h.engine
        .handle(
            Request::SetGoal {
                session_id: ids[0].clone(),
                goal: "full ledger must survive".into(),
                start: false,
                client_id: None,
            },
            None,
        )
        .await
        .unwrap();
    let private = h
        .engine
        .handle(
            Request::CreateSession {
                cwd: None,
                model: None,
                title: Some("Private".into()),
                bot_id: None,
                private: true,
                lean: false,
            },
            Some("phone"),
        )
        .await
        .unwrap();
    let private_id = private["id"].as_str().unwrap().to_string();
    let req = || Request::ListSessionPage {
        archived: false,
        limit: Some(1),
        before: None,
        include_ids: vec![private_id.clone(), ids[0].clone()],
    };
    let owner: SessionListPage =
        serde_json::from_value(h.engine.handle(req(), Some("phone")).await.unwrap()).unwrap();
    assert!(owner.sessions.iter().any(|i| i.id == private_id));
    assert!(
        owner
            .sessions
            .iter()
            .any(|i| i.id == ids[0] && i.task.is_none())
    );
    let other: SessionListPage =
        serde_json::from_value(h.engine.handle(req(), Some("desktop")).await.unwrap()).unwrap();
    assert!(!other.sessions.iter().any(|i| i.id == private_id));
    let local: SessionListPage =
        serde_json::from_value(h.engine.handle(req(), None).await.unwrap()).unwrap();
    assert!(local.sessions.iter().any(|i| i.id == private_id)); // None is the server itself
    let legacy: Vec<SessionInfo> = serde_json::from_value(
        h.engine
            .handle(Request::ListSessions { archived: false }, Some("desktop"))
            .await
            .unwrap(),
    )
    .unwrap();
    assert_eq!(legacy.len(), 4);
    assert_eq!(
        legacy
            .iter()
            .find(|i| i.id == ids[0])
            .unwrap()
            .task
            .as_ref()
            .unwrap()
            .goal,
        "full ledger must survive"
    );
    let mut before = owner.next_cursor;
    let mut found: std::collections::BTreeSet<_> = owner
        .sessions
        .into_iter()
        .filter(|i| !i.private)
        .map(|i| i.id)
        .collect();
    while let Some(cursor) = before {
        let req = Request::ListSessionPage {
            archived: false,
            limit: Some(1),
            before: Some(cursor),
            include_ids: vec![],
        };
        let page: SessionListPage =
            serde_json::from_value(h.engine.handle(req, Some("desktop")).await.unwrap()).unwrap();
        assert_eq!(page.sessions.len(), 1);
        for i in page.sessions {
            found.insert(i.id);
        }
        before = page.next_cursor;
    }
    assert_eq!(found.len(), 4);
    // Servers before this feature omit the capability. Their hello remains
    // readable and selects the unchanged full ListSessions path in the UI.
    let mut old = hello;
    old.as_object_mut().unwrap().remove("session_list_pages");
    assert!(
        !serde_json::from_value::<ServerInfo>(old)
            .unwrap()
            .session_list_pages
    );
    // Old request payloads need no additional fields.
    let old_request: Request =
        serde_json::from_str(r#"{"method":"list_sessions","params":{"archived":false}}"#).unwrap();
    assert!(matches!(
        old_request,
        Request::ListSessions { archived: false }
    ));
}

/// What waits for the person stands on top of the list wherever it is from:
/// the first page brings it from the archive too, until it is answered.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn an_archived_chat_that_waits_comes_with_the_first_page() {
    let asks = serde_json::json!({ "command": "git push --force nowhere main" });
    let script = vec![
        Reply::Tools(vec![("bash".into(), asks)]),
        Reply::Text("Then not.".into()),
    ];
    let h = harness(script, 128_000).await;
    let s = h.session().await;
    h.send(&s.id, "Send it").await;
    let mut card = None;
    for _ in 0..200 {
        let request = Request::GetSession {
            session_id: s.id.clone(),
            since_seq: None,
        };
        let told = h.engine.handle(request, None).await.unwrap();
        let snapshot: SessionSnapshot = serde_json::from_value(told).unwrap();
        card = snapshot.approvals.into_iter().next();
        if card.is_some() && !snapshot.info.now.needs.is_empty() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
    let archive = serde_json::json!({ "method": "update_session", "params": { "session_id": s.id, "archived": true } });
    h.engine
        .handle(serde_json::from_value(archive).unwrap(), None)
        .await
        .unwrap();
    let first = async || -> SessionListPage {
        let request = Request::ListSessionPage {
            archived: false,
            limit: None,
            before: None,
            include_ids: vec![],
        };
        serde_json::from_value(h.engine.handle(request, None).await.unwrap()).unwrap()
    };
    let page = first().await;
    let found = page.sessions.iter().find(|i| i.id == s.id).expect("it");
    assert!(found.archived && !found.now.needs.is_empty(), "{found:?}");
    let answer = Request::RespondApproval {
        session_id: s.id.clone(),
        request_id: card.expect("a card").id,
        decision: ApprovalDecision::Deny,
    };
    h.engine.handle(answer, None).await.unwrap();
    h.settle(&s.id).await;
    assert!(first().await.sessions.iter().all(|i| i.id != s.id));
}
