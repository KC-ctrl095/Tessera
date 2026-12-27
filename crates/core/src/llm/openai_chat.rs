//! OpenAI Chat Completions wire format — llama.cpp, Ollama, LM Studio, vLLM,
//! OpenRouter, Groq, DeepSeek, Gemini's compatibility endpoint, and more.

use std::borrow::Cow;

use serde::ser::{Serialize, SerializeSeq, Serializer};
use serde_json::value::RawValue;
use serde_json::{Value, json};
use tessera_proto::{AssistantPart, ContentPart, StopReason, ThinkingLevel, Usage};
use tokio_util::sync::CancellationToken;

use super::body::{image_data_url, words};
use super::sse::SseReader;
use super::{
    Assembler, ErrorKind, EventTx, LlmError, LlmRequest, LlmResponse, Msg, Said, ThinkTagSplitter,
};

pub struct Endpoint<'a> {
    pub http: &'a reqwest::Client,
    pub base_url: &'a str,
    pub headers: &'a [(String, String)],
    pub style: crate::thinking::ChatStyle,
    pub vision: bool,
    pub replay: crate::config::ReasoningReplay,
    /// What the model's profile adds (see `profiles.rs`).
    pub wire: &'a Wire,
}

/// What a request carries beside the conversation for a model's profile.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Wire {
    /// Sampling values, under the names this server takes.
    pub sampling: Vec<(&'static str, Value)>,
    /// One tool call per reply (`parallel_tool_calls: false`).
    pub single_calls: bool,
    /// Tool call ids as 9 letters and digits (Mistral's templates refuse others).
    pub mistral_ids: bool,
}

/// Which sampling fields a server takes beyond OpenAI's own.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Dialect {
    /// llama.cpp: `top_k`, `min_p`, `repeat_penalty`.
    Llama,
    /// vLLM, SGLang and OpenRouter: `top_k`, `min_p`, `repetition_penalty`.
    Extended,
    /// LM Studio: `top_k`, `repeat_penalty`.
    LmStudio,
    /// Anything else (Ollama's `/v1`, other hosted APIs): `temperature`,
    /// `top_p` and `presence_penalty` only, which every one takes.
    Standard,
}

/// `s` as request fields for a server of `dialect` (values it can't take
/// are left out rather than risk a refused request).
pub fn sampling_fields(
    s: &crate::profiles::Sampling,
    dialect: Dialect,
) -> Vec<(&'static str, Value)> {
    let mut out: Vec<(&'static str, Value)> = Vec::new();
    let mut put = |k: &'static str, v: Option<Value>| {
        if let Some(v) = v {
            out.push((k, v));
        }
    };
    put("temperature", s.temperature.map(Value::from));
    put("top_p", s.top_p.map(Value::from));
    put("presence_penalty", s.presence_penalty.map(Value::from));
    let (top_k, min_p, repeat) = match dialect {
        Dialect::Llama => (true, true, Some("repeat_penalty")),
        Dialect::Extended => (true, true, Some("repetition_penalty")),
        Dialect::LmStudio => (true, false, Some("repeat_penalty")),
        Dialect::Standard => (false, false, None),
    };
    if top_k {
        put("top_k", s.top_k.map(Value::from));
    }
    if min_p {
        put("min_p", s.min_p.map(Value::from));
    }
    if let Some(k) = repeat {
        put(k, s.repetition_penalty.map(Value::from));
    }
    out
}

/// The request as it goes out.
pub(super) fn request_json(ep: &Endpoint<'_>, req: &LlmRequest) -> Vec<u8> {
    let mut body = json!({
        "model": req.model,
        "stream": true,
        "stream_options": {"include_usage": true},
    });
    if !req.tools.is_empty() {
        body["parallel_tool_calls"] = Value::Bool(!ep.wire.single_calls);
        if req.no_tool_calls {
            body["tool_choice"] = json!("none");
        }
    }
    if let Some(max) = req.max_output {
        body["max_tokens"] = json!(max);
    }
    apply_thinking(&mut body, req.thinking, ep.style);
    for (k, v) in &ep.wire.sampling {
        body[*k] = v.clone();
    }
    let mut marked = false;
    if super::openrouter::is_openrouter(ep.base_url) {
        marked = super::openrouter::add_caching(&mut body, &req.model, &req.cache_key);
    } else if ep.base_url.trim_end_matches('/') == "https://api.openai.com/v1" {
        // Route this chat to its cached prefix, as on the Responses API.
        // Compatible servers may reject fields they do not implement.
        body["prompt_cache_key"] = json!(req.cache_key);
    }
    let messages = Messages { ep, req, marked };
    let tools = (!req.tools.is_empty()).then(|| Vec::from_iter(req.tools.iter().map(Tool::from)));
    super::body::json(&body, ("messages", messages), tools)
}

/// [`request_json`], to look into.
#[cfg(test)]
pub(crate) fn request_body(ep: &Endpoint<'_>, req: &LlmRequest) -> Value {
    serde_json::from_slice(&request_json(ep, req)).unwrap()
}

