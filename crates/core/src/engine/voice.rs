//! Voice requests: the user's choice of where speech is handled
//! (`[voice] engine`), the server's own engines (`crate::voice`), OpenAI with
//! the user's own key, and another transcription service.
//!
//! Audio only goes where the choice allows: `auto` and `server` never send it
//! off the server, OpenAI only gets it when the user picked OpenAI, and the
//! other service only when it is the choice. Keys never leave the server.

use super::*;
use crate::voice::{Failure, MAX_SPEAK_CHARS, Standby, Voice};
use std::net::{IpAddr, SocketAddr};

pub(super) const TURN_INSTRUCTION: &str = "[Voice conversation] The user is listening. For this reply only, give the essentials first in short, plain sentences. Don't read tables, lists of symbols, code, or addresses aloud. Offer details if useful.";

const TRANSCRIPT_BYTES: usize = 64 * 1024;
const SPEECH_BYTES: usize = 16 * 1024 * 1024;
const LARGE_RESPONSE: &str = "Speech service returned a response larger than allowed.";
const HTTPS_REQUIRED: &str = "Use HTTPS for speech services outside your local network.";
const OPENROUTER_BASE: &str = "https://openrouter.ai/api/v1";
const OPENROUTER_TRANSCRIBE: &str = "openai/gpt-4o-mini-transcribe";
const OPENROUTER_SPEAK: &str = "elevenlabs/eleven-v4-turbo";
const OPENROUTER_VOICES: &[&str] = &[
    "sarah", "george", "adam", "alice", "bella", "bill", "brian", "callum", "charlie", "chris",
    "daniel", "eric", "harry", "jessica", "laura", "liam", "lily", "matilda", "river", "roger",
    "will",
];

/// A provider called OpenRouter is not enough. Never reuse a proxy's key or
/// send speech there. Production requests always use the fixed address above.
fn is_openrouter(base: &str) -> bool {
    url::Url::parse(base).is_ok_and(|u| {
        u.scheme() == "https"
            && u.host_str() == Some("openrouter.ai")
            && u.port_or_known_default() == Some(443)
            && u.path().trim_end_matches('/') == "/api/v1"
            && u.username().is_empty()
            && u.password().is_none()
            && u.query().is_none()
            && u.fragment().is_none()
    })
}

fn openrouter_voice(chosen: &str) -> Result<&str, ApiError> {
    let voice = if chosen.is_empty() { "sarah" } else { chosen };
    if !OPENROUTER_VOICES.contains(&voice) {
        return Err(bad(
            "Choose one of the OpenRouter voices in Settings → Web & voice.",
        ));
    }
    Ok(voice)
}

fn local_speech_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => ip.is_loopback() || ip.is_private() || ip.is_link_local(),
        IpAddr::V6(ip) => ip.to_ipv4_mapped().map_or_else(
            || ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local(),
            |ip| local_speech_ip(IpAddr::V4(ip)),
        ),
    }
}

fn local_name(name: &str) -> bool {
    let name = name.trim_end_matches('.');
    !name.contains('.') || name.ends_with(".local")
}

fn local_addresses(addrs: &[SocketAddr]) -> Result<(), &'static str> {
    if addrs.is_empty() || addrs.iter().any(|addr| !local_speech_ip(addr.ip())) {
        return Err(HTTPS_REQUIRED);
    }
    Ok(())
}

async fn speech_http(base: &str) -> Result<reqwest::Client, ApiError> {
    let base = safe_voice_url(base).map_err(bad)?;
    let url = url::Url::parse(&base).map_err(|_| bad("Enter the speech service address."))?;
    let addrs = if url.scheme() == "http"
        && let Some(url::Host::Domain(host)) = url.host()
    {
        tokio::time::timeout(
            std::time::Duration::from_secs(15),
            tokio::net::lookup_host((host, url.port_or_known_default().unwrap_or(80))),
        )
        .await
        .map_err(|_| bad("Couldn't resolve the local speech service."))?
        .map_err(|_| bad("Couldn't resolve the local speech service."))?
        .collect::<Vec<_>>()
    } else {
        Vec::new()
    };
    speech_client(&url, &addrs)
}

fn speech_client(url: &url::Url, addrs: &[SocketAddr]) -> Result<reqwest::Client, ApiError> {
    let mut client = reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(std::time::Duration::from_secs(15));
    if url.scheme() == "http" {
        // Do not route private audio through an environment proxy, or resolve a
        // local-looking name a second time after admission (DNS rebinding).
        client = client.no_proxy();
        if let Some(url::Host::Domain(host)) = url.host() {
            local_addresses(addrs).map_err(bad)?;
            client = client.resolve_to_addrs(host, addrs);
        }
    }
    client
        .build()
        .map_err(|_| internal("Couldn't prepare the speech connection."))
}

async fn response_bytes(
    mut response: reqwest::Response,
    cap: usize,
) -> Result<Vec<u8>, &'static str> {
    if response
        .content_length()
        .is_some_and(|size| size > cap as u64)
    {
        return Err(LARGE_RESPONSE);
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response
        .chunk()
        .await
        .map_err(|_| "Couldn't read the speech service response.")?
    {
        if chunk.len() > cap.saturating_sub(bytes.len()) {
            return Err(LARGE_RESPONSE);
        }
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

/// Where one request's audio or text goes.
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Route {
    /// The server's own engines (whisper.cpp, Piper).
    Server,
    /// OpenAI, with the user's key.
    OpenAi,
    /// OpenRouter, only with explicit opt-in and the user's OpenRouter key.
    OpenRouter,
    /// The transcription service set up under More.
    Service,
}

impl Route {
    fn name(self) -> &'static str {
        match self {
            Route::Server => "server",
            Route::OpenAi => "openai",
            Route::OpenRouter => "openrouter",
            Route::Service => "service",
        }
    }
}

fn safe_voice_url(base: &str) -> Result<String, &'static str> {
    if base.is_empty() {
        return Ok(String::new());
    }
    let url = url::Url::parse(base).map_err(|_| "the voice base URL is not a valid URL")?;
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return Err("Use an HTTP or HTTPS speech service address.");
    }
    if !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(
            "Use a speech service address without credentials, query parameters or a fragment. Put its key in the API key field.",
        );
    }
    if url.scheme() == "http"
        && !match url.host() {
            Some(url::Host::Ipv4(ip)) => local_speech_ip(IpAddr::V4(ip)),
            Some(url::Host::Ipv6(ip)) => local_speech_ip(IpAddr::V6(ip)),
            Some(url::Host::Domain(host)) => local_name(host),
            None => false,
        }
    {
        return Err(HTTPS_REQUIRED);
    }
    Ok(base.trim_end_matches('/').to_string())
}

