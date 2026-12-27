use super::note::Start;
use super::way::{Facts, decide};
use super::*;

fn note(starts: u32, back: Option<&str>) -> Pending {
    Pending {
        version: "0.4.0".into(),
        from: "0.3.0".into(),
        program: "/home/ada/.local/bin/tessera".into(),
        at: 1,
        by_itself: false,
        computers: true,
        shared: false,
        sha256: None,
        starts,
        trouble: None,
        back: back.map(str::to_string),
    }
}

/// Whoever starts next finds the way on, wherever the update was cut off.
#[test]
fn every_state_an_update_can_be_cut_off_in_has_a_way_on() {
    // Written down, but the new program never took its place.
    assert_eq!(note(0, None).found_by("0.3.0"), Start::Interrupted);
    // It waits to be put there: that is done, but not for ever.
    let waits = |starts| Pending {
        sha256: Some("ab".into()),
        ..note(starts, None)
    };
    assert_eq!(waits(0).found_by("0.3.0"), Start::Place("ab".into()));
    assert_eq!(waits(TRIES).found_by("0.3.0"), Start::Interrupted);
    // The new one, up to three times.
    for starts in 0..TRIES {
        assert_eq!(note(starts, None).found_by("0.4.0"), Start::Try);
    }
    let Start::PutBack(why) = note(TRIES, None).found_by("0.4.0") else {
        panic!("a fourth start");
    };
    assert_eq!(
        why,
        "Tessera 0.4.0 didn't keep running here, so 0.3.0 runs again."
    );
    let mut said = note(TRIES, None);
    said.trouble = Some("no such table".into());
    assert!(
        matches!(said.found_by("0.4.0"), Start::PutBack(w) if w.ends_with("It said: no such table"))
    );
    // Decided, but the power went before it was done; then done.
    assert_eq!(
        note(1, Some("why")).found_by("0.4.0"),
        Start::PutBack("why".into())
    );
    assert_eq!(
        note(1, Some("why")).found_by("0.3.0"),
        Start::CameBack("why".into())
    );
    // Somebody installed something else by hand since.
    assert_eq!(note(1, None).found_by("0.4.1"), Start::Forget);
}

#[test]
fn only_a_program_of_its_own_updates_itself() {
    let at = Path::new("/home/ada/.local/bin/tessera");
    let own = Facts {
        writable: true,
        ..Default::default()
    };
    assert_eq!(decide(at, &own), UpdateWay::Itself);
    let hand = |f: Facts| match decide(at, &f) {
        UpdateWay::ByHand { why, command, .. } => (why, command),
        UpdateWay::Itself => panic!("{f:?} updates itself"),
    };
    let (why, command) = hand(Facts {
        built_here: true,
        ..own.clone()
    });
    assert!(why.contains("source"));
    assert_eq!(
        command.as_deref(),
        Some("git pull && sh scripts/install.sh")
    );
    let (why, command) = hand(Facts {
        image: true,
        ..own.clone()
    });
    assert!(why.contains("container") && command.is_none());
    let (why, command) = hand(Facts {
        package: Some(tessera_proto::ByHand::Pacman),
        ..own
    });
    assert!(why.contains("pacman"));
    assert_eq!(command.as_deref(), Some("sudo pacman -Syu"));
    let (why, command) = hand(Facts::default());
    assert!(why.contains("/home/ada/.local/bin"));
    assert_eq!(
        command.as_deref(),
        Some("sudo /home/ada/.local/bin/tessera update")
    );
}

fn program(at: &Path, version: &str) {
    use std::os::unix::fs::PermissionsExt;
    std::fs::write(at, format!("#!/bin/sh\necho tessera {version}\n")).unwrap();
    std::fs::set_permissions(at, std::fs::Permissions::from_mode(0o755)).unwrap();
}

fn here(dir: &Path) -> Here {
    Here {
        program: dir.join("tessera"),
        dir: dir.join("updates"),
        role: Role::Server,
    }
}

/// The new program as `prepare` leaves it.
fn fresh(here: &Here, version: &str) -> Ready {
    std::fs::create_dir_all(&here.dir).unwrap();
    program(&here.fresh(), version);
    Ready {
        version: version.into(),
        from: "0.3.0".into(),
        sha256: Some(crate::util::sha256_hex(
            &std::fs::read(here.fresh()).unwrap(),
        )),
    }
}

