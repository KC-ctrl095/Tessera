//! Model prices and the last good public catalog snapshot.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use anyhow::{Result, bail};
use parking_lot::Mutex;
use serde::de::{IgnoredAny, MapAccess, Visitor};
use serde::{Deserialize, Deserializer, Serialize};
use tessera_proto::{Billing, FactOrigin, FactSource, Price, ProviderKind};

use crate::auth::Credential;
use crate::config::{Config, ProviderConfig};
use crate::util::now_ms;

/// The provider id under which chats run by the user's own Claude Code
/// (`claude -p`) are recorded: a Claude Pro/Max subscription.
pub const CLAUDE_CODE: &str = "claude-code";

mod subscriptions;
pub use subscriptions::{follow_plan, standard_plan};

/// Catalog sellers with a known endpoint mapping.
const KEPT: &[&str] = &[
    "openai",
    "anthropic",
    "google",
    "deepseek",
    "mistral",
    "xai",
    "moonshotai",
    "zai",
    "alibaba",
    "minimax",
    "openrouter",
];

/// API hosts and the catalog provider whose prices they charge.
const HOSTS: &[(&str, &str)] = &[
    ("openrouter.ai", "openrouter"),
    ("api.openai.com", "openai"),
    ("api.anthropic.com", "anthropic"),
    ("generativelanguage.googleapis.com", "google"),
    ("api.deepseek.com", "deepseek"),
    ("api.mistral.ai", "mistral"),
    ("api.x.ai", "xai"),
    ("api.moonshot.ai", "moonshotai"),
    ("api.z.ai", "zai"),
    ("dashscope-intl.aliyuncs.com", "alibaba"),
    ("api.minimax.io", "minimax"),
];

const DAY_MS: u64 = 24 * 60 * 60 * 1000;
/// After a failed download, wait this long before trying again.
const RETRY_MS: u64 = 60 * 60 * 1000;
const MAX_BYTES: usize = 32 << 20;

/// How a provider is paid for: a flat-fee plan (ChatGPT sign-in, Claude
/// Code, or a plan the user set), nothing (an OpenAI-compatible server on
/// this machine or network, or one without a key), else per token.
pub fn billing(cfg: &ProviderConfig, cred: Option<&Credential>, config: &Config) -> Billing {
    if cfg.id == CLAUDE_CODE
        || matches!(
            cfg.kind,
            ProviderKind::OpenaiCodex | ProviderKind::ClaudeCode
        )
        || config.pricing.subscriptions.contains_key(&cfg.id)
        || matches!(cred, Some(Credential::Oauth { .. }))
    {
        return Billing::Subscription;
    }
    let internal =
        url::Url::parse(&cfg.base_url).is_ok_and(|u| crate::tools::web::internal_url(&u));
    if cfg.kind == ProviderKind::OpenaiChat && (internal || cred.is_none()) {
        Billing::Local
    } else {
        Billing::Api
    }
}

/// The catalog provider whose prices `cfg`'s endpoint charges, if known.
pub fn catalog_home(cfg: &ProviderConfig) -> Option<&'static str> {
    if cfg.kind == ProviderKind::ClaudeCode {
        return Some("anthropic");
    }
    if cfg.kind == ProviderKind::OpenaiCodex {
        return crate::providers::same_origin(&cfg.base_url, crate::auth::CODEX_BASE_URL)
            .then_some("openai");
    }
    let url = url::Url::parse(&cfg.base_url).ok()?;
    if url.scheme() != "https" {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    HOSTS.iter().find(|(h, _)| host == *h).map(|(_, p)| *p)
}

type Prices = HashMap<String, HashMap<String, Price>>;
type CatalogFacts = HashMap<String, HashMap<String, PublicModel>>;

#[derive(Default, Serialize, Deserialize)]
struct Cached {
    fetched_at: u64,
    providers: Prices,
    #[serde(default)]
    fast_providers: Prices,
    #[serde(default)]
    facts: CatalogFacts,
    /// When each retained entry was last read successfully, not when its siblings were checked.
    #[serde(default, skip_serializing_if = "HashMap::is_empty")]
    retained: HashMap<String, HashMap<String, u64>>,
    #[serde(default)]
    url: String,
    #[serde(default)]
    etag: Option<String>,
}

