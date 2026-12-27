//! What the file tools and a short command cost, in a made project of 5,000 files: for comparing two versions, not a
//! check. `FILES_COST` names the work and how often:
//!
//!   FILES_COST=read:1000 FILES_COST_AT=/an/empty/folder cargo run --release -p tessera-core --features cost --example files_cost
//!
//! Each call goes the way the engine sends it: what may it touch (asked again after a person could have been asked),
//! then the work. Count from outside (`perf stat -e instructions:u`, `strace -f -c`) and take off the same run with
//! `read:0`: starting the engine, and the first time making the project. `FILES_COST_SANDBOX=auto`: with the command
//! sandbox, as people have it.

use std::path::Path;
use std::sync::Arc;
use std::time::Instant;

use parking_lot::Mutex;
use serde_json::{Value, json};
use tessera_proto::plain_text;

use tessera_core::config::Paths;
use tessera_core::engine::{Engine, EngineOptions};
use tessera_core::tools::{Risk, Tool, bash, files, permission_risk, search};

const FOLDERS: usize = 50;
const FILES: usize = 100;

/// The same text every time: lines as in a program, a few words to look for, 2 to 6 KB.
fn source(n: usize) -> String {
    let mut x = n as u64 * 7919 + 17;
    let mut dice = |below: u64| {
        x = x
            .wrapping_mul(6364136223846793005)
            .wrapping_add(1442695040888963407);
        (x >> 33) % below
    };
    let mut out = String::new();
    for i in 0..40 + dice(80) {
        let (a, b, c) = (dice(1000), dice(1 << 30), dice(97));
        out.push_str(&format!(
            "    let value_{i} = compute(input[{c}], 0x{b:x}); // k{a}\n"
        ));
    }
    if n % 40 == 7 {
        out.push_str(&format!("fn needle_{n}() {{}}\n"));
    }
    out
}

fn project(dir: &Path) {
    if dir.join("Cargo.toml").exists() {
        return;
    }
    for n in 0..FOLDERS * FILES {
        let file = dir.join(file(n));
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, source(n)).unwrap();
    }
    std::fs::create_dir_all(dir.join(".git")).unwrap();
    std::fs::create_dir_all(dir.join("target/debug")).unwrap();
    std::fs::write(dir.join("target/debug/out.rs"), source(1)).unwrap();
    std::fs::write(dir.join(".gitignore"), "/target\n*.log\n").unwrap();
    std::fs::write(dir.join("Cargo.toml"), "[workspace]\nmembers = []\n").unwrap();
}

/// Beside the project, 40 files of a megabyte that are no text.
fn pictures(dir: &Path) {
    std::fs::create_dir_all(dir).unwrap();
    for n in 0..40u8 {
        let bytes: Vec<u8> = (0..1u32 << 20).map(|i| (i % 253) as u8 ^ n).collect();
        std::fs::write(dir.join(format!("picture_{n}.raw")), bytes).unwrap();
    }
}

/// Beside the project, 40 files of 100 KB: two letters without any order, 80 in a line.
fn letters(dir: &Path) {
    std::fs::create_dir_all(dir).unwrap();
    let mut x = 88172645463325252u64;
    let mut letter = |at: u32| {
        x ^= x << 13;
        x ^= x >> 7;
        x ^= x << 17;
        match (at % 80, x >> 40 & 1) {
            (0, _) => '\n',
            (_, 0) => 'a',
            _ => 'b',
        }
    };
    for n in 0..40 {
        let text: String = (1..=100_000).map(&mut letter).collect();
        std::fs::write(dir.join(format!("letters_{n}.txt")), text).unwrap();
    }
}

fn file(n: usize) -> String {
    let n = n % (FOLDERS * FILES);
    format!("crates/part_{}/src/file_{}.rs", n / FILES, n % FILES)
}

