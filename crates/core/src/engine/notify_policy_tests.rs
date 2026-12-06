// Included in notify's test module so the real policy and dispatch are exercised.
#[tokio::test]
async fn notification_policy_presence_is_per_device_and_expires() {
    let (e, _dir, rt) = super::super::test_support::engine().await;
    let session = rt.st.lock().info.id.clone();
    e.0.notification_presence.lock().insert(
        "laptop".into(),
        (std::time::Instant::now(), vec![session.clone()]),
    );
    let n =
        e.0.send_notification(NewNotification {
            title: "Waiting for your approval".into(),
            kind: "approval".into(),
            session_id: Some(session.clone()),
            ..Default::default()
        })
        .unwrap();
    assert!(!n.quiet);
    assert!(!e.0.notification_delivery(&n, Some("laptop")));
    assert!(
        e.0.notification_delivery(&n, Some("phone")),
        "desktop tile cannot steal a phone page"
    );
    // A reply the user is watching on the laptop needs no phone alert.
    let reply =
        e.0.send_notification(NewNotification {
            title: "A new reply".into(),
            kind: "finished".into(),
            session_id: Some(session.clone()),
            ..Default::default()
        })
        .unwrap();
    assert!(reply.quiet && reply.level == NotificationLevel::Silent);
    assert!(!e.0.notification_delivery(&reply, Some("phone")));
    let urgent =
        e.0.send_notification(NewNotification {
            title: "Urgent news".into(),
            urgent: true,
            alert_reason: "security".into(),
            session_id: Some(session.clone()),
            ..Default::default()
        })
        .unwrap();
    assert!(e.0.notification_delivery(&urgent, Some("laptop")));
    e.0.notification_presence.lock().insert(
        "laptop".into(),
        (
            std::time::Instant::now() - Duration::from_secs(46),
            vec![session],
        ),
    );
    assert!(e.0.notification_delivery(&n, Some("laptop")));
}

fn job_alert(body: &str, urgent: bool) -> NewNotification {
    NewNotification {
        title: "Monitor".into(),
        body: body.into(),
        source_key: "job_test".into(),
        urgent,
        alert_reason: if urgent { "requested" } else { "" }.into(),
        ..Default::default()
    }
}

#[test]
fn notification_policy_every_default_and_quiet_hours() {
    use NotificationLevel::*;
    let policy = NotificationPolicy {
        quiet: true,
        quiet_from: 1320,
        quiet_to: 420,
        ..Default::default()
    };
    for (kind, source, expected) in [
        ("approval", "bot", Page),
        ("secret", "chat", Page),
        ("error", "job", Digest),
        ("helper", "helper", Silent),
        ("finished", "chat", Digest),
        ("finished", "bot", Digest),
        ("message", "bot", Digest),
        ("reminder", "bot", Page),
        ("job", "job", Digest),
        ("progress", "bot", Digest),
        ("system", "system", Digest),
    ] {
        let mut n = NewNotification {
            kind: kind.into(),
            source: source.into(),
            ..Default::default()
        };
        assert_eq!(
            policy_level(&n, &policy, 720).0,
            expected,
            "{kind}/{source}"
        );
        // Quiet hours hold every page that isn't urgent, reminders included.
        assert_eq!(
            policy_level(&n, &policy, 1380).0,
            if expected == Page { Digest } else { expected },
            "{kind}/{source} in quiet hours"
        );
        n.urgent = true;
        n.alert_reason = "security".into();
        assert_eq!(
            policy_level(&n, &policy, 1380).0,
            Page,
            "urgent always bypasses quiet hours"
        );
    }
    assert!(!quiet_at(&policy, 420) && quiet_at(&policy, 1320));
}

