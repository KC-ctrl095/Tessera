//! Provider-neutral model interface.
//!
//! Adapters translate `LlmRequest` to each wire format and stream back
//! `LlmEvent`s. The conversation is always append-only from the adapter's point
//! of view: history edits happen only at compaction boundaries, which keeps
//! prompt caches warm and satisfies providers that bind reasoning to the exact
//! prefix that produced it.

pub mod anthropic;
mod body;
pub mod local;
mod model_list;
pub mod openai_chat;
pub mod openrouter;
pub(crate) mod pictures;
pub mod responses;
pub mod retry;
mod schema;
pub mod sse;
pub(crate) mod transport;
pub mod window;
#[cfg(test)]
mod wire_tests;

use std::sync::Arc;

pub(crate) use body::words;
pub use schema::Schema;
use serde_json::Value;
use tessera_proto::{
    AssistantPart, ContentPart, Entry, EntryBody, StopReason, ThinkingLevel, Usage,
};
use tokio::sync::mpsc;

/// A message of a request: one of its own, or an entry of the chat. It only
/// points at that: a long conversation isn't copied for every step.
#[derive(Clone)]
pub enum Msg {
    User(Vec<ContentPart>),
    Assistant(Vec<AssistantPart>),
    ToolResult {
        call_id: String,
        name: String,
        content: Vec<ContentPart>,
        is_error: bool,
    },
    /// The entry at this place, as it is.
    Entry(Arc<Vec<Entry>>, usize),
}

/// What a [`Msg`] says, wherever that stands.
#[derive(Debug, Clone, Copy)]
pub enum Said<'a> {
    User(&'a [ContentPart]),
    Assistant(&'a [AssistantPart]),
    ToolResult {
        call_id: &'a str,
        name: &'a str,
        content: &'a [ContentPart],
        is_error: bool,
    },
}

impl std::fmt::Debug for Msg {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        self.said().fmt(f)
    }
}

impl Msg {
    pub fn said(&self) -> Said<'_> {
        match self {
            Self::User(content) => Said::User(content),
            Self::Assistant(content) => Said::Assistant(content),
            Self::ToolResult {
                call_id,
                name,
                content,
                is_error,
            } => Said::ToolResult {
                call_id,
                name,
                content,
                is_error: *is_error,
            },
            Self::Entry(entries, at) => match &entries[*at].body {
                EntryBody::User { content, .. } => Said::User(content),
                EntryBody::Assistant { content, .. } => Said::Assistant(content),
                EntryBody::ToolResult {
                    call_id,
                    tool,
                    content,
                    is_error,
                    ..
                } => Said::ToolResult {
                    call_id,
                    name: tool,
                    content,
                    is_error: *is_error,
                },
                // Neither is a message.
                EntryBody::Compaction { .. } | EntryBody::Notice { .. } => Said::User(&[]),
            },
        }
    }

    /// For changing it: from here on it is one of the request's own.
    pub fn own(&mut self) -> &mut Self {
        if let Self::Entry(..) = self {
            *self = match self.said() {
                Said::User(content) => Self::User(content.to_vec()),
                Said::Assistant(content) => Self::Assistant(content.to_vec()),
                Said::ToolResult {
                    call_id,
                    name,
                    content,
                    is_error,
                } => Self::ToolResult {
                    call_id: call_id.into(),
                    name: name.into(),
                    content: content.to_vec(),
                    is_error,
                },
            };
        }
        self
    }

    /// Leave out its reasoning.
    pub fn drop_thinking(&mut self) {
        let thinks = |p: &AssistantPart| matches!(p, AssistantPart::Thinking { .. });
        if let Said::Assistant(parts) = self.said()
            && parts.iter().any(thinks)
        {
            let rest = parts.iter().filter(|p| !thinks(p));
            *self = Self::Assistant(rest.cloned().collect());
        }
    }
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct ToolSpec {
    pub name: String,
    pub description: String,
    pub parameters: Schema,
}

