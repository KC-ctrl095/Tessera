//! The text of a request, to the byte: a provider keeps a conversation in its
//! cache only as long as it is sent again exactly as before, so how a request
//! is put together may change, what goes out may not.
use std::sync::Arc;

use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tessera_proto::{
    AssistantPart, ContentPart, Entry, EntryBody, ModelRef, Picture, StopReason, ThinkingLevel,
    Usage,
};

use super::{LlmRequest, Msg, Said, ToolSpec, anthropic, openai_chat, responses};
use crate::config::ReasoningReplay;
use crate::thinking::ChatStyle;

/// The same numbers on every computer and in every version.
struct Dice(u64);

impl Dice {
    fn below(&mut self, n: usize) -> usize {
        self.0 ^= self.0 >> 12;
        self.0 ^= self.0 << 25;
        self.0 ^= self.0 >> 27;
        (self.0.wrapping_mul(0x2545_F491_4F6C_DD1D) >> 33) as usize % n
    }

    fn of<T: Clone>(&mut self, from: &[T]) -> T {
        from[self.below(from.len())].clone()
    }
}

fn text(dice: &mut Dice) -> String {
    let every_sign: String = (0..0x80u8).map(char::from).collect();
    let pieces = [
        "",
        " ",
        "Error: it isn't there",
        "error",
        "plain words, long enough to be looked at eight signs at a time",
        "a \"quoted\" word and a \\ slash",
        "line one\nline two\r\n\ttabbed\n",
        "caf\u{e9} \u{1f33b}\u{2028}\u{2029}\u{7f}\u{80}",
        "\u{0}\u{1}\u{8}\u{c}\u{1f}",
        "1234567\"",
        "12345678\"",
        "\u{e9}\u{e9}\u{e9}\u{e9}\n",
        &every_sign,
        "[picture ",
    ];
    (0..dice.below(4)).map(|_| dice.of(&pieces)).collect()
}

fn arguments(dice: &mut Dice) -> Value {
    let (a, b) = (text(dice), text(dice));
    match dice.below(7) {
        0 => json!({}),
        1 => json!({"path": a, "limit": 5}),
        2 => json!({"__invalid_arguments": a}),
        3 => {
            json!({"z": [1.5e300, -0.0, 0.1, u64::MAX, i64::MIN, null, true, {}], "a": {"b": {"c": a}}})
        }
        4 => json!({a: b, "content": "fn main() {\n    println!(\"hi\");\n}\n"}),
        5 => json!([a, b]),
        _ => json!(a),
    }
}

fn content(dice: &mut Dice) -> Vec<ContentPart> {
    (0..dice.below(4))
        .map(|_| match dice.below(5) {
            0 => ContentPart::Image {
                mime: dice.of(&["image/png", "image/jpeg"]).into(),
                data: Picture::from(dice.of(&[
                    "aGk=",
                    "QUJD",
                    "",
                    &"iVBORw0KGgoAAAAN".repeat(1_250),
                ])),
            },
            _ => ContentPart::text(text(dice)),
        })
        .collect()
}

fn opaque(dice: &mut Dice) -> Option<Value> {
    let said = text(dice);
    match dice.below(7) {
        0 => Some(json!({"provider": anthropic::OPAQUE_TAG, "signature": said})),
        1 => Some(json!({"provider": anthropic::OPAQUE_TAG, "redacted": said})),
        2 => Some(json!({"provider": anthropic::OPAQUE_TAG})),
        3 => Some(
            json!({"provider": responses::OPAQUE_TAG, "item": {"type": "reasoning", "id": said, "summary": []}}),
        ),
        4 => Some(json!({"provider": responses::OPAQUE_TAG})),
        5 => Some(json!({"provider": "another", "item": 1, "signature": said})),
        _ => None,
    }
}

fn message(dice: &mut Dice, n: usize) -> Msg {
    let id = |n: usize| ["call_0_1a2b", "Ab3dE6gH9", "toolu_\"x\"", ""][n % 4].to_string();
    match dice.below(4) {
        0 => Msg::User(content(dice)),
        1 | 2 => {
            let parts = (0..dice.below(5)).map(|_| match dice.below(4) {
                0 => AssistantPart::Thinking {
                    text: text(dice),
                    opaque: opaque(dice),
                },
                1 => AssistantPart::ToolCall {
                    id: id(n),
                    name: dice.of(&["read", "mcp__x__\"y\"", ""]).into(),
                    arguments: arguments(dice),
                },
                _ => AssistantPart::Text { text: text(dice) },
            });
            Msg::Assistant(parts.collect())
        }
        _ => Msg::ToolResult {
            call_id: id(n),
            name: "read".into(),
            content: content(dice),
            is_error: dice.below(3) == 0,
        },
    }
}