#[derive(Default)]
struct State {
    loaded: bool,
    revalidated: bool,
    cached: Cached,
    failed_at: Option<u64>,
    miss_at: Option<u64>,
}

pub struct Catalog {
    file: PathBuf,
    url: String,
    http: reqwest::Client,
    state: Mutex<State>,
    fetching: tokio::sync::Mutex<()>,
    pub(crate) wake: tokio::sync::Notify,
}

impl Catalog {
    pub fn new(data_dir: &std::path::Path, url: &str) -> Self {
        Self::with_http(
            data_dir,
            url,
            reqwest::Client::builder()
                .no_proxy()
                .redirect(reqwest::redirect::Policy::none())
                .build()
                .expect("building the public catalog client"),
        )
    }

    pub(crate) fn with_http(data_dir: &std::path::Path, url: &str, http: reqwest::Client) -> Self {
        Self {
            file: data_dir.join("price-catalog.json"),
            url: url.into(),
            http,
            state: Mutex::new(State::default()),
            fetching: tokio::sync::Mutex::new(()),
            wake: tokio::sync::Notify::new(),
        }
    }

    fn with<T>(&self, f: impl FnOnce(&mut State) -> T) -> T {
        let mut st = self.state.lock();
        if !st.loaded {
            st.loaded = true;
            if let Ok(file) = std::fs::File::open(&self.file) {
                use std::io::Read;
                let mut body = Vec::new();
                if file
                    .take(MAX_BYTES as u64 + 1)
                    .read_to_end(&mut body)
                    .is_ok()
                    && body.len() <= MAX_BYTES
                    && let Ok(c) = serde_json::from_slice::<Cached>(&body)
                {
                    st.cached = c;
                }
            }
        }
        f(&mut st)
    }

    pub(crate) fn entry(
        &self,
        home: Option<&str>,
        model: &str,
    ) -> Option<(PublicModel, FactOrigin)> {
        let home = home?;
        self.with(|st| {
            let c = &st.cached;
            let price = c.providers.get(home).and_then(|p| p.get(model)).copied();
            let fast_price = c
                .fast_providers
                .get(home)
                .and_then(|p| p.get(model))
                .copied();
            let facts = c.facts.get(home).and_then(|p| p.get(model));
            if price.is_none() && fast_price.is_none() && facts.is_none() {
                return None;
            }
            let retained_at = c.retained.get(home).and_then(|p| p.get(model)).copied();
            Some((
                PublicModel {
                    price,
                    fast_price,
                    ..facts.cloned().unwrap_or_default()
                },
                FactOrigin {
                    source: FactSource::Catalog,
                    checked_at: Some(retained_at.unwrap_or(c.fetched_at)),
                    stale: retained_at.is_some()
                        || !st.revalidated
                        || st.failed_at.is_some()
                        || c.url != self.url
                        || now_ms().saturating_sub(c.fetched_at) >= DAY_MS,
                },
            ))
        })
    }

    pub fn lookup(&self, home: Option<&str>, model: &str) -> Option<Price> {
        self.entry(home, model)?.0.price
    }

    pub fn lookup_fast(&self, home: Option<&str>, model: &str) -> Option<Price> {
        self.entry(home, model)?.0.fast_price
    }

    fn due(&self, missing: bool) -> bool {
        let now = now_ms();
        self.with(|st| {
            st.failed_at
                .is_none_or(|at| now.saturating_sub(at) >= RETRY_MS)
                && if missing {
                    st.miss_at.is_none_or(|at| now.saturating_sub(at) >= 60_000)
                } else {
                    st.cached.url != self.url || now.saturating_sub(st.cached.fetched_at) >= DAY_MS
                }
        })
    }

    #[cfg(test)]
    pub(crate) fn expire_for_test(&self) {
        self.with(|st| st.cached.fetched_at = 0);
    }

    pub(crate) fn request_missing(&self) {
        if self.due(true) {
            self.wake.notify_one();
        }
    }