#[derive(Debug, Clone)]
pub struct LlmRequest {
    pub model: String,
    pub system: String,
    pub messages: Vec<Msg>,
    pub tools: Vec<ToolSpec>,
    pub thinking: ThinkingLevel,
    pub max_output: Option<u64>,
    /// Stable per-conversation key for provider-side prompt caching.
    pub cache_key: String,
    /// Fast mode: priority processing, where the model offers it.
    pub fast: bool,
    /// Per-chat opt-in. OpenAI discovery must confirm access before dispatch.
    pub daybreak: bool,
    /// The model may not call any of `tools` this time (`tool_choice:
    /// none`): they stay listed as before, so the prompt cache holds. Only
    /// set for endpoints known to honour it (see
    /// `Providers::takes_tool_choice_none`).
    pub no_tool_calls: bool,
}

#[derive(Debug, Clone)]
pub enum LlmEvent {
    Text {
        index: u32,
        text: String,
    },
    Thinking {
        index: u32,
        text: String,
    },
    ToolCall {
        index: u32,
        id: String,
        name: String,
        arguments: String,
    },
}

#[derive(Debug, Clone)]
pub struct LlmResponse {
    pub content: Vec<AssistantPart>,
    pub usage: Usage,
    /// The image component of input, already included in usage totals.
    pub image_tokens: Option<u64>,
    pub stop: StopReason,
    /// The provider explicitly ended the reply with a refusal.
    pub refused: bool,
    /// Priority processing applied to this response, not the chat preference.
    pub fast: bool,
    /// An affirmative provider end reason, not just a transport marker.
    /// Unconfirmed streams may still display text but cannot invent calls.
    pub allow_tool_repair: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ErrorKind {
    /// Network hiccup, 5xx, overloaded: retry with backoff.
    Transient,
    RateLimited,
    /// Prompt exceeds the model window: compact and retry.
    ContextOverflow,
    /// The HTTP payload is too large, independently of the context window.
    RequestTooLarge,
    Auth,
    /// An explicit provider safety or policy stop. Never retry or fall back.
    SafetyStop,
    /// Bad request or anything retrying will not fix.
    Fatal,
}

#[derive(Debug, Clone)]
pub struct LlmError {
    pub kind: ErrorKind,
    pub message: String,
    pub(crate) http_status: Option<u16>,
    pub retry_after: Option<std::time::Duration>,
    /// Explicit subscription-plan reset in the error body, not merely a
    /// rate-limit Retry-After header. It has its own longer wait policy.
    pub plan_reset: bool,
    /// Nothing answered at the address (connection refused, no route, no
    /// such host): the server is off rather than failing.
    pub unreachable: bool,
    pub(crate) transport: Option<transport::Failure>,
}

impl std::fmt::Display for LlmError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}
impl std::error::Error for LlmError {}

pub(crate) fn safety_stop_reason(reason: &str) -> bool {
    matches!(
        reason,
        "content_filter" | "refusal" | "safety" | "policy_violation"
    )
}

/// Match provider metadata, not words quoted from the user's request.
pub(crate) fn safety_error(error: &Value) -> bool {
    let is_stop = |s: &str| {
        safety_stop_reason(s)
            || matches!(
                s,
                "content_policy_violation"
                    | "safety_violation"
                    | "content_filter_error"
                    | "safety_error"
                    | "ResponsibleAIPolicyViolation"
                    | "model_refusal"
            )
    };
    [
        Some(error),
        error.get("code"),
        error.get("type"),
        error.pointer("/innererror/code"),
    ]
    .into_iter()
    .flatten()
    .filter_map(Value::as_str)
    .any(is_stop)
}

impl LlmError {
    pub fn new(kind: ErrorKind, message: impl Into<String>) -> Self {
        Self {
            kind,
            message: message.into(),
            http_status: None,
            retry_after: None,
            plan_reset: false,
            unreachable: false,
            transport: None,
        }
    }

    /// The provider answered 401: the credential itself was refused (a
    /// revoked or expired token), unlike 403 (not allowed).
    pub fn is_unauthorized(&self) -> bool {
        self.kind == ErrorKind::Auth && self.message.starts_with("HTTP 401")
    }

    /// The HTTP status it answered with, when it answered.
    pub(crate) fn status(&self) -> Option<u16> {
        self.http_status
    }

