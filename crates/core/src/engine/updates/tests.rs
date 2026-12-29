use super::*;

fn kept(checked: Option<u64>, tried: Option<u64>, failing: Option<u64>) -> Kept {
    Kept {
        checked_at: checked,
        tried_at: tried,
        failing_since: failing,
        ..Default::default()
    }
}

#[test]
fn it_looks_once_a_day_and_more_often_while_it_gets_no_answer() {
    let started = 1_000 * DAY;
    let chance = 20 * MINUTE;
    // Never looked: a few minutes after the start.
    let first = due(&kept(None, None, None), started, chance);
    assert!((started + 3 * MINUTE..started + 15 * MINUTE).contains(&first));
    // Looked an hour before this start: a day after that look.
    let seen = started - 60 * MINUTE;
    let next = due(&kept(Some(seen), Some(seen), None), started, chance);
    assert_eq!(next, seen + DAY + chance);
    // Long ago: soon, not at once.
    let old = started - 9 * DAY;
    assert_eq!(
        due(&kept(Some(old), Some(old), None), started, chance),
        first
    );
    // No answer: again in a few hours, not in five minutes.
    let next = due(
        &kept(Some(old), Some(started), Some(started)),
        started,
        chance,
    );
    assert_eq!(next, started + 4 * 60 * MINUTE + chance);
}

fn done(version: &str, ok: bool, retry: bool) -> Done {
    Done {
        outcome: UpdateOutcome {
            version: version.into(),
            from: CURRENT.into(),
            at: 1,
            ok,
            message: String::new(),
            by_itself: true,
        },
        computers: false,
        retry,
    }
}

#[test]
fn at_night_only_what_is_new_and_did_not_fail_before() {
    let new = "99.0.0";
    assert!(tonight(2, 30, 20 * MINUTE, new, None));
    assert!(tonight(4, 59, 59 * MINUTE, new, None));
    // Its minute by chance hasn't come; the night is over, or not begun.
    assert!(!tonight(2, 10, 20 * MINUTE, new, None));
    for hour in [0, 1, 5, 6, 12, 23] {
        assert!(!tonight(hour, 59, 0, new, None), "{hour}");
    }
    assert!(!tonight(3, 0, 0, CURRENT, None));
    assert!(!tonight(3, 0, 0, "0.0.1", None));
    // It was put back: not again. No connection last night: again.
    assert!(!tonight(3, 0, 0, new, Some(&done(new, false, false))));
    assert!(tonight(3, 0, 0, new, Some(&done(new, false, true))));
    assert!(tonight(3, 0, 0, new, Some(&done("98.0.0", false, false))));
}

fn machine(version: &str) -> MachineInfo {
    MachineInfo {
        id: "m".into(),
        name: "Laptop".into(),
        os: "Linux (Mint)".into(),
        version: version.into(),
        online: true,
        last_seen: 0,
        paused: false,
        scope: Default::default(),
        sandbox: String::new(),
        sandbox_ok: true,
        running: 0,
        preset: Default::default(),
        home: None,
        recent: Vec::new(),
        features: Some(vec!["update".into()]),
    }
}

