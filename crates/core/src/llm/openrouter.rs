//! OpenRouter's additions to the Chat Completions body: prompt caching for
//! the models that need markers, and sticky routing for a conversation.
//!
//! OpenAI, DeepSeek, Grok and Gemini 2.5+ cache prompts by themselves.
//! Claude caches only where the request marks it: without markers every
//! step of a tool loop pays full price for the whole history (Anthropic's
//! own API gets the same markers in `anthropic.rs`).

use serde_json::{Value, json};

/// Whether `base_url` is OpenRouter.
pub fn is_openrouter(base_url: &str) -> bool {
    base_url.contains("openrouter.ai")
}

/// Claude models (`anthropic/claude-…`) cache only with explicit markers.
fn needs_markers(model: &str) -> bool {
    let m = model.to_ascii_lowercase();
    m.starts_with("anthropic/") || m.starts_with("~anthropic/") || m.contains("claude")
}

/// Add caching to a request of `openai_chat`. Whether its system prompt gets a
/// mark too.
///
/// For Claude: a breakpoint on the system prompt (which, with the tools
/// before it, never changes in a session) and the automatic one that
/// follows the end of the conversation (a tool message can't carry a
/// marker of its own; OpenRouter places it on every Claude host). The
/// `session_id` (`cache_key`, the chat's id) keeps the conversation on the
/// provider that holds its cache, for every model.
pub fn add_caching(body: &mut Value, model: &str, session: &str) -> bool {
    if !session.is_empty() && session.len() <= 256 {
        body["session_id"] = json!(session);
    }
    let marked = needs_markers(model);
    if marked {
        body["cache_control"] = json!({"type": "ephemeral"});
    }
    marked
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A small conversation as OpenRouter gets it.
    fn sent(system: &str, model: &str, session: &str) -> Value {
        use super::super::{LlmRequest, Msg, openai_chat};
        use tessera_proto::{AssistantPart, ContentPart, ThinkingLevel};
        let req = LlmRequest {
            model: model.into(),
            system: system.into(),
            messages: vec![
                Msg::User(vec![ContentPart::text("hi")]),
                Msg::Assistant(vec![AssistantPart::ToolCall {
                    id: "c1".into(),
                    name: "read".into(),
                    arguments: json!({}),
                }]),
                Msg::ToolResult {
                    call_id: "c1".into(),
                    name: "read".into(),
                    content: vec![ContentPart::text("data")],
                    is_error: false,
                },
            ],
            tools: vec![],
            thinking: ThinkingLevel::Auto,
            max_output: None,
            cache_key: session.into(),
            fast: false,
            daybreak: false,
            no_tool_calls: false,
        };
        let ep = openai_chat::Endpoint {
            http: &reqwest::Client::new(),
            base_url: "https://openrouter.ai/api/v1",
            headers: &[],
            style: crate::thinking::ChatStyle::OpenRouter,
            vision: false,
            replay: Default::default(),
            wire: &Default::default(),
        };
        openai_chat::request_body(&ep, &req)
    }

    #[test]
    fn claude_gets_a_system_breakpoint_and_the_automatic_one() {
        let b = sent("You are helpful.", "anthropic/claude-sonnet-5.5", "sess-1");
        assert_eq!(
            b["messages"][0]["content"],
            json!([{"type": "text", "text": "You are helpful.", "cache_control": {"type": "ephemeral"}}])
        );
        assert_eq!(b["cache_control"], json!({"type": "ephemeral"}));
        assert_eq!(b["session_id"], "sess-1");
        // The conversation itself is untouched (a tool message stays a string).
        assert_eq!(b["messages"][3]["content"], "data");
        assert_eq!(b["messages"][1]["content"], "hi");
    }

    #[test]
    fn models_that_cache_by_themselves_only_get_the_session() {
        for model in [
            "openai/gpt-6.1",
            "google/gemini-3-pro",
            "deepseek/deepseek-v3.2",
        ] {
            let b = sent("You are helpful.", model, "sess-1");
            assert_eq!(b["messages"][0]["content"], "You are helpful.", "{model}");
            assert!(b.get("cache_control").is_none(), "{model}");
            assert_eq!(b["session_id"], "sess-1");
        }
        // No usable session id: nothing added.
        let b = sent("You are helpful.", "openai/gpt-6.1", "");
        assert!(b.get("session_id").is_none());
    }

    #[test]
    fn usage_counts_cache_reads_and_writes_apart() {
        let u = super::super::openai_chat::parse_usage(&json!({
            "prompt_tokens": 10_000, "completion_tokens": 60,
            "prompt_tokens_details": {"cached_tokens": 8_000, "cache_write_tokens": 1_500}
        }));
        assert_eq!(
            (u.input, u.cache_read, u.cache_write, u.output),
            (500, 8_000, 1_500, 60)
        );
    }

    #[test]
    fn an_empty_system_prompt_gets_no_marker() {
        let b = sent("", "anthropic/claude-opus-5.5", "s");
        assert_eq!(b["messages"][0]["content"], "");
        assert_eq!(b["cache_control"], json!({"type": "ephemeral"}));
    }
}