    /// True when the displayed facts (including their freshness) need updating.
    pub async fn refresh(&self, missing: bool) -> bool {
        let _one = self.fetching.lock().await;
        if !self.due(missing) {
            return false;
        }
        if missing {
            self.with(|s| s.miss_at = Some(now_ms()));
        }
        match self.download().await {
            // A look for a missing price that brings nothing new is no news.
            Ok(new) => new || !missing,
            Err(e) => {
                let (status, category) = match e {
                    CatalogError::InvalidUrl => (None, "invalid_url"),
                    CatalogError::InvalidBody(status) => (Some(status), "invalid_body"),
                    CatalogError::Status(status) => (Some(status), "http"),
                    CatalogError::Network(status) => (status, "network"),
                };
                let status =
                    status.map_or_else(|| "no response".into(), |n| n.as_u16().to_string());
                tracing::debug!(provider = "public_catalog", %status, category, "model discovery failed");
                self.with(|s| s.failed_at.replace(now_ms()).is_none())
            }
        }
    }

    /// Whether the list is another one now.
    async fn download(&self) -> Result<bool, CatalogError> {
        let url = url::Url::parse(&self.url).map_err(|_| CatalogError::InvalidUrl)?;
        if url.scheme() != "https"
            || !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
            || url.host_str().is_none()
        {
            return Err(CatalogError::InvalidUrl);
        }
        let etag = self.with(|st| {
            (st.cached.url == self.url)
                .then(|| st.cached.etag.clone())
                .flatten()
        });
        let mut req = self
            .http
            .get(url)
            .header("accept", "application/json")
            .timeout(std::time::Duration::from_secs(30));
        if let Some(tag) = &etag {
            req = req.header(reqwest::header::IF_NONE_MATCH, tag);
        }
        let mut res = req.send().await.map_err(|_| CatalogError::Network(None))?;
        let status = res.status();
        if res.status() == reqwest::StatusCode::NOT_MODIFIED && etag.is_some() {
            self.with(|st| {
                st.cached.fetched_at = now_ms();
                st.revalidated = true;
                st.failed_at = None;
                self.save(&st.cached);
            });
            return Ok(false);
        }
        if res.status() != reqwest::StatusCode::OK {
            return Err(CatalogError::Status(res.status()));
        }
        let etag = res
            .headers()
            .get(reqwest::header::ETAG)
            .and_then(|v| v.to_str().ok())
            .filter(|v| {
                v.len() <= 256 && v.ends_with('"') && (v.starts_with('"') || v.starts_with("W/\""))
            })
            .map(str::to_string);
        if res
            .content_length()
            .is_some_and(|len| len > MAX_BYTES as u64)
        {
            return Err(CatalogError::InvalidBody(status));
        }
        let mut body = Vec::new();
        while let Some(chunk) = res
            .chunk()
            .await
            .map_err(|_| CatalogError::Network(Some(status)))?
        {
            if chunk.len() > MAX_BYTES - body.len() {
                return Err(CatalogError::InvalidBody(status));
            }
            body.extend_from_slice(&chunk);
        }
        let Kept {
            providers,
            fast_providers,
            facts,
            invalid,
        } = parse(&body).map_err(|_| CatalogError::InvalidBody(status))?;
        let mut cached = Cached {
            fetched_at: now_ms(),
            providers,
            fast_providers,
            facts,
            url: self.url.clone(),
            etag,
            ..Default::default()
        };
        self.with(|st| {
            for (provider, model) in invalid {
                cached.retain_entry(&st.cached, &provider, &model);
            }
            self.save(&cached);
            st.cached = cached;
            st.revalidated = true;
            st.failed_at = None;
        });
        Ok(true)
    }

    fn save(&self, cached: &Cached) {
        let saved = serde_json::to_vec(cached)
            .map_err(anyhow::Error::from)
            .and_then(|bytes| crate::config::write_atomic(&self.file, &bytes, false));
        if let Err(e) = saved {
            tracing::warn!("saving the public model catalog: {e}");
        }
    }
}

#[derive(Debug)]
enum CatalogError {
    InvalidUrl,
    InvalidBody(reqwest::StatusCode),
    Status(reqwest::StatusCode),
    Network(Option<reqwest::StatusCode>),
}