pub async fn stream(
    ep: &Endpoint<'_>,
    req: &LlmRequest,
    tx: &EventTx,
    cancel: &CancellationToken,
) -> Result<LlmResponse, LlmError> {
    let json = request_json(ep, req);
    let url = format!("{}/chat/completions", ep.base_url.trim_end_matches('/'));
    let mut rb = super::body::post(ep.http.post(&url), json, &req.messages);
    for (k, v) in ep.headers {
        rb = rb.header(k, v);
    }
    let resp = tokio::select! {
        r = rb.send() => r.map_err(LlmError::network)?,
        _ = cancel.cancelled() => return Ok(aborted(Assembler::default())),
    };
    super::check_redirect(&resp)?;
    if !resp.status().is_success() {
        let status = resp.status().as_u16();
        let ra = super::retry_after(resp.headers());
        let text = resp.text().await.unwrap_or_default();
        return Err(LlmError::from_http(status, &text, ra));
    }

    let mut reader = SseReader::new(resp);
    let mut asm = Assembler::default();
    let mut splitter = ThinkTagSplitter::default();
    // Chat Completions identifies tool calls by `index`; map to assembler slots.
    let mut tool_slots: Vec<(u64, usize)> = Vec::new();
    // Calls by id, for servers that leave out `index`.
    let mut slot_ids: Vec<(String, u64)> = Vec::new();
    let mut usage = Usage::default();
    let mut image_tokens = None;
    let mut fast = false;
    let mut finish: Option<String> = None;
    let mut invalid_finish = false;
    let mut refused = false;
    let mut done = false;

    loop {
        let ev = tokio::select! {
            ev = reader.next() => match ev {
                Err(_) if refused => break,
                other => other?,
            },
            _ = cancel.cancelled() => { splitter.flush(&mut asm, tx); return Ok(aborted(asm)); }
        };
        let Some(ev) = ev else { break };
        let data = ev.data.trim();
        if data == "[DONE]" {
            done = true;
            break;
        }
        if ev.data.is_empty() {
            continue; // An event name alone carries no provider data.
        }
        let chunk = match serde_json::from_str::<Value>(data) {
            Ok(v) if v.is_object() => v,
            _ if refused => break,
            _ => return Err(LlmError::invalid_event()),
        };
        if let Some(err) = chunk.get("error") {
            if refused {
                break;
            }
            let status = err.get("code").and_then(Value::as_u64).unwrap_or(500) as u16;
            return Err(LlmError::from_http(status, &chunk.to_string(), None));
        }
        if let Some(tier) = chunk["service_tier"].as_str() {
            fast = tier == "priority";
        }
        if let Some(u) = chunk.get("usage").filter(|u| !u.is_null()) {
            usage = parse_usage(u);
            image_tokens = u
                .pointer("/prompt_tokens_details/image_tokens")
                .and_then(Value::as_u64);
        }
        let Some(choice) = chunk.get("choices").and_then(|c| c.get(0)) else {
            continue;
        };
        if let Some(reason) = choice.get("finish_reason") {
            if let Some(fr) = reason.as_str() {
                refused |= super::safety_stop_reason(fr);
                finish = Some(fr.to_string());
            } else if !reason.is_null() {
                invalid_finish = true;
            }
        }
        let Some(delta) = choice.get("delta") else {
            continue;
        };
        refused |= delta
            .get("refusal")
            .and_then(Value::as_str)
            .is_some_and(|r| !r.is_empty());
        for key in ["reasoning_content", "reasoning"] {
            if let Some(r) = delta.get(key).and_then(Value::as_str) {
                asm.thinking(tx, r);
            }
        }
        if let Some(c) = delta.get("content").and_then(Value::as_str) {
            splitter.feed(&mut asm, tx, c);
        }
        if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
            splitter.flush(&mut asm, tx);
            for (pos, call) in calls.iter().enumerate() {
                let id = call.get("id").and_then(Value::as_str).unwrap_or("");
                let idx = match call.get("index").and_then(Value::as_u64) {
                    Some(i) => i,
                    // No index (some servers send each call in its own
                    // chunk): a new id starts a new call, pieces without one
                    // continue the latest.
                    None if !id.is_empty() => match slot_ids.iter().find(|(s, _)| s == id) {
                        Some((_, i)) => *i,
                        None => NO_INDEX + slot_ids.len() as u64,
                    },
                    None => tool_slots.last().map_or(pos as u64, |(i, _)| *i),
                };
                let f = call.get("function");
                let slot = match tool_slots.iter().find(|(i, _)| *i == idx) {
                    Some((_, s)) => *s,
                    None => {
                        let name = f
                            .and_then(|f| f.get("name"))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let s = asm.tool_start(tx, id, name);
                        tool_slots.push((idx, s));
                        if !id.is_empty() {
                            slot_ids.push((id.to_string(), idx));
                        }
                        s
                    }
                };
                if let Some(args) = f.and_then(|f| f.get("arguments")).and_then(Value::as_str) {
                    asm.tool_args(tx, slot, args);
                }
            }
        }
    }
    // Servers end with a finish reason, `[DONE]`, or both; neither means
    // the connection dropped mid-reply.
    if !refused && !done && finish.is_none() {
        return Err(LlmError::cut_off());
    }
    splitter.flush(&mut asm, tx);
    let has_tools = asm.has_tool_calls();
    let allow_tool_repair = !refused
        && !invalid_finish
        && matches!(
            finish.as_deref(),
            Some("stop" | "tool_calls" | "function_call")
        );
    let stop = match finish.as_deref().filter(|_| !invalid_finish) {
        _ if refused => StopReason::Error,
        Some("length") => StopReason::Length,
        // Only known complete stops authorize repair. A DONE-only stream
        // still returns its text, but is not proof that tool arguments ended.
        Some("stop" | "tool_calls" | "function_call") => {
            if has_tools {
                StopReason::ToolUse
            } else {
                StopReason::Stop
            }
        }
        Some(_) => StopReason::Error,
        None if !invalid_finish => {
            if has_tools {
                StopReason::ToolUse
            } else {
                StopReason::Stop
            }
        }
        None => StopReason::Error,
    };
    Ok(LlmResponse {
        content: asm.finish(),
        usage,
        image_tokens,
        stop,
        refused,
        fast,
        allow_tool_repair,
    })
}

