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
        // Quiet hours hold every page that isn't urgent. A reminder comes when
        // the person wanted it.
        let held = expected == Page && kind != "reminder";
        assert_eq!(
            policy_level(&n, &policy, 1380).0,
            if held { Digest } else { expected },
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
    assert_eq!(n.reason, "you muted it");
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
    // An invented busy week.
    for (kind, count) in [
        ("helper", 150),
        ("finished", 140),
        ("job", 140),
        ("approval", 20),
        ("secret", 10),
        ("other", 40),
    ] {
        for i in 0..count {
            let urgent = kind == "other" && i < 25;
            let viewing = kind == "finished" && i < 135
                || kind == "approval" && i < 15
                || kind == "secret" && i < 5;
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
    // Replies watched as they finished are silent (135 of them here).
    assert_eq!(levels, [30, 185, 285]);
    assert_eq!(pages, 10);
    println!(
        "Synthetic week 500 inputs. 30 action-needed pages classified, 185 Digest and 285 Silent. Only 10 phone pages after presence suppression. Urgent flags without an explicit incident/request reason never page."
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
        ("finished", "chat", 70, false),
        ("job", "job", 20, true),
        ("approval", "chat", 10, false),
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
        pages, 12,
        "only 10 approvals, one secret and one failed task page across seven days"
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

/// Quiet from an hour ago until two hours from now, whenever this runs.
fn night() -> NotificationPolicy {
    let now = local_minute(&NotificationPolicy::default(), now_ms());
    NotificationPolicy {
        quiet: true,
        quiet_from: (now + 1440 - 60) % 1440,
        quiet_to: (now + 120) % 1440,
        // The summary's own time is in the middle of it.
        daily_at: vec![(now + 60) % 1440],
        ..Default::default()
    }
}

#[tokio::test]
async fn the_night_is_the_persons_not_the_servers() {
    let (e, _dir, _rt) = super::super::test_support::engine().await;
    let policy = NotificationPolicy {
        quiet: true,
        quiet_from: 22 * 60,
        quiet_to: 7 * 60,
        daily_at: vec![9 * 60 + 30],
        time_zone: "Asia/Kathmandu".into(),
        ..Default::default()
    };
    // Dec 23 2026, 16:15 UTC, is ten in the evening there.
    let evening = 1_798_042_500_000;
    assert_eq!(local_minute(&policy, evening), 22 * 60);
    assert_eq!(quiet_until(&policy, evening - 60_000), None);
    assert_eq!(quiet_until(&policy, evening), Some(evening + 9 * 3_600_000));
    let set = async |policy| {
        let set = Request::SetNotificationPolicy { policy };
        let now = e.handle(set, None).await.unwrap();
        serde_json::from_value::<NotificationPolicy>(now).unwrap()
    };
    assert_eq!(set(policy.clone()).await, policy);
    e.0.deliver_digest(evening).unwrap();
    let summary = Some(evening + 11 * 3_600_000 + 30 * 60_000);
    assert_eq!(e.0.next_summary().unwrap(), summary);
    // An app from before the clock says none, and a name nobody knows is none.
    for time_zone in ["", "Mars/Olympus"] {
        let said = NotificationPolicy {
            time_zone: time_zone.into(),
            ..policy.clone()
        };
        assert_eq!(set(said).await, policy);
    }
}

fn news(kind: &str, session: &str) -> NewNotification {
    NewNotification {
        title: format!("Something {kind}"),
        kind: kind.into(),
        session_id: Some(session.into()),
        ..Default::default()
    }
}

#[tokio::test]
async fn at_night_nothing_rings_and_the_morning_tells_of_it_once() {
    let (e, _dir, rt) = super::super::test_support::engine().await;
    let id = rt.st.lock().info.id.clone();
    let policy = night();
    let set = Request::SetNotificationPolicy {
        policy: NotificationPolicy {
            daily_at: vec![(policy.quiet_to + 600) % 1440],
            ..policy.clone()
        },
    };
    e.handle(set, None).await.unwrap();
    e.0.deliver_due_notifications();
    let regular = e.0.next_summary().unwrap();
    // A reply that came is told of in the next summary, as on any day.
    e.0.send_notification(news("finished", &id)).unwrap();
    assert_eq!(e.0.next_summary().unwrap(), regular);
    let mut events = e.subscribe();
    let mut rang = || {
        let mut rang = Vec::new();
        while let Ok(event) = events.try_recv() {
            if let Event::Notification { notification } = event {
                rang.push(notification);
            }
        }
        rang
    };
    // What would have rung waits, but not until the evening.
    let held = e.0.send_notification(news("approval", &id)).unwrap();
    assert_eq!((held.level, held.quiet), (NotificationLevel::Digest, true));
    let morning = e.0.next_summary().unwrap().unwrap();
    assert_eq!(local_minute(&policy, morning), policy.quiet_to);
    assert!(Some(morning) < regular);
    // A summary that is due at night waits as well.
    e.store().kv_set("notification_digest_next", "1").unwrap();
    e.0.deliver_due_notifications();
    assert_eq!(e.0.next_summary().unwrap(), Some(morning));
    assert_eq!(rang(), []);
    // What can't wait comes at once.
    let incident = NewNotification {
        alert_reason: "security".into(),
        ..news("", &id)
    };
    e.0.send_notification(incident).unwrap();
    assert_eq!(rang().len(), 1);
    // In the morning: one summary, without a sound.
    e.0.deliver_digest(morning).unwrap();
    let told = rang();
    assert_eq!(told.len(), 1);
    assert_eq!(told[0].level, NotificationLevel::Digest);
    assert_eq!(told[0].who, "Daily summary");
    let title = rt.st.lock().info.title.clone();
    let name = if title.is_empty() { "Tessera" } else { &title };
    assert_eq!(told[0].says, format!("2 updates: {name}"));
    assert_eq!(e.0.next_summary().unwrap(), regular);
    e.0.deliver_digest(morning).unwrap();
    assert_eq!(rang(), []);
}

#[tokio::test]
async fn what_the_person_set_for_a_time_rings_at_night_too() {
    use NotificationLevel::*;
    let (e, _dir, rt) = super::super::test_support::engine().await;
    let id = rt.st.lock().info.id.clone();
    let policy = night();
    e.handle(Request::SetNotificationPolicy { policy }, None)
        .await
        .unwrap();
    let mut events = e.subscribe();
    // "Remind me at 23:30", said in the afternoon.
    let reminder = NewNotification {
        due_at: now_ms() + 40,
        ..news("reminder", &id)
    };
    assert!(!e.0.send_notification(reminder).unwrap().sent);
    tokio::time::sleep(std::time::Duration::from_millis(60)).await;
    e.0.deliver_due_notifications();
    let mut rang = Vec::new();
    while let Ok(event) = events.try_recv() {
        // (Devices hear of one to come as well.)
        if let Event::Notification { notification } = event
            && notification.sent
        {
            rang.push((notification.kind, notification.level));
        }
    }
    assert_eq!(rang, [("reminder".to_string(), Page)]);
    // "Wake me at 5": a schedule, whose run tells what they asked to hear.
    let run = e.0.create_session(
        None,
        None,
        Some("Wake me".into()),
        SessionKind::Job,
        None,
        None,
        None,
    );
    let run = run.unwrap().st.lock().info.id.clone();
    let ago = |hours: u64| now_ms() - hours * 3_600_000;
    let told = |schedule: &str, began: u64, asked: &str| {
        let job = Job {
            id: "job_wake".into(),
            name: "Wake me".into(),
            schedule: schedule.into(),
            ..Default::default()
        };
        e.store().put_job(&job).unwrap();
        e.store().job_run_started(&job.id, &run, began).unwrap();
        let n = NewNotification {
            title: format!("{schedule} {began} {asked}"),
            alert_reason: asked.into(),
            ..news("", &run)
        };
        e.0.send_notification(n).unwrap().level
    };
    for named in ["0 5 * * *", "0 30 23 * * 1-5", "15 23,5 24 12 *"] {
        assert_eq!(told(named, now_ms(), "requested"), Page, "{named}");
        // What they didn't ask to hear waits, whenever it is found.
        assert_eq!(told(named, now_ms(), ""), Digest, "{named}");
    }
    // At hours that were counted, not named, it comes by itself.
    for counted in ["@every 2h", "@daily", "0 */2 * * *", "0 20-23 * * *", "0 * * * *"] {
        assert_eq!(told(counted, now_ms(), "requested"), Digest, "{counted}");
    }
    // Set for the evening, and done in the middle of the night.
    assert_eq!(told("0 20 * * *", ago(3), "requested"), Digest);
    // Its question is no answer to "wake me".
    let asks = e.0.send_notification(news("approval", &run)).unwrap();
    assert_eq!(asks.level, Digest);
}

/// Who never chose anything here, or chose before there was a night to choose,
/// hears what they heard.
#[tokio::test]
async fn an_update_makes_nothing_quiet_that_rang() {
    let (e, _dir, _rt) = super::super::test_support::engine().await;
    let new = e.0.notification_policy().unwrap();
    let earlier = serde_json::json!({
        "hourly": false, "daily_at": [1080], "quiet": false, "quiet_from": 1320, "quiet_to": 420,
        "sources": [{"key": "bot_a", "name": "A", "level": "silent", "kind": "finished"}],
        "preset": "important",
    });
    e.store()
        .kv_set("notification_policy", &earlier.to_string())
        .unwrap();
    for policy in [new, e.0.notification_policy().unwrap()] {
        for minute in (0..1440).step_by(30) {
            for (kind, asked) in [
                ("approval", ""),
                ("secret", ""),
                ("question", ""),
                ("sign_in", ""),
                ("reminder", ""),
                ("", "requested"),
                ("", "security"),
                ("error", "owner_failure"),
            ] {
                let n = NewNotification {
                    kind: kind.into(),
                    alert_reason: asked.into(),
                    source: "bot".into(),
                    source_key: "bot_a".into(),
                    ..Default::default()
                };
                let (level, why) = policy_level(&n, &policy, minute);
                assert_eq!(level, NotificationLevel::Page, "{kind} {asked}: {why}");
            }
        }
    }
}

#[tokio::test]
async fn a_sleeping_phone_is_told_who_waits_by_the_same_rules() {
    let (e, _dir, rt) = super::super::test_support::engine().await;
    let (phone, _) = e.store().add_device("Phone").unwrap();
    let run = e.0.create_session(
        None,
        None,
        Some("Water the plants".into()),
        SessionKind::Job,
        None,
        None,
        None,
    );
    let run = run.unwrap();
    // (A helper of the harness's own has no entry anywhere: only the old way
    // tells of it.)
    run.st.lock().depth = 1;
    for rt in [&rt, &run] {
        let mut st = rt.st.lock();
        st.info.status = SessionStatus::AwaitingApproval;
        st.info.now.needs = vec![ChatNeed {
            kind: "approval".into(),
            what: "Run a command?".into(),
            since: 1,
        }];
    }
    let run = run.st.lock().info.id.clone();
    let waiting = async |req: Request| {
        let p = e.handle(req, Some(&phone)).await.unwrap();
        let p: PendingNotifications = serde_json::from_value(p).unwrap();
        p.waiting
    };
    // What has an entry of its own is not told twice.
    let told = waiting(Request::PendingNotificationsV2).await;
    assert_eq!(told.len(), 1);
    assert_eq!(told[0].session_id, run);
    assert_eq!(told[0].says, "Run a command?");
    // (An app from before the entries hears of both.)
    assert_eq!(waiting(Request::PendingNotifications).await.len(), 2);
    let mute = |level| Request::SetNotificationSource {
        key: run.clone(),
        level,
        kind: None,
    };
    e.handle(mute(Some(NotificationLevel::Silent)), None)
        .await
        .unwrap();
    assert_eq!(waiting(Request::PendingNotificationsV2).await, []);
    e.handle(mute(None), None).await.unwrap();
    assert_eq!(waiting(Request::PendingNotificationsV2).await.len(), 1);
    let policy = night();
    e.handle(Request::SetNotificationPolicy { policy }, None)
        .await
        .unwrap();
    assert_eq!(waiting(Request::PendingNotificationsV2).await, []);
    assert_eq!(waiting(Request::PendingNotifications).await, []);
}

#[tokio::test]
async fn a_muted_chat_is_quiet_whoever_speaks_in_it_until_it_is_unmuted() {
    let (e, _dir, rt) = super::super::test_support::engine().await;
    let id = rt.st.lock().info.id.clone();
    rt.st.lock().info.title = "Garden plan".into();
    let set = async |kind: Option<&str>, level| {
        let set = Request::SetNotificationSource {
            key: id.clone(),
            level,
            kind: kind.map(str::to_string),
        };
        let policy = e.handle(set, None).await.unwrap();
        serde_json::from_value::<NotificationPolicy>(policy)
            .unwrap()
            .sources
    };
    // It never sent anything, and can be muted all the same.
    set(Some("finished"), Some(NotificationLevel::Silent)).await;
    let rules = set(None, Some(NotificationLevel::Silent)).await;
    assert_eq!(rules.len(), 1, "one choice for all of it: {rules:?}");
    assert_eq!((rules[0].name.as_str(), &rules[0].kind), ("Garden plan", &None));
    let its_bots = NewNotification {
        source: "bot".into(),
        source_key: "bot_gardener".into(),
        alert_reason: "requested".into(),
        ..news("message", &id)
    };
    for n in [news("approval", &id), its_bots.clone()] {
        let n = e.0.send_notification(n).unwrap();
        assert_eq!(n.level, NotificationLevel::Silent, "{}", n.title);
    }
    rt.st.lock().info.title = "The garden".into();
    let now = e.handle(Request::GetNotificationPolicy, None).await.unwrap();
    assert_eq!(now["sources"][0]["name"], "The garden");
    set(Some("finished"), Some(NotificationLevel::Silent)).await;
    assert_eq!(set(None, None).await, []);
    let next = NewNotification {
        title: "The tomatoes are in".into(),
        ..its_bots
    };
    let n = e.0.send_notification(next).unwrap();
    assert_eq!(n.level, NotificationLevel::Page);
}

#[tokio::test]
async fn an_entry_goes_by_the_name_its_chat_has_now() {
    let (e, _dir, rt) = super::super::test_support::engine().await;
    let id = rt.st.lock().info.id.clone();
    rt.st.lock().info.title = "can you look at the".into();
    let body = "Worked 2 min. **Fixed** the watering plan.".to_string();
    let said = (body.clone(), String::new());
    e.0.keep_activity(&id, "finished", "Finished", said, Default::default());
    let lines = async || {
        let list = e.handle(Request::ListNotificationInbox, None).await.unwrap();
        let list: Vec<UserNotification> = serde_json::from_value(list).unwrap();
        assert_eq!((list[0].title.as_str(), &list[0].body), ("Finished", &body));
        (list[0].who.clone(), list[0].says.clone())
    };
    let says = "Finished: Fixed the watering plan.".to_string();
    assert_eq!(lines().await, ("can you look at the".into(), says.clone()));
    rt.st.lock().info.title = "Watering plan".into();
    assert_eq!(lines().await, ("Watering plan".into(), says.clone()));
    // Also once the chat isn't loaded any more.
    e.0.save(&rt);
    e.0.sessions.lock().clear();
    assert_eq!(lines().await, ("Watering plan".into(), says));
}

#[tokio::test]
async fn an_entrys_second_line_never_begins_with_its_name() {
    let (e, _dir, _rt) = super::super::test_support::engine().await;
    let name = "Water level report for every bed in the greenhouse and the balcony";
    let failed = NewNotification {
        title: "Scheduled task failed".into(),
        body: format!("{name}: Birch 2.5 is busy. HTTP 503"),
        from: name.into(),
        kind: "job".into(),
        source_key: "job_beds".into(),
        ..Default::default()
    };
    let without_a_title = NewNotification {
        body: "The backup is done.".into(),
        from: "Backup check".into(),
        ..Default::default()
    };
    for (n, says) in [
        (failed, "Failed: Birch 2.5 is busy"),
        (without_a_title, "The backup is done."),
    ] {
        assert_eq!(e.0.send_notification(n).unwrap().says, says);
    }
}