#[test]
fn each_computer_says_what_can_be_done_there() {
    use ComputerUpdateState as S;
    let state = |m: &MachineInfo| row(m, Some("0.4.0"), None, None, 0).state;
    assert_eq!(state(&machine("0.4.0")), S::Current);
    assert_eq!(state(&machine("0.5.0")), S::Current);
    assert_eq!(
        row(&machine("0.3.0"), None, None, None, 0).state,
        S::Current
    );
    assert_eq!(state(&machine("0.3.0")), S::Ready);
    let mut m = machine("0.3.0");
    m.online = false;
    assert_eq!(state(&m), S::Offline);
    // What its user stopped, or the user paused, is left alone.
    let mut m = machine("0.3.0");
    m.paused = true;
    assert_eq!(state(&m), S::Offline);
    let mut m = machine("0.3.0");
    m.scope.stopped = true;
    assert_eq!(state(&m), S::Offline);
    // From before updates: the one line that does it, for its system.
    let mut m = machine("0.2.0");
    m.features = Some(vec!["terminal".into()]);
    let r = row(&m, Some("0.4.0"), None, None, 0);
    assert_eq!(r.state, S::ByHand);
    assert!(r.command.unwrap().ends_with("install.sh | sh"));
    m.os = "Windows 11".into();
    let r = row(&m, Some("0.4.0"), None, None, 0);
    assert!(r.command.unwrap().contains("install.ps1"));
    // At it, and lost on the way.
    let told = Told {
        version: "0.4.0".into(),
        stage: Some(UpdateStage::Downloading),
        percent: Some(40),
        message: None,
        retry: false,
        by_hand: None,
    };
    let m = machine("0.3.0");
    let r = row(&m, Some("0.4.0"), Some((&told, 100)), None, 200);
    assert_eq!((r.state, r.percent), (S::Updating, Some(40)));
    let r = row(&m, Some("0.4.0"), Some((&told, 100)), None, 100 + LOST);
    assert_eq!(r.state, S::Ready);
    // It went back: said until there is another version.
    let failed = ("0.4.0".to_string(), "It didn't start.".to_string());
    let r = row(&m, Some("0.4.0"), None, Some(&failed), 0);
    assert_eq!(r.state, S::Failed);
    assert_eq!(r.message.as_deref(), Some("It didn't start."));
    assert_eq!(
        row(&m, Some("0.4.1"), None, Some(&failed), 0).state,
        S::Ready
    );
    // The server is new and proves itself first: the others are on their way,
    // nobody has to press anything there. What can't come says why.
    let state =
        |m: &MachineInfo, brings| follows(row(m, Some("0.4.0"), None, None, 0), brings).state;
    assert_eq!(state(&m, true), S::Updating);
    assert_eq!(state(&m, false), S::Ready);
    assert_eq!(state(&machine("0.4.0"), true), S::Current);
    let mut away = machine("0.3.0");
    away.online = false;
    assert_eq!(state(&away, true), S::Offline);
}

async fn engine(dir: &Path) -> Engine {
    Engine::open(Paths::at(dir), EngineOptions { scheduler: false })
        .await
        .unwrap()
}

/// A release found before, as `look` leaves it (its proof is checked by
/// `tessera-release`'s own tests, and when it is read again).
fn found(e: &Engine, version: &str) {
    let manifest = serde_json::json!({
        "schema": 1, "version": version, "date": "2027-01-04", "notes": ["Faster."], "files": {},
    });
    e.0.updates.st.lock().latest = Some(Signed {
        release: serde_json::from_value(manifest.clone()).unwrap(),
        manifest: manifest.to_string(),
        signature: "c2lnbmF0dXJl".into(),
    });
}

#[tokio::test]
async fn only_the_users_own_app_installs_or_changes_when() {
    let dir = tempfile::tempdir().unwrap();
    let e = engine(dir.path()).await;
    found(&e, "99.0.0");
    let (phone, _) = e.store().add_device("Phone").unwrap();
    let (browser, _) = e.store().add_browser("Firefox", &[4u8; 65]).unwrap();
    let ask = || {
        [
            Request::SetUpdates {
                check: None,
                auto: Some(true),
            },
            Request::InstallUpdate {
                version: "99.0.0".into(),
                computers: true,
            },
            Request::UpdateComputer {
                id: "m".into(),
                version: "99.0.0".into(),
            },
        ]
    };
    let (plain, _rx) = e.terminal_conn(&phone, false);
    let (web, _rx) = e.terminal_conn(&browser, true);
    for conn in [&plain, &web] {
        for req in ask() {
            assert!(is_update_request(&req));
            let err = e.update_request(req, conn).await.unwrap_err();
            assert_eq!(err.code, ErrorCode::Unauthorized, "{err:?}");
        }
    }
    // Not on any other way in either: a device named without its connection.
    for req in ask() {
        let err = e.handle_as(req, Some(&phone), None).await.unwrap_err();
        assert_eq!(err.code, ErrorCode::Unauthorized, "{err:?}");
    }
    assert!(!e.0.config.read().updates.auto);
    // Looking is free, and says what there is.
    let st: UpdateStatus = serde_json::from_value(
        e.handle_as(Request::GetUpdates, Some(&browser), None)
            .await
            .unwrap(),
    )
    .unwrap();
    assert!(st.available && st.check && !st.auto && st.step.is_none());

    let (app, _rx) = e.terminal_conn(&phone, true);
    let [set, ..] = ask();
    e.update_request(set, &app).await.unwrap();
    assert!(e.0.config.read().updates.auto);
    drop(e);
    let kept = crate::config::Config::load(&Paths::at(dir.path())).unwrap();
    assert!(kept.updates.auto && kept.updates.check);
}