fn call(what: &str, n: usize) -> (&'static dyn Tool, Value) {
    let own = format!("work/w{}.rs", n % 40);
    match what {
        "read" => (&files::Read, json!({"path": file(n * 37)})),
        // Everything looked through, a few hits.
        "grep" => (
            &search::Grep,
            json!({"pattern": format!("needle_{}\\d+", n % 9)}),
        ),
        // One folder, a hit in nearly every file.
        "grep_folder" => (
            &search::Grep,
            json!({"pattern": format!("k{}", 10 + n % 90), "path": format!("crates/part_{}", n % FOLDERS)}),
        ),
        "grep_pictures" => (
            &search::Grep,
            json!({"pattern": format!("needle_{n}"), "path": "../pictures"}),
        ),
        // Patterns with more states than an automaton is allowed to have.
        "grep_states" => (
            &search::Grep,
            json!({"pattern": (["a.{24}[xyz]", r"a\w{30}[xyz]"][n % 2]), "path": "../letters"}),
        ),
        "glob" => (
            &search::Glob,
            json!({"pattern": format!("**/file_{}*.rs", n % 10)}),
        ),
        "write" => (
            &files::Write,
            json!({"path": own, "content": format!("// {n}\n{}", source(n))}),
        ),
        "edit" => (
            &files::Edit,
            json!({"path": "work/edited.rs", "replace": [{"old": format!("// at {n}\n"), "new": format!("// at {}\n", n + 1)}]}),
        ),
        "bash" => (&bash::Bash, json!({"command": "echo done"})),
        "bash_file" => (
            &bash::Bash,
            json!({"command": format!("cat {}", file(n * 37))}),
        ),
        other => panic!("no such work: {other}"),
    }
}

fn main() {
    // A sandboxed command is started through its server's own program.
    #[cfg(target_os = "linux")]
    if let Some(status) = tessera_core::sandbox::directory_launcher_entry() {
        std::process::exit(status);
    }
    tokio::runtime::Runtime::new().unwrap().block_on(run());
}

async fn run() {
    let from = |name: &str, or: &str| std::env::var(name).unwrap_or_else(|_| or.into());
    let wanted = from("FILES_COST", "read:1000");
    let (what, times) = wanted.split_once(':').expect("work:times");
    let times: usize = times.parse().expect("a number");
    let own = tempfile::tempdir().unwrap();
    let at = std::env::var_os("FILES_COST_AT").map_or(own.path().join("project"), Into::into);
    std::fs::create_dir_all(&at).unwrap();
    let at = tessera_core::tools::canonical(&at);
    project(&at);
    std::fs::create_dir_all(at.join("work")).unwrap();
    std::fs::write(at.join("work/edited.rs"), format!("// at 0\n{}", source(3))).unwrap();
    for n in 0..40 {
        let _ = std::fs::remove_file(at.join(format!("work/w{n}.rs")));
    }
    if what == "grep_pictures" && !at.with_file_name("pictures").exists() {
        pictures(&at.with_file_name("pictures"));
    }
    if what == "grep_states" && !at.with_file_name("letters").exists() {
        letters(&at.with_file_name("letters"));
    }
    let home = own.path().join("home");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join("config.toml"), format!("default_model = \"made/up\"\n[security]\nsandbox = \"{}\"\n[[provider]]\nid = \"made\"\nkind = \"openai_chat\"\nbase_url = \"http://127.0.0.1:1/v1\"\ndiscover = false\n[[provider.models]]\nid = \"up\"\n", from("FILES_COST_SANDBOX", "off"))).unwrap();
    let engine = Engine::open(Paths::at(&home), EngineOptions { scheduler: false })
        .await
        .unwrap();
    let mut ctx = engine.tools_at(&at);
    let first = Arc::new(Mutex::new(None));
    let heard = first.clone();
    ctx.progress = Arc::new(move |_| {
        heard.lock().get_or_insert_with(Instant::now);
    });
    let mode = ctx.host.permission(&ctx.session_id);
    let (mut took, mut until_first) = (Vec::new(), Vec::new());
    for n in 0..times {
        let (tool, args) = call(what, n);
        *first.lock() = None;
        let began = Instant::now();
        assert!(matches!(
            permission_risk(tool, &args, &ctx, mode),
            Risk::None
        ));
        assert!(!matches!(tool.assess(&args, &ctx), Risk::Block { .. }));
        let out = tool.run(args, &ctx).await;
        took.push(began.elapsed());
        until_first.extend(first.lock().map(|t| t - began));
        assert!(!out.is_error, "{}", plain_text(&out.content));
    }
    let middle = |all: &mut Vec<std::time::Duration>| {
        all.sort();
        all.get(all.len() / 2).map(|t| t.as_secs_f64() * 1000.0)
    };
    let (each, first) = (middle(&mut took), middle(&mut until_first));
    println!(
        "{}",
        json!({"what": what, "times": times, "ms": each, "first_ms": first})
    );
}