fn content_type(response: &reqwest::Response) -> String {
    response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .split(';')
        .next()
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

const OFF: &str = "Voice is off. Turn it on in Settings → Web & voice.";
const DEVICE_ONLY: &str = "Voice is set to work on each device only, so your server doesn't handle speech. Change it in Settings → Web & voice.";

/// Speech to text for the setting `engine`, when a client `asked` for an
/// engine (none: the setting decides). The server's own engine is always
/// allowed where the server handles speech at all (it keeps audio at home);
/// OpenAI and the other service only when they are the choice.
pub(crate) fn listen_route(engine: &str, asked: Option<&str>) -> Result<Route, String> {
    let chosen = match engine {
        "off" => return Err(OFF.into()),
        "device" => return Err(DEVICE_ONLY.into()),
        "openai" => Route::OpenAi,
        "openrouter" => Route::OpenRouter,
        "service" => Route::Service,
        _ => Route::Server,
    };
    match asked {
        None => Ok(chosen),
        Some("server") => Ok(Route::Server),
        Some(a) if a == chosen.name() => Ok(chosen),
        Some(a) => Err(format!(
            "Your voice setting doesn't send speech to {}. Change it in Settings → Web & voice.",
            match a {
                "openai" => "OpenAI",
                "openrouter" => "OpenRouter",
                _ => "that service",
            }
        )),
    }
}

/// Text to speech: OpenAI when it is the choice, else the server's voice
/// (the other service only transcribes).
pub(crate) fn speak_route(engine: &str, asked: Option<&str>) -> Result<Route, String> {
    match listen_route(engine, asked)? {
        Route::Service => Ok(Route::Server),
        r => Ok(r),
    }
}

/// Requests to a cloud transcription service the user chose.
const TRANSCRIBE_LIMIT: std::time::Duration = std::time::Duration::from_secs(120);

/// How long the other transcription service gets for a phrase of `secs`
/// seconds: a GPU answers five seconds of speech in well under a second, so
/// this mostly bounds the wait for one that is off or unreachable.
fn service_limit(secs: Option<f64>) -> std::time::Duration {
    std::time::Duration::from_secs_f64(secs.map_or(30.0, |s| (2.0 + 0.3 * s).clamp(2.5, 40.0)))
}

/// The clock starts at ListenEnd, before the live queue drains. A service
/// must not spend the extra time reserved for opening an installed model.
struct FinalWait {
    deadline: tokio::time::Instant,
    service: tokio::time::Instant,
    local: std::time::Duration,
}

impl FinalWait {
    fn new(voice: Option<&Voice>, secs: f64, language: &str) -> Self {
        let now = tokio::time::Instant::now();
        let local = voice
            .map(|v| v.final_budget(secs, language))
            .unwrap_or_default();
        let service = now + service_limit(Some(secs));
        Self {
            deadline: service.max(now + local),
            service,
            local,
        }
    }
}

fn live_words(text: String) -> Transcript {
    Transcript {
        text,
        engine: "server".into(),
        refined: false,
        live: String::new(),
    }
}

/// The service is on the user's own network (where the vocabulary hint may
/// go): a private address, or a local name over plain HTTP.
fn on_local_network(base: &str) -> bool {
    url::Url::parse(base).is_ok_and(|u| match u.host() {
        Some(url::Host::Ipv4(ip)) => local_speech_ip(IpAddr::V4(ip)),
        Some(url::Host::Ipv6(ip)) => local_speech_ip(IpAddr::V6(ip)),
        Some(url::Host::Domain(name)) => u.scheme() == "http" && local_name(name),
        None => false,
    })
}

fn failure(f: Failure) -> ApiError {
    match f {
        Failure::NotReady(m) => ApiError::new(ErrorCode::NotFound, m),
        Failure::Busy => ApiError::new(ErrorCode::Busy, Failure::Busy.to_string()),
        Failure::Bad(m) => bad(m),
        Failure::Failed(m) => ApiError::new(ErrorCode::Provider, m),
    }
}

impl Engine {
    /// Only the authenticated connection may keep a live handle.
    pub async fn listen_start(
        &self,
        device: &str,
        language: Option<&str>,
    ) -> Result<crate::voice::Listen, ApiError> {
        self.listen_start_cached(device, language, None, false, false)
            .await
    }

    /// Reuse the socket's checked model only after a completed phrase.
    pub async fn listen_start_cached(
        &self,
        device: &str,
        language: Option<&str>,
        cache: Option<&crate::voice::ListenCache>,
        prewarm: bool,
        refine: bool,
    ) -> Result<crate::voice::Listen, ApiError> {
        let settings = {
            let config = self.0.config.read();
            let v = &config.voice;
            // With the other service chosen, the live words still come from the
            // server's own decoder (audio stays home for that) and the service
            // gives the final words (`refine_heard`).
            if !matches!(v.engine(), "auto" | "server" | "service") {
                return Err(bad("Live speech is available on the private server route."));
            }
            let language = if v.language.is_empty() {
                language.unwrap_or("").trim()
            } else {
                &v.language
            };
            if language.len() > 16
                || !language
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return Err(bad("Use a short speech language code such as en or en-US."));
            }
            self.0.voice.live_settings(language, v.keep_audio)
        };
        self.0
            .voice
            .start_live(device, settings, cache, prewarm, refine)
            .await
            .map_err(failure)
    }

    /// Queue the end in socket order. The returned future owns the same
    /// deadline for the live decoder and any separate final hearing.
    pub fn listen_end(
        live: &mut crate::voice::Listen,
        refine: Option<(Self, String, Option<String>)>,
    ) -> Result<impl Future<Output = Result<Transcript, ApiError>> + use<>, ApiError> {
        let language = live.language().to_owned();
        let voice = refine
            .as_ref()
            .map(|(engine, _, _)| engine.0.voice.as_ref());
        let wait = FinalWait::new(voice, live.seconds(), &language);
        let result = live.end().map_err(failure)?;
        let cancel = live.cancel.clone();
        Ok(async move {
            let canceled = || ApiError::new(ErrorCode::BadRequest, "Voice operation canceled.");
            let heard = tokio::select! {
                biased;
                _ = cancel.cancelled() => return Err(canceled()),
                _ = tokio::time::sleep_until(wait.deadline) => {
                    cancel.cancel();
                    return Err(ApiError::new(ErrorCode::Provider, "Live speech took too long."));
                }
                result = result => result.map_err(|_| ApiError::new(ErrorCode::Provider, "Live speech stopped."))?.map_err(failure)?,
            };
            let Some((engine, device, session)) = refine else {
                return Ok(live_words(heard.text));
            };
            tokio::select! {
                biased;
                _ = cancel.cancelled() => Err(canceled()),
                answer = engine.0.refine_heard(Some(&device), session.as_deref(), &language, heard, wait) => Ok(answer),
            }
        })
    }

    /// Load the installed voice while a reply is still being prepared.
    pub fn warm_private_voice(&self) {
        self.0.warm_private_voice();
    }
}

impl Inner {
    async fn refine_heard(
        &self,
        device: Option<&str>,
        session: Option<&str>,
        language: &str,
        heard: crate::voice::Heard,
        wait: FinalWait,
    ) -> Transcript {
        // Nothing heard is nothing said: a second pass over noise only
        // invents words.
        if heard.text.trim().is_empty() || heard.pcm.len() < 9_600 {
            return live_words(heard.text);
        }
        let v = self.config.read().voice.clone();
        let language = if v.language.is_empty() {
            language
        } else {
            &v.language
        };
        let language = language.split('-').next().unwrap_or("").to_string();
        let session = session.filter(|id| self.device_sees(id, device));
        let hint = self.voice_hint(session);
        let secs = heard.pcm.len() as f64 / 32_000.0;
        if v.engine() == "service" && v.enabled && tokio::time::Instant::now() < wait.service {
            let samples: Vec<i16> = heard
                .pcm
                .as_chunks::<2>()
                .0
                .iter()
                .map(|b| i16::from_le_bytes(*b))
                .collect();
            let wav = crate::voice::wav::encode_pcm16(16_000, &samples);
            let asked = self.transcribe_service(&v, &language, wav, "audio/wav", &hint, Some(secs));
            match tokio::time::timeout_at(wait.service, asked).await {
                // An answer that only repeats the hint is not what was said.
                Ok(Ok(text))
                    if !text.trim().is_empty() && !crate::voice::echoes_hint(&text, &hint) =>
                {
                    return Transcript {
                        text,
                        engine: "service".into(),
                        refined: true,
                        live: heard.text,
                    };
                }
                _ => tracing::info!("transcription service unavailable, using the server's engine"),
            }
        }
        // The server's own hearing gets what is left, its usual budget
        // at most; with nothing left the live words are the answer.
        let left = wait
            .deadline
            .saturating_duration_since(tokio::time::Instant::now())
            .min(wait.local);
        let local = self.voice.refine_for(
            device.unwrap_or(""),
            &heard.pcm,
            &v.server_model,
            &language,
            &hint,
            left,
        );
        match tokio::time::timeout_at(wait.deadline, local).await {
            Ok(Some(text)) => Transcript {
                text,
                engine: "server".into(),
                refined: true,
                live: heard.text,
            },
            _ => live_words(heard.text),
        }
    }

    /// The vocabulary hint for speech in `session` (already checked to be
    /// one the device may see): the user's bots and computers, then names
    /// and terms from what the person wrote in the chat lately, newest
    /// first.
    ///
    /// The hint leaves the chat (`voice::hint`), so: only the person's own
    /// messages count (an answer can quote a page, and a helper's report or
    /// a bot's message is somebody else's text, which a speech engine could
    /// hand back as the person's words); a private chat gives nothing;
    /// saved passwords and keys, and what looks like one, are taken out
    /// before any word is chosen.
    pub(super) fn voice_hint(&self, session: Option<&str>) -> String {
        let mut names: Vec<String> = self
            .store
            .bots()
            .map(|bots| bots.into_iter().map(|b| b.name).collect())
            .unwrap_or_default();
        names.extend(self.machine_list().into_iter().map(|m| m.name));
        let mut secrets = self.redaction_secrets().to_vec();
        secrets.extend(crate::auth::value_forms(&secrets));
        let secrets = Known::from(secrets);
        let mut recent: Vec<String> = Vec::new();
        if let Some(id) = session
            && self.store.private_owner(id).is_none()
            && let Ok(history) = self.store.history(id)
        {
            for entry in history.iter().rev().take(40) {
                let EntryBody::User {
                    content,
                    author: None,
                    ..
                } = &entry.body
                else {
                    continue;
                };
                for part in content {
                    let ContentPart::Text { text } = part else {
                        continue;
                    };
                    // A long message's distinctive words are near its end too.
                    let cut = text.len().saturating_sub(4_000);
                    let cut = (cut..=text.len())
                        .find(|&i| text.is_char_boundary(i))
                        .unwrap_or(text.len());
                    recent.push(crate::tools::redact(&text[cut..], &secrets));
                }
            }
        }
        crate::voice::hint::vocabulary_without(
            names.iter().map(String::as_str),
            recent.iter().map(String::as_str),
            &|term| secrets.iter().any(|s| s.eq_ignore_ascii_case(term)),
        )
    }