fn request(dice: &mut Dice) -> LlmRequest {
    let mut messages: Vec<Msg> = (0..dice.below(12)).map(|n| message(dice, n)).collect();
    if messages.len().is_multiple_of(2) {
        messages = in_a_chat(&messages);
    }
    let tools = (0..dice.below(3)).map(|n| ToolSpec {
        name: format!("tool_{n}"),
        description: text(dice),
        parameters: json!({"type": "object", "properties": {"path": {"type": "string", "description": text(dice)}}, "required": ["path"]}).into(),
    });
    LlmRequest {
        tools: tools.collect(),
        messages,
        model: dice
            .of(&[
                "m\"",
                "gpt-5.5",
                "anthropic/claude-sonnet-5.5",
                "claude-haiku-4-5",
                "claude-opus-4-8",
                "claude-sonnet-5-5",
            ])
            .into(),
        system: text(dice),
        thinking: dice.of(&[
            ThinkingLevel::Auto,
            ThinkingLevel::Off,
            ThinkingLevel::Minimal,
            ThinkingLevel::Low,
            ThinkingLevel::Medium,
            ThinkingLevel::High,
            ThinkingLevel::XHigh,
            ThinkingLevel::Max,
        ]),
        max_output: dice.of(&[None, Some(500), Some(32_000)]),
        cache_key: dice.of(&["", "chat-1", "\"", &"k".repeat(257)]).into(),
        fast: dice.below(2) == 0,
        daybreak: false,
        no_tool_calls: dice.below(3) == 0,
    }
}

/// The same conversation, standing in a chat.
fn in_a_chat(messages: &[Msg]) -> Vec<Msg> {
    let entry = |message: &Msg| Entry {
        client_id: None,
        seq: 0,
        ts: 0,
        body: match message.said() {
            Said::User(content) => EntryBody::User {
                content: content.to_vec(),
                author: None,
            },
            Said::Assistant(content) => EntryBody::Assistant {
                content: content.to_vec(),
                model: ModelRef {
                    provider: "p".into(),
                    model: "m".into(),
                },
                usage: Usage::default(),
                stop: StopReason::ToolUse,
                error: None,
                author: None,
            },
            Said::ToolResult {
                call_id,
                name,
                content,
                is_error,
            } => EntryBody::ToolResult {
                call_id: call_id.into(),
                tool: name.into(),
                content: content.to_vec(),
                is_error,
                artifact: None,
                details: None,
            },
        },
    };
    let entries = Arc::new(messages.iter().map(entry).collect::<Vec<_>>());
    let at = |i| Msg::Entry(entries.clone(), i);
    (0..messages.len()).map(at).collect()
}

/// What a thousand requests of every shape amount to.
fn amount(sent: impl Fn(&mut Dice) -> Vec<u8>) -> String {
    let (mut dice, mut pictures) = (Dice(26), 0);
    let mut hash = Sha256::new();
    // A big picture is put in while the request is sent: here its place counts.
    let big = regex::Regex::new(r"\[picture [^:\]]+:[0-9a-f]{16}").unwrap();
    for _ in 0..1_000 {
        let sent = String::from_utf8(sent(&mut dice)).unwrap();
        let sent = big.replace_all(&sent, "[a big picture]").into_owned();
        pictures += sent.matches("[a big picture]").count();
        hash.update((sent.len() as u64).to_le_bytes());
        hash.update(sent);
    }
    assert!(pictures > 50, "{pictures}");
    let sum = hash.finalize();
    sum.iter().take(12).map(|b| format!("{b:02x}")).collect()
}

fn chat(dice: &mut Dice) -> Vec<u8> {
    let req = request(dice);
    let http = reqwest::Client::new();
    let sampling = crate::profiles::Sampling {
        temperature: Some(0.7),
        top_p: Some(0.8),
        top_k: Some(20),
        ..Default::default()
    };
    let wire = match dice.below(3) {
        0 => openai_chat::Wire::default(),
        n => openai_chat::Wire {
            sampling: openai_chat::sampling_fields(&sampling, openai_chat::Dialect::Llama),
            single_calls: n == 1,
            mistral_ids: true,
        },
    };
    let ep = openai_chat::Endpoint {
        http: &http,
        base_url: dice.of(&[
            "https://api.openai.com/v1/",
            "https://openrouter.ai/api/v1",
            "http://127.0.0.1:1/v1",
        ]),
        headers: &[],
        style: dice.of(&[
            ChatStyle::None,
            ChatStyle::Template {
                toggle: true,
                efforts: true,
            },
            ChatStyle::OpenRouter,
            ChatStyle::Effort,
        ]),
        vision: dice.below(2) == 0,
        replay: dice.of(&[
            ReasoningReplay::All,
            ReasoningReplay::Turn,
            ReasoningReplay::None,
        ]),
        wire: &wire,
    };
    openai_chat::request_json(&ep, &req)
}

fn openai(dice: &mut Dice) -> Vec<u8> {
    let req = request(dice);
    let http = reqwest::Client::new();
    let ep = responses::Endpoint {
        http: &http,
        base_url: "",
        headers: &[],
        reasoning: dice.below(2) == 0,
        vision: dice.below(2) == 0,
        codex: dice.below(2) == 0,
        fast: req.fast,
        cyber: dice.of(&[None, Some("program")]),
        limits: None,
    };
    responses::request_json(&req, &ep)
}

fn claude(dice: &mut Dice) -> Vec<u8> {
    anthropic::request_json(&request(dice), 64_000)
}

#[test]
fn every_request_goes_out_as_it_always_did() {
    // Chat Completions, Responses, Claude: what 0.3.0 sent.
    let then = [
        "cda788031ebc43ce745d461b",
        "3b1499227a4284380f43b10e",
        "eae6e7bbd8f6fbc009e9c41f",
    ];
    assert_eq!([amount(chat), amount(openai), amount(claude)], then);
}