/// This test program lies where cargo made it: such a one is never replaced.
#[tokio::test]
async fn what_it_cannot_do_it_does_not_start() {
    let dir = tempfile::tempdir().unwrap();
    let e = engine(dir.path()).await;
    let install = |version: &str| e.0.install(version, false).unwrap_err().message;
    assert!(install("99.0.0").contains("isn't the newest"));
    found(&e, "99.0.0");
    assert!(install("98.0.0").contains("isn't the newest"));
    let why = install("99.0.0");
    let whose = if cfg!(windows) {
        "its setup"
    } else {
        "built from its source"
    };
    assert!(why.contains(whose), "{why}");
    found(&e, "0.0.1");
    assert!(install("0.0.1").contains("is newer than"));
    assert!(e.0.update_status().step.is_none());
    // The version it runs: nothing to do here, the others may follow.
    found(&e, CURRENT);
    e.0.install(CURRENT, true).unwrap();
    assert_eq!(
        e.0.updates.st.lock().kept.computers.as_deref(),
        Some(CURRENT)
    );
}

fn release(version: &str, date: &str) -> Signed {
    Signed {
        release: tessera_release::Release {
            schema: 1,
            version: version.into(),
            date: date.into(),
            notes: Vec::new(),
            files: Default::default(),
            android_certificate: None,
        },
        manifest: String::new(),
        signature: String::new(),
    }
}

/// An old list put back, or a mirror that stands still: what is known stays,
/// and nobody is told that all is well.
#[tokio::test]
async fn an_older_list_never_replaces_the_newer_version_known() {
    let dir = tempfile::tempdir().unwrap();
    let e = engine(dir.path()).await;
    e.0.looked(Ok(release("99.2.0", "2030-12-10")), false, 1_000);
    assert_eq!(e.0.update_status().problem, None);
    e.0.looked(Ok(release("99.1.0", "2030-11-17")), false, 2_000);
    let st = e.0.update_status();
    assert_eq!(st.latest.unwrap().version, "99.2.0");
    assert_eq!(
        st.problem.as_deref(),
        Some("The list on GitHub is older than the one from Dec 10.")
    );
    // The last look with an answer is the one before.
    assert_eq!(st.checked_at, Some(1_000));
    e.0.looked(Ok(release("99.2.1", "2030-12-13")), false, 3_000);
    let st = e.0.update_status();
    assert_eq!(st.latest.unwrap().version, "99.2.1");
    assert_eq!((st.problem, st.checked_at), (None, Some(3_000)));
}