impl Cached {
    fn retain_entry(&mut self, old: &Self, seller: &str, model: &str) {
        fn keep<T: Clone>(
            new: &mut HashMap<String, HashMap<String, T>>,
            old: &HashMap<String, HashMap<String, T>>,
            seller: &str,
            model: &str,
        ) -> bool {
            if let Some(value) = old.get(seller).and_then(|rows| rows.get(model)) {
                new.entry(seller.into())
                    .or_default()
                    .insert(model.into(), value.clone());
                return true;
            }
            false
        }
        // Keep all parts of the old entry, including caches from before facts were stored.
        let kept = keep(&mut self.providers, &old.providers, seller, model)
            | keep(&mut self.fast_providers, &old.fast_providers, seller, model)
            | keep(&mut self.facts, &old.facts, seller, model);
        if kept {
            let at = old
                .retained
                .get(seller)
                .and_then(|rows| rows.get(model))
                .copied();
            self.retained
                .entry(seller.into())
                .or_default()
                .insert(model.into(), at.unwrap_or(old.fetched_at));
        }
    }
}

fn parse(body: &[u8]) -> Result<Kept> {
    let facts: Kept = serde_json::from_slice(body)?;
    if facts.facts.is_empty() {
        bail!("no models in the catalog");
    }
    Ok(facts)
}

#[derive(Default)]
struct Kept {
    providers: Prices,
    fast_providers: Prices,
    facts: CatalogFacts,
    invalid: Vec<(String, String)>,
}

#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct PublicModel {
    pub name: Option<String>,
    pub limit: Limits,
    pub input_modalities: Option<Vec<String>>,
    pub output_modalities: Option<Vec<String>>,
    pub attachment: Option<bool>,
    pub reasoning: Option<bool>,
    pub reasoning_options: Option<Vec<ReasoningOption>>,
    pub tool_call: Option<bool>,
    pub release_date: Option<String>,
    pub fast: Option<FastHint>,
    #[serde(skip)]
    pub price: Option<Price>,
    #[serde(skip)]
    pub fast_price: Option<Price>,
}

#[derive(Default, Clone, Deserialize, Serialize)]
pub(crate) struct Limits {
    pub context: Option<u64>,
    pub input: Option<u64>,
    pub output: Option<u64>,
}

#[derive(Clone, Deserialize, Serialize)]
pub(crate) struct ReasoningOption {
    #[serde(rename = "type")]
    pub kind: String,
    pub values: Option<Vec<String>>,
    pub min: Option<u64>,
    pub max: Option<u64>,
}

#[derive(Clone, Copy, Deserialize, Serialize)]
pub(crate) enum FastHint {
    Priority,
    Claude,
    Unknown,
}

impl FastHint {
    pub(crate) fn supported(self, kind: ProviderKind) -> bool {
        matches!(
            (self, kind),
            (
                Self::Priority,
                ProviderKind::OpenaiResponses | ProviderKind::OpenaiCodex
            ) | (Self::Claude, ProviderKind::ClaudeCode)
        )
    }
}

#[derive(Deserialize)]
struct RawProvider {
    models: HashMap<String, Box<serde_json::value::RawValue>>,
}

#[derive(Deserialize)]
struct RawModel {
    id: Option<String>,
    name: Option<String>,
    limit: Option<Limits>,
    modalities: Option<RawModalities>,
    attachment: Option<bool>,
    reasoning: Option<bool>,
    reasoning_options: Option<Vec<ReasoningOption>>,
    tool_call: Option<bool>,
    release_date: Option<String>,
    cost: Option<RawCost>,
    experimental: Option<RawExperimental>,
}

#[derive(Default, Deserialize)]
struct RawModalities {
    input: Option<Vec<String>>,
    output: Option<Vec<String>>,
}

#[derive(Deserialize)]
struct RawExperimental {
    modes: Option<RawModes>,
}

#[derive(Deserialize)]
struct RawModes {
    fast: Option<RawMode>,
}

#[derive(Deserialize)]
struct RawMode {
    cost: Option<RawCost>,
    provider: Option<RawHint>,
}

#[derive(Deserialize)]
struct RawHint {
    body: Option<RawBody>,
}

#[derive(Deserialize)]
struct RawBody {
    service_tier: Option<String>,
    speed: Option<String>,
}

#[derive(Deserialize)]
struct RawCost {
    input: Option<f64>,
    output: Option<f64>,
    cache_read: Option<f64>,
    cache_write: Option<f64>,
}