    /// The provider answers that it has too much to do right now.
    pub(crate) fn busy(&self) -> bool {
        let text = self.message.to_ascii_lowercase();
        self.kind == ErrorKind::RateLimited
            || self.http_status == Some(529)
            || text.contains("overloaded")
            || text.contains(" busy")
    }

    /// The stream ended without the provider's end-of-reply marker: the
    /// connection dropped mid-reply. Retried, never taken as the answer (a
    /// cut-off tool call would run with half its arguments).
    pub fn cut_off() -> Self {
        Self::new(
            ErrorKind::Transient,
            "the connection closed before the reply finished",
        )
    }

    pub(super) fn invalid_event() -> Self {
        Self::new(
            ErrorKind::Transient,
            "the provider sent invalid stream data",
        )
    }

    /// A permanent rejection of a picture, not a generic bad request.
    pub(crate) fn rejected_picture(&self) -> bool {
        if self.kind != ErrorKind::Fatal
            || !(self.message.starts_with("HTTP 400:")
                || self.message.starts_with("HTTP 415:")
                || self.message.starts_with("HTTP 422:"))
        {
            return false;
        }
        let text = self.message.to_ascii_lowercase();
        (text.contains("image")
            || text.contains("picture")
            || text.contains("jpeg")
            || text.contains("png"))
            && [
                "invalid",
                "unsupported",
                "not support",
                "not a valid",
                "could not",
                "unable",
                "fail",
                "too large",
                "exceed",
                "mismatch",
                "malformed",
                "decode",
            ]
            .iter()
            .any(|token| text.contains(token))
    }

    /// Classify an HTTP error response.
    pub fn from_http(status: u16, body: &str, retry_after: Option<std::time::Duration>) -> Self {
        let lower = body.to_ascii_lowercase();
        let overflow = [
            "context_length_exceeded",
            "maximum context length",
            "prompt is too long",
            "too many tokens",
            "context window",
            "exceeds the context",
            "input is too long",
            "exceed_context_size",
            "exceeds the available context size",
        ]
        .iter()
        .any(|p| lower.contains(p));
        let parsed = serde_json::from_str::<Value>(body).ok();
        let error = parsed.as_ref().map(|v| v.get("error").unwrap_or(v));
        let kind = if error.is_some_and(safety_error) {
            ErrorKind::SafetyStop
        } else if (status == 413 && !overflow)
            || (status == 400
                && !overflow
                && [
                    "request_too_large",
                    "payload_too_large",
                    "request is too large",
                    "request too large",
                    "payload too large",
                    "invalid request size",
                ]
                .iter()
                .any(|p| lower.contains(p)))
        {
            ErrorKind::RequestTooLarge
        } else if overflow {
            ErrorKind::ContextOverflow
        } else if lower.contains(crate::auth::NOT_IN_PLAN) {
            // Not in this ChatGPT plan: waiting and asking again changes nothing.
            ErrorKind::Fatal
        } else {
            match status {
                401 | 403 => ErrorKind::Auth,
                429 => ErrorKind::RateLimited,
                408 | 409 | 425 | 500..=599 => ErrorKind::Transient,
                _ if lower.contains("overloaded") => ErrorKind::Transient,
                _ => ErrorKind::Fatal,
            }
        };
        let mut detail =
            extract_error_message(body).unwrap_or_else(|| crate::util::truncate(body.trim(), 600));
        // Reasons known by their names, which stand beside the message.
        for name in [crate::auth::NOT_IN_PLAN, "missing_codex_entitlement"] {
            if lower.contains(name) && !detail.contains(name) {
                detail.push_str(&format!(" ({name})"));
            }
        }
        // A subscription's usage limit says when it resets (ChatGPT:
        // `resets_in_seconds` or `resets_at`), often hours away.
        let reset = (kind == ErrorKind::RateLimited)
            .then(|| limit_reset(body))
            .flatten();
        let plan_reset = reset.is_some()
            && serde_json::from_str::<Value>(body).ok().is_some_and(|v| {
                v.get("error")
                    .unwrap_or(&v)
                    .get("type")
                    .and_then(Value::as_str)
                    == Some("usage_limit_reached")
            });
        let retry_after = reset.or(retry_after);
        Self {
            kind,
            message: format!("HTTP {status}: {detail}"),
            http_status: Some(status),
            retry_after,
            plan_reset,
            unreachable: false,
            transport: None,
        }
    }