fn aborted(asm: Assembler) -> LlmResponse {
    LlmResponse {
        content: asm.finish(),
        usage: Usage::default(),
        image_tokens: None,
        stop: StopReason::Aborted,
        refused: false,
        fast: false,
        allow_tool_repair: false,
    }
}

pub(super) fn parse_usage(u: &Value) -> Usage {
    let prompt = u.get("prompt_tokens").and_then(Value::as_u64).unwrap_or(0);
    let detail = |k: &str| {
        u.get("prompt_tokens_details")
            .and_then(|d| d.get(k))
            .and_then(Value::as_u64)
            .unwrap_or(0)
    };
    // `prompt_tokens` counts all of them; OpenRouter also says what was
    // written to the cache (billed above the input price for Claude).
    let (cached, written) = (detail("cached_tokens"), detail("cache_write_tokens"));
    Usage {
        input: prompt.saturating_sub(cached).saturating_sub(written),
        output: u
            .get("completion_tokens")
            .and_then(Value::as_u64)
            .unwrap_or(0),
        cache_read: cached,
        cache_write: written,
        cost_usd: None,
    }
}

/// A message as it is sent.
#[derive(serde::Serialize)]
struct Sent<'a> {
    content: Option<Content<'a>>,
    #[serde(skip_serializing_if = "str::is_empty")]
    reasoning_content: Cow<'a, str>,
    role: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool_call_id: Option<Cow<'a, str>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    tool_calls: Vec<Call<'a>>,
}

#[derive(serde::Serialize)]
#[serde(untagged)]
enum Content<'a> {
    Text(Cow<'a, str>),
    Parts(Vec<Part<'a>>),
}

#[derive(serde::Serialize)]
#[serde(untagged)]
enum Part<'a> {
    Text {
        #[serde(skip_serializing_if = "Option::is_none")]
        cache_control: Option<Value>,
        text: &'a str,
        r#type: &'static str,
    },
    Image {
        image_url: Url,
        r#type: &'static str,
    },
}

#[derive(serde::Serialize)]
struct Url {
    url: String,
}

#[derive(serde::Serialize)]
struct Call<'a> {
    function: Function<'a>,
    id: Cow<'a, str>,
    r#type: &'static str,
}

#[derive(serde::Serialize)]
struct Function<'a> {
    arguments: String,
    name: &'a str,
}

#[derive(serde::Serialize)]
struct Tool<'a> {
    function: Described<'a>,
    r#type: &'static str,
}

#[derive(serde::Serialize)]
struct Described<'a> {
    description: &'a str,
    name: &'a str,
    parameters: &'a RawValue,
}

impl<'a> From<&'a super::ToolSpec> for Tool<'a> {
    fn from(t: &'a super::ToolSpec) -> Self {
        Self {
            function: Described {
                description: &t.description,
                name: &t.name,
                parameters: t.parameters.text(),
            },
            r#type: "function",
        }
    }
}

impl<'a> Sent<'a> {
    fn new(role: &'static str, content: Content<'a>) -> Self {
        Self {
            content: Some(content),
            reasoning_content: "".into(),
            role,
            tool_call_id: None,
            tool_calls: Vec::new(),
        }
    }
}

impl<'a> Part<'a> {
    fn text(text: &'a str) -> Self {
        Self::Text {
            cache_control: None,
            text,
            r#type: "text",
        }
    }

    fn image(mime: &str, data: &tessera_proto::Picture) -> Self {
        Self::Image {
            image_url: Url {
                url: image_data_url(mime, data),
            },
            r#type: "image_url",
        }
    }
}

/// The conversation as it is sent.
struct Messages<'a> {
    ep: &'a Endpoint<'a>,
    req: &'a LlmRequest,
    /// The system prompt carries a mark for the provider's cache.
    marked: bool,
}