#[tokio::test]
async fn notification_policy_first_occurrence_exact_repeats_and_urgent() {
    let (e, _dir, _rt) = super::super::test_support::engine().await;
    let first =
        e.0.send_notification(job_alert("Queue has 3 items", false))
            .unwrap();
    assert_eq!(first.level, NotificationLevel::Digest);
    let repeat =
        e.0.send_notification(job_alert("Queue has 3 items", false))
            .unwrap();
    assert_eq!(
        (repeat.id, repeat.repeat_count, repeat.grouped_into),
        (first.id, 2, Some(first.id))
    );
    for text in [
        "Queue has 4 items",
        "QUEUE has 3 items",
        "Queue has 3 items at 04:40",
    ] {
        let n = e.0.send_notification(job_alert(text, false)).unwrap();
        assert!(n.grouped_into.is_none(), "only exact text is grouped");
        assert_eq!(n.level, NotificationLevel::Digest);
    }
    for i in 0..20 {
        let urgent =
            e.0.send_notification(job_alert("New vulnerability, work halted", true))
                .unwrap();
        if i < MAX_PER_HOUR {
            assert_eq!(urgent.level, NotificationLevel::Page);
            assert!(
                !urgent.quiet && e.0.notification_delivery(&urgent, Some("phone")),
                "even repeated urgent items page"
            );
        } else {
            // More than the hourly cap from one source: kept in the digest, saying why.
            assert_eq!(urgent.level, NotificationLevel::Digest, "{i}");
            assert!(urgent.reason.contains("in an hour"), "{}", urgent.reason);
        }
    }
    let chat =
        e.0.send_notification(NewNotification {
            title: "First requested result".into(),
            alert_reason: "requested".into(),
            ..Default::default()
        })
        .unwrap();
    let changed =
        e.0.send_notification(NewNotification {
            title: "Second requested result".into(),
            alert_reason: "requested".into(),
            ..Default::default()
        })
        .unwrap();
    assert!(
        !chat.quiet && !changed.quiet,
        "no hourly per-source throttle"
    );
}

#[tokio::test]
async fn notification_policy_repeat_and_source_choices_survive_restart() {
    let (e, dir, rt) = super::super::test_support::engine().await;
    let first =
        e.0.send_notification(job_alert("Nothing changed", false))
            .unwrap();
    e.store()
        .kv_set(
            "notification_policy",
            &serde_json::to_string(&NotificationPolicy {
                sources: vec![NotificationSourceRule {
                    key: "job_muted".into(),
                    name: "Muted monitor".into(),
                    level: NotificationLevel::Silent,
                    kind: None,
                }],
                ..Default::default()
            })
            .unwrap(),
        )
        .unwrap();
    drop(rt);
    drop(e);
    let e = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
        .await
        .unwrap();
    let repeated =
        e.0.send_notification(job_alert("Nothing changed", false))
            .unwrap();
    assert_eq!(repeated.grouped_into, Some(first.id));
    let n =
        e.0.send_notification(NewNotification {
            title: "New muted result".into(),
            source_key: "job_muted".into(),
            ..Default::default()
        })
        .unwrap();
    assert_eq!(n.level, NotificationLevel::Silent);
    assert_eq!(n.reason, "you muted this source");
    let mut p = e.0.notification_policy().unwrap();
    p.sources[0].level = NotificationLevel::Digest;
    assert_eq!(
        policy_level(
            &NewNotification {
                urgent: true,
                alert_reason: "security".into(),
                source_key: "job_muted".into(),
                ..Default::default()
            },
            &p,
            720
        )
        .0,
        NotificationLevel::Digest,
        "only an explicit owner ceiling can turn urgent down"
    );
    p.sources.clear();
    assert_eq!(
        policy_level(
            &NewNotification {
                urgent: true,
                alert_reason: "security".into(),
                ..Default::default()
            },
            &p,
            720
        )
        .0,
        NotificationLevel::Page
    );
}

#[tokio::test]
async fn notification_policy_digest_empty_grouping_and_atomic_consumption() {
    let (e, _dir, _rt) = super::super::test_support::engine().await;
    assert!(
        e.store()
            .assemble_notification_digest(now_ms())
            .unwrap()
            .is_none()
    );
    for _ in 0..3 {
        e.0.send_notification(job_alert("One result", false))
            .unwrap();
    }
    e.0.send_notification(job_alert("Another result", false))
        .unwrap();
    let summary = e
        .store()
        .assemble_notification_digest(now_ms())
        .unwrap()
        .unwrap();
    assert_eq!(
        (summary.kind.as_str(), summary.level, summary.quiet),
        ("digest", NotificationLevel::Digest, false)
    );
    assert!(
        summary.body.contains("4")
            && summary.body.contains("One result")
            && summary.body.contains("Another result")
    );
    assert!(e.0.notification_delivery(&summary, Some("phone")));
    assert!(
        e.store()
            .assemble_notification_digest(now_ms())
            .unwrap()
            .is_none(),
        "consumption is atomic"
    );
    e.store().kv_set("notification_digest_next", "1").unwrap();
    e.0.deliver_due_notifications();
    assert!(
        e.store()
            .kv_get("notification_digest_next")
            .unwrap()
            .unwrap()
            .parse::<u64>()
            .unwrap()
            > now_ms()
    );
}