    pub(super) fn with_status(mut self, status: u16) -> Self {
        self.http_status = Some(status);
        self
    }

    /// For listing diagnostics only. `Display` is for the client and may
    /// include the provider's response; never use it for these logs.
    pub(crate) fn listing_diagnostic(&self) -> (Option<u16>, &'static str) {
        let category = match self.kind {
            ErrorKind::Transient => "transient",
            ErrorKind::RateLimited => "rate_limited",
            ErrorKind::ContextOverflow => "context_overflow",
            ErrorKind::RequestTooLarge => "request_too_large",
            ErrorKind::Auth => "auth",
            ErrorKind::SafetyStop => "safety_stop",
            ErrorKind::Fatal => "fatal",
        };
        (self.http_status, category)
    }

    pub fn network(e: reqwest::Error) -> Self {
        Self::network_in(e, false)
    }

    pub(super) fn network_in(e: reqwest::Error, connected: bool) -> Self {
        let failure = transport::Failure::from_reqwest(&e, connected);
        Self {
            unreachable: e.is_connect(),
            transport: Some(failure),
            ..Self::new(ErrorKind::Transient, failure.sentence())
        }
    }
}

/// Provider redirects must not move credentials, prompts or non-loading reads
/// to another endpoint. Model listings log only the discovery diagnostic.
pub(super) fn check_redirect(resp: &reqwest::Response) -> Result<(), LlmError> {
    check_listing_redirect(resp).inspect_err(|error| tracing::warn!("{error}"))
}

pub(super) fn check_listing_redirect(resp: &reqwest::Response) -> Result<(), LlmError> {
    if resp.status().is_redirection() {
        let status = resp.status().as_u16();
        return Err(LlmError::new(
            ErrorKind::Fatal,
            format!(
                "Provider returned HTTP {status} redirect. Tessera does not follow provider redirects. Set the provider address to its final endpoint."
            ),
        ).with_status(status));
    }
    Ok(())
}

/// When a usage limit named in an error body resets, from now.
fn limit_reset(body: &str) -> Option<std::time::Duration> {
    let v: Value = serde_json::from_str(body).ok()?;
    let e = v.get("error").unwrap_or(&v);
    let secs = match e.get("resets_in_seconds").and_then(Value::as_u64) {
        Some(s) => s,
        None => {
            let at = e.get("resets_at").and_then(Value::as_u64)?;
            at.saturating_sub(crate::util::now_ms() / 1000)
        }
    };
    Some(std::time::Duration::from_secs(secs))
}

fn extract_error_message(body: &str) -> Option<String> {
    let v: Value = serde_json::from_str(body).ok()?;
    let e = v.get("error").unwrap_or(&v);
    e.get("message")
        .and_then(Value::as_str)
        .or_else(|| e.as_str())
        .or_else(|| v.get("detail").and_then(Value::as_str))
        .map(str::to_string)
}

/// What a server's `Retry-After` asks for: seconds, or a date (`Wed, 21 Oct
/// 2026 07:28:00 GMT`), at most ten minutes (`retry.rs` cuts it shorter for a
/// chat on the screen).
pub fn retry_after(headers: &reqwest::header::HeaderMap) -> Option<std::time::Duration> {
    let v = headers.get("retry-after")?.to_str().ok()?.trim();
    let secs = v
        .parse::<f64>()
        .ok()
        .or_else(|| {
            let at = time::OffsetDateTime::parse(v, &time::format_description::well_known::Rfc2822)
                .ok()?;
            Some((at - time::OffsetDateTime::now_utc()).as_seconds_f64())
        })
        // "NaN" parses as a number and would panic below.
        .filter(|s| s.is_finite())?;
    Some(std::time::Duration::from_secs_f64(secs.clamp(0.0, 600.0)))
}

pub type EventTx = mpsc::UnboundedSender<LlmEvent>;

