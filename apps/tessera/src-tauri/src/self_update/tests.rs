//! What every system's update shares. The signature here is made with a key
//! of the test's own: nothing of the real one is needed.
use super::*;
use base64::Engine as _;
use base64::engine::general_purpose::STANDARD;
use ring::signature::{Ed25519KeyPair, KeyPair};

fn maker(seed: u8) -> Ed25519KeyPair {
    Ed25519KeyPair::from_seed_unchecked(&[seed; 32]).unwrap()
}

fn source(key: &Ed25519KeyPair) -> Source {
    let public = STANDARD.encode(key.public_key().as_ref());
    Source::at("https://example.org/releases", &public).unwrap()
}

fn signed(key: &Ed25519KeyPair, version: &str) -> (String, String) {
    let manifest = serde_json::json!({
        "schema": 1, "version": version, "date": "2026-12-24", "notes": [],
        "files": { "linux-x86_64-desktop": {
            "name": "tessera-desktop-linux-x86_64.tar.gz", "size": 9, "sha256": "0".repeat(64)
        } }
    })
    .to_string();
    let signature = key.sign(&[b"tessera release\n", manifest.as_bytes()].concat());
    (manifest, STANDARD.encode(signature.as_ref()))
}

#[test]
fn the_app_takes_only_a_later_proven_version_with_a_build_for_it() {
    let key = maker(1);
    let (manifest, signature) = signed(&key, "0.3.0");
    let take = |version: &str, platform: &str| {
        wanted(&source(&key), &manifest, &signature, version, platform)
    };
    let (release, file) = take("0.2.0", "linux-x86_64-desktop").unwrap();
    assert_eq!((release.version.as_str(), file.size), ("0.3.0", 9));
    // The same, a later one here, another platform: no.
    for version in ["0.3.0", "0.4.0"] {
        let said = take(version, "linux-x86_64-desktop").unwrap_err();
        assert!(said.contains("isn't newer"), "{said}");
    }
    assert!(
        take("0.2.0", "android-arm64")
            .unwrap_err()
            .contains("android-arm64")
    );
    // Whatever the page or the server says: another maker's, or changed.
    let (_, other) = signed(&maker(2), "0.3.0");
    let changed = manifest.replace("\"size\":9", "\"size\":8");
    for (m, s) in [(&manifest, &other), (&changed, &signature)] {
        let said = wanted(&source(&key), m, s, "0.2.0", "linux-x86_64-desktop").unwrap_err();
        assert!(said.contains("isn't signed"), "{said}");
    }
}

#[test]
fn the_next_start_says_what_became_of_the_update() {
    let dir = tempfile::tempdir().unwrap();
    assert_eq!(Note::read(dir.path()), None);
    let mut note = Note::new("9.0.0");
    note.write(dir.path()).unwrap();
    assert_eq!(Note::read(dir.path()).as_ref(), Some(&note));
    // The new one says nothing, the old one that the update didn't finish.
    assert_eq!(note.failed("9.0.0"), None);
    assert!(
        note.failed(VERSION)
            .unwrap()
            .contains("9.0.0 didn't finish")
    );
    note.didnt_open = true;
    assert_eq!(
        note.failed("0.2.0").unwrap(),
        "Tessera 9.0.0 didn't open on this computer, so 0.2.0 is back."
    );
    // Android ended the app over its own question: that is no failure.
    let asked = Note {
        go_on: Some(GoOn::default()),
        ..Note::new("9.0.0")
    };
    assert_eq!(asked.failed(VERSION), None);
    Note::gone(dir.path());
    assert_eq!(Note::read(dir.path()), None);
}

#[test]
fn the_page_gets_the_shape_it_was_promised() {
    let state = State {
        version: "0.2.0",
        platform: "linux-x86_64-desktop".into(),
        way: Way::Itself,
        brings_server: false,
        why: None,
        running: Some(Progress {
            stage: Stage::Downloading,
            percent: Some(40),
        }),
        failed: None,
    };
    assert_eq!(
        serde_json::to_value(&state).unwrap(),
        serde_json::json!({
            "version": "0.2.0", "platform": "linux-x86_64-desktop", "way": "itself",
            "brings_server": false, "running": { "stage": "downloading", "percent": 40 }
        })
    );
    let words = [Way::Setup, Way::System, Way::None].map(|w| serde_json::to_value(w).unwrap());
    assert_eq!(words, ["setup", "system", "none"]);
    assert_eq!((percent(0, 0), percent(1, 3), percent(9, 9)), (0, 33, 100));
}

#[cfg(desktop)]
#[test]
fn the_window_opens_the_way_it_stood() {
    let stood = Stood {
        at: Some((40.0, 30.0)),
        size: (1500.0, 900.0),
        maximized: false,
        fullscreen: false,
    };
    let first = || tauri::utils::config::WindowConfig {
        prevent_overflow: Some(tauri::utils::config::PreventOverflowConfig::Enable(true)),
        center: true,
        ..Default::default()
    };
    let mut main = first();
    stood.again(&mut main);
    assert_eq!((main.width, main.height), (1500.0, 900.0));
    assert_eq!((main.x, main.y), (Some(40.0), Some(30.0)));
    assert!(main.prevent_overflow.is_none() && !main.center);
    // One that filled the screen fills it again, and is of its usual size when made smaller.
    let mut main = first();
    let usual = (main.width, main.height);
    let filled = Stood {
        maximized: true,
        ..stood
    };
    filled.again(&mut main);
    assert!(main.maximized && !main.fullscreen);
    assert_eq!((main.width, main.height, main.x), (usual.0, usual.1, None));
    assert!(main.prevent_overflow.is_some() && main.center);
}
