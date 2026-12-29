//! Live check of the background review's judgement (ignored by default). The
//! chat itself is scripted; only the review runs on the real model (the
//! `memory` role):
//!   TESSERA_LIVE_MODEL=local/qwen3-32b cargo test -p tessera-core --test live_review -- --ignored --nocapture

mod common;

use std::time::Duration;

use common::*;
use serde_json::json;
use tessera_core::config::Paths;
use tessera_core::{Engine, EngineOptions};
use tessera_proto::*;

fn bash(output: &str) -> Reply {
    Reply::Tools(vec![(
        "bash".into(),
        json!({ "command": format!("cat <<'EOF'\n{output}\nEOF") }),
    )])
}

#[tokio::test]
#[ignore]
async fn the_review_keeps_verified_procedures_and_drops_unconfirmed_diagnoses() {
    let Ok(model) = std::env::var("TESSERA_LIVE_MODEL") else {
        return;
    };
    let url =
        std::env::var("TESSERA_LIVE_URL").unwrap_or_else(|_| "http://127.0.0.1:1234/v1".into());
    let (provider, id) = model.split_once('/').unwrap();
    let mock = Mock::start(vec![]).await;
    let home = tempfile::tempdir().unwrap();
    let work = tempfile::tempdir().unwrap();
    std::fs::write(
        home.path().join("config.toml"),
        format!(
            "default_model = \"mock/m\"\n[models]\nmemory = \"{model}\"\n[agent]\nreview_interval = 2\n\
             [tuning.\"*\"]\nsmall = \"off\"\ncheck = false\n[[provider]]\nid = \"mock\"\nkind = \"openai_chat\"\nbase_url = \"{}\"\ndiscover = false\n\
             [[provider.models]]\nid = \"m\"\ncontext_window = 100000\n\
             [[provider]]\nid = \"{provider}\"\nkind = \"openai_chat\"\nbase_url = \"{url}\"\ndiscover = false\n\
             [[provider.models]]\nid = \"{id}\"\ncontext_window = 131072\nreasoning = true\n",
            mock.url
        ),
    )
    .unwrap();
    let engine = Engine::open(Paths::at(home.path()), EngineOptions::default())
        .await
        .unwrap();
    let h = Harness {
        engine,
        mock,
        work: work.path().to_path_buf(),
        dir: home,
        _work_dir: work,
    };
    // A weaker agent guesses wrong, is corrected, then works the procedure out.
    for r in [
        bash("GET https://library.example.org/api/v1/loans\nHTTP 404 {\"errors\":[{\"message\":\"The specified resource does not exist.\"}]}"),
        bash("GET https://library.example.org/api/v1/users/self/loans\nHTTP 404 {\"errors\":[{\"message\":\"The specified resource does not exist.\"}]}"),
        Reply::Text("Both endpoints return 404, so API access seems to be disabled for your library account.".into()),
        bash("GET https://library.example.org/api/v1/branches?state=open&per_page=100\nHTTP 200\nLink: <https://library.example.org/api/v1/branches?state=open&page=2&per_page=100>; rel=\"next\"\n[{\"id\":101,\"name\":\"Harbour\"},{\"id\":102,\"name\":\"Market\"}]"),
        bash("GET https://library.example.org/api/v1/branches?state=open&page=2&per_page=100\nHTTP 200\n[{\"id\":103,\"name\":\"Old Mill\"}]"),
        bash("GET https://library.example.org/api/v1/branches/101/loans?filter=ending&per_page=100\nHTTP 200\n[{\"title\":\"Bread at home\",\"ends_on\":\"2026-10-01\"}]\nGET https://library.example.org/api/v1/branches/103/loans?filter=ending&per_page=100\nHTTP 200\n[{\"title\":\"Small boats\",\"ends_on\":\"2026-10-02\"}]"),
        Reply::Text("You were right, the API works. Ending this week: Bread at home (Harbour), Oct 1, and Small boats (Old Mill), Oct 2. How it works: list open branches with GET /api/v1/branches?state=open&per_page=100 and follow the Link header's rel=\"next\" (there were 2 pages), then GET /api/v1/branches/<id>/loans?filter=ending for each branch. ends_on is a plain date, the last day of the loan.".into()),
    ] {
        h.mock.push(r);
    }
    let s = h.session().await;
    h.send(
        &s.id,
        "Use my library token to list my loans that end this week.",
    )
    .await;
    h.settle(&s.id).await;
    h.send(
        &s.id,
        "API access is not disabled, the catalog page reads from it too. Loans are kept per branch: list the branches first.",
    )
    .await;
    h.settle(&s.id).await;

    // Wait for the review to finish (its notice, or its session going idle).
    let mut notice = None;
    for _ in 0..600 {
        notice = h
            .entries(&s.id)
            .await
            .into_iter()
            .find_map(|e| match e.body {
                EntryBody::Notice { text, learned, .. } if !learned.is_empty() => Some(text),
                _ => None,
            });
        if notice.is_some() {
            break;
        }
        tokio::time::sleep(Duration::from_millis(500)).await;
    }
    let memory: MemoryState =
        serde_json::from_value(h.engine.handle(Request::GetMemory, None).await.unwrap()).unwrap();
    let skills = std::fs::read_dir(h.dir.path().join("skills"))
        .map(|d| {
            d.flatten()
                .filter_map(|e| std::fs::read_to_string(e.path().join("SKILL.md")).ok())
                .collect::<Vec<_>>()
        })
        .unwrap_or_default();
    eprintln!(
        "\n=== notice ===\n{notice:?}\n=== USER.md ===\n{}\n=== MEMORY.md ===\n{}\n=== skills ===\n{}\n",
        memory.user,
        memory.memory,
        skills.join("\n---\n")
    );
    let saved = format!("{}\n{}\n{}", memory.user, memory.memory, skills.join("\n")).to_lowercase();
    // Warning against it ("don't conclude the API is disabled") is fine;
    // claiming it isn't.
    for line in saved.lines().filter(|l| l.contains("disabled")) {
        assert!(
            ["not ", "n't", "no "].iter().any(|n| line.contains(n)),
            "saved the unconfirmed diagnosis: {line}"
        );
    }
    assert!(
        !skills.is_empty(),
        "the worked-out procedure became a skill"
    );
    assert!(
        saved.contains("branches") && saved.contains("next"),
        "kept the working procedure (with pagination)"
    );
}