/// Accumulates streamed parts into a final assistant message.
#[derive(Default)]
pub struct Assembler {
    parts: Vec<Part>,
    tool_ids: std::collections::HashSet<String>,
}

enum Part {
    Text(String),
    Thinking(String, Option<Value>),
    Tool {
        id: String,
        name: String,
        args: String,
    },
}

impl Assembler {
    pub fn text(&mut self, tx: &EventTx, s: &str) {
        if s.is_empty() {
            return;
        }
        let index = match self.parts.last_mut() {
            Some(Part::Text(t)) => {
                t.push_str(s);
                self.parts.len() - 1
            }
            _ => {
                self.parts.push(Part::Text(s.to_string()));
                self.parts.len() - 1
            }
        };
        let _ = tx.send(LlmEvent::Text {
            index: index as u32,
            text: s.to_string(),
        });
    }

    pub fn thinking(&mut self, tx: &EventTx, s: &str) {
        if s.is_empty() {
            return;
        }
        let index = match self.parts.last_mut() {
            Some(Part::Thinking(t, _)) => {
                t.push_str(s);
                self.parts.len() - 1
            }
            _ => {
                self.parts.push(Part::Thinking(s.to_string(), None));
                self.parts.len() - 1
            }
        };
        let _ = tx.send(LlmEvent::Thinking {
            index: index as u32,
            text: s.to_string(),
        });
    }

    /// Start a new thinking block explicitly (providers with block boundaries).
    pub fn begin_thinking(&mut self) -> usize {
        self.parts.push(Part::Thinking(String::new(), None));
        self.parts.len() - 1
    }

    /// A reasoning block starts, told to clients at once: models whose
    /// reasoning is hidden (or summarised late) can think for minutes, and
    /// "Thinking · 4m" reads very differently from a silent chat.
    pub fn begin_thinking_shown(&mut self, tx: &EventTx) -> usize {
        let index = self.begin_thinking();
        let _ = tx.send(LlmEvent::Thinking {
            index: index as u32,
            text: String::new(),
        });
        index
    }

    /// Append to a specific thinking block.
    pub fn thinking_at(&mut self, tx: &EventTx, index: usize, s: &str) {
        if let Some(Part::Thinking(t, _)) = self.parts.get_mut(index) {
            t.push_str(s);
            let _ = tx.send(LlmEvent::Thinking {
                index: index as u32,
                text: s.to_string(),
            });
        }
    }

    pub fn set_opaque_at(&mut self, index: usize, opaque: Value) {
        if let Some(Part::Thinking(_, o)) = self.parts.get_mut(index) {
            *o = Some(opaque);
        }
    }

    /// Start a new text block explicitly; returns its index.
    pub fn begin_text(&mut self) -> usize {
        self.parts.push(Part::Text(String::new()));
        self.parts.len() - 1
    }

    pub fn text_at(&mut self, tx: &EventTx, index: usize, s: &str) {
        if let Some(Part::Text(t)) = self.parts.get_mut(index) {
            t.push_str(s);
            let _ = tx.send(LlmEvent::Text {
                index: index as u32,
                text: s.to_string(),
            });
        }
    }

    pub fn thinking_into_last(&mut self, tx: &EventTx, s: &str) {
        if let Some(Part::Thinking(t, _)) = self.parts.last_mut() {
            t.push_str(s);
            let index = self.parts.len() - 1;
            let _ = tx.send(LlmEvent::Thinking {
                index: index as u32,
                text: s.to_string(),
            });
        } else {
            self.thinking(tx, s);
        }
    }

    /// Attach opaque replay data to the most recent thinking block, creating
    /// an empty one when the provider sent none (e.g. hidden reasoning).
    pub fn set_thinking_opaque(&mut self, opaque: Value) {
        if let Some(Part::Thinking(_, o)) = self.parts.last_mut() {
            *o = Some(opaque);
        } else {
            self.parts.push(Part::Thinking(String::new(), Some(opaque)));
        }
    }

    pub fn push_opaque_thinking(&mut self, text: String, opaque: Value) {
        self.parts.push(Part::Thinking(text, Some(opaque)));
    }