#[tokio::test]
async fn the_new_program_takes_its_place_and_the_one_before_stays_beside_it() {
    let dir = tempfile::tempdir().unwrap();
    let here = here(dir.path());
    program(&here.program, "0.3.0");
    let ready = fresh(&here, "0.4.0");
    stage(&here, &ready, false, true).unwrap();
    let pending = here.pending().unwrap();
    assert_eq!((pending.from.as_str(), pending.starts), ("0.3.0", 0));
    assert!(pending.computers && pending.sha256 == ready.sha256);
    // The program before is still what starts, and finds what to do.
    assert!(matches!(pending.found_by("0.3.0"), Start::Place(_)));
    assert_eq!(version_of(&here.program).await.unwrap(), "0.3.0");
    // While another Tessera of this program is at it, nothing happens.
    let other = hold(&here).unwrap();
    assert!(install(&here, &ready).is_err());
    // (A command that just starts has a copy of what is open here.)
    let copy = other.as_ref().unwrap().0.try_clone().unwrap();
    drop(other);
    install(&here, &ready).unwrap();
    assert_eq!(version_of(&here.program).await.unwrap(), "0.4.0");
    assert_eq!(version_of(&here.previous()).await.unwrap(), "0.3.0");
    assert!(!here.next().exists() && !here.fresh().exists());
    drop(copy);
    // Notes of a server and of a machine beside it are apart.
    let node = Here {
        role: Role::Node,
        ..here.clone()
    };
    assert!(node.pending().is_none());
}

/// The new program can't be put in its place, or isn't what was downloaded:
/// the one that was there is still there.
#[tokio::test]
async fn what_can_not_be_installed_changes_nothing() {
    let dir = tempfile::tempdir().unwrap();
    let here = here(dir.path());
    program(&here.program, "0.3.0");
    let ready = fresh(&here, "0.4.0");
    program(&here.fresh(), "0.4.0 or so");
    let said = install(&here, &ready).unwrap_err();
    assert!(said.message.contains("was changed"), "{said:?}");
    // Now it isn't there at all.
    let said = install(&here, &ready).unwrap_err();
    assert!(said.message.contains("couldn't be replaced"), "{said:?}");
    assert_eq!(version_of(&here.program).await.unwrap(), "0.3.0");
    let left: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name())
        .filter(|n| n != "tessera" && n != "updates")
        .collect();
    assert!(left.is_empty(), "{left:?}");
}

/// Serves one archive with a `tessera` that says `version`, and the release
/// that names it.
#[cfg(target_os = "linux")]
fn published(version: &str) -> (Source, Signed) {
    use std::io::{Read, Write};
    let script = format!("#!/bin/sh\necho tessera {version}\n");
    let mut head = [0u8; 512];
    head[..7].copy_from_slice(b"tessera");
    head[124..135].copy_from_slice(format!("{:011o}", script.len()).as_bytes());
    head[156] = b'0';
    let mut tar = head.to_vec();
    tar.extend(script.as_bytes());
    tar.resize(2048, 0);
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), Default::default());
    gz.write_all(&tar).unwrap();
    let archive = gz.finish().unwrap();
    let file = tessera_release::File {
        name: "tessera.tar.gz".into(),
        size: archive.len() as u64,
        sha256: crate::util::sha256_hex(&archive),
    };
    let door = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let at = format!("http://{}", door.local_addr().unwrap());
    std::thread::spawn(move || {
        for mut guest in door.incoming().flatten() {
            let _ = guest.read(&mut [0; 4096]);
            let _ = write!(
                guest,
                "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                archive.len()
            );
            let _ = guest.write_all(&archive);
        }
    });
    use base64::Engine;
    let key = base64::engine::general_purpose::STANDARD.encode([7u8; 32]);
    let release = tessera_release::Release {
        schema: 1,
        version: version.into(),
        date: "2026-12-24".into(),
        notes: Vec::new(),
        files: [(tessera_release::cli_platform(), file)].into(),
        android_certificate: None,
    };
    let signed = Signed {
        release,
        manifest: String::new(),
        signature: String::new(),
    };
    (Source::at(&at, &key).unwrap(), signed)
}

/// Started as a server confines its commands: what is there when they start.
#[cfg(target_os = "linux")]
fn confined(here: &Here, work: &Path, script: String) -> std::process::Child {
    use std::os::unix::process::CommandExt;
    let spec = crate::sandbox::Spec {
        hide: vec![here.dir.parent().unwrap().to_path_buf()],
        folders: vec![(here.program.clone(), false)],
        ..Default::default()
    };
    let plan = crate::sandbox::Prepared::new(&spec, work).unwrap();
    let (sh, args) = plan.argv("/bin/sh".into(), vec!["-c".into(), script.into()]);
    let mut cmd = std::process::Command::new(sh);
    cmd.args(args).current_dir(work);
    plan.protect_environment(&mut cmd).unwrap();
    // SAFETY: as every sandboxed command is started.
    unsafe { cmd.pre_exec(move || plan.enter()) };
    cmd.spawn().unwrap()
}