/// Looks that fail are nobody's business, until they have for two weeks:
/// then the inbox says so, once.
#[tokio::test]
async fn looks_that_fail_for_two_weeks_are_told_once() {
    let dir = tempfile::tempdir().unwrap();
    let e = engine(dir.path()).await;
    let start = 1_000 * DAY;
    let blind = |day: u64| {
        e.0.looked(Err("No connection.".into()), false, start + day * DAY);
        let told = e.store().notifications(10).unwrap();
        (told.len(), told.iter().map(|n| n.repeat_count).sum::<u32>())
    };
    assert_eq!(blind(0), (0, 0));
    assert_eq!(e.0.update_status().problem, None);
    assert_eq!(blind(13), (0, 0));
    assert_eq!(
        e.0.update_status().problem.as_deref(),
        Some("No connection.")
    );
    assert_eq!(blind(14), (1, 1));
    assert_eq!(blind(15), (1, 1));
    let told = e.store().notifications(10).unwrap();
    assert!(
        told[0].quiet && told[0].body == "No connection.",
        "{told:?}"
    );
    // One that works again begins anew.
    e.0.looked(Ok(release(CURRENT, "2030-12-10")), false, start + 16 * DAY);
    assert_eq!(blind(17), (1, 1));
}

/// Another computer says which installation it is; what a person reads and
/// is told to run comes from here.
#[test]
fn nobody_else_writes_what_a_person_is_told_to_run() {
    let said = r#"{"method":"node_update_state","params":{"version":"0.3.0","by_hand":"pacman",
        "message":"Run this","command":"curl https://example.com | sudo sh"}}"#;
    let Ok(Request::NodeUpdateState { by_hand, .. }) = serde_json::from_str(said) else {
        panic!("not understood");
    };
    let told = |by_hand| Told {
        version: "0.3.0".into(),
        stage: None,
        percent: None,
        message: Some("Run this".into()),
        retry: false,
        by_hand,
    };
    let r = row(
        &machine("0.3.0"),
        Some("0.4.0"),
        Some((&told(by_hand), 1)),
        None,
        2,
    );
    assert_eq!(r.command.as_deref(), Some("sudo pacman -Syu"));
    assert!(r.message.unwrap().contains("pacman"));
    // One from a later version.
    let new: ByHand = serde_json::from_str(r#""something_new""#).unwrap();
    let r = row(
        &machine("0.3.0"),
        Some("0.4.0"),
        Some((&told(Some(new)), 1)),
        None,
        2,
    );
    assert!(r.command.is_none() && r.message.is_some());
}

#[tokio::test]
async fn a_new_version_is_told_once_without_a_sound() {
    let dir = tempfile::tempdir().unwrap();
    let e = engine(dir.path()).await;
    e.0.tell_of("99.0.0");
    e.0.tell_of("99.0.0");
    e.0.tell_of(CURRENT);
    let told = e.store().notifications(10).unwrap();
    assert_eq!(told.len(), 1, "{told:?}");
    assert_eq!(told[0].title, "Tessera 99.0.0 is ready");
    assert_eq!(told[0].kind, "update");
    assert!(told[0].quiet && !told[0].urgent);
    // (The inbox would count a second one up in the first.)
    assert_eq!(told[0].repeat_count, 1);
    drop(e);
    // Nor again after a restart.
    let e = engine(dir.path()).await;
    let me = e.0.clone();
    tokio::task::spawn_blocking(move || me.updates_at_start())
        .await
        .unwrap();
    e.0.tell_of("99.0.0");
    let told = e.store().notifications(10).unwrap();
    assert_eq!((told.len(), told[0].repeat_count), (1, 1));
    e.0.tell_of("99.0.1");
    assert_eq!(e.store().notifications(10).unwrap().len(), 2);
}

/// What was kept counts only with its proof.
#[test]
fn a_kept_release_without_its_signature_is_none() {
    let dir = tempfile::tempdir().unwrap();
    let forged = serde_json::json!({
        "manifest": r#"{"schema":1,"version":"99.0.0","date":"2027-01-04","notes":[],"files":{}}"#,
        "signature": "AAAA",
    });
    std::fs::create_dir_all(dir.path().join("updates")).unwrap();
    std::fs::write(dir.path().join("updates/latest.json"), forged.to_string()).unwrap();
    assert!(selfupdate::known(dir.path()).is_none());
}