    /// Begin a tool call; returns its part index.
    pub fn tool_start(&mut self, tx: &EventTx, id: &str, name: &str) -> usize {
        let mut id = id.to_string();
        unique_tool_id(&mut id, &mut self.tool_ids);
        self.parts.push(Part::Tool {
            id: id.clone(),
            name: name.to_string(),
            args: String::new(),
        });
        let index = self.parts.len() - 1;
        let _ = tx.send(LlmEvent::ToolCall {
            index: index as u32,
            id,
            name: name.into(),
            arguments: String::new(),
        });
        index
    }

    pub fn tool_args(&mut self, tx: &EventTx, index: usize, delta: &str) {
        if let Some(Part::Tool { id, name, args }) = self.parts.get_mut(index) {
            args.push_str(delta);
            let _ = tx.send(LlmEvent::ToolCall {
                index: index as u32,
                id: id.clone(),
                name: name.clone(),
                arguments: delta.to_string(),
            });
        }
    }

    pub fn tool_set_args(&mut self, index: usize, full: &str) {
        if let Some(Part::Tool { args, .. }) = self.parts.get_mut(index) {
            *args = full.to_string();
        }
    }

    pub fn has_tool_calls(&self) -> bool {
        self.parts.iter().any(|p| matches!(p, Part::Tool { .. }))
    }

    pub fn finish(self) -> Vec<AssistantPart> {
        let mut out = Vec::new();
        for p in self.parts {
            match p {
                Part::Text(t) => {
                    if !t.is_empty() {
                        out.push(AssistantPart::Text { text: t });
                    }
                }
                Part::Thinking(t, opaque) => {
                    if !t.is_empty() || opaque.is_some() {
                        out.push(AssistantPart::Thinking { text: t, opaque });
                    }
                }
                Part::Tool { id, name, args } => {
                    let arguments = parse_tool_args(&args);
                    out.push(AssistantPart::ToolCall {
                        id,
                        name,
                        arguments,
                    });
                }
            }
        }
        out
    }
}

/// Keep a provider ID when it is usable, but never bind two calls to it.
pub(crate) fn unique_tool_id(id: &mut String, seen: &mut std::collections::HashSet<String>) {
    if id.is_empty() || !seen.insert(id.clone()) {
        loop {
            *id = format!("call_{}", crate::util::new_id());
            if seen.insert(id.clone()) {
                break;
            }
        }
    }
}

/// Parse streamed tool arguments. Invalid JSON is preserved under a marker key
/// so the tool layer can report a precise error to the model instead of
/// silently running with wrong input.
pub fn parse_tool_args(raw: &str) -> Value {
    let raw = raw.trim();
    if raw.is_empty() {
        return Value::Object(Default::default());
    }
    match serde_json::from_str::<Value>(raw) {
        Ok(v @ Value::Object(_)) => v,
        Ok(other) => serde_json::json!({ "__invalid_arguments": other.to_string() }),
        Err(_) => serde_json::json!({ "__invalid_arguments": raw }),
    }
}

/// Split `<think>…</think>` spans out of content for servers that inline
/// reasoning into the text stream.
#[derive(Default)]
pub struct ThinkTagSplitter {
    in_think: bool,
    pending: String,
    seen_text: bool,
}

impl ThinkTagSplitter {
    pub fn feed(&mut self, asm: &mut Assembler, tx: &EventTx, chunk: &str) {
        self.pending.push_str(chunk);
        loop {
            if self.in_think {
                if let Some(end) = self.pending.find("</think>") {
                    let t = self.pending[..end].to_string();
                    asm.thinking(tx, &t);
                    self.pending.drain(..end + "</think>".len());
                    self.in_think = false;
                    continue;
                }
                let keep = partial_suffix(&self.pending, "</think>");
                let emit = self.pending[..self.pending.len() - keep].to_string();
                asm.thinking(tx, &emit);
                self.pending.drain(..self.pending.len() - keep);
                return;
            }
            // Only a leading <think> (possibly after whitespace) opens a block.
            if !self.seen_text {
                let trimmed = self.pending.trim_start();
                if trimmed.starts_with("<think>") {
                    let start = self.pending.len() - trimmed.len();
                    self.pending.drain(..start + "<think>".len());
                    self.in_think = true;
                    continue;
                }
                if "<think>".starts_with(trimmed) && !trimmed.is_empty() || trimmed.is_empty() {
                    return; // wait for more
                }
            }
            self.seen_text = true;
            let t = std::mem::take(&mut self.pending);
            asm.text(tx, &t);
            return;
        }
    }

