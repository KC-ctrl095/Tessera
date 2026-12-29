//! What every request to a model says, how much of it is new, and what makes a
//! provider read a chat again from the front. One made chat of sixty turns
//! (files, commands, helpers, another bot, memory, a work state that changes,
//! messages sent meanwhile, a compaction, pauses, changes by the person) runs
//! on both engines, against stand-ins that keep each request.
//!
//! Four bytes count as a token: good for comparing, not a tokenizer.
//! `TOKENS_OUT=FOLDER … --test tokens -- --nocapture` also writes the tables there.

mod common;

use std::collections::{BTreeMap, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;

use axum::response::IntoResponse;
use common::advance_reports;
use parking_lot::Mutex;
use serde_json::{Value, json};
use tessera_core::config::Paths;
use tessera_core::{Engine, EngineOptions};
use tessera_proto::*;

// ---- the made chat ---------------------------------------------------------------

/// What a stand-in does once a message names it, `(job NAME)`: a step is the
/// calls of one reply, and the answer ends it.
#[derive(Default)]
struct Job {
    steps: Vec<Vec<(&'static str, Value)>>,
    answer: String,
    /// After the first step it waits until the person has written.
    pause: bool,
    /// Claude Code compacts by itself after the first step.
    #[cfg_attr(not(unix), allow(dead_code))]
    compacts: bool,
}

/// What happens before a turn.
enum Act {
    Goal(&'static str),
    Profile(&'static str),
    Compact,
    /// The person comes back after a pause, or the server starts again: the
    /// chat is loaded anew. Another chat may have saved something meanwhile,
    /// and the work may have gone on on another branch.
    Back {
        saved: Option<&'static str>,
        branch: bool,
    },
}

struct Turn {
    says: String,
    before: Option<Act>,
    /// Sent while the agent works.
    meanwhile: Option<String>,
    /// Something reports back once the chat is at rest.
    reports: bool,
}

const TURNS: usize = 60;

fn list(n: usize, what: &str) -> Vec<String> {
    (1..=n)
        .map(|i| format!("{what} {i}: the widget keeps its size when the window gets narrow, and the settings page says so in plain words"))
        .collect()
}

const CORNERS: &str = "The widget's corners are round, another chat found";

/// The turns of the made chat, as most chats go: loaded again once, on the
/// same branch, and what was `saved` meanwhile is all that is new to it.
fn usual(mut turns: Vec<Turn>, saved: Option<&'static str>) -> Vec<Turn> {
    for (n, turn) in (1..).zip(&mut turns) {
        match n {
            10 | 49 | 56 => turn.before = None,
            40 => {
                let branch = false;
                turn.before = Some(Act::Back { saved, branch });
            }
            _ => {}
        }
    }
    turns
}

fn made_chat() -> (HashMap<String, Job>, Vec<Turn>) {
    let mut jobs = HashMap::new();
    let mut turns = Vec::new();
    for n in 1..=TURNS {
        let mut steps = Vec::new();
        if n == 1 {
            let plan: Vec<Value> = list(16, "Step")
                .into_iter()
                .map(|text| json!({"text": text, "status": "pending"}))
                .collect();
            steps.push(vec![(
                "task",
                json!({"goal": "Ship the widget with a size the person can set", "plan": plan,
                    "constraints": list(8, "Rule"), "decisions": list(6, "Decision"),
                    "artifacts": list(5, "File"), "notes": list(5, "Note"), "done_criteria": list(6, "Check")}),
            )]);
        }
        steps.push(vec![
            ("read", json!({"path": format!("src/part_{}.rs", n % 8)})),
            (
                "grep",
                json!({"pattern": format!("size_{n}\\b"), "path": "src"}),
            ),
        ]);
        steps.push(vec![(
            "bash",
            json!({"command": format!("sed -n '{n},{}p' notes.md", n + 12)}),
        )]);
        if n % 3 == 0 {
            steps.push(vec![(
                "write",
                json!({"path": format!("out/step_{n}.txt"), "content": format!("The size of step {n} is set.\n").repeat(6)}),
            )]);
        }
        if n % 3 == 2 {
            let i = (n / 3) % 16 + 1;
            steps.push(vec![(
                "task",
                json!({"update": [{"index": i, "status": "done"}, {"index": i % 16 + 1, "status": "in_progress"}]}),
            )]);
        }
        if n % 12 == 6 {
            steps.push(vec![(
                "task",
                json!({"add_decisions": [format!("Decided in turn {n}: the size is kept per window, because two windows may differ")]}),
            )]);
        }
        if n % 20 == 8 {
            steps.push(vec![(
                "memory",
                json!({"action": "add", "target": "memory", "content": format!("The widget's part {n} is built with its own command")}),
            )]);
        }
        // One helper it waits for and one that reports later, and another bot.
        for (at, wait) in [(10, true), (12, false)] {
            if n % 20 == at {
                let name = format!("helper-{n}");
                steps.push(vec![(
                    "agent",
                    json!({"tasks": [{"name": format!("Reader {n}"), "prompt": format!("Read what part {n} does. (job {name})")}], "wait": wait}),
                )]);
                jobs.insert(
                    name,
                    Job {
                        steps: vec![vec![("read", json!({"path": "src/part_1.rs"}))]],
                        answer: format!(
                            "Part {n} sets the size. {}",
                            list(4, "Finding").join(". ")
                        ),
                        ..Default::default()
                    },
                );
            }
        }
        if n % 20 == 15 {
            let name = format!("bot-{n}");
            steps.push(vec![(
                "message_bot",
                json!({"bot": "@ada", "message": format!("Part {n} is ready, nothing to do. (job {name})")}),
            )]);
            jobs.insert(
                name,
                Job {
                    answer: "✓".into(),
                    ..Default::default()
                },
            );
        }
        let name = format!("turn-{n}");
        turns.push(Turn {
            says: format!("Turn {n}. Please go on with the widget: look at part {n}, set its size and tell me what you did. (job {name})"),
            before: match n {
                10 | 49 => Some(Act::Back { saved: None, branch: true }),
                20 => Some(Act::Goal("Ship the widget with a size per window, before Friday")),
                30 => Some(Act::Compact),
                40 => Some(Act::Back { saved: Some(CORNERS), branch: true }),
                50 => Some(Act::Profile("The person builds widgets and likes short answers with numbers")),
                56 => Some(Act::Profile("The person builds widgets and likes short answers with numbers\n§\nThe person writes from a phone")),
                _ => None,
            },
            meanwhile: (n % 10 == 5).then(|| format!("And keep the old size of part {n} as the default.")),
            reports: matches!(n % 20, 12 | 15),
        });
        jobs.insert(
            name,
            Job {
                steps,
                answer: format!("Part {n} has its size now. {}", list(3, "Done").join(". ")),
                pause: n % 10 == 5,
                compacts: n == 47,
            },
        );
    }
    (jobs, turns)
}

#[cfg(unix)]
fn jobs_json(jobs: &HashMap<String, Job>) -> Value {
    let one = |j: &Job| json!({"steps": j.steps, "answer": j.answer, "pause": j.pause, "compacts": j.compacts});
    Value::Object(jobs.iter().map(|(k, j)| (k.clone(), one(j))).collect())
}

/// The job a text names, the last one first.
fn job_in(text: &str) -> Option<&str> {
    text.rsplit_once("(job ")
        .and_then(|(_, rest)| rest.split_once(')'))
        .map(|(name, _)| name)
}

// ---- what was said, and what of it was new ---------------------------------------

type Block = (&'static str, String);

/// One request: its blocks in the order providers keep them (tools, system,
/// messages), and where it asks for them to be kept (Claude's API).
#[derive(Clone)]
struct Said {
    blocks: Vec<Block>,
    marks: Vec<usize>,
}

/// Which part of a request a text of the user's side belongs to.
fn part_of(text: &str) -> &'static str {
    let t = text.trim_start();
    if t.starts_with("[Tessera work state") || t.contains("\n[Tessera work state") {
        "work state"
    } else if t.starts_with("This session is being continued") || t.contains("## Critical Details")
    {
        "summary"
    } else if t.contains("Report from subagent") || t.contains("[Helper ") || t.contains("@ada") {
        "reports"
    } else if t.starts_with('[') || t.starts_with('#') {
        "reminders"
    } else {
        "person"
    }
}

/// A system prompt by its headings.
fn sections(system: &str) -> Vec<Block> {
    let mut out: Vec<Block> = Vec::new();
    for line in system.split_inclusive('\n') {
        let part = line.starts_with("# ").then(|| {
            let l = line.to_lowercase();
            if l.contains("memory") || l.contains("profile") {
                "memory"
            } else if l.contains("skill") {
                "skills"
            } else {
                "instructions"
            }
        });
        match (part, out.last_mut()) {
            (None, Some((_, text))) => text.push_str(line),
            (part, _) => out.push((part.unwrap_or("instructions"), line.to_string())),
        }
    }
    out
}

fn tokens(bytes: usize) -> usize {
    bytes / 4
}

fn size(blocks: &[Block]) -> usize {
    blocks.iter().map(|(_, t)| t.len()).sum()
}

/// How a provider finds what it has read before.
#[derive(Clone, Copy, PartialEq)]
enum Cache {
    /// The longest beginning two requests share (OpenAI, llama.cpp).
    Prefix,
    /// Claude's API: kept up to each mark, found again from a mark within
    /// twenty blocks before it.
    Marks,
}

#[derive(Default)]
struct Tally {
    requests: usize,
    /// Everything sent, and what of it the provider had to read.
    said: usize,
    fresh: usize,
    /// Of `fresh`: what the request before had said already.
    again: usize,
    parts: BTreeMap<&'static str, [usize; 3]>,
    /// Where a request stopped being the one before plus something new.
    breaks: Vec<String>,
    /// Each block that came for the first time or was not in the request before.
    told: Vec<Block>,
}

fn tally(requests: &[Said], cache: Cache) -> Tally {
    let mut t = Tally::default();
    let mut kept: HashSet<u64> = HashSet::new();
    let digest = |upto: &[Block]| {
        use std::hash::{Hash, Hasher};
        let mut h = std::hash::DefaultHasher::new();
        upto.iter().for_each(|b| b.1.hash(&mut h));
        h.finish()
    };
    for (i, now) in requests.iter().enumerate() {
        let before: &[Block] = if i == 0 { &[] } else { &requests[i - 1].blocks };
        let same = now
            .blocks
            .iter()
            .zip(before)
            .take_while(|(a, b)| a.1 == b.1)
            .count();
        let mut read = size(&now.blocks[..same]);
        if let (Some(a), Some(b)) = (now.blocks.get(same), before.get(same)) {
            let head =
                a.1.bytes()
                    .zip(b.1.bytes())
                    .take_while(|(x, y)| x == y)
                    .count();
            if cache == Cache::Prefix {
                read += head;
            }
            let near = |s: &str| {
                let from = (0..=head.min(s.len()))
                    .rev()
                    .find(|i| s.is_char_boundary(*i))
                    .unwrap_or(0);
                s[from..]
                    .chars()
                    .take(60)
                    .collect::<String>()
                    .replace('\n', "⏎")
            };
            let line = format!(
                "request {}: {} differs at byte {} (“{}” was “{}”), {} tokens after it",
                i + 1,
                a.0,
                size(&now.blocks[..same]) + head,
                near(&a.1),
                near(&b.1),
                tokens(size(before).saturating_sub(size(&before[..same]) + head)),
            );
            // All before the end of the last request is there as it was: what
            // it ended with (a check) was only for that one.
            if same + 1 < before.len() {
                t.breaks.push(line);
            }
        } else if before.len() > now.blocks.len() {
            t.breaks
                .push(format!("request {}: shorter than the one before", i + 1));
        }
        if cache == Cache::Marks {
            let found = now
                .marks
                .iter()
                .flat_map(|m| (0..20).filter_map(move |back| m.checked_sub(back)))
                .filter(|at| kept.contains(&digest(&now.blocks[..=*at])))
                .max();
            read = found.map_or(0, |at| size(&now.blocks[..=at]));
            for m in &now.marks {
                kept.insert(digest(&now.blocks[..=*m]));
            }
        }
        let earlier: HashSet<&str> = before.iter().map(|b| b.1.as_str()).collect();
        let mut at = 0;
        for (part, text) in &now.blocks {
            let new = (at + text.len()).saturating_sub(read.max(at));
            at += text.len();
            let p = t.parts.entry(part).or_default();
            p[0] += text.len();
            p[1] += new;
            if !earlier.contains(text.as_str()) {
                t.told.push((part, text.clone()));
            }
            if new > 0 && earlier.contains(text.as_str()) {
                p[2] += new;
                t.again += new;
            }
            t.said += text.len();
            t.fresh += new;
        }
        t.requests += 1;
    }
    t
}

impl Tally {
    fn table(&self, title: &str) -> String {
        let mut s = format!(
            "== {title}: {} requests, {} tokens said, {} read anew, of these {} read again\n",
            self.requests,
            tokens(self.said),
            tokens(self.fresh),
            tokens(self.again)
        );
        for (part, [said, fresh, again]) in &self.parts {
            s.push_str(&format!(
                "   {part:<13} said {:>9}  new {:>8}  again {:>8}\n",
                tokens(*said),
                tokens(*fresh),
                tokens(*again)
            ));
        }
        for b in &self.breaks {
            s.push_str(&format!("   break: {b}\n"));
        }
        s
    }

    /// The texts of one part by how they begin: how often one was new, and its tokens.
    fn texts(&self, part: &str) -> String {
        let of = |t: &str| t.chars().take(70).collect::<String>().replace('\n', "⏎");
        let mut all: BTreeMap<String, (usize, usize)> = BTreeMap::new();
        for text in self.told.iter().filter(|(p, _)| *p == part).map(|(_, t)| t) {
            let a = all.entry(of(text)).or_default();
            a.0 += 1;
            a.1 += text.len();
        }
        let mut all: Vec<_> = all.into_iter().collect();
        all.sort_by_key(|(_, (_, bytes))| std::cmp::Reverse(*bytes));
        all.iter()
            .take(12)
            .map(|(text, (n, bytes))| {
                format!("   {part}: {n} × “{text}”, {} tokens\n", tokens(*bytes))
            })
            .collect()
    }

    fn json(&self) -> Value {
        json!({"requests": self.requests, "said": tokens(self.said), "new": tokens(self.fresh), "again": tokens(self.again),
            "parts": self.parts.iter().map(|(k, v)| (k.to_string(), json!(v.map(tokens)))).collect::<serde_json::Map<_, _>>(),
            "breaks": self.breaks})
    }
}

fn report(name: &str, text: &str, json: Value) {
    println!("{text}");
    if let Ok(dir) = std::env::var("TOKENS_OUT") {
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(Path::new(&dir).join(format!("{name}.txt")), text).unwrap();
        std::fs::write(
            Path::new(&dir).join(format!("{name}.json")),
            json.to_string(),
        )
        .unwrap();
    }
}

// ---- a model that keeps each request, in OpenAI's and in Claude's words -----------

struct Model {
    jobs: HashMap<String, Job>,
    seen: Mutex<Vec<(String, Said)>>,
    /// Where the person's messages in between are waited for.
    dir: PathBuf,
}

fn text_of(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Array(a) => a.iter().map(text_of).collect::<Vec<_>>().join("\n"),
        Value::Object(o) => o
            .get("text")
            .or_else(|| o.get("content"))
            .map(text_of)
            .unwrap_or_default(),
        _ => String::new(),
    }
}

/// A request in OpenAI's chat words or in Claude's.
fn said(body: &Value) -> Said {
    let claude = body.get("system").is_some();
    let mut blocks: Vec<Block> = Vec::new();
    let mut marks = Vec::new();
    for t in body["tools"].as_array().into_iter().flatten() {
        blocks.push(("tools", t.to_string()));
    }
    for s in body["system"].as_array().into_iter().flatten() {
        blocks.extend(sections(&text_of(s)));
        if s.get("cache_control").is_some() {
            marks.push(blocks.len() - 1);
        }
    }
    for m in body["messages"].as_array().into_iter().flatten() {
        let role = m["role"].as_str().unwrap_or_default();
        if role == "system" {
            blocks.extend(sections(&text_of(&m["content"])));
            continue;
        }
        let parts: Vec<Value> = match &m["content"] {
            Value::Array(a) => a.clone(),
            Value::Null => vec![],
            v => vec![json!({"type": "text", "text": v})],
        };
        for c in &parts {
            let kind = c["type"].as_str().unwrap_or_default();
            let text = text_of(c);
            match (role, kind) {
                ("assistant", "text") => blocks.push(("answers", text)),
                ("assistant", _) => blocks.push(("answers", c.to_string())),
                (_, "tool_result") => blocks.push(("results", text)),
                ("tool", _) => blocks.push(("results", text)),
                _ => blocks.push((part_of(&text), text)),
            }
            if c.get("cache_control").is_some() {
                marks.push(blocks.len() - 1);
            }
        }
        for k in ["reasoning_content", "tool_calls"] {
            if let Some(v) = m.get(k).filter(|v| !v.is_null()) {
                blocks.push(("answers", v.to_string()));
            }
        }
    }
    if claude && body.get("cache_control").is_some() && !blocks.is_empty() {
        marks.push(blocks.len() - 1);
    }
    Said { blocks, marks }
}

/// What a request is for, by its own words.
fn asked_for(body: &Value, said: &Said) -> String {
    let system = body["system"]
        .as_array()
        .map(|s| s.iter().map(text_of).collect::<String>())
        .unwrap_or_else(|| text_of(&body["messages"][0]["content"]));
    let last = said.blocks.last().map(|b| b.1.as_str()).unwrap_or_default();
    if system.starts_with("You name conversations") || last.contains("[Chat title request]") {
        return "title".into();
    }
    if system.starts_with("You write context checkpoints")
        || last.contains("[Context checkpoint request]")
    {
        return "summary".into();
    }
    if system.starts_with("You keep the long-term memory") {
        return "memory review".into();
    }
    // The first message of the person's that names a job tells the chat.
    let person = said
        .blocks
        .iter()
        .filter(|b| {
            !matches!(
                b.0,
                "tools" | "instructions" | "memory" | "skills" | "answers" | "results"
            )
        })
        .find_map(|b| job_in(&b.1));
    match person.and_then(|j| j.split_once('-')).map(|(who, _)| who) {
        Some("turn") if system.contains("# Tessera") || system.contains("Tessera") => "chat".into(),
        Some("helper") => "helper".into(),
        Some("bot") => "bot".into(),
        _ => format!(
            "other: {}",
            system
                .chars()
                .take(60)
                .collect::<String>()
                .replace('\n', "⏎")
        ),
    }
}

impl Model {
    /// The calls made since the last message that names a job, and the job.
    fn next(&self, body: &Value) -> (String, Vec<(&'static str, Value)>, Option<&Job>, usize) {
        let mut job: Option<&Job> = None;
        let mut replies = 0;
        for m in body["messages"].as_array().into_iter().flatten() {
            let calls = m.get("tool_calls").is_some_and(|c| !c.is_null())
                || m["content"]
                    .as_array()
                    .is_some_and(|c| c.iter().any(|c| c["type"] == "tool_use"));
            if m["role"] == "assistant" {
                replies += usize::from(calls);
            } else if m["role"] == "user"
                && let Some(j) = job_in(&user_text(&m["content"])).and_then(|n| self.jobs.get(n))
            {
                job = Some(j);
                replies = 0;
            }
        }
        match job {
            Some(j) if replies < j.steps.len() => {
                (String::new(), j.steps[replies].clone(), job, replies)
            }
            Some(j) => (j.answer.clone(), vec![], job, replies),
            None => ("Noted.".into(), vec![], None, 0),
        }
    }
}

/// The words of a user message, without the results of calls.
fn user_text(content: &Value) -> String {
    match content {
        Value::Array(a) => a
            .iter()
            .filter(|c| c["type"] == "text")
            .map(text_of)
            .collect::<Vec<_>>()
            .join("\n"),
        v => text_of(v),
    }
}

/// Waits for the person's message in between, once per pause.
async fn pause(dir: &Path) {
    std::fs::write(dir.join("paused"), "").unwrap();
    while !dir.join("go").exists() {
        tokio::time::sleep(Duration::from_millis(3)).await;
    }
    std::fs::remove_file(dir.join("go")).unwrap();
}

async fn answer(
    axum::extract::State(model): axum::extract::State<Arc<Model>>,
    axum::Json(body): axum::Json<Value>,
) -> axum::response::Response {
    let said = said(&body);
    let what = asked_for(&body, &said);
    let input = tokens(size(&said.blocks));
    let (mut text, mut calls, job, step) = model.next(&body);
    match what.as_str() {
        "title" => (text, calls) = ("The widget's size".into(), vec![]),
        "memory review" => (text, calls) = ("Nothing to save.".into(), vec![]),
        "summary" => {
            let headings = [
                "Goal",
                "Constraints & Preferences",
                "Completed Work",
                "Current State",
                "Key Decisions",
                "Errors & Fixes",
                "Open Questions & Blockers",
                "Critical Details",
                "Next Steps",
            ];
            text = headings
                .iter()
                .map(|h| format!("## {h}\n- {}\n", list(4, h).join("\n- ")))
                .collect::<Vec<_>>()
                .join("\n");
            calls = vec![];
        }
        "chat" if step == 1 && job.is_some_and(|j| j.pause) => pause(&model.dir).await,
        _ => {}
    }
    // Asked what is still open, it left that open on purpose.
    let last = said.blocks.last().map(|b| b.1.as_str()).unwrap_or_default();
    if last.contains("[Completion check]") {
        (text, calls) = ("✓".into(), vec![]);
    }
    let claude = body.get("system").is_some();
    model.seen.lock().push((what, said));
    let turn = model.seen.lock().len();
    let id = |i: usize| format!("call_{turn}_{i}");
    let mut events: Vec<Value> = Vec::new();
    if claude {
        events
            .push(json!({"type": "message_start", "message": {"usage": {"input_tokens": input}}}));
        let mut at = 0;
        let mut block = |events: &mut Vec<Value>, start: Value, delta: Value| {
            events
                .push(json!({"type": "content_block_start", "index": at, "content_block": start}));
            events.push(json!({"type": "content_block_delta", "index": at, "delta": delta}));
            events.push(json!({"type": "content_block_stop", "index": at}));
            at += 1;
        };
        if !text.is_empty() {
            block(
                &mut events,
                json!({"type": "text", "text": ""}),
                json!({"type": "text_delta", "text": text}),
            );
        }
        for (i, (name, args)) in calls.iter().enumerate() {
            block(
                &mut events,
                json!({"type": "tool_use", "id": id(i), "name": name, "input": {}}),
                json!({"type": "input_json_delta", "partial_json": args.to_string()}),
            );
        }
        let stop = if calls.is_empty() {
            "end_turn"
        } else {
            "tool_use"
        };
        events.push(json!({"type": "message_delta", "delta": {"stop_reason": stop}, "usage": {"output_tokens": 20}}));
        events.push(json!({"type": "message_stop"}));
    } else {
        let usage = json!({"prompt_tokens": input, "completion_tokens": 20});
        let mut delta = json!({"content": text});
        if !calls.is_empty() {
            delta = json!({"tool_calls": calls.iter().enumerate().map(|(i, (name, args))| json!({"index": i, "id": id(i), "type": "function",
                "function": {"name": name, "arguments": args.to_string()}})).collect::<Vec<_>>()});
        }
        let stop = if calls.is_empty() {
            "stop"
        } else {
            "tool_calls"
        };
        events.push(json!({"choices": [{"index": 0, "delta": delta, "finish_reason": stop}], "usage": usage}));
    }
    let mut out: String = events.iter().map(|e| format!("data: {e}\n\n")).collect();
    if !claude {
        out.push_str("data: [DONE]\n\n");
    }
    ([("content-type", "text/event-stream")], out).into_response()
}

// ---- a Claude Code that keeps each request ----------------------------------------

#[cfg(unix)]
/// A stand-in for `claude -p --input-format stream-json …`: it does the jobs the
/// messages name, through Tessera's tools and hooks, and writes down what it
/// would send its model (`requests.jsonl` beside it). A conversation lives on in
/// a file of its own, so a new process takes it up as `--resume` does.
const CLAUDE: &str = r#"#!/usr/bin/env python3
import json, os, re, select, sys, time
HERE = os.path.dirname(os.path.abspath(__file__))
args = sys.argv[1:]
def arg(name):
    return args[args.index(name) + 1] if name in args else None
def out(o):
    sys.stdout.write(json.dumps(o) + "\n"); sys.stdout.flush()
def log(kind, value):
    with open(os.path.join(HERE, "requests.jsonl"), "a") as f:
        f.write(json.dumps({"kind": kind, "value": value}) + "\n")
if args[:1] == ["--version"]:
    print("9.9.9 (Claude Code)"); sys.exit(0)
if args[:2] == ["auth", "status"]:
    out({"loggedIn": True, "authMethod": "claude.ai", "apiProvider": "firstParty", "email": "ann@example.com", "subscriptionType": "max"}); sys.exit(0)
if arg("--output-format") == "json":
    asked, system = sys.stdin.read(), open(arg("--system-prompt-file")).read()
    log("small", {"system": system, "asked": asked})
    text = "The widget's size" if "name conversations" in system else "Nothing to save."
    out({"type": "result", "subtype": "success", "is_error": False, "result": text, "usage": {"input_tokens": 1, "output_tokens": 1}, "total_cost_usd": 0})
    sys.exit(0)
JOBS = json.load(open(os.path.join(HERE, "jobs.json")))
session = arg("--resume") or "sess-" + os.urandom(4).hex()
kept = os.path.join(HERE, session + ".json")
talk = json.load(open(kept)) if os.path.exists(kept) else []
system = open(arg("--append-system-prompt-file")).read() if arg("--append-system-prompt-file") else ""
tools, hooks, inbox, held, count = [], {}, [], [], [0]
log("start", {"session": session, "system": system})
def told(part, text):
    talk.append([part, text])
    log("told", {"session": session, "part": part, "text": text})
def ask_model():
    log("request", {"session": session})
    with open(kept, "w") as f:
        json.dump(talk, f)
def get(wait=None):
    if not inbox:
        if wait is not None and not select.select([sys.stdin], [], [], wait)[0]:
            return None
        line = sys.stdin.readline()
        if not line:
            sys.exit(0)
        return json.loads(line)
    return inbox.pop(0)
def until(pred):
    for i, m in enumerate(inbox):
        if pred(m):
            return inbox.pop(i)
    while True:
        line = sys.stdin.readline()
        if not line:
            sys.exit(0)
        m = json.loads(line)
        if pred(m):
            return m
        inbox.append(m)
def request(kind, body):
    count[0] += 1
    rid = "%s-%d" % (kind, count[0])
    out({"type": "control_request", "request_id": rid, "request": body})
    return until(lambda m: m.get("type") == "control_response" and m["response"]["request_id"] == rid)["response"].get("response") or {}
def mcp(method, params=None):
    count[0] += 1
    msg = {"jsonrpc": "2.0", "id": count[0], "method": method}
    if params is not None:
        msg["params"] = params
    return request("mcp", {"subtype": "mcp_message", "server_name": "tessera", "message": msg}).get("mcp_response") or {}
def hook(event, body, call=None):
    notes = []
    for mt in hooks.get(event, []):
        if call and "matcher" in mt and body["tool_name"] not in mt["matcher"].split("|"):
            continue
        for cid in mt["hookCallbackIds"]:
            req = {"subtype": "hook_callback", "callback_id": cid, "input": dict(body, hook_event_name=event, session_id=session, cwd=os.getcwd())}
            if call:
                req["tool_use_id"] = call
            r = request("hook", req)
            note = (r.get("hookSpecificOutput") or {}).get("additionalContext") or (r.get("reason") if r.get("decision") == "block" else None)
            if note:
                notes.append(note)
    return notes
def taken(m):
    # Goes to the model with the next request, and is echoed as it is taken up.
    for b in m["message"]["content"]:
        if b.get("type") == "text":
            told("user", b["text"])
    out(dict(m, isReplay=True, session_id=session))
def queued():
    # Notes and messages that came while it worked go with the results.
    while True:
        m = get(0.0 if inbox else 0.06)
        if m is None:
            return
        if m.get("type") == "user":
            taken(m)
        else:
            control(m)
def control(m):
    if m.get("type") != "control_request":
        return
    kind, answer = m["request"]["subtype"], {}
    if kind == "initialize":
        hooks.update(m["request"].get("hooks") or {})
        answer = {"models": [{"value": "opus", "displayName": "Opus 9"}], "hooks_applied": bool(hooks), "hook_on_failure_supported": True}
    if kind == "get_context_usage":
        answer = {"totalTokens": 20000 + sum(len(t) for _, t in talk) // 4, "maxTokens": 1000000}
    out({"type": "control_response", "response": {"subtype": "success", "request_id": m["request_id"], "response": answer}})
    if kind == "initialize" and "tessera" in json.loads(arg("--mcp-config") or "{}").get("mcpServers", {}):
        mcp("initialize", {"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "claude-code"}})
        mcp("notifications/initialized")
        tools[:] = (mcp("tools/list").get("result") or {}).get("tools", [])
        log("tools", {"session": session, "tools": [json.dumps(t) for t in tools]})
said = [0]
def reply(text, calls=()):
    said[0] += 1
    mid = "msg_%d_%d" % (os.getpid(), said[0])
    def stream(event):
        out({"type": "stream_event", "parent_tool_use_id": None, "event": event})
    usage = {"input_tokens": 10, "output_tokens": 5, "cache_read_input_tokens": 100, "cache_creation_input_tokens": 0}
    stream({"type": "message_start", "message": {"id": mid}})
    if text:
        stream({"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}})
        stream({"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": text}})
        out({"type": "assistant", "parent_tool_use_id": None, "message": {"id": mid, "model": "claude-test-9", "content": [{"type": "text", "text": text}], "usage": usage}})
        told("answers", text)
    for i, (cid, name, inp) in enumerate(calls):
        stream({"type": "content_block_start", "index": i + 1, "content_block": {"type": "tool_use", "id": cid, "name": name, "input": {}}})
        stream({"type": "content_block_delta", "index": i + 1, "delta": {"type": "input_json_delta", "partial_json": json.dumps(inp)}})
        out({"type": "assistant", "parent_tool_use_id": None, "message": {"id": mid, "model": "claude-test-9", "content": [{"type": "tool_use", "id": cid, "name": name, "input": inp}], "usage": usage}})
        told("answers", json.dumps({"name": name, "input": inp}))
    stream({"type": "message_stop"})
def use(calls):
    named = [("toolu_%s_%d_%d" % (session, len(talk), i), "mcp__tessera__" + n, a) for i, (n, a) in enumerate(calls)]
    reply("", named)
    for cid, name, inp in named:
        body = {"tool_name": name, "tool_input": inp, "tool_use_id": cid}
        hook("PreToolUse", body, cid)
        r = mcp("tools/call", {"name": name[len("mcp__tessera__"):], "arguments": inp, "_meta": {"claudecode/toolUseId": cid}}).get("result") or {}
        text = "".join(c.get("text", "") for c in r.get("content", []))
        notes = hook("PostToolUse", dict(body, tool_response=text), cid)
        out({"type": "user", "parent_tool_use_id": None, "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": cid, "content": text, "is_error": r.get("isError", False)}]}})
        told("results", text)
        for n in notes:
            told("user", n)
def compact(trigger):
    out({"type": "system", "subtype": "status", "status": "compacting"})
    out({"type": "system", "subtype": "status", "status": None, "compact_result": "success"})
    out({"type": "system", "subtype": "compact_boundary", "compact_metadata": {"trigger": trigger, "pre_tokens": 90000, "post_tokens": 4000}})
    talk[:] = []
    log("compacted", {"session": session})
    told("user", "This session is being continued from a previous conversation. " + "What was done for the widget so far, in full. " * 180)
while True:
    m = get()
    if m.get("type") == "control_request":
        control(m); continue
    if m.get("type") != "user":
        continue
    if m.get("shouldQuery") is False:
        # Kept until the next request; no turn of its own.
        taken(m); continue
    asked = m["message"]["content"][-1].get("text", "")
    start = {"type": "system", "subtype": "init", "session_id": session, "model": "claude-test-9", "apiKeySource": "none", "mcp_servers": [{"name": "tessera", "status": "connected"}]}
    done = {"type": "result", "subtype": "success", "is_error": False, "session_id": session, "fast_mode_state": "off", "total_cost_usd": 0.01,
            "usage": {"input_tokens": 100, "output_tokens": 20, "cache_read_input_tokens": 1000, "cache_creation_input_tokens": 50},
            "modelUsage": {"claude-test-9": {"inputTokens": 100, "outputTokens": 20, "cacheReadInputTokens": 1000, "cacheCreationInputTokens": 50, "costUSD": 0.01, "contextWindow": 1000000}}}
    if asked.startswith("/compact"):
        compact("manual")
        out(start)
        apart = "<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args></command-args>"
        out({"type": "user", "isReplay": True, "uuid": m.get("uuid"), "message": {"role": "user", "content": m["message"]["content"][:-1] + [{"type": "text", "text": apart}]}, "session_id": session})
        out(dict(done, result="", num_turns=0, local_command="compact"))
        continue
    out(start)
    taken(m)
    names = re.findall(r"\(job ([^)]+)\)", " ".join(b.get("text", "") for b in m["message"]["content"]))
    review = any(b.get("text", "").startswith("You are reviewing a recent conversation") for b in m["message"]["content"])
    job = JOBS.get(names[-1]) if names and not review else None
    for i, calls in enumerate(job["steps"] if job else []):
        ask_model()
        use(calls)
        if i == 0 and job["pause"]:
            open(os.path.join(HERE, "paused"), "w").close()
            while not os.path.exists(os.path.join(HERE, "go")):
                time.sleep(0.003)
            os.remove(os.path.join(HERE, "go"))
        if i == 0 and job["compacts"]:
            compact("auto")
        queued()
    ask_model()
    answer = job["answer"] if job else "Nothing to save." if review else "Noted."
    reply(answer)
    for note in hook("Stop", {"stop_hook_active": False, "last_assistant_message": answer, "background_tasks": [], "session_crons": []}):
        told("user", note)
        ask_model()
        reply("✓")
        hook("Stop", {"stop_hook_active": True, "last_assistant_message": "✓", "background_tasks": [], "session_crons": []})
    with open(kept, "w") as f:
        json.dump(talk, f)
    out(dict(done, result=answer))
"#;

#[cfg(unix)]
/// The requests the stand-in wrote down, each whole.
fn claude_requests(dir: &Path) -> Vec<(String, Said)> {
    #[derive(Default)]
    struct Talk {
        system: String,
        tools: Vec<String>,
        said: Vec<Block>,
    }
    let mut talks: HashMap<String, Talk> = HashMap::new();
    let mut out = Vec::new();
    for line in std::fs::read_to_string(dir.join("requests.jsonl"))
        .unwrap()
        .lines()
    {
        let v: Value = serde_json::from_str(line).unwrap();
        let (kind, v) = (v["kind"].as_str().unwrap(), &v["value"]);
        if kind == "small" {
            let system = v["system"].as_str().unwrap();
            let what = if system.starts_with("You name conversations") {
                "title"
            } else {
                "other one-shot"
            };
            let blocks = vec![
                ("instructions", system.to_string()),
                ("person", text_of(&v["asked"])),
            ];
            out.push((
                what.to_string(),
                Said {
                    blocks,
                    marks: vec![],
                },
            ));
            continue;
        }
        let t = talks
            .entry(v["session"].as_str().unwrap().to_string())
            .or_default();
        match kind {
            "start" => t.system = text_of(&v["system"]),
            "tools" => t.tools = v["tools"].as_array().unwrap().iter().map(text_of).collect(),
            "compacted" => t.said.clear(),
            "told" => {
                let text = text_of(&v["text"]);
                t.said.push(match v["part"].as_str().unwrap() {
                    "answers" => ("answers", text),
                    "results" => ("results", text),
                    _ => (part_of(&text), text),
                });
            }
            _ => {
                let mut blocks: Vec<Block> = t.tools.iter().map(|s| ("tools", s.clone())).collect();
                blocks.extend(sections(&t.system));
                blocks.extend(t.said.iter().cloned());
                let starts = |with: &str| t.said.iter().any(|b| b.1.starts_with(with));
                let job = t.said.iter().find_map(|b| job_in(&b.1));
                let what = match job.and_then(|j| j.split_once('-')).map(|(who, _)| who) {
                    _ if starts("You are reviewing a recent conversation") => "memory review",
                    Some(who @ ("helper" | "bot")) => who,
                    _ => "chat",
                };
                out.push((
                    what.to_string(),
                    Said {
                        blocks,
                        marks: vec![],
                    },
                ));
            }
        }
    }
    out
}

// ---- running it ------------------------------------------------------------------

struct Run {
    engine: Engine,
    home: tempfile::TempDir,
    folder: tempfile::TempDir,
    id: String,
}

/// The folder the chat works in.
fn project() -> (tempfile::TempDir, PathBuf) {
    let folder = tempfile::tempdir().unwrap();
    let work = folder.path().join("work");
    std::fs::create_dir_all(work.join("src")).unwrap();
    std::fs::write(
        work.join("AGENTS.md"),
        "# Widget\nThe widget is built with `make`. Keep functions short.\n",
    )
    .unwrap();
    for p in 0..8 {
        let code: String = (0..40)
            .map(|i| {
                format!(
                    "pub fn size_{i}(width: u32) -> u32 {{ width / {} + {i} }} // part {p}\n",
                    i + 1
                )
            })
            .collect();
        std::fs::write(work.join(format!("src/part_{p}.rs")), code).unwrap();
    }
    let notes: String = (1..100)
        .map(|i| format!("{i}. What was measured for the widget on day {i}, with the numbers of all three sizes.\n"))
        .collect();
    std::fs::write(work.join("notes.md"), notes).unwrap();
    std::fs::create_dir(work.join(".git")).unwrap();
    on_branch(&work, "main");
    (folder, work)
}

fn on_branch(work: &Path, name: &str) {
    let head = format!("ref: refs/heads/{name}\n");
    std::fs::write(work.join(".git/HEAD"), head).unwrap();
}

async fn open(home: &Path) -> Engine {
    let engine = Engine::open(Paths::at(home), EngineOptions { scheduler: false })
        .await
        .unwrap();
    // A hosted service is asked nothing without one.
    let key = "fixture".into();
    let key = tessera_core::auth::Credential::ApiKey { key };
    engine.auth().set("made", key).unwrap();
    engine
}

impl Run {
    async fn new(config: &str) -> Run {
        let home = tempfile::tempdir().unwrap();
        let (folder, work) = project();
        std::fs::write(
            home.path().join("config.toml"),
            format!(
                "{config}\n[security]\nsandbox = 'off'\ndefault_permission = 'auto'\n[pricing]\ncatalog = false\n\
                 [tuning.\"*\"]\nsmall = 'off'\ncheck = false\n"
            ),
        )
        .unwrap();
        let engine = open(home.path()).await;
        let bot = json!({"id": "", "name": "Ada", "handle": "ada", "avatar": "", "color": "", "role": "Knows the parts",
            "personality": "Ada is calm.", "instructions": "Ada looks after the parts.",
            "permission": "auto", "tools": "coding", "allowed_tools": [], "own_memory": true, "share_user_profile": true, "can_message": [],
            "knowledge": [], "starters": [], "created_at": 0, "updated_at": 0});
        let bot: Bot = serde_json::from_value(bot).unwrap();
        engine.handle(Request::SaveBot { bot }, None).await.unwrap();
        for (target, content) in [
            (
                MemoryTarget::User,
                "The person builds widgets\n§\nThe person likes short answers",
            ),
            (
                MemoryTarget::Memory,
                "The widget is built with make\n§\nThe notes hold the numbers",
            ),
        ] {
            let content = content.into();
            engine
                .handle(Request::SetMemory { target, content }, None)
                .await
                .unwrap();
        }
        let info: SessionInfo = serde_json::from_value(
            engine
                .handle(
                    Request::CreateSession {
                        cwd: Some(work.display().to_string()),
                        model: None,
                        title: None,
                        bot_id: None,
                        private: false,
                        lean: false,
                    },
                    None,
                )
                .await
                .unwrap(),
        )
        .unwrap();
        Run {
            engine,
            home,
            folder,
            id: info.id,
        }
    }

    async fn ask(&self, r: Request) {
        self.engine.handle(r, None).await.unwrap();
    }

    async fn send(&self, text: &str, delivery: Delivery) {
        self.ask(Request::Send {
            client_id: None,
            voice: None,
            session_id: self.id.clone(),
            content: vec![ContentPart::text(text)],
            delivery,
            attachments: Vec::new(),
        })
        .await;
    }

    async fn rest(&self) {
        tokio::time::sleep(Duration::from_millis(40)).await;
        tokio::time::timeout(Duration::from_secs(60), self.engine.wait_idle(&self.id))
            .await
            .expect("the chat did not come to rest");
    }

    /// Entries that hold a report or a bot's answer.
    async fn reported(&self) -> usize {
        self.entries()
            .await
            .iter()
            .filter(|e| match &e.body {
                EntryBody::User { content, .. } => job_in(&plain_text(content)).is_none(),
                _ => false,
            })
            .count()
    }

    async fn entries(&self) -> Vec<Entry> {
        let v = self
            .engine
            .handle(
                Request::GetSession {
                    session_id: self.id.clone(),
                    since_seq: None,
                },
                None,
            )
            .await
            .unwrap();
        serde_json::from_value::<SessionSnapshot>(v)
            .unwrap()
            .entries
    }

    async fn play(&mut self, turns: &[Turn], dir: &Path) {
        for (i, turn) in turns.iter().enumerate() {
            match &turn.before {
                Some(Act::Goal(goal)) => {
                    self.ask(Request::SetGoal {
                        session_id: self.id.clone(),
                        goal: goal.to_string(),
                        start: false,
                        client_id: None,
                    })
                    .await
                }
                Some(Act::Profile(content)) => {
                    let content = content.to_string();
                    self.ask(Request::SetMemory {
                        target: MemoryTarget::User,
                        content,
                    })
                    .await
                }
                Some(Act::Compact) => {
                    self.ask(Request::Compact {
                        session_id: self.id.clone(),
                        instructions: None,
                    })
                    .await;
                    self.rest().await;
                }
                Some(Act::Back { saved, branch }) => {
                    if let Some(entry) = saved {
                        let state = self.engine.handle(Request::GetMemory, None).await;
                        let state: MemoryState = serde_json::from_value(state.unwrap()).unwrap();
                        self.ask(Request::SetMemory {
                            target: MemoryTarget::Memory,
                            content: format!("{}\n§\n{entry}", state.memory),
                        })
                        .await;
                    }
                    self.engine.shutdown().await;
                    if *branch {
                        let work = self.folder.path().join("work");
                        on_branch(&work, &format!("before-{}", i + 1));
                    }
                    self.engine = open(self.home.path()).await;
                }
                None => {}
            }
            let before = self.reported().await;
            self.send(&turn.says, Delivery::Auto).await;
            if let Some(more) = &turn.meanwhile {
                let paused = tokio::time::timeout(Duration::from_secs(10), async {
                    while !dir.join("paused").exists() {
                        tokio::time::sleep(Duration::from_millis(3)).await;
                    }
                })
                .await;
                assert!(
                    paused.is_ok(),
                    "no pause: {:?}",
                    self.entries().await.last()
                );
                std::fs::remove_file(dir.join("paused")).unwrap();
                self.send(more, Delivery::Steer).await;
                std::fs::write(dir.join("go"), "").unwrap();
            }
            self.rest().await;
            if turn.reports {
                // What a helper or a bot answers comes after a moment of rest.
                for _ in 0..100 {
                    if self.reported().await > before {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(30)).await;
                    advance_reports().await;
                }
                self.rest().await;
            }
        }
    }
}

/// A chat on Tessera's own engine, in one provider's words.
async fn native(kind: &str, jobs: HashMap<String, Job>, turns: &[Turn]) -> Vec<(String, Said)> {
    let dir = tempfile::tempdir().unwrap();
    let model = Arc::new(Model {
        jobs,
        seen: Mutex::default(),
        dir: dir.path().to_path_buf(),
    });
    let app = axum::Router::new()
        .route(
            "/api.openai.com/v1/chat/completions",
            axum::routing::post(answer),
        )
        .route("/v1/messages", axum::routing::post(answer))
        .layer(axum::extract::DefaultBodyLimit::disable())
        .with_state(model.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let at = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let url = match kind {
        "anthropic" => format!("http://{at}"),
        _ => format!("http://{at}/api.openai.com/v1"),
    };
    let mut run = Run::new(&format!(
        "default_model = 'made/m'\n[[provider]]\nid = 'made'\nname = 'Made'\nkind = '{kind}'\nbase_url = '{url}'\ndiscover = false\nparallel = 4\n\
         [[provider.models]]\nid = 'm'\ncontext_window = 400000\nmax_output = 4000\nreasoning = false\n"
    ))
    .await;
    run.play(turns, dir.path()).await;
    std::mem::take(&mut *model.seen.lock())
}

/// The requests of the chat, and a line for each sort nobody sees.
fn chat_of(seen: &[(String, Said)], cache: Cache) -> (Vec<Said>, String) {
    let mut sorts: BTreeMap<&str, Vec<Said>> = BTreeMap::new();
    for (what, said) in seen {
        sorts.entry(what).or_default().push(said.clone());
    }
    let chat = sorts.remove("chat").unwrap_or_default();
    let lines = sorts
        .iter()
        .map(|(what, requests)| {
            let t = tally(requests, cache);
            format!(
                "   beside it: {} × {what}, {} tokens said, {} read anew\n",
                t.requests,
                tokens(t.said),
                tokens(t.fresh)
            )
        })
        .collect();
    (chat, lines)
}

#[tokio::test]
async fn a_long_chat_on_the_native_engine() {
    for (kind, cache) in [("openai_chat", Cache::Prefix), ("anthropic", Cache::Marks)] {
        let (jobs, turns) = made_chat();
        let seen = native(kind, jobs, &turns).await;
        let (chat, small) = chat_of(&seen, cache);
        let t = tally(&chat, cache);
        let text = t.table(&format!("native, {kind}"))
            + &t.texts("reminders")
            + &t.texts("reports")
            + &small;
        report(&format!("native-{kind}"), &text, t.json());
        // Read again from the front only after the compaction, and when the
        // person took something out of their profile.
        assert_eq!(t.breaks.len(), 2, "{:#?}", t.breaks);
        knows(
            &chat,
            &[
                (0, 50, "] The person builds widgets\n"),
                (0, 50, "] The person likes short answers\n"),
                (0, 61, "] The widget is built with make\n"),
                // Saved by the chat itself: after a pause, and after the compaction.
                (
                    10,
                    61,
                    "] The widget's part 8 is built with its own command\n",
                ),
                (
                    30,
                    61,
                    "] The widget's part 28 is built with its own command\n",
                ),
                (
                    49,
                    61,
                    "] The widget's part 48 is built with its own command\n",
                ),
                // By another chat, and by the person.
                (
                    40,
                    61,
                    "] The widget's corners are round, another chat found\n",
                ),
                (
                    50,
                    61,
                    "] The person builds widgets and likes short answers with numbers\n",
                ),
                (56, 61, "] The person writes from a phone\n"),
                // Changed while the chat rested.
                (0, 30, "/work, branch main\n"),
                (10, 50, "/work, branch before-10\n"),
                (40, 50, "/work, branch before-40\n"),
                (49, 61, "/work, branch before-49\n"),
            ],
        );
        assert!(t.requests > TURNS * 3, "{} requests", t.requests);
    }
}

/// A usual chat: loaded again once. Whether something was saved to memory
/// meanwhile or not, its provider finds all it has read before.
#[tokio::test]
async fn a_usual_chat_on_the_native_engine() {
    for (name, saved) in [("nothing new", None), ("one new entry", Some(CORNERS))] {
        let (jobs, turns) = made_chat();
        let seen = native("openai_chat", jobs, &usual(turns, saved)).await;
        let (chat, small) = chat_of(&seen, Cache::Prefix);
        let t = tally(&chat, Cache::Prefix);
        let text = t.table(&format!("native, usual, {name}")) + &small;
        report(
            &format!("native-usual-{}", name.replace(' ', "-")),
            &text,
            t.json(),
        );
        // From the front only after the compaction, and when the person took
        // something out of their profile.
        assert_eq!(t.breaks.len(), 2, "{name}: {:#?}", t.breaks);
        let corners = format!("] {CORNERS}\n");
        if saved.is_some() {
            knows(&chat, &[(40, 61, corners.as_str())]);
        }
    }
}

/// The first request of a turn: 0 is the start, one too many the end.
fn turn(chat: &[Said], n: usize) -> usize {
    let named = format!("(job turn-{n})");
    match n {
        0 => 0,
        n if n > TURNS => chat.len(),
        _ => chat
            .iter()
            .position(|s| s.blocks.iter().any(|b| b.1.contains(&named)))
            .unwrap_or_else(|| panic!("no request of turn {n}")),
    }
}

/// Each of these is in every request from the first request of one turn up to
/// that of another, once, and in no other: what was saved or changed is known
/// from there on, and what the person took out is gone.
fn knows(chat: &[Said], facts: &[(usize, usize, &str)]) {
    for (from, to, text) in facts {
        let (from, to) = (turn(chat, *from), turn(chat, *to));
        for (i, s) in chat.iter().enumerate() {
            let has: usize = s.blocks.iter().map(|b| b.1.matches(text).count()).sum();
            let expected = usize::from((from..to).contains(&i));
            assert_eq!(has, expected, "request {i}: {text}");
        }
    }
}

/// The made chat on Claude Code. Its own instructions and tools are not
/// Tessera's and not counted.
#[cfg(unix)]
async fn on_claude_code() -> Vec<(String, Said)> {
    use std::os::unix::fs::PermissionsExt;
    let (jobs, turns) = made_chat();
    let dir = tempfile::tempdir().unwrap();
    let claude = dir.path().join("claude");
    std::fs::write(&claude, CLAUDE).unwrap();
    std::fs::set_permissions(&claude, std::fs::Permissions::from_mode(0o755)).unwrap();
    std::fs::write(dir.path().join("jobs.json"), jobs_json(&jobs).to_string()).unwrap();
    let mut run = Run::new(&format!(
        "default_model = 'claude-code/opus'\n[[provider]]\nid = 'claude-code'\nname = 'Claude'\nkind = 'claude_code'\nbase_url = '{}'\n[[provider.models]]\nid = 'opus'\n",
        claude.display()
    ))
    .await;
    run.play(&turns, dir.path()).await;
    run.engine.shutdown().await;
    claude_requests(dir.path())
}

#[cfg(unix)]
#[tokio::test]
async fn a_long_chat_on_claude_code() {
    let seen = on_claude_code().await;
    let (chat, small) = chat_of(&seen, Cache::Prefix);
    let t = tally(&chat, Cache::Prefix);
    let text = t.table("Claude Code, Tessera's part")
        + &t.texts("work state")
        + &t.texts("reminders")
        + &t.texts("reports")
        + &small;
    report("claude-code", &text, t.json());
    // The work state comes whole only where the agent can't know it: at the
    // start, after the person's new goal and after each compaction. There it is
    // told at once, for the steps that follow, and with the next message, as
    // the first may have ended with its process.
    let whole: Vec<&str> = t
        .told
        .iter()
        .map(|(_, text)| text.as_str())
        .filter(|text| text.starts_with("[Tessera work state, version"))
        .collect();
    assert_eq!(whole.len(), 6, "{whole:#?}");
    for (at, says) in [
        (
            1,
            "Goal: Ship the widget with a size per window, before Friday",
        ),
        (1, "7. [>] Step 7"),
        (
            2,
            "Goal: Ship the widget with a size per window, before Friday",
        ),
        (2, "10. [x] Step 10"),
        (2, "11. [>] Step 11"),
        (2, "what you changed with `task` since then is newer"),
        (
            3,
            "Goal: Ship the widget with a size per window, before Friday",
        ),
        (3, "11. [>] Step 11"),
        (4, "15. [x] Step 15"),
        (4, "16. [>] Step 16"),
        (4, "Decided in turn 42"),
        (4, "what you changed with `task` since then is newer"),
        // (With what it did itself after the compaction.)
        (5, "16. [x] Step 16"),
        (5, "Decided in turn 42"),
    ] {
        assert!(whole[at].contains(says), "{says} is missing: {}", whole[at]);
    }
    // Read again from the front after the two compactions (the second in the
    // middle of a turn, whose next one has the new instructions) and after
    // each of the person's edits of their profile.
    assert_eq!(t.breaks.len(), 5, "{:#?}", t.breaks);
    // Its memory reaches it with the instructions alone: what was saved since,
    // in the turn that follows a compaction, the person's own edits at once.
    knows(
        &chat,
        &[
            (0, 50, "] The person builds widgets\n"),
            (0, 50, "] The person likes short answers\n"),
            (0, 61, "] The widget is built with make\n"),
            (
                30,
                61,
                "] The widget's part 8 is built with its own command\n",
            ),
            (
                30,
                61,
                "] The widget's part 28 is built with its own command\n",
            ),
            (
                48,
                61,
                "] The widget's corners are round, another chat found\n",
            ),
            (
                50,
                61,
                "] The widget's part 48 is built with its own command\n",
            ),
            (
                50,
                61,
                "] The person builds widgets and likes short answers with numbers\n",
            ),
            (56, 61, "] The person writes from a phone\n"),
        ],
    );
    assert!(t.requests > TURNS * 3, "{} requests", t.requests);
}