impl RawCost {
    fn price(self) -> Result<Option<Price>> {
        if [self.input, self.output, self.cache_read, self.cache_write]
            .into_iter()
            .flatten()
            .any(|r| !(0.0..=10_000.0).contains(&r))
        {
            bail!("rate out of bounds");
        }
        Ok(self.input.zip(self.output).map(|(input, output)| Price {
            input,
            output,
            cache_read: self.cache_read,
            cache_write: self.cache_write,
        }))
    }
}

fn safe_text(s: &str, max: usize) -> bool {
    !s.is_empty() && s.len() <= max && !s.chars().any(char::is_control)
}

impl RawModel {
    fn check(self, id: &str) -> Result<PublicModel> {
        let limit = self.limit.unwrap_or_default();
        let modes = self.modalities.unwrap_or_default();
        let valid_list =
            |values: &[String]| values.len() <= 32 && values.iter().all(|v| safe_text(v, 80));
        if !safe_text(id, 256)
            || self.id.as_deref().is_some_and(|inner| inner != id)
            || self.name.as_ref().is_some_and(|s| !safe_text(s, 256))
            || self.release_date.as_ref().is_some_and(|s| {
                s.len() > 10 || !s.bytes().all(|b| b.is_ascii_digit() || b == b'-')
            })
            || [limit.context, limit.input, limit.output]
                .into_iter()
                .flatten()
                .any(|n| n > 100_000_000)
            || [modes.input.as_deref(), modes.output.as_deref()]
                .into_iter()
                .flatten()
                .any(|v| !valid_list(v))
            || self.reasoning_options.as_ref().is_some_and(|opts| {
                opts.len() > 32
                    || opts.iter().any(|o| {
                        !safe_text(&o.kind, 80)
                            || o.values.as_deref().is_some_and(|v| !valid_list(v))
                            || [o.min, o.max]
                                .into_iter()
                                .flatten()
                                .any(|n| n > 100_000_000)
                    })
            })
        {
            bail!("model facts out of bounds");
        }
        let mut mode = self.experimental.and_then(|e| e.modes?.fast);
        let fast = mode.as_mut().map(|m| {
            let hints = m.provider.take().and_then(|p| p.body);
            match hints.as_ref() {
                Some(h) if h.service_tier.as_deref() == Some("priority") => FastHint::Priority,
                Some(h) if h.speed.as_deref() == Some("fast") => FastHint::Claude,
                _ => FastHint::Unknown,
            }
        });
        Ok(PublicModel {
            name: self.name,
            limit,
            input_modalities: modes.input,
            output_modalities: modes.output,
            attachment: self.attachment,
            reasoning: self.reasoning,
            reasoning_options: self.reasoning_options,
            tool_call: self.tool_call,
            release_date: self.release_date,
            fast,
            price: self.cost.map(RawCost::price).transpose()?.flatten(),
            fast_price: mode
                .and_then(|m| m.cost)
                .map(RawCost::price)
                .transpose()?
                .flatten(),
        })
    }
}