    fn warm_private_voice(&self) {
        let c = self.config.read();
        if matches!(c.voice.engine(), "auto" | "server") {
            self.voice.warm_piper(Voice::voice_for(
                &c.voice.server_voice,
                &crate::voice::server_language(&c.voice.language),
            ));
        }
    }

    fn scrub_voice(&self, message: impl std::fmt::Display, key: Option<&str>) -> String {
        // Providers can echo Authorization, and transport errors can include
        // userinfo/query credentials. Scrub before truncation or wire output.
        let mut secrets = self.redaction_secrets().to_vec();
        if let Some(key) = key.filter(|k| !k.is_empty()) {
            secrets.push(key.to_string());
        }
        secrets.extend(crate::auth::value_forms(&secrets));
        let text = crate::tools::redact(&message.to_string(), &secrets.into());
        let text = regex::Regex::new(r"://[^/\s@]+@")
            .expect("userinfo pattern")
            .replace_all(&text, "://[hidden]@");
        regex::Regex::new(r#"([?&][^=&#\s]+)=([^&#\s\"']*)"#)
            .expect("query credential pattern")
            .replace_all(&text, "${1}=[hidden]")
            .into_owned()
    }

    fn voice_provider_error(&self, message: impl std::fmt::Display, key: Option<&str>) -> ApiError {
        ApiError::new(
            ErrorCode::Provider,
            crate::util::truncate(&self.scrub_voice(message, key), 1000),
        )
    }
}

// A speech service can echo words or credentials in its error body. Don't read
// that body, even to redact it. Safe status information is enough to recover.
fn voice_http_error(status: u16) -> ApiError {
    let message = match status {
        401 | 403 => "Speech authentication failed. Check the saved API key.".into(),
        402 => "The speech service needs more credit. Check your provider account.".into(),
        429 => "The speech service is busy or has reached a usage limit. Try again shortly.".into(),
        _ => format!("The speech service returned an error (HTTP {status})."),
    };
    ApiError::new(ErrorCode::Provider, message)
}
fn b64(bytes: &[u8]) -> String {
    use base64::Engine as _;
    base64::engine::general_purpose::STANDARD.encode(bytes)
}

/// Offer new conversations only. Older apps can still ask for speech.
fn talk_offer(
    engine: &str,
    key: bool,
    picked: bool,
    natural: Option<Standby>,
    preparation: &str,
) -> &'static str {
    match engine {
        "off" => "off",
        "openai" | "openrouter" if !key => "key",
        "openai" | "openrouter" | "device" => "offered",
        _ => match natural {
            None if picked => "offered",
            Some(Standby::Speaks | Standby::Resting) => "offered",
            Some(Standby::NotReady)
                if !matches!(preparation, "" | "off" | "failed" | "unsupported") =>
            {
                "preparing"
            }
            _ => "standard",
        },
    }
}

impl Inner {
    /// The user's OpenAI key and where to send it: the OpenAI model
    /// service's (Models; its address, so a proxy set there is used too),
    /// else `OPENAI_API_KEY` from Passwords & keys (api.openai.com).
    fn openai(&self) -> Option<(String, String)> {
        for p in self.providers.configs() {
            let host = url::Url::parse(&p.base_url)
                .ok()
                .and_then(|u| u.host_str().map(str::to_string));
            if (p.id == "openai" || host.as_deref() == Some("api.openai.com"))
                && let Some(Credential::ApiKey { key }) = self.auth.get(&p.id)
            {
                let base = if p.base_url.is_empty() {
                    "https://api.openai.com/v1".to_string()
                } else {
                    p.base_url.trim_end_matches('/').to_string()
                };
                return Some((base, key));
            }
        }
        self.auth
            .server_key("OPENAI_API_KEY", "api.openai.com")
            .map(|k| ("https://api.openai.com/v1".into(), k))
    }

    fn openrouter(&self) -> Option<String> {
        for p in self.providers.configs() {
            if is_openrouter(&p.base_url)
                && let Some(Credential::ApiKey { key }) = self.auth.get(&p.id)
                && !key.trim().is_empty()
            {
                return Some(key);
            }
        }
        self.auth.server_key("OPENROUTER_API_KEY", "openrouter.ai")
    }

    pub(super) fn voice_config(&self) -> VoiceConfig {
        let v = self.config.read().voice.clone();
        let voice_id =
            Voice::voice_for(&v.server_voice, &crate::voice::server_language(&v.language));
        let language = crate::voice::server_language(&v.language);
        let (kept, kept_bytes) = self.voice.kept();
        VoiceConfig {
            enabled: v.enabled,
            engine: v.engine().into(),
            talk: self.voice_talk(&v).into(),
            server: Some({
                let mut status = self.voice.status_for(&v.server_model, voice_id, &language);
                if !matches!(v.engine(), "auto" | "server" | "service") {
                    status.stream = false;
                    status.stream_languages.clear();
                }
                status
            }),
            provider: v.provider,
            // Legacy config files may contain credentials; never return them.
            base_url: safe_voice_url(&v.base_url).unwrap_or_default(),
            model: v.model,
            language: v.language,
            has_key: self.auth.get("voice").is_some(),
            keep_audio: v.keep_audio,
            prepare_in_background: Some(v.prepare_in_background),
            server_model: v.server_model,
            server_voice: v.server_voice,
            openai_key: self.openai().is_some(),
            openrouter_key: self.openrouter().is_some(),
            openrouter_voice: Some(
                openrouter_voice(&v.openrouter_voice)
                    .unwrap_or("sarah")
                    .into(),
            ),
            kept,
            kept_bytes,
        }
    }

    /// The server can turn speech into text right now (what clients from
    /// before the engine choice look at to show their microphone).
    pub(super) fn voice_ready(&self) -> bool {
        self.voice_ready_for(&self.config.read().voice.clone())
    }

    fn voice_ready_for(&self, v: &crate::config::VoiceSettings) -> bool {
        match v.engine() {
            "service" => v.enabled,
            "openai" => self.openai().is_some(),
            "openrouter" => self.openrouter().is_some(),
            "auto" | "server" => {
                let voice_id =
                    Voice::voice_for(&v.server_voice, &crate::voice::server_language(&v.language));
                self.voice.status(&v.server_model, voice_id).listen
            }
            _ => false,
        }
    }

    pub(super) fn voice_engine(&self) -> String {
        self.config.read().voice.engine().to_string()
    }