impl Serialize for Messages<'_> {
    fn serialize<S: Serializer>(&self, out: S) -> Result<S::Ok, S::Error> {
        let (ep, req) = (self.ep, self.req);
        let mut out = out.serialize_seq(None)?;
        let system = if self.marked && !req.system.is_empty() {
            Content::Parts(vec![Part::Text {
                cache_control: Some(json!({"type": "ephemeral"})),
                text: &req.system,
                r#type: "text",
            }])
        } else {
            Content::Text(req.system.as_str().into())
        };
        out.serialize_element(&Sent::new("system", system))?;
        let id = |id| match ep.wire.mistral_ids {
            true => crate::profiles::mistral_id(id).into(),
            false => Cow::Borrowed(id),
        };
        // Replaying all reasoning keeps the prompt append-only, so llama.cpp's KV
        // cache and provider prompt caches keep hitting (chat templates that drop
        // old reasoning do so themselves). `turn` limits it to the current tool loop.
        let last_user = req
            .messages
            .iter()
            .rposition(|m| matches!(m.said(), Said::User(_)))
            .unwrap_or(0);
        let mut pending_images: Vec<Part> = Vec::new();
        let returned = |images: &mut Vec<Part<'static>>| {
            let mut content = vec![Part::text("Images returned by the tool calls above:")];
            content.append(images);
            Sent::new("user", Content::Parts(content))
        };

        for (i, msg) in req.messages.iter().map(Msg::said).enumerate() {
            if !matches!(msg, Said::ToolResult { .. }) && !pending_images.is_empty() {
                out.serialize_element(&returned(&mut pending_images))?;
            }
            match msg {
                Said::User(parts) => {
                    out.serialize_element(&Sent::new("user", user_content(parts, ep.vision)))?;
                }
                Said::Assistant(parts) => {
                    let mut text = Cow::Borrowed("");
                    let mut thinking = Cow::Borrowed("");
                    let mut calls = Vec::new();
                    for p in parts {
                        match p {
                            AssistantPart::Text { text: t } => text += t.as_str(),
                            AssistantPart::Thinking { text: t, .. } => thinking += t.as_str(),
                            AssistantPart::ToolCall {
                                id: of,
                                name,
                                arguments,
                            } => calls.push(Call {
                                function: Function {
                                    arguments: tool_args_string(arguments),
                                    name,
                                },
                                id: id(of),
                                r#type: "function",
                            }),
                        }
                    }
                    let replay_this = match ep.replay {
                        crate::config::ReasoningReplay::All => true,
                        crate::config::ReasoningReplay::Turn => i > last_user,
                        crate::config::ReasoningReplay::None => false,
                    };
                    out.serialize_element(&Sent {
                        content: (!text.is_empty() || calls.is_empty())
                            .then_some(Content::Text(text)),
                        reasoning_content: if replay_this { thinking } else { "".into() },
                        role: "assistant",
                        tool_call_id: None,
                        tool_calls: calls,
                    })?;
                }
                Said::ToolResult {
                    call_id,
                    content,
                    is_error,
                    ..
                } => {
                    let mut text = words(content);
                    if is_error && !text.starts_with("Error") {
                        text = format!("Error: {text}").into();
                    }
                    if text.is_empty() {
                        text = "(no output)".into();
                    }
                    for p in content {
                        if let ContentPart::Image { mime, data } = p
                            && ep.vision
                        {
                            pending_images.push(Part::image(mime, data));
                        }
                    }
                    out.serialize_element(&Sent {
                        tool_call_id: Some(id(call_id)),
                        ..Sent::new("tool", Content::Text(text))
                    })?;
                }
            }
        }
        if !pending_images.is_empty() {
            out.serialize_element(&returned(&mut pending_images))?;
        }
        out.end()
    }
}

/// Reasoning settings in the dialect the endpoint understands.
fn apply_thinking(body: &mut Value, level: ThinkingLevel, style: crate::thinking::ChatStyle) {
    use crate::thinking::{ChatStyle, effort_word};
    if level == ThinkingLevel::Auto {
        return;
    }
    match style {
        ChatStyle::None => {}
        ChatStyle::Template { toggle, efforts } => {
            if level == ThinkingLevel::Off {
                if toggle {
                    body["chat_template_kwargs"] = json!({"enable_thinking": false});
                }
                return;
            }
            if toggle {
                body["chat_template_kwargs"] = json!({"enable_thinking": true});
            }
            if efforts {
                body["reasoning_effort"] = json!(effort_word(level));
            }
        }
        ChatStyle::OpenRouter => {
            body["reasoning"] = if level == ThinkingLevel::Off {
                json!({"enabled": false})
            } else {
                let e = match level {
                    ThinkingLevel::Minimal | ThinkingLevel::Low => "low",
                    ThinkingLevel::Medium => "medium",
                    _ => "high",
                };
                json!({"effort": e})
            };
        }
        ChatStyle::Effort => body["reasoning_effort"] = json!(effort_word(level)),
    }
}

fn user_content(parts: &[ContentPart], vision: bool) -> Content<'_> {
    if parts.iter().all(|p| matches!(p, ContentPart::Text { .. })) {
        return Content::Text(words(parts));
    }
    let parts = parts.iter().map(|p| match p {
        ContentPart::Text { text } => Part::text(text),
        ContentPart::Image { mime, data } if vision => Part::image(mime, data),
        ContentPart::Image { .. } => {
            Part::text("[image omitted: this model does not accept images]")
        }
    });
    Content::Parts(parts.collect())
}