impl<'de> Deserialize<'de> for Kept {
    fn deserialize<D: Deserializer<'de>>(d: D) -> Result<Self, D::Error> {
        struct V;
        impl<'de> Visitor<'de> for V {
            type Value = Kept;
            fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
                f.write_str("providers by id")
            }
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Kept, A::Error> {
                use serde::de::Error;
                let mut out = Kept::default();
                let mut seen = HashSet::new();
                while let Some(id) = map.next_key::<String>()? {
                    if !KEPT.contains(&id.as_str()) {
                        map.next_value::<IgnoredAny>()?;
                        continue;
                    }
                    let p: RawProvider = map.next_value()?;
                    if !seen.insert(id.clone()) || p.models.len() > 4096 {
                        return Err(A::Error::custom("invalid catalog inventory"));
                    }
                    let mut entries = HashMap::new();
                    for (model, m) in p.models {
                        let Ok(mut m) = serde_json::from_str::<RawModel>(m.get())
                            .map_err(anyhow::Error::from)
                            .and_then(|m| m.check(&model))
                        else {
                            out.invalid.push((id.clone(), model));
                            continue;
                        };
                        if let Some(price) = m.price.take() {
                            out.providers
                                .entry(id.clone())
                                .or_default()
                                .insert(model.clone(), price);
                        }
                        if let Some(price) = m.fast_price.take() {
                            out.fast_providers
                                .entry(id.clone())
                                .or_default()
                                .insert(model.clone(), price);
                        }
                        entries.insert(model, m);
                    }
                    if !entries.is_empty() {
                        out.facts.insert(id, entries);
                    }
                }
                Ok(out)
            }
        }
        d.deserialize_map(V)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn provider(id: &str, kind: ProviderKind, url: &str) -> ProviderConfig {
        ProviderConfig {
            id: id.into(),
            name: String::new(),
            kind,
            base_url: url.into(),
            discover: false,
            models: Vec::new(),
            headers: Default::default(),
            reasoning_replay: Default::default(),
            parallel: None,
        }
    }

    #[test]
    fn who_pays_how() {
        let mut config = Config::default();
        let key = Credential::ApiKey { key: "k".into() };
        let oauth = Credential::Oauth {
            access: "a".into(),
            refresh: String::new(),
            expires: 0,
            account_id: None,
            email: None,
        };
        let anthropic = provider(
            "anthropic",
            ProviderKind::Anthropic,
            "https://api.anthropic.com",
        );
        let codex = provider(
            "openai-codex",
            ProviderKind::OpenaiCodex,
            crate::auth::CODEX_BASE_URL,
        );
        let local = provider(
            "local",
            ProviderKind::OpenaiChat,
            "http://127.0.0.1:1234/v1",
        );
        let router = provider(
            "openrouter",
            ProviderKind::OpenaiChat,
            "https://openrouter.ai/api/v1",
        );
        let claude = provider(CLAUDE_CODE, ProviderKind::ClaudeCode, "");
        assert_eq!(billing(&anthropic, Some(&key), &config), Billing::Api);
        assert_eq!(
            billing(&codex, Some(&oauth), &config),
            Billing::Subscription
        );
        assert_eq!(billing(&codex, None, &config), Billing::Subscription);
        assert_eq!(billing(&claude, None, &config), Billing::Subscription);
        // A llama.cpp on this machine is free, key or not; a hosted one isn't.
        assert_eq!(billing(&local, None, &config), Billing::Local);
        assert_eq!(billing(&local, Some(&key), &config), Billing::Local);
        assert_eq!(billing(&router, Some(&key), &config), Billing::Api);
        // A plan set for a pay-per-token provider (a "coding plan").
        config
            .pricing
            .subscriptions
            .insert("openrouter".into(), Default::default());
        assert_eq!(billing(&router, Some(&key), &config), Billing::Subscription);
        assert_eq!(catalog_home(&codex), Some("openai"));
        assert_eq!(catalog_home(&claude), Some("anthropic"));
        assert_eq!(catalog_home(&router), Some("openrouter"));
        assert_eq!(catalog_home(&local), None);
        assert_eq!(
            catalog_home(&provider(
                "x",
                ProviderKind::OpenaiChat,
                "https://evil-api.x.ai.example/v1"
            )),
            None
        );
    }

    #[test]
    fn the_catalog_keeps_only_first_party_prices_and_survives_restarts() {
        let body = serde_json::json!({
            "openai": {"id": "openai", "name": "OpenAI", "models": {
                "gpt-6.1-sol": {"id": "gpt-6.1-sol", "limit": {"context": 1}, "cost": {"input": 2.0, "output": 10.0, "cache_read": 0.1, "tiers": [{"input": 4.0}]}, "experimental": {"modes": {"fast": {"cost": {"input": 4, "output": 20, "cache_read": 0.2, "cache_write": 5}, "provider": {"body": {"service_tier": "priority"}}}}}},
                "gpt-image-2": {"id": "gpt-image-2"}
            }},
            "anthropic": {"models": {"claude-new-1": {"cost": {"input": 3.0, "output": 15.0, "cache_read": 0.3, "cache_write": 3.75}}}},
            "some-reseller": {"models": {"gpt-6.1-sol": {"cost": {"input": 9.0, "output": 9.0}}}},
            "openrouter": {"models": {"openai/gpt-6.1-sol": {"cost": {"input": 2.5, "output": 12.0}}}}
        });
        let Kept {
            providers: parsed,
            fast_providers,
            facts,
            ..
        } = parse(body.to_string().as_bytes()).unwrap();
        assert!(!parsed.contains_key("some-reseller"));
        assert_eq!(
            parsed["openai"].len(),
            1,
            "an entry without a price still has facts"
        );
        assert!(parse(b"{\"other\": {}}").is_err());
        assert!(parse(b"not json").is_err());

        let dir = tempfile::tempdir().unwrap();
        let cat = Catalog::new(dir.path(), crate::config::CATALOG_URL);
        assert!(cat.due(false) && cat.lookup(Some("openai"), "gpt-6.1-sol").is_none());
        let cached = Cached {
            fetched_at: now_ms(),
            providers: parsed,
            fast_providers,
            facts,
            url: cat.url.clone(),
            ..Default::default()
        };
        std::fs::write(
            dir.path().join("price-catalog.json"),
            serde_json::to_vec(&cached).unwrap(),
        )
        .unwrap();
        let cat = Catalog::new(dir.path(), crate::config::CATALOG_URL);
        assert_eq!(
            cat.lookup_fast(Some("openai"), "gpt-6.1-sol"),
            Some(Price::new(4.0, 20.0, 0.2, 5.0))
        );
        assert_eq!(
            cat.lookup_fast(Some("openrouter"), "openai/gpt-6.1-sol"),
            None
        );
        assert!(!cat.due(false) && cat.due(true));
        cat.with(|st| st.miss_at = Some(now_ms()));
        assert!(!cat.due(true), "concurrent misses share a download");
        cat.with(|st| st.failed_at = Some(now_ms()));
        assert!(!cat.due(false) && !cat.due(true));
        assert!(cat.entry(Some("openai"), "gpt-6.1-sol").unwrap().1.stale);
        let p = cat.lookup(Some("openai"), "gpt-6.1-sol").unwrap();
        assert_eq!(
            (p.input, p.cache_read, p.cache_write),
            (2.0, Some(0.1), None)
        );
        // Only the exact seller and model key.
        assert_eq!(
            cat.lookup(Some("openrouter"), "openai/gpt-6.1-sol")
                .unwrap()
                .input,
            2.5
        );
        assert!(
            cat.lookup(Some("openrouter"), "anthropic/claude-new-1")
                .is_none()
        );
        assert!(cat.lookup(Some("openai"), "vendor/gpt-6.1-sol").is_none());
        assert!(cat.lookup(None, "gpt-6.1-sol").is_none());
        assert!(cat.lookup(None, "qwen3-32b").is_none());
    }

    #[tokio::test]
    async fn the_last_good_catalog_survives_bad_replies_and_offline_restart() {
        use axum::{
            Router,
            response::{IntoResponse, Redirect},
            routing::get,
        };
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        let reply = Arc::new(AtomicUsize::new(0));
        let app = Router::new()
            .route("/redirected", get(|| async { r#"{"openai":{"models":{"fixture":{"cost":{"input":99,"output":99}}}}}"# }))
            .route("/api.json", get({ let reply = reply.clone(); move |headers: axum::http::HeaderMap| {
                let n = reply.load(Ordering::SeqCst);
                async move {
                    if n > 0 { assert_eq!(headers["if-none-match"], "\"saved\""); }
                    match n {
                        0 => ([ ("etag", "\"saved\"") ], r#"{"openai":{"models":{"fixture":{"cost":{"input":2,"output":3}}}}}"#).into_response(),
                        1 => axum::http::StatusCode::NOT_MODIFIED.into_response(),
                        2 => r#"{"openai":{"models":{"fixture":{"cost":{"input":1e12,"output":3}}}}}"#.into_response(),
                        3 => r#"{"openai":{"models":{"fixture":{"limit":{"context":"big"}}}}}"#.into_response(),
                        4 => vec![b' '; MAX_BYTES + 1].into_response(),
                        _ => Redirect::temporary("/redirected").into_response(),
                    }
                }
            }}));
        let (http, server) = crate::providers::test_https::at_hosts(app, &["list.example"]).await;
        let dir = tempfile::tempdir().unwrap();
        let url = "https://list.example/api.json";
        let c = Catalog::with_http(dir.path(), url, http.clone());
        assert!(c.refresh(false).await);
        reply.store(1, Ordering::SeqCst);
        // An open Usage page looks once a minute: that must not send every device for the models again.
        assert!(!c.refresh(true).await);
        let good = std::fs::read(&c.file).unwrap();
        for n in 2..=5 {
            reply.store(n, Ordering::SeqCst);
            c.with(|s| {
                s.miss_at = None;
                s.failed_at = None;
            });
            assert!(c.refresh(true).await);
            assert_eq!(std::fs::read(&c.file).unwrap(), good);
            let (m, o) = c.entry(Some("openai"), "fixture").unwrap();
            assert_eq!(m.price.unwrap().input, 2.0);
            assert!(o.stale);
            assert!(!c.due(true), "back off after a bad reply");
        }
        server.abort();
        let restarted = Catalog::with_http(dir.path(), url, http);
        restarted.refresh(true).await;
        let (m, o) = restarted.entry(Some("openai"), "fixture").unwrap();
        assert_eq!(m.price.unwrap().output, 3.0);
        assert!(o.stale && o.checked_at.is_some());
    }

    #[tokio::test]
    async fn a_bad_fast_price_keeps_its_last_good_entry_without_blocking_other_updates() {
        use std::sync::{
            Arc,
            atomic::{AtomicBool, Ordering},
        };
        let changed = Arc::new(AtomicBool::new(false));
        let app = axum::Router::new().route("/api.json", axum::routing::get({
            let changed = changed.clone();
            move || {
                let changed = changed.load(Ordering::SeqCst);
                async move {
                    let mut models = serde_json::json!({
                        "broken": { "name": "Original name", "cost": {"input": 2, "output": 10},
                            "experimental": {"modes": {"fast": {"cost": {"input": 4, "output": 20},
                                "provider": {"body": {"service_tier": "priority"}}}}}},
                        "good": { "cost": {"input": 1, "output": 5} },
                        "removed": { "cost": {"input": 7, "output": 7} }
                    });
                    if changed {
                        models["broken"]["name"] = "Do not replace the entry".into();
                        models["broken"]["experimental"]["modes"]["fast"]["cost"]["input"] = "four".into();
                        models["good"]["cost"]["input"] = 3.into();
                        models.as_object_mut().unwrap().remove("removed");
                    }
                    axum::Json(serde_json::json!({"openai": {"models": models}}))
                }
            }
        }));
        let (http, server) = crate::providers::test_https::at_hosts(app, &["list.example"]).await;
        let dir = tempfile::tempdir().unwrap();
        let url = "https://list.example/api.json";
        let c = Catalog::with_http(dir.path(), url, http.clone());
        let home = Some("openai");
        assert!(c.refresh(false).await);
        let old = c.entry(home, "broken").unwrap().1;
        assert!(!old.stale);
        assert_eq!(c.lookup(home, "good").unwrap().input, 1.0);
        changed.store(true, Ordering::SeqCst);
        assert!(c.refresh(true).await);
        let (m, o) = c.entry(home, "broken").unwrap();
        assert_eq!(m.name.as_deref(), Some("Original name"));
        assert_eq!(m.price.unwrap().input, 2.0);
        assert_eq!(m.fast_price.unwrap().input, 4.0);
        assert!(o.stale && o.checked_at == old.checked_at);
        let (good, fresh) = c.entry(home, "good").unwrap();
        assert_eq!(good.price.unwrap().input, 3.0);
        assert!(!fresh.stale);
        assert!(c.entry(home, "removed").is_none());
        server.abort();
        let restarted = Catalog::with_http(dir.path(), url, http);
        assert_eq!(restarted.lookup_fast(home, "broken").unwrap().output, 20.0);
        assert_eq!(
            restarted.entry(home, "broken").unwrap().1.checked_at,
            old.checked_at
        );
    }

    #[test]
    fn a_cache_from_before_fast_prices_still_loads() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(
            dir.path().join("price-catalog.json"),
            r#"{"fetched_at":123,"providers":{"openai":{"astra":{"input":8,"output":40}}}}"#,
        )
        .unwrap();
        let cat = Catalog::new(dir.path(), crate::config::CATALOG_URL);
        assert_eq!(cat.lookup(Some("openai"), "astra").unwrap().output, 40.0);
        assert!(cat.lookup_fast(Some("openai"), "astra").is_none());
    }
}