    pub(super) fn voice_talk(&self, v: &crate::config::VoiceSettings) -> &'static str {
        let engine = v.engine();
        let key = matches!(engine, "openai" | "openrouter") && self.voice_ready_for(v);
        let natural = if matches!(engine, "auto" | "server" | "service") {
            let id = Voice::voice_for(&v.server_voice, &crate::voice::server_language(&v.language));
            self.voice.natural_voice(id)
        } else {
            None
        };
        talk_offer(
            engine,
            key,
            !v.server_voice.is_empty(),
            natural,
            self.voice.preparation_state_name(),
        )
    }

    /// Saves always publish, in config lock order. Background work only
    /// changes the offer, never the route of a conversation in progress.
    fn publish_voice(&self, v: &crate::config::VoiceSettings, saved: Option<bool>) {
        let mut last = self.last_talk.lock();
        let talk = self.voice_talk(v);
        let previous = last.replace(talk);
        if saved.is_some() || previous.is_some_and(|old| old != talk) {
            let _ = self.events.send(Event::VoiceChanged {
                engine: v.engine().to_string(),
                voice: self.voice_ready_for(v),
                talk: Some(talk == "offered"),
                route_changed: saved.unwrap_or(false),
            });
        }
    }

    pub(super) fn watch_voice_offer(&self) {
        let mut changes = self.voice.availability.subscribe();
        self.publish_voice(&self.config.read().voice, None);
        let weak = self.me.clone();
        tokio::spawn(async move {
            // Preparation and speed verdicts wake us directly. Also notice
            // files removed outside Tessera, without polling from every app.
            while !matches!(
                tokio::time::timeout(std::time::Duration::from_secs(30), changes.changed()).await,
                Ok(Err(_))
            ) {
                let Some(inner) = weak.upgrade() else { break };
                if inner.stopping.load(std::sync::atomic::Ordering::Relaxed) {
                    break;
                }
                inner.publish_voice(&inner.config.read().voice, None);
            }
        });
    }

    pub(super) async fn save_voice(
        &self,
        config: VoiceConfig,
        api_key: Option<String>,
    ) -> Result<VoiceConfig, ApiError> {
        let current = self.config.read().voice.clone();
        // Apps from before the choice only turn the service on or off.
        let engine = match config.engine.as_str() {
            "" if config.enabled => "service".to_string(),
            "" if current.engine() == "service" => "auto".to_string(),
            "" => current.engine().to_string(),
            e => e.to_string(),
        };
        if !crate::config::VoiceSettings::ENGINES.contains(&engine.as_str()) {
            return Err(bad(format!("unknown voice engine `{engine}`")));
        }
        let server_model = match config.server_model.trim() {
            "" => "auto",
            m @ ("auto" | "tiny" | "base") => m,
            m => return Err(bad(format!("unknown speech model `{m}`"))),
        }
        .to_string();
        let server_voice = config.server_voice.trim().to_string();
        if !server_voice.is_empty() && Voice::voice_for(&server_voice, "") != server_voice {
            return Err(bad(format!("unknown voice `{server_voice}`")));
        }
        let openrouter_voice = config
            .openrouter_voice
            .as_deref()
            .map(|v| openrouter_voice(v.trim()).map(str::to_owned))
            .transpose()?;
        if engine == "openrouter" && self.openrouter().is_none() {
            return Err(bad(
                "Save your OpenRouter API key in Passwords & keys as OPENROUTER_API_KEY, or add the official OpenRouter service under Models.",
            ));
        }
        let check_service = engine == "service" || config.base_url.trim() != current.base_url;
        // An unavailable, unchanged inactive service must not prevent turning
        // voice off or choosing another engine. Dispatch always checks again.
        let base_url = if check_service {
            safe_voice_url(config.base_url.trim()).map_err(bad)?
        } else {
            current.base_url.clone()
        };
        if check_service && config.enabled && base_url.is_empty() {
            return Err(bad("Enter the speech service address."));
        }
        if engine == "service" && !config.enabled {
            return Err(bad(
                "set up the transcription service first (its address and model)",
            ));
        }
        if engine == "openai" && self.openai().is_none() {
            return Err(bad(
                "save your OpenAI API key first: Settings → Privacy & safety → Passwords & keys, as OPENAI_API_KEY (or add OpenAI under Models)",
            ));
        }
        if check_service && !base_url.is_empty() {
            speech_http(&base_url).await?;
        }
        if engine == "openai"
            && let Some((base, _)) = self.openai()
        {
            speech_http(&base).await?;
        }
        if let Some(k) = api_key {
            if k.trim().is_empty() {
                self.auth.remove("voice").map_err(internal)?;
            } else {
                self.auth
                    .set(
                        "voice",
                        Credential::ApiKey {
                            key: k.trim().to_string(),
                        },
                    )
                    .map_err(internal)?;
            }
        }
        {
            let mut c = self.config.write();
            let next = crate::config::VoiceSettings {
                enabled: config.enabled,
                provider: config.provider,
                base_url,
                model: config.model.trim().to_string(),
                language: config.language.trim().to_string(),
                engine,
                keep_audio: config.keep_audio,
                prepare_in_background: config
                    .prepare_in_background
                    .unwrap_or(c.voice.prepare_in_background),
                server_model,
                server_voice,
                openrouter_voice: openrouter_voice
                    .unwrap_or_else(|| c.voice.openrouter_voice.clone()),
                // Only the settings file sets it; an app's save keeps it.
                natural_program: c.voice.natural_program.clone(),
            };
            let old = &c.voice;
            let route_changed = old.engine() != next.engine()
                || (next.engine() == "service"
                    && (old.base_url != next.base_url
                        || old.model != next.model
                        || old.provider != next.provider));
            let replace_piper = route_changed
                || old.server_voice != next.server_voice
                || old.language != next.language;
            let replace_listen =
                route_changed || old.language != next.language || old.keep_audio != next.keep_audio;
            let prev = std::mem::replace(&mut c.voice, next);
            if let Err(e) = c.save(&self.paths) {
                c.voice = prev;
                return Err(internal(e));
            }
            if replace_piper {
                self.voice.reset_piper();
            }
            if replace_listen {
                self.voice.reset_listen();
            }
            self.voice.set_preparation(&c.voice, false, false);
            self.publish_voice(&c.voice, Some(route_changed));
        }
        Ok(self.voice_config())
    }

    /// Download the server's engines, model and voice (in the background).
    pub(super) fn install_voice(&self) -> Result<VoiceConfig, ApiError> {
        {
            let c = self.config.read();
            if c.voice.engine() == "off" {
                return Err(bad(OFF));
            }
            self.voice.set_preparation(&c.voice, true, true);
        }
        Ok(self.voice_config())
    }

    pub(super) fn delete_voice_recordings(&self) -> Result<VoiceConfig, ApiError> {
        self.voice.delete_kept().map_err(internal)?;
        Ok(self.voice_config())
    }

    pub(super) async fn transcribe(
        &self,
        audio_b64: &str,
        mime: &str,
        engine: Option<&str>,
        partial: bool,
        language: Option<&str>,
        session: Option<&str>,
    ) -> Result<Transcript, ApiError> {
        use base64::Engine as _;
        let v = self.config.read().voice.clone();
        let route = listen_route(v.engine(), engine).map_err(bad)?;
        // A saved language always wins. The device hint avoids Whisper's costly
        // language-detection pass without changing shared settings.
        let language = if v.language.is_empty() {
            language.unwrap_or("").trim()
        } else {
            &v.language
        };
        if language.len() > 16
            || !language
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-')
        {
            return Err(bad("Use a short speech language code such as en or en-US."));
        }
        let primary_language = language.split('-').next().unwrap_or("");
        // Paid services are asked once, for the final words.
        if partial && route != Route::Server {
            return Err(failure(Failure::Busy));
        }
        let audio = base64::engine::general_purpose::STANDARD
            .decode(audio_b64.trim())
            .map_err(|_| bad("audio is not valid base64"))?;
        if audio.is_empty() {
            return Err(bad("no audio"));
        }
        if audio.len() > 25 * 1024 * 1024 {
            return Err(bad("recording is too long (25 MB limit)"));
        }
        if v.keep_audio
            && !partial
            && let Err(e) = self.voice.keep(&audio, mime)
        {
            return Err(failure(Failure::Failed(format!(
                "Couldn't keep the voice recording: {e}"
            ))));
        }
        // Only final words get the hint; the check above made sure the
        // device may see this chat.
        let hint = if partial {
            String::new()
        } else {
            self.voice_hint(session)
        };
        let mut route = route;
        let text = match route {
            Route::Server => self
                .voice
                .transcribe_hinted(
                    &audio,
                    mime,
                    &v.server_model,
                    primary_language,
                    partial,
                    &hint,
                )
                .await
                .map_err(failure)?,
            Route::OpenAi => {
                let (base, key) = self.openai().ok_or_else(|| {
                    bad("no OpenAI API key is saved (Settings → Privacy & safety → Passwords & keys)")
                })?;
                self.transcribe_http(
                    &base,
                    Some(&key),
                    "gpt-4o-mini-transcribe",
                    primary_language,
                    audio,
                    mime,
                    None,
                    TRANSCRIBE_LIMIT,
                )
                .await?
            }
            Route::OpenRouter => {
                let key = self.openrouter().ok_or_else(|| bad("No OpenRouter API key is saved for openrouter.ai. Check Passwords & keys or Models."))?;
                self.transcribe_http(
                    OPENROUTER_BASE,
                    Some(&key),
                    OPENROUTER_TRANSCRIBE,
                    primary_language,
                    audio,
                    mime,
                    None,
                    TRANSCRIBE_LIMIT,
                )
                .await?
            }
            Route::Service => {
                if !v.enabled {
                    return Err(bad(
                        "voice input is not set up; configure it in Settings → Web & voice",
                    ));
                }
                let secs = crate::voice::wav::info(&audio).map(|i| i.seconds());
                match self
                    .transcribe_service(&v, primary_language, audio.clone(), mime, &hint, secs)
                    .await
                {
                    Ok(text) if !crate::voice::echoes_hint(&text, &hint) => text,
                    // The service didn't answer in time, or only repeated
                    // the hint: the server's own engine (always allowed,
                    // audio stays home) if it has one.
                    answer if self.voice.status(&v.server_model, "").listen => {
                        tracing::info!(
                            "transcription service unavailable, using the server's engine"
                        );
                        route = Route::Server;
                        let own = self
                            .voice
                            .transcribe_hinted(
                                &audio,
                                mime,
                                &v.server_model,
                                primary_language,
                                false,
                                &hint,
                            )
                            .await;
                        match (own, answer) {
                            (Ok(text), _) => text,
                            (Err(_), Err(e)) => return Err(e),
                            (Err(e), Ok(_)) => return Err(failure(e)),
                        }
                    }
                    // The hint is never the person's words.
                    Ok(_) => String::new(),
                    Err(e) => return Err(e),
                }
            }
        };
        if route == Route::Server && !partial && !text.is_empty() {
            // Like the live route, let the voice load during the wait for the reply.
            self.warm_private_voice();
        }
        Ok(Transcript {
            live: String::new(),
            refined: !partial && !text.trim().is_empty(),
            text,
            engine: route.name().into(),
        })
    }

    /// The other transcription service (the user's own computer or a
    /// provider), quickly: a service that doesn't answer is left alone for a
    /// minute so every phrase doesn't wait for it. The vocabulary `hint`
    /// only goes to a service on the local network.
    async fn transcribe_service(
        &self,
        v: &crate::config::VoiceSettings,
        language: &str,
        audio: Vec<u8>,
        mime: &str,
        hint: &str,
        secs: Option<f64>,
    ) -> Result<String, ApiError> {
        if self.voice.service_resting() {
            return Err(ApiError::new(
                ErrorCode::Provider,
                "The transcription service didn't answer a moment ago.",
            ));
        }
        let key = match self.auth.get("voice") {
            Some(Credential::ApiKey { key }) => Some(key),
            _ => None,
        };
        let prompt = (on_local_network(&v.base_url) && !hint.is_empty()).then_some(hint);
        let limit = service_limit(secs);
        let answered = std::sync::atomic::AtomicBool::new(false);
        let result = tokio::time::timeout(
            limit,
            self.transcribe_http_answer(
                &v.base_url,
                key.as_deref(),
                &v.model,
                language,
                audio,
                mime,
                prompt,
                limit,
                &answered,
            ),
        )
        .await
        .unwrap_or_else(|_| {
            Err(ApiError::new(
                ErrorCode::Provider,
                "The transcription service took too long.",
            ))
        });
        // Only silence earns the rest: a service that answered with an
        // error (a wrong key, its engine down behind a proxy) says so at
        // once, and the person should see that error.
        self.voice.service_answered(
            result.is_ok() || answered.load(std::sync::atomic::Ordering::Relaxed),
        );
        result
    }

    /// Speech to text through an OpenAI-compatible `/audio/transcriptions`.
    /// The key stays on the server; clients only send audio.
    #[allow(clippy::too_many_arguments)]
    async fn transcribe_http(
        &self,
        base_url: &str,
        key: Option<&str>,
        model: &str,
        language: &str,
        audio: Vec<u8>,
        mime: &str,
        prompt: Option<&str>,
        limit: std::time::Duration,
    ) -> Result<String, ApiError> {
        let answered = std::sync::atomic::AtomicBool::new(false);
        self.transcribe_http_answer(
            base_url, key, model, language, audio, mime, prompt, limit, &answered,
        )
        .await
    }

    /// [`transcribe_http`](Self::transcribe_http), noting in `answered`
    /// whether the service replied at all (any HTTP status).
    #[allow(clippy::too_many_arguments)]
    async fn transcribe_http_answer(
        &self,
        base_url: &str,
        key: Option<&str>,
        model: &str,
        language: &str,
        audio: Vec<u8>,
        mime: &str,
        prompt: Option<&str>,
        limit: std::time::Duration,
        answered: &std::sync::atomic::AtomicBool,
    ) -> Result<String, ApiError> {
        let base_url = safe_voice_url(base_url).map_err(bad)?;
        let kind = mime.split(';').next().unwrap_or("").trim();
        let ext = match kind {
            "audio/webm" => "webm",
            "audio/ogg" => "ogg",
            "audio/wav" | "audio/x-wav" | "audio/wave" => "wav",
            "audio/mpeg" | "audio/mp3" => "mp3",
            "audio/mp4" | "audio/m4a" | "audio/x-m4a" | "audio/aac" => "m4a",
            "audio/flac" => "flac",
            _ => "webm",
        };
        let part = reqwest::multipart::Part::bytes(audio)
            .file_name(format!("audio.{ext}"))
            .mime_str(if kind.is_empty() { "audio/webm" } else { kind })
            .map_err(internal)?;
        let mut form = reqwest::multipart::Form::new()
            .part("file", part)
            .text("model", model.to_string())
            .text("response_format", "json");
        let lang = language.split(['-', '_']).next().unwrap_or("").trim();
        if !lang.is_empty() {
            form = form.text("language", lang.to_ascii_lowercase());
        }
        if let Some(prompt) = prompt {
            form = form.text("prompt", prompt.to_string());
        }
        let client = speech_http(&base_url).await?;
        let mut rb = client
            .post(format!(
                "{}/audio/transcriptions",
                base_url.trim_end_matches('/')
            ))
            .multipart(form)
            .timeout(limit);
        if let Some(key) = key {
            rb = rb.bearer_auth(key);
        }
        let resp = rb.send().await.map_err(|e| {
            self.voice_provider_error(format!("transcription request failed: {e}"), key)
        })?;
        answered.store(true, std::sync::atomic::Ordering::Relaxed);
        let status = resp.status();
        let json_type = content_type(&resp) == "application/json";
        if !status.is_success() {
            return Err(voice_http_error(status.as_u16()));
        }
        let body = response_bytes(resp, TRANSCRIPT_BYTES)
            .await
            .map_err(|error| self.voice_provider_error(error, key))?;
        let value = serde_json::from_slice::<Value>(&body).ok();
        let text = value
            .as_ref()
            .filter(|v| v.get("error").is_none())
            .and_then(|v| v.get("text").and_then(Value::as_str));
        if !json_type || text.is_none() {
            return Err(self.voice_provider_error(
                "Speech service returned an invalid transcript (expected JSON text).",
                key,
            ));
        }
        Ok(self.scrub_voice(text.unwrap().trim(), key))
    }

    /// `listener`: the device and the reply the sentence is for; the
    /// server's voice decides per reply of each device which voice speaks.
    pub(super) async fn speak(
        &self,
        text: &str,
        engine: Option<&str>,
        listener: &crate::voice::Listener,
    ) -> Result<SpeechAudio, ApiError> {
        if text.chars().count() > MAX_SPEAK_CHARS {
            return Err(bad(format!(
                "speak at most {MAX_SPEAK_CHARS} characters at a time"
            )));
        }
        if text.trim().is_empty() {
            return Err(bad("nothing to say"));
        }
        let (v, generation) = {
            let config = self.config.read();
            (config.voice.clone(), self.voice.piper_generation())
        };
        match speak_route(v.engine(), engine).map_err(bad)? {
            Route::OpenAi => {
                let (base, key) = self.openai().ok_or_else(|| {
                    bad("no OpenAI API key is saved (Settings → Privacy & safety → Passwords & keys)")
                })?;
                self.speak_http(&base, &key, "gpt-4o-mini-tts", "alloy", text)
                    .await
            }
            Route::OpenRouter => {
                let key = self.openrouter().ok_or_else(|| bad("No OpenRouter API key is saved for openrouter.ai. Check Passwords & keys or Models."))?;
                self.speak_http(
                    OPENROUTER_BASE,
                    &key,
                    OPENROUTER_SPEAK,
                    openrouter_voice(&v.openrouter_voice)?,
                    text,
                )
                .await
            }
            _ => {
                let voice_id =
                    Voice::voice_for(&v.server_voice, &crate::voice::server_language(&v.language));
                let wav = self
                    .voice
                    .speak_at(text, voice_id, generation, listener)
                    .await
                    .map_err(failure)?;
                let ms = crate::voice::wav::info(&wav)
                    .map_or(0, |i| (i.seconds() * 1000.0).round() as u64);
                Ok(SpeechAudio {
                    audio: b64(&wav),
                    mime: "audio/wav".into(),
                    ms,
                    pieces: 0,
                })
            }
        }
    }

    async fn speak_http(
        &self,
        base: &str,
        key: &str,
        model: &str,
        voice: &str,
        text: &str,
    ) -> Result<SpeechAudio, ApiError> {
        let base = safe_voice_url(base).map_err(bad)?;
        let client = speech_http(&base).await?;
        let resp = client
            .post(format!("{base}/audio/speech"))
            .bearer_auth(key)
            .json(&serde_json::json!({
                "model": model,
                "voice": voice,
                "input": text,
                // MP3 works in Android WebView, unlike headerless provider PCM.
                "response_format": "mp3",
            }))
            .timeout(std::time::Duration::from_secs(90))
            .send()
            .await
            .map_err(|e| {
                self.voice_provider_error(format!("speech request failed: {e}"), Some(key))
            })?;
        let status = resp.status();
        let mime = content_type(&resp);
        if !status.is_success() {
            return Err(voice_http_error(status.as_u16()));
        }
        let body = response_bytes(resp, SPEECH_BYTES)
            .await
            .map_err(|error| self.voice_provider_error(error, Some(key)))?;
        let audio_shape = match mime.as_str() {
            "audio/mpeg" | "audio/mp3" => {
                body.starts_with(b"ID3")
                    || (body.len() > 1 && body[0] == 0xff && body[1] & 0xe0 == 0xe0)
            }
            "audio/wav" | "audio/x-wav" => crate::voice::wav::info(&body).is_some(),
            "audio/ogg" => body.starts_with(b"OggS"),
            "audio/flac" => body.starts_with(b"fLaC"),
            _ => false,
        };
        if !audio_shape || body.is_empty() || serde_json::from_slice::<Value>(&body).is_ok() {
            return Err(self.voice_provider_error(
                "Speech service returned invalid audio (expected an audio content type).",
                Some(key),
            ));
        }
        Ok(SpeechAudio {
            audio: b64(&body),
            mime,
            ms: 0,
            pieces: 0,
        })
    }
}