/// A call's arguments as sent back in the history. Broken ones go back as
/// `{}` (as Anthropic's adapter does): a chat template that walks them as a
/// map would fail on the raw text, and the tool result already quotes it.
/// Slots for calls that came without an `index` (past any real one).
const NO_INDEX: u64 = 1 << 32;

pub fn tool_args_string(args: &Value) -> String {
    if args.get("__invalid_arguments").is_some() {
        return "{}".into();
    }
    args.to_string()
}

/// One model in `GET {base}/models`.
#[derive(Debug, Clone, Default)]
pub struct Listed {
    pub id: String,
    /// Context window, when the server reports it: what the list says, else
    /// the router's `--ctx-size`, else the model's trained length (which is
    /// not what a server runs it with).
    pub context: Option<u64>,
    pub price: Option<tessera_proto::Price>,
    pub input_modalities: Option<Vec<String>>,
    /// llama.cpp router: the `--ctx-size` the model is launched with.
    pub launch_ctx: Option<u64>,
    /// In memory, so its `/props` can be read. False only when the server
    /// says otherwise (llama.cpp router mode): a router asked about a model
    /// it hasn't loaded loads it, evicting the active one.
    pub loaded: bool,
    /// llama.cpp serves it (its `/props` holds the chat template).
    pub llama: bool,
    pub router: bool,
    pub router_unloaded: bool,
    /// Served by a server made for many requests at once (vLLM, SGLang).
    pub batching: bool,
    /// What the server says owns it (`llamacpp`, `vllm`, `library` for
    /// Ollama, `organization_owner` for LM Studio…).
    pub owner: String,
    /// llama.cpp router: the arguments the model runs with.
    pub args: Vec<String>,
}

impl Listed {
    /// The value after `flag` in the router's launch arguments.
    pub fn arg(&self, flags: &[&str]) -> Option<&str> {
        let i = self.args.iter().position(|a| flags.contains(&a.as_str()))?;
        self.args.get(i + 1).map(String::as_str)
    }

    /// Where the server ends every reply (`--predict`), when it does.
    pub fn reply_limit(&self) -> Option<u64> {
        self.arg(&["-n", "--predict", "--n-predict"])?
            .parse()
            .ok()
            .filter(|n| *n > 0)
    }

    /// The server's own reasoning default: `--reasoning-effort`, or `none`
    /// when it starts with thinking off.
    pub fn server_effort(&self) -> Option<&str> {
        if self
            .arg(&["-rea", "--reasoning"])
            .is_some_and(|v| matches!(v, "off" | "false" | "0"))
        {
            return Some("none");
        }
        self.arg(&["--reasoning-effort"])
            .filter(|e| *e != "default" && *e != "auto")
    }
}

/// `GET {base}/models` → (id, context window, loaded); see [`list_entries`].
pub async fn list_models(
    http: &reqwest::Client,
    base_url: &str,
    headers: &[(String, String)],
) -> Result<Vec<(String, Option<u64>, bool)>, LlmError> {
    Ok(list_entries(http, base_url, headers)
        .await?
        .into_iter()
        .map(|m| (m.id, m.context, m.loaded))
        .collect())
}

