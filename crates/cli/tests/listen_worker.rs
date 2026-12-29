//! Run against the SHA-256 checked Vosk assets and a synthetic 16 kHz WAV.
#![cfg(any(target_os = "linux", windows))]

use std::{
    io::{Read, Write},
    process::{Command, Stdio},
};

#[test]
#[ignore = "requires pinned Vosk files and a synthetic spoken fixture"]
fn pinned_vosk_worker_streams_pcm() {
    let library = std::env::var_os("VOSK_TEST_LIBRARY").expect("path to pinned native library");
    let model = std::env::var_os("VOSK_TEST_MODEL").expect("path to pinned model directory");
    let wav =
        std::fs::read(std::env::var_os("VOSK_TEST_WAV").expect("path to synthetic WAV")).unwrap();
    let expected =
        std::env::var("VOSK_TEST_TEXT").expect("expected lower-case words without punctuation");
    let (info, pcm) = tessera_core::voice::wav::pcm16(&wav).expect("PCM16 WAV");
    assert_eq!(info.rate, 16_000);
    assert_eq!(info.channels, 1);
    let fixture = tempfile::tempdir().unwrap();
    let scratch = fixture.path().join("scratch");
    std::fs::create_dir(&scratch).unwrap();
    let outside = fixture.path().join("outside.txt");
    std::fs::write(&outside, b"A file the speech decoder must not read.").unwrap();
    let mut command = Command::new(env!("CARGO_BIN_EXE_tessera"));
    command
        .arg("--tessera-listen-worker")
        .arg(library)
        .arg(model);
    if cfg!(all(
        debug_assertions,
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    )) {
        command.arg(&outside);
    }
    let mut worker = command
        .current_dir(scratch)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    let mut input = worker.stdin.take().unwrap();
    let mut output = worker.stdout.take().unwrap();
    let mut ready = [0];
    output.read_exact(&mut ready).unwrap();
    assert_eq!(ready, [1]);
    // Closing stdin after the phrase lets the reused worker exit cleanly.
    let mut partials = 0;
    let mut final_text = String::new();
    for chunk in pcm.chunks(3_200).chain(std::iter::once(&[][..])) {
        input
            .write_all(&(chunk.len() as u16).to_le_bytes())
            .unwrap();
        input.write_all(chunk).unwrap();
        let mut header = [0; 2];
        output.read_exact(&mut header).unwrap();
        let size = u16::from_le_bytes(header) as usize;
        assert!(size <= 16 * 1024);
        if size != 0 {
            let mut bytes = vec![0; size];
            output.read_exact(&mut bytes).unwrap();
            let words: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
            let text = words["text"].as_str().unwrap();
            if chunk.is_empty() {
                final_text = text.to_string();
            } else if !text.is_empty() {
                partials += 1;
            }
        }
    }
    // The same process accepts a new phrase, with no words from the old one.
    output.read_exact(&mut ready).unwrap();
    assert_eq!(ready, [1]);
    input.write_all(&[0; 2]).unwrap();
    let mut header = [0; 2];
    output.read_exact(&mut header).unwrap();
    let mut bytes = vec![0; u16::from_le_bytes(header) as usize];
    output.read_exact(&mut bytes).unwrap();
    let clean: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
    assert_eq!(clean["text"], "");
    drop(input);
    assert!(worker.wait().unwrap().success());
    assert!(partials >= 2);
    assert_eq!(final_text, expected);
}