// Streamed speech (`Speak::stream`).
#[path = "voice_stream.rs"]
mod stream;

#[cfg(test)]
#[path = "voice_openrouter_tests.rs"]
mod openrouter_tests;
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn conversation_offer_follows_the_voice_for_new_replies() {
        use crate::voice::Standby::*;
        for (engine, key, expected) in [
            ("off", true, "off"),
            ("device", false, "offered"),
            ("openai", false, "key"),
            ("openai", true, "offered"),
            ("openrouter", false, "key"),
            ("openrouter", true, "offered"),
        ] {
            assert_eq!(talk_offer(engine, key, false, None, "off"), expected);
        }
        for engine in ["auto", "server", "service"] {
            for (picked, natural, preparation, expected) in [
                (false, None, "ready", "standard"),
                (true, None, "off", "offered"),
                (false, Some(Speaks), "off", "offered"),
                (false, Some(Resting), "ready", "offered"),
                (false, Some(NoBuild), "queued", "standard"),
                (true, Some(TooSlow), "ready", "standard"),
                (true, Some(NotReady), "off", "standard"),
                (false, Some(NotReady), "failed", "standard"),
                (false, Some(NotReady), "unsupported", "standard"),
                (false, Some(NotReady), "queued", "preparing"),
                (false, Some(NotReady), "offline", "preparing"),
                (true, Some(NotReady), "ready", "preparing"),
            ] {
                assert_eq!(
                    talk_offer(engine, true, picked, natural, preparation),
                    expected,
                    "{engine} picked={picked} {natural:?} {preparation}"
                );
            }
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_slow_live_start_leaves_the_runtime_and_config_free() {
        let (engine, _dir, _) = super::super::test_support::engine().await;
        let voice = &engine.0.voice;
        voice.install_live_worker("#!/bin/sh\nexec sleep 60\n");
        voice.delay_starter();
        let start = engine.listen_start("first", Some("en"));
        tokio::pin!(start);
        assert!(
            futures::poll!(&mut start).is_pending(),
            "live start blocked the only runtime thread"
        );
        {
            let mut config = engine
                .0
                .config
                .try_write()
                .expect("start kept the config lock");
            config.voice.language = "fr".into();
            voice.reset_listen();
        }
        assert!(
            !start.await.unwrap().active(),
            "a settings change missed a pending start"
        );
    }

    #[tokio::test]
    async fn provider_errors_still_hide_expressions_and_the_provider_key() {
        let (engine, _dir, _) = super::super::test_support::engine().await;
        assert_eq!(
            engine
                .0
                .scrub_voice("token = lookup()\nfixture-key", Some("fixture-key")),
            "token = [REDACTED]\n[REDACTED]"
        );
    }

    #[test]
    fn speech_http_only_allows_exact_local_ranges() {
        for base in [
            "http://127.0.0.2/v1",
            "http://10.1.2.3",
            "http://172.16.2.3",
            "http://192.168.1.2",
            "http://169.254.1.2",
            "http://[::1]",
            "http://[fc00::1]",
            "http://[fd00::1]",
            "http://[fe80::1]",
            "http://[::ffff:127.0.0.1]",
        ] {
            assert!(safe_voice_url(base).is_ok(), "{base}");
        }
        for base in [
            "http://speech.example/v1",
            "http://8.8.8.8",
            "http://172.32.0.1",
            "http://100.64.0.1",
            "http://192.0.2.1",
            "http://0.0.0.0",
            "http://[::]",
            "http://[2001:db8::1]",
            "http://[ff02::1]",
        ] {
            assert_eq!(safe_voice_url(base), Err(HTTPS_REQUIRED), "{base}");
        }
        assert!(safe_voice_url("https://speech.example/v1").is_ok());
        assert!(local_name("speech.local"));
        assert!(local_name("speech"));
        assert!(!local_name("speech.local.example"));
        assert!(
            local_addresses(&["127.0.0.1:80".parse().unwrap(), "[::1]:80".parse().unwrap()])
                .is_ok()
        );
        for addrs in [
            vec![],
            vec!["8.8.8.8:80".parse().unwrap()],
            vec![
                "127.0.0.1:80".parse().unwrap(),
                "8.8.8.8:80".parse().unwrap(),
            ],
        ] {
            assert_eq!(local_addresses(&addrs), Err(HTTPS_REQUIRED));
        }
    }

    #[tokio::test]
    async fn speech_local_names_resolve_at_admission() {
        assert!(speech_http("http://localhost/v1").await.is_ok());
    }

    #[tokio::test]
    async fn pinned_hostname_reaches_loopback_without_system_dns() {
        use axum::{Router, body::Bytes, http::HeaderMap, routing::post};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let host = format!("voice-pin-fixture.local:{}", addr.port());
        let expected = host.clone();
        let app = Router::new().route(
            "/audio",
            post(move |headers: HeaderMap, body: Bytes| {
                let expected = expected.clone();
                async move {
                    assert_eq!(headers["host"].to_str().unwrap(), expected);
                    assert_eq!(headers["authorization"], "Bearer fixture-pin-key");
                    assert_eq!(body.as_ref(), b"fixture private audio");
                    axum::Json(serde_json::json!({"text":"pinned connection works"}))
                }
            }),
        );
        let server = tokio::spawn(async move {
            axum::serve(listener, app).await.unwrap();
        });
        let base = safe_voice_url(&format!("http://{host}")).unwrap();
        let url = url::Url::parse(&base).unwrap();
        // This name has no hosts entry or DNS setup. Exercise the exact client
        // builder used after production resolution, with checked loopback IPs.
        let client = speech_client(&url, &[addr]).unwrap();
        let response = client
            .post(format!("{base}/audio"))
            .bearer_auth("fixture-pin-key")
            .body("fixture private audio")
            .timeout(std::time::Duration::from_secs(5))
            .send()
            .await
            .unwrap();
        assert!(response.status().is_success());
        let body = response_bytes(response, TRANSCRIPT_BYTES).await.unwrap();
        assert_eq!(
            serde_json::from_slice::<Value>(&body).unwrap()["text"],
            "pinned connection works"
        );
        server.abort();
    }

    #[test]
    fn the_hint_goes_only_to_a_service_on_the_local_network() {
        for base in [
            // These must be private ranges: TEST-NET addresses aren't local.
            "http://192.168.0.10:8178/v1",
            "http://127.0.0.1:9000/v1",
            "http://example-host.local/v1",
            "http://pc/v1",
            "https://10.0.0.10/v1",
        ] {
            assert!(on_local_network(base), "{base}");
        }
        for base in [
            "https://api.groq.com/openai/v1",
            "https://whisper.example.org/v1",
            "https://example-host.local.example/v1",
            "https://8.8.8.8/v1",
            "not a url",
        ] {
            assert!(!on_local_network(base), "{base}");
        }
        // A GPU answers in well under a second; this bounds a dead service.
        assert_eq!(service_limit(Some(5.0)).as_secs_f64(), 3.5);
        assert_eq!(service_limit(Some(0.5)).as_secs_f64(), 2.5);
        assert_eq!(service_limit(Some(120.0)).as_secs_f64(), 38.0);
    }

    #[tokio::test]
    async fn the_chosen_service_gets_the_hint_and_a_dead_one_is_left_alone() {
        use axum::{Router, body::Bytes, routing::post};
        use std::sync::atomic::{AtomicUsize, Ordering};
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let hits = Arc::new(AtomicUsize::new(0));
        let prompts = Arc::new(Mutex::new(Vec::<String>::new()));
        let slow = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let app = Router::new().route(
            "/v1/audio/transcriptions",
            post({
                let (hits, prompts, slow) = (hits.clone(), prompts.clone(), slow.clone());
                move |body: Bytes| async move {
                    hits.fetch_add(1, Ordering::SeqCst);
                    // The multipart field named `prompt`, up to its boundary.
                    let body = String::from_utf8_lossy(&body).into_owned();
                    if let Some((_, rest)) = body.split_once("name=\"prompt\"\r\n\r\n") {
                        prompts
                            .lock()
                            .push(rest.split("\r\n--").next().unwrap_or("").to_string());
                    }
                    if slow.load(Ordering::SeqCst) {
                        tokio::time::sleep(std::time::Duration::from_secs(20)).await;
                    }
                    axum::Json(serde_json::json!({"text": " Spawn sub agents. "}))
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        {
            let mut c = engine.0.config.write();
            c.voice.engine = "service".into();
            c.voice.enabled = true;
            c.voice.base_url = format!("http://{addr}/v1");
            c.voice.model = "large-v3-turbo".into();
        }
        let chat = rt.st.lock().info.id.clone();
        engine
            .0
            .store
            .append(
                &chat,
                EntryBody::User {
                    content: vec![ContentPart::Text {
                        text: "Water the Dahlia bed, then ask Juniper.".into(),
                    }],
                    author: None,
                },
            )
            .unwrap();
        let wav = crate::voice::wav::encode_pcm16(16_000, &vec![300; 16_000]);
        let audio = b64(&wav);
        let heard = engine
            .0
            .transcribe(&audio, "audio/wav", None, false, Some("en"), Some(&chat))
            .await
            .unwrap();
        assert_eq!(
            (heard.text.as_str(), heard.engine.as_str()),
            ("Spawn sub agents.", "service")
        );
        assert!(heard.refined);
        let sent = prompts.lock().clone();
        assert_eq!(sent.len(), 1);
        assert!(
            sent[0].contains("Dahlia") && sent[0].contains("Juniper"),
            "{sent:?}"
        );

        let live = crate::voice::Heard {
            text: "spawn sub agents".into(),
            pcm: vec![1; 64_000],
        };
        let final_words = engine
            .0
            .refine_heard(
                None,
                Some(&chat),
                "en",
                live,
                FinalWait::new(Some(&engine.0.voice), 2.0, "en"),
            )
            .await;
        assert_eq!(final_words.text, "Spawn sub agents.");
        assert!(final_words.refined);
        assert_eq!(final_words.live, "spawn sub agents");

        // A service that doesn't answer in time fails the phrase quickly (no
        // engine of its own installed here) and is then left alone.
        slow.store(true, Ordering::SeqCst);
        let started = std::time::Instant::now();
        assert!(
            engine
                .0
                .transcribe(&audio, "audio/wav", None, false, Some("en"), None)
                .await
                .is_err()
        );
        assert!(
            started.elapsed() < std::time::Duration::from_secs(4),
            "{:?}",
            started.elapsed()
        );
        let before = hits.load(Ordering::SeqCst);
        let started = std::time::Instant::now();
        assert!(
            engine
                .0
                .transcribe(&audio, "audio/wav", None, false, Some("en"), None)
                .await
                .is_err()
        );
        assert!(started.elapsed() < std::time::Duration::from_millis(500));
        assert_eq!(hits.load(Ordering::SeqCst), before);
        server.abort();
    }

    /// The hint leaves the chat (Whisper's command line, a local service's
    /// request): only the person's own words go into it, nothing from a
    /// private chat, and no saved password or key.
    #[tokio::test]
    async fn the_hint_holds_only_the_persons_own_words_and_no_secrets() {
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let chat = rt.st.lock().info.id.clone();
        let said = |text: &str, author: Option<&str>| EntryBody::User {
            content: vec![ContentPart::Text { text: text.into() }],
            author: author.map(str::to_string),
        };
        engine
            .0
            .auth
            .set(
                "voice",
                Credential::ApiKey {
                    key: "Quartzvale".into(),
                },
            )
            .unwrap();
        let store = &engine.0.store;
        store
            .append(&chat, said("Water the Dahlia bed please.", None))
            .unwrap();
        // Somebody else's text: a helper's report with words from a page.
        store
            .append(
                &chat,
                said(
                    "The page says Zanzibar and Quixote come next.",
                    Some("subagent:a1"),
                ),
            )
            .unwrap();
        store
            .append(
                &chat,
                said(
                    "My key is Quartzvale and the pin is foobar7 for Juniper.",
                    None,
                ),
            )
            .unwrap();
        let hint = engine.0.voice_hint(Some(&chat));
        assert!(
            ["Dahlia", "Juniper"]
                .iter()
                .all(|&word| hint.contains(word)),
            "{hint}"
        );
        for absent in ["Zanzibar", "Quixote", "Quartzvale", "foobar7", "REDACTED"] {
            assert!(!hint.contains(absent), "{absent} in {hint}");
        }
        // A private chat gives nothing of its own to the hint.
        let private = engine
            .handle(
                Request::CreateSession {
                    cwd: None,
                    model: None,
                    title: None,
                    bot_id: None,
                    private: true,
                    lean: false,
                },
                Some("phone"),
            )
            .await
            .unwrap();
        let private: tessera_proto::SessionInfo = serde_json::from_value(private).unwrap();
        store
            .append(&private.id, said("Ask about Valparaiso tomorrow.", None))
            .unwrap();
        let hint = engine.0.voice_hint(Some(&private.id));
        assert!(!hint.contains("Valparaiso"), "{hint}");
        assert!(hint.contains("Tessera"), "{hint}");
    }

    /// A service that answers with the hint it was given: that is not what
    /// the person said, on this route either.
    #[tokio::test]
    async fn a_service_that_repeats_the_hint_has_heard_nothing() {
        use axum::{Router, body::Bytes, routing::post};
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let app = Router::new().route(
            "/v1/audio/transcriptions",
            post(|body: Bytes| async move {
                let body = String::from_utf8_lossy(&body).into_owned();
                let prompt = body
                    .split_once("name=\"prompt\"\r\n\r\n")
                    .map(|(_, rest)| rest.split("\r\n--").next().unwrap_or("").to_string())
                    .unwrap_or_default();
                axum::Json(serde_json::json!({ "text": prompt }))
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        {
            let mut c = engine.0.config.write();
            c.voice.engine = "service".into();
            c.voice.enabled = true;
            c.voice.base_url = format!("http://{addr}/v1");
            c.voice.model = "large-v3-turbo".into();
        }
        let chat = rt.st.lock().info.id.clone();
        engine
            .0
            .store
            .append(
                &chat,
                EntryBody::User {
                    content: vec![ContentPart::Text {
                        text: "Water the Dahlia bed, then ask Juniper.".into(),
                    }],
                    author: None,
                },
            )
            .unwrap();
        let wav = crate::voice::wav::encode_pcm16(16_000, &vec![300; 16_000]);
        let heard = engine
            .0
            .transcribe(
                &b64(&wav),
                "audio/wav",
                None,
                false,
                Some("en"),
                Some(&chat),
            )
            .await
            .unwrap();
        assert_eq!(heard.text, "");
        assert!(!heard.refined);
        // The same for the final words of a live phrase: the live words stay.
        let live = crate::voice::Heard {
            text: "restart the node".into(),
            pcm: vec![1; 64_000],
        };
        let heard = engine
            .0
            .refine_heard(
                None,
                Some(&chat),
                "en",
                live,
                FinalWait::new(Some(&engine.0.voice), 2.0, "en"),
            )
            .await;
        assert_eq!(
            (heard.text.as_str(), heard.engine.as_str()),
            ("restart the node", "server")
        );
        assert!(!heard.refined, "the service only repeated the hint");
        server.abort();
    }

    #[cfg(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    ))]
    #[tokio::test]
    async fn final_worker_waits_for_the_first_phrase_on_each_device() {
        let (engine, _dir, _rt) = super::super::test_support::engine().await;
        let worker = engine.0.voice.install_test_worker("open 900");
        for (device, name) in [("phone", 1), ("tablet", 2)] {
            let mut pcm = vec![0; 32_000];
            // On a busy server even a short phrase can take over a
            // second to decode, apart from opening the model.
            pcm[..2].copy_from_slice(&1100_i16.to_le_bytes());
            pcm[2] = name;
            let live = crate::voice::Heard {
                text: "live guess".into(),
                pcm,
            };
            let heard = engine
                .0
                .refine_heard(
                    Some(device),
                    None,
                    "en",
                    live,
                    FinalWait::new(Some(&engine.0.voice), 1.0, "en"),
                )
                .await;
            assert!(heard.refined, "{device}: {}", heard.text);
            assert_eq!(heard.text, format!("phrase {name}"));
        }
        assert_eq!(
            std::fs::read_to_string(worker.with_file_name("starts"))
                .unwrap()
                .lines()
                .count(),
            2
        );
    }

    #[cfg(all(
        target_os = "linux",
        any(target_arch = "x86_64", target_arch = "aarch64")
    ))]
    #[tokio::test]
    async fn final_worker_that_never_opens_returns_live_words_after_the_bound() {
        use std::time::{Duration, Instant};
        let (engine, _dir, _rt) = super::super::test_support::engine().await;
        engine.0.voice.install_test_worker("open 30000");
        let live = crate::voice::Heard {
            text: "live guess".into(),
            pcm: vec![0; 32_000],
        };
        let began = Instant::now();
        let heard = engine
            .0
            .refine_heard(
                Some("phone"),
                None,
                "en",
                live,
                FinalWait::new(Some(&engine.0.voice), 1.0, "en"),
            )
            .await;
        assert!(!heard.refined);
        assert_eq!(heard.text, "live guess");
        let took = began.elapsed();
        assert!(
            (Duration::from_millis(2900)..Duration::from_millis(3700)).contains(&took),
            "{took:?}"
        );
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn a_stalled_live_end_releases_the_worker_at_the_final_deadline() {
        use std::time::Duration;
        let (engine, _dir, _) = super::super::test_support::engine().await;
        engine
            .0
            .voice
            .install_live_worker("#!/bin/sh\nprintf '\\001'\nexec sleep 60\n");
        let mut live = engine.listen_start("first", Some("en")).await.unwrap();
        tokio::time::pause();
        let since = tokio::time::Instant::now();
        let end =
            Engine::listen_end(&mut live, Some((engine.clone(), "first".into(), None))).unwrap();
        let result = tokio::time::timeout(Duration::from_secs(3), end)
            .await
            .expect("the live decoder outlasted the final deadline");
        assert_eq!(result.unwrap_err().code, ErrorCode::Provider);
        assert!(live.cancel.is_cancelled());
        assert!(
            (Duration::from_millis(2500)..Duration::from_millis(2600)).contains(&since.elapsed())
        );
        tokio::time::resume();
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                match engine.listen_start("first", Some("en")).await {
                    Ok(_) => break,
                    Err(e) if e.code == ErrorCode::Busy => tokio::task::yield_now().await,
                    Err(e) => panic!("{e:?}"),
                }
            }
        })
        .await
        .expect("the old worker held the slot");
    }

    /// Even a queued end with no separate hearing expires. Time spent
    /// waiting to poll the answer counts, for short and long phrases.
    #[tokio::test(start_paused = true)]
    async fn the_final_words_have_one_deadline() {
        use std::time::Duration;
        use tokio::time::Instant;
        for (bytes, millis) in [(16_000, 2_500), (160_000, 3_500), (3_840_000, 38_000)] {
            let mut live = crate::voice::Listen::delayed_end(
                crate::voice::Heard {
                    text: "too late".into(),
                    pcm: vec![1; bytes],
                },
                Duration::from_secs(60),
            );
            let since = Instant::now();
            let end = Engine::listen_end(&mut live, None).unwrap();
            tokio::time::advance(Duration::from_secs(1)).await;
            assert_eq!(end.await.unwrap_err().code, ErrorCode::Provider);
            let expected = Duration::from_millis(millis);
            assert!((expected..expected + Duration::from_millis(10)).contains(&since.elapsed()));
            assert!(live.cancel.is_cancelled());
        }
    }

    /// The deadline holds in time, not only in arithmetic: a service that
    /// takes the phrase and never answers is left once the time since the
    /// app asked is up, the live decoder's own end included, and the live
    /// words are the answer.
    #[tokio::test]
    async fn the_final_words_come_in_time_when_the_service_never_answers() {
        use std::time::{Duration, Instant};
        let (engine, _dir, rt) = super::super::test_support::engine().await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let mut held = Vec::new();
            while let Ok((socket, _)) = listener.accept().await {
                held.push(socket);
            }
        });
        {
            let mut c = engine.0.config.write();
            c.voice.engine = "service".into();
            c.voice.enabled = true;
            c.voice.base_url = format!("http://{addr}/v1");
            c.voice.model = "large-v3-turbo".into();
        }
        let chat = rt.st.lock().info.id.clone();
        // Two seconds of sound.
        let phrase = || crate::voice::Heard {
            text: "restart the node".into(),
            pcm: vec![1; 64_000],
        };
        let whole = Duration::from_millis(2600);
        for delay in [Duration::from_millis(1600), Duration::ZERO] {
            let mut live = crate::voice::Listen::delayed_end(phrase(), delay);
            let began = Instant::now();
            let end = Engine::listen_end(
                &mut live,
                Some((engine.clone(), "first".into(), Some(chat.clone()))),
            )
            .unwrap();
            let heard = end.await.unwrap();
            assert_eq!(heard.text, "restart the node");
            assert!(!heard.refined, "the final hearing timed out");
            let took = began.elapsed();
            assert!(
                took >= whole - Duration::from_millis(100)
                    && took < whole + Duration::from_millis(600),
                "{took:?} of {whole:?}"
            );
        }
        server.abort();
    }

    #[test]
    fn audio_goes_only_where_the_choice_allows() {
        // Private choices never reach a cloud service.
        for e in ["auto", "server"] {
            assert_eq!(listen_route(e, None), Ok(Route::Server));
            assert_eq!(listen_route(e, Some("server")), Ok(Route::Server));
            assert!(
                listen_route(e, Some("openai"))
                    .unwrap_err()
                    .contains("OpenAI")
            );
            assert!(listen_route(e, Some("service")).is_err());
            assert_eq!(speak_route(e, None), Ok(Route::Server));
            assert!(speak_route(e, Some("openai")).is_err());
        }
        // OpenAI when chosen; the server's own engine stays allowed.
        assert_eq!(listen_route("openai", None), Ok(Route::OpenAi));
        assert_eq!(listen_route("openai", Some("openai")), Ok(Route::OpenAi));
        assert_eq!(listen_route("openai", Some("server")), Ok(Route::Server));
        assert!(listen_route("openai", Some("service")).is_err());
        assert_eq!(speak_route("openai", None), Ok(Route::OpenAi));
        // The other service transcribes; speech comes from the server.
        assert_eq!(listen_route("service", None), Ok(Route::Service));
        assert!(listen_route("service", Some("openai")).is_err());
        assert_eq!(speak_route("service", None), Ok(Route::Server));
        // Off, or each device on its own: the server handles nothing.
        for e in ["off", "device"] {
            for asked in [None, Some("server"), Some("openai"), Some("service")] {
                assert!(listen_route(e, asked).is_err(), "{e} {asked:?}");
                assert!(speak_route(e, asked).is_err(), "{e} {asked:?}");
            }
        }
        assert!(
            listen_route("device", None)
                .unwrap_err()
                .contains("each device")
        );
    }
}