#[tokio::test]
async fn notification_policy_receipts_are_not_acknowledgements() {
    let (e, _dir, _rt) = super::super::test_support::engine().await;
    let (phone, _) = e.store().add_device("Phone").unwrap();
    let n =
        e.0.send_notification(NewNotification {
            title: "Test".into(),
            kind: "test".into(),
            urgent: true,
            ..Default::default()
        })
        .unwrap();
    e.store().mark_notifications_shown(&phone, &[n.id]).unwrap();
    assert!(!e.store().notification_delivered(n.id, &phone).unwrap());
    e.store()
        .report_notification_delivery(&phone, &[n.id])
        .unwrap();
    e.store()
        .report_notification_delivery(&phone, &[n.id])
        .unwrap();
    assert!(e.store().notification_delivered(n.id, &phone).unwrap());
}

#[tokio::test]
async fn notification_policy_synthetic_week_500_items() {
    let (e, _dir, rt) = super::super::test_support::engine().await;
    let id = rt.st.lock().info.id.clone();
    let mut pages = 0;
    let mut levels = [0usize; 3];
    // Shape matches the seven-day counts, not any real message content.
    for (kind, count) in [
        ("helper", 150),
        ("finished", 146),
        ("job", 144),
        ("approval", 18),
        ("secret", 2),
        ("other", 40),
    ] {
        for i in 0..count {
            let urgent = kind == "other" && i < 26;
            let viewing = kind == "finished" && i < 143
                || kind == "approval" && i < 16
                || kind == "secret" && i == 0;
            if viewing {
                e.0.notification_presence.lock().insert(
                    "phone".into(),
                    (std::time::Instant::now(), vec![id.clone()]),
                );
            } else {
                e.0.notification_presence.lock().clear();
            }
            let n =
                e.0.send_notification(NewNotification {
                    title: format!("Synthetic {kind} {i}"),
                    kind: kind.into(),
                    session_id: Some(id.clone()),
                    source: if kind == "job" {
                        "job"
                    } else if kind == "other" {
                        "bot"
                    } else {
                        "chat"
                    }
                    .into(),
                    urgent,
                    ..Default::default()
                })
                .unwrap();
            levels[match n.level {
                NotificationLevel::Page => 0,
                NotificationLevel::Digest => 1,
                NotificationLevel::Silent => 2,
            }] += 1;
            pages += usize::from(e.0.notification_delivery(&n, Some("phone")));
        }
    }
    // Replies watched as they finished are silent (143 of them here).
    assert_eq!(levels, [20, 187, 293]);
    assert_eq!(pages, 3);
    println!(
        "Synthetic week 500 inputs. 20 action-needed pages classified, 187 Digest and 293 Silent. Only 3 phone pages after presence suppression. Urgent flags without an explicit incident/request reason never page."
    );
}

#[tokio::test]
async fn notification_policy_strict_jobs_security_window_and_kind_mute() {
    let (e, dir, rt) = super::super::test_support::engine().await;
    let routine = NewNotification {
        title: "Scheduled check".into(),
        source: "job".into(),
        source_key: "job_monitor".into(),
        kind: "job".into(),
        urgent: true,
        ..Default::default()
    };
    let sent = e.0.send_notification(routine.clone()).unwrap();
    assert!(sent.quiet && !sent.urgent && sent.level == NotificationLevel::Digest);
    let incident = NewNotification {
        title: "Security incident".into(),
        alert_reason: "security".into(),
        ..routine
    };
    let first = e.0.send_notification(incident.clone()).unwrap();
    assert_eq!(first.level, NotificationLevel::Page);
    let again =
        e.0.send_notification(NewNotification {
            body: "Another report".into(),
            ..incident.clone()
        })
        .unwrap();
    assert_eq!(again.level, NotificationLevel::Digest);
    drop(rt);
    drop(e);
    let e = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
        .await
        .unwrap();
    let after_restart =
        e.0.send_notification(NewNotification {
            body: "After restart".into(),
            ..incident
        })
        .unwrap();
    assert_eq!(after_restart.level, NotificationLevel::Digest);
    let mut p = NotificationPolicy::default();
    p.sources.push(NotificationSourceRule {
        key: "job_monitor".into(),
        name: "Monitor".into(),
        level: NotificationLevel::Silent,
        kind: Some("job".into()),
    });
    assert_eq!(
        policy_level(
            &NewNotification {
                source_key: "job_monitor".into(),
                kind: "job".into(),
                ..Default::default()
            },
            &p,
            720
        )
        .0,
        NotificationLevel::Silent
    );
    assert_eq!(
        policy_level(
            &NewNotification {
                source_key: "job_monitor".into(),
                kind: "approval".into(),
                ..Default::default()
            },
            &p,
            720
        )
        .0,
        NotificationLevel::Page
    );
    p.sources.clear();
    p.preset = "inbox".into();
    assert_eq!(
        policy_level(
            &NewNotification {
                kind: "approval".into(),
                ..Default::default()
            },
            &p,
            720
        )
        .0,
        NotificationLevel::Silent
    );
}

