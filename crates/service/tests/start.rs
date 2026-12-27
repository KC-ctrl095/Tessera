//! The launcher itself, on Windows: a program Windows won't start right now.
#![cfg(windows)]

use std::time::{Duration, Instant};

#[test]
fn a_program_that_does_not_start_yet_is_tried_again() {
    let dir = std::env::temp_dir().join(format!("tessera-service-{}", std::process::id()));
    std::fs::create_dir_all(&dir).unwrap();
    let launcher = dir.join("tessera-service.exe");
    std::fs::copy(env!("CARGO_BIN_EXE_tessera-service"), &launcher).unwrap();
    // No program yet, as Windows sees it.
    std::fs::write(dir.join("tessera.exe"), "still being written").unwrap();
    let log = dir.join("server.log");
    let mut run = std::process::Command::new(&launcher)
        .arg("--log")
        .arg(&log)
        .arg("serve")
        .spawn()
        .unwrap();
    let said = || std::fs::read_to_string(&log).unwrap_or_default();
    let until = Instant::now() + Duration::from_secs(20);
    while !said().contains("again in") && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(100));
    }
    let ended = run.try_wait().unwrap();
    let _ = run.kill();
    let _ = run.wait();
    let text = said();
    let _ = std::fs::remove_dir_all(&dir);
    assert!(ended.is_none(), "it gave up: {text}");
    assert!(text.contains("doesn't start it yet"), "{text}");
}