/// `GET {base}/models`, with what llama.cpp says about each model.
pub async fn list_entries(
    http: &reqwest::Client,
    base_url: &str,
    headers: &[(String, String)],
) -> Result<Vec<Listed>, LlmError> {
    let mut rb = http
        .get(format!("{}/models", base_url.trim_end_matches('/')))
        .header("cache-control", "no-cache")
        .timeout(std::time::Duration::from_secs(8));
    for (k, v) in headers {
        rb = rb.header(k, v);
    }
    // No answer at all within the time (a computer asleep on the network)
    // counts as off, like a refused connection.
    let resp = rb.send().await.map_err(|e| {
        let silent = e.is_timeout();
        let mut err = LlmError::network(e);
        err.unreachable |= silent;
        err
    })?;
    super::check_listing_redirect(&resp)?;
    let status = resp.status().as_u16();
    let mut remaining = super::model_list::MAX_BYTES;
    let text = super::model_list::text(resp, &mut remaining)
        .await
        .map_err(|e| e.with_status(status))?;
    if !(200..300).contains(&status) {
        return Err(LlmError::from_http(status, &text, None));
    }
    let v: Value = serde_json::from_str(&text)
        .map_err(|e| LlmError::new(ErrorKind::Fatal, e.to_string()).with_status(status))?;
    // Ollama without a model yet says `"data": null`: a list, with nothing in it.
    let none_yet = v.get("object").and_then(Value::as_str) == Some("list")
        && v.get("data").is_some_and(Value::is_null);
    if !none_yet
        && v.get("data")
            .or_else(|| v.get("models"))
            .and_then(Value::as_array)
            .is_none()
    {
        return Err(
            LlmError::new(ErrorKind::Fatal, "The server did not return a model list.")
                .with_status(status),
        );
    }
    let list = v
        .get("data")
        .or_else(|| v.get("models"))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    Ok(list
        .iter()
        .filter_map(|m| {
            let id = m
                .get("id")
                .or_else(|| m.get("name"))
                .and_then(Value::as_str)?
                .to_string();
            let launch_ctx = llama_router_ctx(m);
            let ctx = [
                "context_length",
                "context_window",
                "max_context_length",
                "max_model_len",
            ]
            .iter()
            .find_map(|k| m.get(*k).and_then(Value::as_u64))
            .or(launch_ctx)
            .or_else(|| {
                m.get("meta")
                    .and_then(|x| x.get("n_ctx_train"))
                    .and_then(Value::as_u64)
            });
            let status = m.get("status");
            // A router's explicit status must be loaded. Even though props
            // can read a sleeping child without waking it, leave it alone.
            let loaded = status.is_none()
                || status.and_then(|s| s.get("value")).and_then(Value::as_str) == Some("loaded");
            let args = status
                .and_then(|s| s.get("args"))
                .and_then(Value::as_array)
                .map(|a| {
                    a.iter()
                        .filter_map(Value::as_str)
                        .map(str::to_string)
                        .collect()
                })
                .unwrap_or_default();
            let owner = m.get("owned_by").and_then(Value::as_str);
            let price = url::Url::parse(base_url)
                .ok()
                .filter(|u| u.scheme() == "https" && u.host_str() == Some("openrouter.ai"))
                .and_then(|_| {
                    let p = m.get("pricing")?;
                    let rate = |field| {
                        p.get(field)
                            .and_then(Value::as_str)
                            .and_then(|s| s.parse::<f64>().ok())
                            .map(|n| n * 1_000_000.0)
                            .filter(|n| (0.0..=10_000.0).contains(n))
                    };
                    Some(tessera_proto::Price {
                        input: rate("prompt")?,
                        output: rate("completion")?,
                        cache_read: rate("input_cache_read"),
                        cache_write: rate("input_cache_write"),
                    })
                });
            Some(Listed {
                id,
                context: ctx,
                price,
                input_modalities: m
                    .pointer("/architecture/input_modalities")
                    .and_then(Value::as_array)
                    .and_then(|a| {
                        a.iter()
                            .map(|v| v.as_str().map(str::to_owned))
                            .collect::<Option<Vec<_>>>()
                    })
                    .filter(|a| !a.is_empty()),
                launch_ctx,
                loaded,
                llama: owner == Some("llamacpp"),
                router: owner == Some("llamacpp") && status.is_some(),
                router_unloaded: owner == Some("llamacpp")
                    && status.and_then(|s| s.get("value")).and_then(Value::as_str)
                        == Some("unloaded"),
                batching: matches!(owner, Some("vllm" | "sglang")),
                owner: owner.unwrap_or_default().to_string(),
                args,
            })
        })
        .collect())
}

/// llama.cpp router mode lists launch args; pull `--ctx-size` when present
/// and non-zero. Started for several requests at once, each gets its share
/// of it (what `/props` says of a loaded model), unless they share it all.
fn llama_router_ctx(m: &Value) -> Option<u64> {
    let args: Vec<&str> = m
        .get("status")?
        .get("args")?
        .as_array()?
        .iter()
        .filter_map(Value::as_str)
        .collect();
    let number = |flags: [&str; 2]| -> Option<u64> {
        let i = args.iter().position(|a| flags.contains(a))?;
        args.get(i + 1)?.parse().ok().filter(|n| *n > 0)
    };
    let all = number(["--ctx-size", "-c"])?;
    if args.iter().any(|a| matches!(*a, "--kv-unified" | "-kvu")) {
        return Some(all);
    }
    Some(all / number(["--parallel", "-np"]).unwrap_or(1))
}

/// llama.cpp's `/props` (root, not /v1): the loaded context size and the
/// chat template's thinking controls. Refresh the exact model's status just
/// before every targeted read (including probes and detached window reads).
/// `autoload=false` also closes the race after that check: upstream router
/// `server-models.cpp` validates it before GET /props is proxied, and only
/// calls ensure_model_ready when autoload is true. See docs/PROTOCOL.md.
pub struct LlamaProps {
    pub context: Option<u64>,
    pub caps: Option<crate::thinking::TemplateCaps>,
    pub vision: Option<bool>,
}