#[tokio::test]
async fn notification_policy_busy_week_replay_has_only_action_needed_pages() {
    let (e, _dir, _rt) = super::super::test_support::engine().await;
    let mut pages = 0;
    for (kind, source, count, urgent) in [
        ("finished", "chat", 72, false),
        ("job", "job", 23, true),
        ("approval", "chat", 15, false),
        ("secret", "chat", 1, false),
        ("error", "chat", 1, false),
    ] {
        for i in 0..count {
            let n =
                e.0.send_notification(NewNotification {
                    title: format!("Busy week {kind} {i}"),
                    kind: kind.into(),
                    source: source.into(),
                    urgent,
                    ..Default::default()
                })
                .unwrap();
            pages += usize::from(e.0.notification_delivery(&n, Some("phone")));
        }
    }
    assert_eq!(
        pages, 17,
        "only 15 approvals, one secret and one failed owner task page across seven days"
    );
}

#[tokio::test]
async fn notification_policy_cleans_legacy_pages_without_deleting_or_reenabling_devices() {
    let (e, _dir, _rt) = super::super::test_support::engine().await;
    let (device, _) = e.store().add_device("Phone off").unwrap();
    e.store().set_device_notify(&device, false).unwrap();
    for (kind, source) in [("finished", "chat"), ("job", "job"), ("approval", "chat")] {
        e.store()
            .add_notification(&NewNotification {
                title: format!("Old {kind}"),
                kind: kind.into(),
                source: source.into(),
                urgent: true,
                level: NotificationLevel::Page,
                due_at: now_ms(),
                ..Default::default()
            })
            .unwrap();
    }
    e.0.migrate_notification_clutter().unwrap();
    let notes = e.store().notifications(10).unwrap();
    assert_eq!(notes.len(), 3);
    assert!(
        notes
            .iter()
            .filter(|n| n.kind != "approval")
            .all(|n| n.quiet && n.level == NotificationLevel::Digest && !n.urgent)
    );
    assert!(!notes.iter().find(|n| n.kind == "approval").unwrap().quiet);
    assert!(!e.store().device_notify(&device).unwrap());
    e.0.migrate_notification_clutter().unwrap();
    assert_eq!(e.store().notifications(10).unwrap().len(), 3);
}

#[tokio::test]
async fn notification_policy_legacy_settings_preserve_inbox_preset() {
    let (e, _dir, _rt) = super::super::test_support::engine().await;
    let p = NotificationPolicy {
        preset: "inbox".into(),
        ..Default::default()
    };
    e.handle(Request::SetNotificationPolicy { policy: p }, None)
        .await
        .unwrap();
    let legacy: NotificationPolicy =
        serde_json::from_value(serde_json::json!({"hourly":true,"sources":[]})).unwrap();
    let saved = e
        .handle(Request::SetNotificationPolicy { policy: legacy }, None)
        .await
        .unwrap();
    assert_eq!(saved["preset"], "inbox");
    assert_eq!(saved["hourly"], true);
    let rule: NotificationSourceRule =
        serde_json::from_value(serde_json::json!({"key":"job_a","name":"A","level":"silent"}))
            .unwrap();
    assert!(rule.kind.is_none());
}
