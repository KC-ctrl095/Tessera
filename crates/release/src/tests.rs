use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use axum::Router;
use axum::extract::{Path as At, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use ring::signature::{Ed25519KeyPair, KeyPair};
use sha2::{Digest, Sha256};

use super::*;

fn key(seed: u8) -> Ed25519KeyPair {
    Ed25519KeyPair::from_seed_unchecked(&[seed; 32]).unwrap()
}

fn public(key: &Ed25519KeyPair) -> String {
    STANDARD.encode(key.public_key())
}

fn sign(key: &Ed25519KeyPair, manifest: &str) -> String {
    STANDARD.encode(key.sign(&[CONTEXT, manifest.as_bytes()].concat()))
}

fn sha(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

fn manifest(version: &str, build: &[u8]) -> String {
    serde_json::to_string_pretty(&Release {
        schema: SCHEMA,
        version: version.into(),
        date: "2026-12-24".into(),
        notes: vec!["Updates install with one press.".into()],
        files: BTreeMap::from([(
            "linux-x86_64-cli".to_string(),
            File {
                name: "tessera-linux-x86_64.tar.gz".into(),
                size: build.len() as u64,
                sha256: sha(build),
            },
        )]),
        android_certificate: None,
    })
    .unwrap()
}

#[test]
fn only_the_makers_signature_over_exactly_this_file_counts() {
    let (maker, other) = (key(1), key(2));
    let source = Source::at("https://example.org/r", &public(&maker)).unwrap();
    let text = manifest("0.3.0", b"build");
    let signed = source.prove(&text, &sign(&maker, &text)).unwrap();
    assert_eq!(signed.release.version, "0.3.0");
    assert_eq!(signed.manifest, text);
    // What was proven once is proven again from what it carries.
    assert_eq!(
        source.prove(&signed.manifest, &signed.signature),
        Ok(signed)
    );

    let no = Err(Problem::NotSigned);
    assert_eq!(source.prove(&text, &sign(&other, &text)), no);
    assert_eq!(
        source.prove(&text.replace("0.3.0", "0.4.0"), &sign(&maker, &text)),
        no
    );
    assert_eq!(source.prove(&text, ""), no);
    assert_eq!(source.prove(&text, "not base64!"), no);
    // A signature over the bare file, made for something else.
    let bare = STANDARD.encode(maker.sign(text.as_bytes()));
    assert_eq!(source.prove(&text, &bare), no);
}

/// Made by `scripts/release-feed.py` with the key of seed 1
/// (`scripts/test-release-feed.py` has the same line): signed there, proven
/// here.
#[test]
fn what_the_makers_tool_signs_is_proven_here() {
    assert_eq!(
        public(&key(1)),
        "iojj3XQJ8ZX9UtstPLpdcspnCb8dlBIb83SIAbQPb1w="
    );
    let signature =
        "kZMjTYz5dTjYFwaRSFWekYi2ibEPo8jJ2827L+/murt8gYJsxytMYHf4EZQVSu7rAZvNBQo9GrVOXhDn5suaAA==";
    let source = Source::at("https://example.org/r", &public(&key(1))).unwrap();
    // Proven, though it says nothing this build can use.
    assert_eq!(source.prove("{}\n", signature), Err(Problem::TooNew));
    assert_eq!(source.prove("{} ", signature), Err(Problem::NotSigned));
}

#[test]
fn a_new_key_can_take_over_from_an_old_one() {
    let (old, new) = (key(1), key(2));
    let both = format!(
        "# two while it changes\n{}\n{}\n",
        public(&old),
        public(&new)
    );
    let source = Source::at("https://example.org/r", &both).unwrap();
    let text = manifest("0.3.0", b"build");
    assert!(source.prove(&text, &sign(&old, &text)).is_ok());
    assert!(source.prove(&text, &sign(&new, &text)).is_ok());
}

#[test]
fn a_signed_file_that_is_no_sound_release_is_not_used() {
    let maker = key(1);
    let source = Source::at("https://example.org/r", &public(&maker)).unwrap();
    let good = manifest("0.3.0", b"build");
    for (what, with) in [
        ("\"schema\": 1", "\"schema\": 2"),
        ("0.3.0", "next"),
        ("tessera-linux-x86_64.tar.gz", "../../bin/tessera"),
        ("tessera-linux-x86_64.tar.gz", ".hidden"),
        ("\"size\": 5", "\"size\": 0"),
        (sha(b"build").as_str(), "ABC"),
    ] {
        let bad = good.replace(what, with);
        assert_ne!(bad, good, "{what}");
        assert_eq!(
            source.prove(&bad, &sign(&maker, &bad)),
            Err(Problem::TooNew),
            "{with}"
        );
    }
}

#[test]
fn a_source_needs_a_key_and_an_encrypted_address_or_this_computer() {
    let k = public(&key(1));
    for ok in [
        "https://example.org/r/",
        "http://127.0.0.1:9/r",
        "http://localhost:9",
        "http://[::1]:9",
    ] {
        assert!(Source::at(ok, &k).is_ok(), "{ok}");
    }
    for bad in [
        "http://example.org/r",
        "http://192.168.1.5/r",
        "ftp://127.0.0.1/",
        "nonsense",
        "",
    ] {
        assert_eq!(Source::at(bad, &k), Err(Problem::NoSource), "{bad}");
    }
    assert_eq!(
        Source::at("https://example.org", "# none\n"),
        Err(Problem::NoSource)
    );
    let github = Source::github("https://github.com/someone/Thing", &k).unwrap();
    assert_eq!(
        github.manifest_url(),
        "https://raw.githubusercontent.com/someone/Thing/main/releases/latest.json"
    );
    let file = File {
        name: "a.tar.gz".into(),
        size: 1,
        sha256: String::new(),
    };
    assert_eq!(
        github.file_url("0.3.0", &file),
        "https://github.com/someone/Thing/releases/download/v0.3.0/a.tar.gz"
    );
    assert_eq!(
        github.page("0.3.0"),
        "https://github.com/someone/Thing/releases/tag/v0.3.0"
    );
    assert_eq!(
        Source::github("https://git.example.org/a/b", &k),
        Err(Problem::NoSource)
    );
}

#[test]
fn only_a_later_version_is_newer() {
    assert!(newer("0.10.0", "0.9.3"));
    assert!(newer("0.3.0", "0.3.0-beta.1"));
    assert!(newer("0.3.0-beta.2", "0.3.0-beta.1"));
    for (a, b) in [
        ("0.3.0", "0.3.0"),
        ("0.3.0+build", "0.3.0"),
        ("0.2.9", "0.3.0"),
        ("0.3.0-beta.1", "0.3.0"),
        ("next", "0.3.0"),
        ("0.4.0", "dev"),
    ] {
        assert!(!newer(a, b), "{a} {b}");
    }
}

/// A release server that breaks off a download as often as told.
struct Stand {
    manifest: String,
    signature: String,
    build: Vec<u8>,
    breaks: Mutex<usize>,
    ranges: AtomicUsize,
    /// Asked for what is new, it says no so often first.
    busy: Mutex<usize>,
}

async fn serve(State(s): State<Arc<Stand>>, At(path): At<String>, headers: HeaderMap) -> Response {
    let busy = {
        let mut busy = s.busy.lock().unwrap();
        let now = *busy > 0 && path == "latest.json";
        *busy -= usize::from(now);
        now
    };
    if busy {
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    match path.as_str() {
        "latest.json" => s.manifest.clone().into_response(),
        "latest.json.sig" => s.signature.clone().into_response(),
        "v0.3.0/tessera-linux-x86_64.tar.gz" => {
            let from = headers
                .get("range")
                .and_then(|r| {
                    r.to_str()
                        .ok()?
                        .strip_prefix("bytes=")?
                        .strip_suffix('-')?
                        .parse()
                        .ok()
                })
                .unwrap_or(0usize);
            if from > 0 {
                s.ranges.fetch_add(1, Ordering::SeqCst);
            }
            let rest = s.build[from..].to_vec();
            let status = if from > 0 {
                StatusCode::PARTIAL_CONTENT
            } else {
                StatusCode::OK
            };
            let cut = {
                let mut breaks = s.breaks.lock().unwrap();
                let cut = *breaks > 0;
                *breaks -= usize::from(cut);
                cut
            };
            if !cut {
                return (status, rest).into_response();
            }
            // Half an answer that arrives, then the line is dead.
            use futures::StreamExt;
            let half = rest[..rest.len() / 2].to_vec();
            let body = futures::stream::iter([Ok(half)]).chain(futures::stream::once(async {
                tokio::time::sleep(std::time::Duration::from_millis(100)).await;
                Err(std::io::Error::other("the line is dead"))
            }));
            (status, axum::body::Body::from_stream(body)).into_response()
        }
        _ => StatusCode::NOT_FOUND.into_response(),
    }
}

async fn stand(build: Vec<u8>, breaks: usize) -> (Source, Arc<Stand>) {
    let maker = key(7);
    let manifest = manifest("0.3.0", &build);
    let stand = Arc::new(Stand {
        signature: sign(&maker, &manifest),
        manifest,
        build,
        breaks: Mutex::new(breaks),
        ranges: 0.into(),
        busy: Mutex::new(0),
    });
    let app = Router::new()
        .route("/{*path}", axum::routing::get(serve))
        .with_state(stand.clone());
    let at = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", at.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(at, app).await.unwrap() });
    (Source::at(&url, &public(&maker)).unwrap(), stand)
}

#[tokio::test]
async fn a_release_is_read_and_its_build_fetched_even_when_the_line_breaks() {
    let build: Vec<u8> = (0..300_000u32).map(|i| (i * 7 % 251) as u8).collect();
    let (source, stand) = stand(build.clone(), 2).await;
    let signed = latest(&source).await.unwrap();
    let file = signed.release.file("linux-x86_64-cli").unwrap();
    let dir = tempfile::tempdir().unwrap();
    let to = dir.path().join("new");
    let mut seen = 0;
    download(&source, &signed.release, file, &to, |n| {
        assert!(n >= seen);
        seen = n;
    })
    .await
    .unwrap();
    assert_eq!(std::fs::read(&to).unwrap(), build);
    assert_eq!(seen, build.len() as u64);
    assert_eq!(
        stand.ranges.load(Ordering::SeqCst),
        2,
        "it went on where it was"
    );
    assert_eq!(
        signed.release.file("windows-x86_64-desktop"),
        Err(Problem::NotForThis("windows-x86_64-desktop".into()))
    );
}

#[tokio::test]
async fn a_build_that_is_not_the_listed_one_is_thrown_away() {
    let (source, _) = stand(b"what is served".to_vec(), 0).await;
    let signed = latest(&source).await.unwrap();
    let listed = signed.release.file("linux-x86_64-cli").unwrap();
    let dir = tempfile::tempdir().unwrap();
    let to = dir.path().join("new");
    for wrong in [
        File {
            sha256: sha(b"another build!"),
            ..listed.clone()
        },
        File {
            size: listed.size - 1,
            ..listed.clone()
        },
    ] {
        let got = download(&source, &signed.release, &wrong, &to, |_| {}).await;
        assert_eq!(got, Err(Problem::Damaged));
        assert!(!to.exists());
    }
}

#[tokio::test]
async fn a_busy_server_is_asked_again_and_not_for_ever() {
    let (source, stand) = stand(b"build".to_vec(), 0).await;
    *stand.busy.lock().unwrap() = 3;
    assert_eq!(latest(&source).await.unwrap().release.version, "0.3.0");
    *stand.busy.lock().unwrap() = usize::MAX;
    let started = std::time::Instant::now();
    assert_eq!(latest(&source).await, Err(Problem::Refused(503)));
    assert!(started.elapsed() < std::time::Duration::from_secs(12));
}

#[tokio::test]
async fn nothing_published_and_nobody_there_are_told_apart() {
    let app = Router::new();
    let at = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", at.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(at, app).await.unwrap() });
    let source = Source::at(&url, &public(&key(7))).unwrap();
    assert_eq!(latest(&source).await, Err(Problem::NothingPublished));
    server.abort();
    let _ = server.await;
    assert_eq!(latest(&source).await, Err(Problem::Offline));
}

/// A `.tar.gz` of these files, as `tar` writes one.
fn archive(files: &[(&str, u8, &[u8])]) -> Vec<u8> {
    use std::io::Write;
    let mut tar = Vec::new();
    for (name, kind, data) in files {
        let mut head = [0u8; 512];
        head[..name.len()].copy_from_slice(name.as_bytes());
        head[100..107].copy_from_slice(b"0000755");
        head[124..135].copy_from_slice(format!("{:011o}", data.len()).as_bytes());
        head[156] = *kind;
        head[257..262].copy_from_slice(b"ustar");
        tar.extend_from_slice(&head);
        tar.extend_from_slice(data);
        tar.resize(tar.len().div_ceil(512) * 512, 0);
    }
    tar.resize(tar.len() + 1024, 0);
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
    gz.write_all(&tar).unwrap();
    gz.finish().unwrap()
}

#[test]
fn one_program_comes_out_of_the_archive_and_nothing_else() {
    let dir = tempfile::tempdir().unwrap();
    let from = dir.path().join("a.tar.gz");
    let to = dir.path().join("tessera.new");
    std::fs::write(
        &from,
        archive(&[
            ("../escape", b'0', b"never written"),
            ("LICENSE", b'0', &[b'x'; 700]),
            // A link by that name isn't the program.
            ("tessera", b'2', b""),
            ("./tessera", b'0', b"the program"),
        ]),
    )
    .unwrap();
    assert_eq!(unpack(&from, "tessera", &to).unwrap(), sha(b"the program"));
    assert_eq!(std::fs::read(&to).unwrap(), b"the program");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&to).unwrap().permissions().mode();
        assert_eq!(mode & 0o111, 0o111);
    }
    let names: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|e| e.unwrap().file_name().into_string().unwrap())
        .collect();
    assert_eq!(names.len(), 2, "{names:?}");
    // One that lacks it, and one cut off in the middle, leave nothing.
    let other = dir.path().join("other");
    assert_eq!(
        unpack(&from, "tessera-desktop", &other),
        Err(Problem::Damaged)
    );
    let whole = std::fs::read(&from).unwrap();
    std::fs::write(&from, &whole[..whole.len() / 2]).unwrap();
    assert!(unpack(&from, "tessera", &other).is_err());
    assert!(!other.exists());
}

#[test]
fn what_went_wrong_is_said_in_plain_words() {
    assert_eq!(
        Problem::NoRoom(120_000_000, 40_300_000).to_string(),
        "There isn't enough room: it needs 120 MB, 40 MB are free."
    );
    for p in [
        Problem::Offline,
        Problem::Refused(503),
        Problem::NotSigned,
        Problem::Damaged,
        Problem::NothingPublished,
    ] {
        let said = p.to_string();
        assert!(said.ends_with('.') && !said.contains("Err"), "{said}");
    }
}