    pub fn flush(&mut self, asm: &mut Assembler, tx: &EventTx) {
        let t = std::mem::take(&mut self.pending);
        if self.in_think {
            asm.thinking(tx, &t);
        } else {
            asm.text(tx, &t);
        }
    }
}

fn partial_suffix(s: &str, pat: &str) -> usize {
    (1..pat.len())
        .rev()
        .find(|&n| {
            s.len() >= n && s.is_char_boundary(s.len() - n) && pat.starts_with(&s[s.len() - n..])
        })
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn usage_limits_say_when_they_reset() {
        let body = r#"{"error": {"type": "usage_limit_reached", "message": "You've hit your usage limit.", "resets_in_seconds": 7380}}"#;
        let e = LlmError::from_http(429, body, Some(std::time::Duration::from_secs(30)));
        assert_eq!(e.kind, ErrorKind::RateLimited);
        assert_eq!(e.retry_after, Some(std::time::Duration::from_secs(7380)));
        assert!(e.plan_reset);
        let e = LlmError::from_http(429, "slow down", Some(std::time::Duration::from_secs(3600)));
        assert!(!e.plan_reset, "a header is not a subscription reset");
        let e = LlmError::from_http(429, r#"{"error":{"resets_in_seconds":3600}}"#, None);
        assert!(
            !e.plan_reset,
            "a reset duration without a plan type is not a plan reset"
        );
        let at = crate::util::now_ms() / 1000 + 600;
        let body = format!(r#"{{"error": {{"type": "usage_limit_reached", "resets_at": {at}}}}}"#);
        let w = LlmError::from_http(429, &body, None)
            .retry_after
            .unwrap()
            .as_secs();
        assert!((598..=600).contains(&w), "{w}");
        // Other errors keep the header's hint.
        let e = LlmError::from_http(503, body.as_str(), Some(std::time::Duration::from_secs(3)));
        assert_eq!(e.retry_after, Some(std::time::Duration::from_secs(3)));
        assert!(!e.plan_reset);
    }

    #[test]
    fn retry_after_takes_seconds_or_a_date_and_never_panics() {
        let ra = |v: &str| {
            let mut h = reqwest::header::HeaderMap::new();
            h.insert("retry-after", v.parse().unwrap());
            retry_after(&h)
        };
        let secs = std::time::Duration::from_secs;
        assert_eq!(ra("7"), Some(secs(7)));
        assert_eq!(ra(" 2.5 "), Some(std::time::Duration::from_millis(2500)));
        assert_eq!(ra("0"), Some(secs(0)));
        assert_eq!(ra("-4"), Some(secs(0)));
        assert_eq!(ra("400"), Some(secs(400)));
        assert_eq!(ra("99999"), Some(secs(600)));
        // A date in the future, in the past, and something else.
        let fmt = time::format_description::well_known::Rfc2822;
        let soon = (time::OffsetDateTime::now_utc() + time::Duration::seconds(45))
            .format(&fmt)
            .unwrap()
            .replace("+0000", "GMT");
        let w = ra(&soon).unwrap().as_secs();
        assert!((43..=45).contains(&w), "{soon}: {w}");
        assert_eq!(ra("Wed, 21 Oct 2015 07:28:00 GMT"), Some(secs(0)));
        assert_eq!(ra("soon"), None);
        assert_eq!(ra("NaN"), None);
        assert_eq!(ra("inf"), None);
        assert_eq!(retry_after(&reqwest::header::HeaderMap::new()), None);
    }

    #[test]
    fn think_tags_are_split() {
        let (tx, _rx) = mpsc::unbounded_channel();
        let mut asm = Assembler::default();
        let mut sp = ThinkTagSplitter::default();
        for chunk in [
            "<th",
            "ink>plan",
            "ning</thi",
            "nk>\n\nHello ",
            "<think>not thinking</think>",
        ] {
            sp.feed(&mut asm, &tx, chunk);
        }
        sp.flush(&mut asm, &tx);
        let parts = asm.finish();
        assert_eq!(parts.len(), 2);
        assert!(matches!(&parts[0], AssistantPart::Thinking { text, .. } if text == "planning"));
        assert!(
            matches!(&parts[1], AssistantPart::Text { text } if text.contains("Hello") && text.contains("<think>not"))
        );
    }

    #[test]
    fn error_classification() {
        assert_eq!(
            LlmError::from_http(
                400,
                r#"{"error":{"message":"This model's maximum context length is 8192"}}"#,
                None
            )
            .kind,
            ErrorKind::ContextOverflow
        );
        assert_eq!(
            LlmError::from_http(529, "overloaded", None).kind,
            ErrorKind::Transient
        );
        assert_eq!(LlmError::from_http(401, "", None).kind, ErrorKind::Auth);
        assert_eq!(LlmError::from_http(400, "bad", None).kind, ErrorKind::Fatal);
        for (status, body) in [(413, "Invalid request size"), (400, "request_too_large")] {
            let error = LlmError::from_http(status, body, None);
            assert_eq!(error.kind, ErrorKind::RequestTooLarge);
            assert!(!error.rejected_picture());
        }
        assert!(
            LlmError::from_http(400, "Invalid image: could not decode it", None).rejected_picture()
        );
    }

    #[tokio::test]
    async fn malformed_event_prevents_a_complete_reply_even_with_terminal_marker() {
        let request = LlmRequest {
            model: "fixture".into(),
            system: String::new(),
            messages: vec![],
            tools: vec![],
            thinking: ThinkingLevel::Off,
            max_output: None,
            cache_key: String::new(),
            fast: false,
            daybreak: false,
            no_tool_calls: false,
        };
        let http = reqwest::Client::new();
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let cancel = tokio_util::sync::CancellationToken::new();
        for (protocol, tail) in [
            (
                "chat",
                "data: {\"choices\":[{\"finish_reason\":\"stop\"}]}\n\ndata: [DONE]\n\n",
            ),
            (
                "messages",
                "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"}}\n\ndata: {\"type\":\"message_stop\"}\n\n",
            ),
            (
                "responses",
                "data: {\"type\":\"response.completed\",\"response\":{\"status\":\"completed\"}}\n\n",
            ),
        ] {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let base = format!("http://{}", listener.local_addr().unwrap());
            let app = axum::Router::new().fallback(move || async move {
                (
                    [("content-type", "text/event-stream")],
                    format!("data: {{\n\n{tail}"),
                )
            });
            let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let result = match protocol {
                "chat" => {
                    openai_chat::stream(
                        &openai_chat::Endpoint {
                            http: &http,
                            base_url: &base,
                            headers: &[],
                            style: crate::thinking::ChatStyle::None,
                            vision: false,
                            replay: crate::config::ReasoningReplay::All,
                            wire: &Default::default(),
                        },
                        &request,
                        &tx,
                        &cancel,
                    )
                    .await
                }
                "messages" => {
                    anthropic::stream(
                        &anthropic::Endpoint {
                            http: &http,
                            base_url: &base,
                            headers: &[],
                            max_output: 100,
                        },
                        &request,
                        &tx,
                        &cancel,
                    )
                    .await
                }
                _ => {
                    responses::stream(
                        &responses::Endpoint {
                            http: &http,
                            base_url: &base,
                            headers: &[],
                            reasoning: false,
                            vision: false,
                            codex: false,
                            fast: false,
                            cyber: None,
                            limits: None,
                        },
                        &request,
                        &tx,
                        &cancel,
                    )
                    .await
                }
            };
            server.abort();
            assert!(result.is_err(), "{protocol}: {result:?}");
        }
    }

    #[test]
    fn invalid_args_are_flagged() {
        assert!(
            parse_tool_args("{\"a\":")
                .get("__invalid_arguments")
                .is_some()
        );
        assert_eq!(parse_tool_args("")["x"], Value::Null);
    }
}