pub async fn llama_props(
    http: &reqwest::Client,
    base_url: &str,
    model: &str,
) -> Option<LlamaProps> {
    let fresh = list_entries(http, base_url, &[]).await.ok()?;
    if !fresh.iter().any(|m| m.id == model && m.loaded) {
        return None;
    }
    let root = base_url.trim_end_matches('/').trim_end_matches("/v1");
    let resp = http
        .get(format!("{root}/props"))
        .query(&[("model", model), ("autoload", "false")])
        .timeout(std::time::Duration::from_secs(3))
        .send()
        .await
        .ok()?;
    super::check_redirect(&resp).ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let v: Value = resp.json().await.ok()?;
    let ctx = v
        .get("default_generation_settings")
        .and_then(|d| d.get("n_ctx"))
        .and_then(Value::as_u64)
        .filter(|n| *n > 0);
    let caps = v
        .get("chat_template")
        .and_then(Value::as_str)
        .map(crate::thinking::parse_template);
    Some(LlamaProps {
        context: ctx,
        caps,
        vision: v.pointer("/modalities/vision").and_then(Value::as_bool),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::ToolSpec;

    fn wired(
        req: &LlmRequest,
        style: crate::thinking::ChatStyle,
        vision: bool,
        replay: crate::config::ReasoningReplay,
        wire: &Wire,
    ) -> Value {
        let ep = Endpoint {
            http: &reqwest::Client::new(),
            base_url: "",
            headers: &[],
            style,
            vision,
            replay,
            wire,
        };
        request_body(&ep, req)
    }

    fn build_body(
        req: &LlmRequest,
        style: crate::thinking::ChatStyle,
        vision: bool,
        replay: crate::config::ReasoningReplay,
    ) -> Value {
        wired(req, style, vision, replay, &Wire::default())
    }

    #[test]
    fn body_shapes() {
        let req = LlmRequest {
            model: "m".into(),
            system: "sys".into(),
            messages: vec![
                Msg::User(vec![ContentPart::text("hi")]),
                Msg::Assistant(vec![
                    AssistantPart::Thinking {
                        text: "hmm".into(),
                        opaque: None,
                    },
                    AssistantPart::ToolCall {
                        id: "c1".into(),
                        name: "read".into(),
                        arguments: json!({"path": "a"}),
                    },
                ]),
                Msg::ToolResult {
                    call_id: "c1".into(),
                    name: "read".into(),
                    content: vec![
                        ContentPart::text("data"),
                        ContentPart::Image {
                            mime: "image/png".into(),
                            data: "AAA".into(),
                        },
                    ],
                    is_error: false,
                },
            ],
            tools: vec![ToolSpec {
                name: "read".into(),
                description: "d".into(),
                parameters: json!({"type": "object"}).into(),
            }],
            thinking: ThinkingLevel::High,
            max_output: None,
            cache_key: "k".into(),
            fast: false,
            daybreak: false,
            no_tool_calls: false,
        };
        let b = build_body(
            &req,
            crate::thinking::ChatStyle::Template {
                toggle: true,
                efforts: true,
            },
            true,
            crate::config::ReasoningReplay::All,
        );
        let msgs = b["messages"].as_array().unwrap();
        assert_eq!(msgs.len(), 5);
        assert_eq!(msgs[2]["content"], Value::Null);
        assert_eq!(msgs[2]["reasoning_content"], "hmm");
        assert_eq!(
            msgs[2]["tool_calls"][0]["function"]["arguments"],
            r#"{"path":"a"}"#
        );
        assert_eq!(msgs[3]["role"], "tool");
        assert_eq!(msgs[4]["role"], "user");
        assert_eq!(b["reasoning_effort"], "high");
        assert_eq!(b["chat_template_kwargs"]["enable_thinking"], true);
        let mut off = req.clone();
        off.thinking = ThinkingLevel::Off;
        let b = build_body(
            &off,
            crate::thinking::ChatStyle::Template {
                toggle: true,
                efforts: true,
            },
            true,
            crate::config::ReasoningReplay::All,
        );
        assert_eq!(b["chat_template_kwargs"]["enable_thinking"], false);
        assert!(b.get("reasoning_effort").is_none());
        let mut auto = req.clone();
        auto.thinking = ThinkingLevel::Auto;
        let b = build_body(
            &auto,
            crate::thinking::ChatStyle::OpenRouter,
            true,
            crate::config::ReasoningReplay::All,
        );
        assert!(
            b.get("reasoning").is_none(),
            "auto leaves the server default"
        );
        let mut xhigh = req.clone();
        xhigh.thinking = ThinkingLevel::XHigh;
        let b = build_body(
            &xhigh,
            crate::thinking::ChatStyle::Template {
                toggle: true,
                efforts: true,
            },
            true,
            crate::config::ReasoningReplay::All,
        );
        assert_eq!(b["reasoning_effort"], "xhigh");
    }

    #[test]
    fn router_launch_args() {
        let l = |args: &[&str]| Listed {
            args: args.iter().map(|a| a.to_string()).collect(),
            ..Default::default()
        };
        let m = l(&[
            "--jinja",
            "--reasoning-effort",
            "high",
            "--model",
            "/m/q.gguf",
        ]);
        assert_eq!(m.server_effort(), Some("high"));
        assert_eq!(m.arg(&["-m", "--model"]), Some("/m/q.gguf"));
        assert_eq!(l(&["--reasoning", "off"]).server_effort(), Some("none"));
        assert_eq!(l(&["--reasoning-effort", "default"]).server_effort(), None);
        assert_eq!(l(&[]).server_effort(), None);
        // Where it ends every reply; -1 is no end.
        assert_eq!(l(&["--predict", "4096"]).reply_limit(), Some(4096));
        assert_eq!(l(&["-n", "-1"]).reply_limit(), None);
        assert_eq!(l(&[]).reply_limit(), None);
    }

    #[test]
    fn a_launched_window_is_one_requests_share() {
        let ctx = |args: &[&str]| llama_router_ctx(&json!({"status": {"args": args}}));
        assert_eq!(ctx(&["--ctx-size", "262144"]), Some(262_144));
        assert_eq!(ctx(&["-c", "262144", "--parallel", "4"]), Some(65_536));
        // It picks the number itself, or they share it all.
        assert_eq!(ctx(&["-c", "262144", "-np", "-1"]), Some(262_144));
        assert_eq!(
            ctx(&["-c", "262144", "-np", "4", "--kv-unified"]),
            Some(262_144)
        );
        assert_eq!(ctx(&["--ctx-size", "0"]), None);
    }

    /// A profile's additions: sampling under each server's names (only what
    /// it takes), one call per reply, Mistral's 9-character call ids.
    #[test]
    fn profile_additions_per_server() {
        let s = crate::profiles::Sampling {
            temperature: Some(0.7),
            top_p: Some(0.8),
            top_k: Some(20),
            min_p: Some(0.0),
            presence_penalty: Some(1.5),
            repetition_penalty: Some(1.05),
        };
        let names = |d| {
            sampling_fields(&s, d)
                .into_iter()
                .map(|(k, _)| k)
                .collect::<Vec<_>>()
        };
        assert_eq!(
            names(Dialect::Llama),
            [
                "temperature",
                "top_p",
                "presence_penalty",
                "top_k",
                "min_p",
                "repeat_penalty"
            ]
        );
        assert_eq!(
            names(Dialect::Extended),
            [
                "temperature",
                "top_p",
                "presence_penalty",
                "top_k",
                "min_p",
                "repetition_penalty"
            ]
        );
        assert_eq!(
            names(Dialect::LmStudio),
            [
                "temperature",
                "top_p",
                "presence_penalty",
                "top_k",
                "repeat_penalty"
            ]
        );
        assert_eq!(
            names(Dialect::Standard),
            ["temperature", "top_p", "presence_penalty"]
        );
        let req = LlmRequest {
            model: "m".into(),
            system: "sys".into(),
            messages: vec![
                Msg::User(vec![ContentPart::text("hi")]),
                Msg::Assistant(vec![AssistantPart::ToolCall {
                    id: "call_0_1a2b".into(),
                    name: "read".into(),
                    arguments: json!({"path": "a"}),
                }]),
                Msg::ToolResult {
                    call_id: "call_0_1a2b".into(),
                    name: "read".into(),
                    content: vec![ContentPart::text("data")],
                    is_error: false,
                },
            ],
            tools: vec![ToolSpec {
                name: "read".into(),
                description: "d".into(),
                parameters: json!({"type": "object"}).into(),
            }],
            thinking: ThinkingLevel::Auto,
            max_output: None,
            cache_key: "k".into(),
            fast: false,
            daybreak: false,
            no_tool_calls: false,
        };
        let style = crate::thinking::ChatStyle::None;
        let replay = crate::config::ReasoningReplay::All;
        let plain = build_body(&req, style, false, replay);
        let fields: Vec<&String> = plain.as_object().unwrap().keys().collect();
        let own = [
            "messages",
            "model",
            "parallel_tool_calls",
            "stream",
            "stream_options",
            "tools",
        ];
        assert_eq!(fields, own, "nothing added by default");
        assert_eq!(plain["parallel_tool_calls"], true);
        assert_eq!(plain["messages"][3]["tool_call_id"], "call_0_1a2b");
        let wire = Wire {
            sampling: sampling_fields(&s, Dialect::Llama),
            single_calls: true,
            mistral_ids: true,
        };
        let body = wired(&req, style, false, replay, &wire);
        assert_eq!(body["temperature"], 0.7);
        assert_eq!(body["top_k"], 20);
        assert_eq!(body["repeat_penalty"], 1.05);
        assert_eq!(body["parallel_tool_calls"], false);
        let id = body["messages"][2]["tool_calls"][0]["id"].as_str().unwrap();
        assert_eq!(id.len(), 9);
        assert!(id.bytes().all(|b| b.is_ascii_alphanumeric()));
        assert_eq!(body["messages"][3]["tool_call_id"], id);
        // No tools: no `parallel_tool_calls` to turn off.
        let mut bare = req.clone();
        bare.tools.clear();
        let wire = Wire {
            single_calls: true,
            ..Default::default()
        };
        let body = wired(&bare, style, false, replay, &wire);
        assert!(body.get("parallel_tool_calls").is_none());
    }

    /// No calls allowed: the same tools, `tool_choice: none` (llama.cpp
    /// then renders the same prompt and keeps its cache).
    #[test]
    fn tools_stay_listed_when_no_call_is_allowed() {
        let mut req = LlmRequest {
            model: "m".into(),
            system: "sys".into(),
            messages: vec![Msg::User(vec![ContentPart::text("hi")])],
            tools: vec![ToolSpec {
                name: "read".into(),
                description: "d".into(),
                parameters: json!({"type": "object"}).into(),
            }],
            thinking: ThinkingLevel::Auto,
            max_output: None,
            cache_key: "k".into(),
            fast: false,
            daybreak: false,
            no_tool_calls: false,
        };
        let body = |r: &LlmRequest| {
            build_body(
                r,
                crate::thinking::ChatStyle::None,
                false,
                crate::config::ReasoningReplay::All,
            )
        };
        let open = body(&req);
        assert!(open.get("tool_choice").is_none());
        req.no_tool_calls = true;
        let quiet = body(&req);
        assert_eq!(quiet["tool_choice"], "none");
        assert_eq!(quiet["tools"], open["tools"]);
        assert_eq!(quiet["messages"], open["messages"]);
    }
}