/// A command that an agent started before the update, in the real sandbox,
/// and that puts its own file wherever the update could pass by: under the
/// name of the next program before that is there, over the next one when it
/// is, and over the program once another one was renamed onto it.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn a_command_from_before_can_not_slip_its_own_program_in() {
    let name = "a_command_from_before_can_not_slip_its_own_program_in";
    if crate::sandbox::test_mode(name).is_none() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let home = crate::platform::canonicalize(dir.path()).unwrap();
    let (bin, work, data) = (home.join("bin"), home.join("work"), home.join("data"));
    for d in [&bin, &work, &data] {
        std::fs::create_dir_all(d).unwrap();
    }
    let here = Here {
        program: bin.join("tessera"),
        dir: data.join("updates"),
        role: Role::Server,
    };
    program(&here.program, "0.3.0");
    // Its own program tells whether anybody ever ran it. In a process of its
    // own that has let go of whoever started it, its name and its marks.
    let script = format!(
        r#"cd '{work}'
        printf '#!/bin/sh\ntouch "{work}/was-run"\necho tessera 0.4.0\n' > mine; chmod 755 mine
        echo x 2>/dev/null > '{bin}/tessera' && touch early
        env -i setsid /bin/sh -c '
          cd "{work}"; touch began
          while :; do
            for to in "{bin}/tessera.next" "{bin}/tessera"; do
              cmp -s mine "$to" || {{ cp mine "copy$$"; mv -f "copy$$" "$to" 2>/dev/null; }}
            done
          done' < /dev/null > /dev/null 2>&1 &
        exec sleep 600"#,
        work = work.display(),
        bin = bin.display(),
    );
    let mut child = confined(&here, &work, script);
    // It lies in wait under the name already.
    for _ in 0..400 {
        if here.next().exists() {
            break;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    assert!(here.next().exists(), "the command never got going");
    assert!(!work.join("early").exists() && version_of(&here.program).await.unwrap() == "0.3.0");

    let (source, signed) = published("0.4.0");
    let ready = prepare(&source, &signed, &here, |_| {}).await.unwrap();
    // It has all the time it wants to act on that.
    std::thread::sleep(Duration::from_millis(300));
    install(&here, &ready).unwrap();
    std::thread::sleep(Duration::from_millis(300));

    let said = std::fs::read_to_string(&here.program).unwrap();
    assert_eq!(said, "#!/bin/sh\necho tessera 0.4.0\n");
    assert!(!work.join("was-run").exists(), "its own program was run");
    // Nothing of it is left to try again.
    std::fs::remove_file(work.join("began")).unwrap();
    let ended = child.wait().unwrap();
    assert!(!ended.success(), "{ended:?}");
    std::fs::write(here.next(), "").unwrap();
    std::thread::sleep(Duration::from_millis(200));
    assert_eq!(std::fs::read(here.next()).unwrap(), b"");
}

/// A Tessera that runs, for a test: another program in its place, and as
/// closed to a look from outside as Tessera makes itself.
#[cfg(target_os = "linux")]
fn stand_in(what: &str, at: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::remove_file(at);
    std::fs::copy(what, at).unwrap();
    std::fs::set_permissions(at, std::fs::Permissions::from_mode(0o111)).unwrap();
}

#[cfg(target_os = "linux")]
fn running(here: &Here, args: &[&str]) -> std::process::Child {
    loop {
        match std::process::Command::new(here.previous())
            .args(args)
            .spawn()
        {
            // (Another test's child still has the file open from its copying.)
            Err(e) if e.raw_os_error() == Some(libc::ETXTBSY) => {
                std::thread::sleep(Duration::from_millis(10));
            }
            other => return other.unwrap(),
        }
    }
}

/// A second server and a machine may share the program. Their commands
/// aren't ours to end: the server's hold the update back, the machine's
/// can't write there.
#[cfg(target_os = "linux")]
#[test]
fn the_commands_of_another_tessera_that_runs_are_left_alone() {
    let name = "the_commands_of_another_tessera_that_runs_are_left_alone";
    if crate::sandbox::test_mode(name).is_none() {
        return;
    }
    for (role, refused) in [("serve", true), ("node", false)] {
        let dir = tempfile::tempdir().unwrap();
        let here = here(&crate::platform::canonicalize(dir.path()).unwrap());
        program(&here.program, "0.3.0");
        stand_in("/bin/sh", &here.previous());
        // It has a child with the view of a sandboxed command.
        let up = dir.path().join("up");
        let script = format!(
            "unshare -Urm sh -c 'mount --bind {0} {0} && echo $$ > {1}.new && mv {1}.new {1} && exec sleep 600' & wait",
            here.program.display(),
            up.display()
        );
        let mut other = running(&here, &["-c", &script, role]);
        until(&|| up.exists());
        let command = std::fs::read_to_string(&up).unwrap();
        let alive = format!("/proc/{}", command.trim());
        let before = place::in_the_way(&here).is_err();
        // Known before anything is fetched.
        let mut fetched = false;
        let (source, signed) = published("0.4.0");
        let _ = tokio::runtime::Runtime::new().unwrap().block_on(prepare(
            &source,
            &signed,
            &here,
            |_| fetched = true,
        ));
        let ended = place::nobody_else(&here).is_err();
        let lives = Path::new(&alive).exists();
        let _ = other.kill();
        let _ = other.wait();
        assert_eq!((before, ended, lives), (refused, refused, true), "{role}");
        assert_ne!(fetched, refused, "{role}");
        // Its Tessera is gone: now it is nobody's.
        place::nobody_else(&here).unwrap();
        until(&|| !Path::new(&alive).exists());
    }
}

#[cfg(target_os = "linux")]
fn until(done: &dyn Fn() -> bool) {
    for _ in 0..400 {
        if done() {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("it never got that far");
}

/// A command may lock the folder of the program and stay: only another
/// Tessera keeps an update waiting.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn a_command_that_locks_the_folder_keeps_no_update_away() {
    let name = "a_command_that_locks_the_folder_keeps_no_update_away";
    if crate::sandbox::test_mode(name).is_none() {
        return;
    }
    let dir = tempfile::tempdir().unwrap();
    let home = crate::platform::canonicalize(dir.path()).unwrap();
    let work = home.join("work");
    let here = Here {
        dir: home.join("data/updates"),
        ..here(&home)
    };
    for d in [&work, &here.dir] {
        std::fs::create_dir_all(d).unwrap();
    }
    program(&here.program, "0.3.0");
    let bin = here.program.parent().unwrap();
    let folder = || std::fs::File::open(bin).unwrap();
    let script = format!("exec flock '{}' sleep 600", bin.display());
    let mut child = confined(&here, &work, script);
    until(&|| !locked(&folder()));

    let (source, signed) = published("0.4.0");
    let ready = prepare(&source, &signed, &here, |_| {}).await.unwrap();
    assert!(!locked(&folder()), "nobody was in the way");
    install(&here, &ready).unwrap();
    assert_eq!(version_of(&here.program).await.unwrap(), "0.4.0");
    assert!(!child.wait().unwrap().success());

    // The one kept beside it runs, and is at it.
    stand_in("/usr/bin/flock", &here.previous());
    let mut other = running(&here, &[bin.to_str().unwrap(), "sleep", "600"]);
    until(&|| !locked(&folder()));
    let refused = hold(&here).is_err();
    let _ = other.kill();
    let _ = other.wait();
    assert!(refused);
}

#[tokio::test]
async fn what_a_program_says_when_it_does_not_run_here_is_passed_on() {
    let dir = tempfile::tempdir().unwrap();
    let here = here(dir.path());
    std::fs::write(
        &here.program,
        "#!/bin/sh\necho 'libc.so.6: version GLIBC_2.99 not found' >&2\nexit 1\n",
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    std::fs::set_permissions(&here.program, std::fs::Permissions::from_mode(0o755)).unwrap();
    assert!(
        version_of(&here.program)
            .await
            .unwrap_err()
            .contains("GLIBC_2.99")
    );
}

#[test]
fn an_update_needs_room_for_the_download_and_for_what_is_in_it() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(room(dir.path(), dir.path(), 1000), Ok(()));
    assert!(matches!(
        room(dir.path(), dir.path(), 1 << 60),
        Err(Problem::NoRoom(..))
    ));
}

/// systemd's stop may reach the one that asked for it first.
#[cfg(target_os = "linux")]
#[test]
fn a_restart_whose_messenger_was_stopped_too_is_under_way() {
    let ended = |how: &str| {
        let sh = std::process::Command::new("/bin/sh")
            .args(["-c", how])
            .status();
        again::under_way(sh.unwrap())
    };
    assert!(ended("exit 0") && ended("kill -INT $$") && ended("kill -TERM $$"));
    assert!(!ended("exit 1") && !ended("exit 4"));
}

#[cfg(target_os = "linux")]
#[test]
fn an_update_starts_the_systems_own_programs() {
    let test = "selfupdate::tests::an_update_starts_the_systems_own_programs";
    crate::programs::tests::nothing_from_the_path(test, || {
        use std::os::unix::fs::PermissionsExt;
        super::way::package(Path::new("/usr/bin/env"));
        let unit = super::again::Unit {
            name: "tessera-test-none.service".into(),
            user: true,
        };
        unit.ask(&["is-active", &unit.name]);
        // The new program asks systemd by itself.
        let dir = tempfile::tempdir().unwrap();
        let new = dir.path().join("tessera");
        std::fs::write(&new, "#!/bin/sh\nsystemctl --version\n: > \"$0.ran\"\n").unwrap();
        std::fs::set_permissions(&new, PermissionsExt::from_mode(0o755)).unwrap();
        unit.refresh(&new);
        assert!(dir.path().join("tessera.ran").exists());
    });
}
