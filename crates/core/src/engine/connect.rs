//! Connecting an AI by its address alone (`connect_provider`): tried first,
//! added only when an AI answers there. And finding those that run on this
//! computer and the home network (`detect_local_models`): what turns up is
//! offered, and nothing uses it until somebody picks it.
//!
//! What a person types is completed the way they mean it: `192.168.1.20:11434`,
//! a computer's name (the usual ports are tried), a whole address, or one with
//! too much on it (`…/v1/models`). Which program answers and what to call it
//! come from its answer. Only the list of models is asked for, so nothing is
//! ever loaded. A key goes nowhere but to the place that was typed.

use std::time::Duration;

use futures::StreamExt;
use tessera_proto::ProviderConnect;
use url::Url;

use super::*;
use crate::llm::{ErrorKind, LlmError, anthropic, local, openai_chat};
use crate::tools::web::internal_url;

/// Store key: the servers found by looking around that nobody picked yet.
pub(super) const FOUND: &str = "found_not_picked";

/// Where AI programs answer on the computer they run on: LM Studio (and the
/// llama.cpp router), llama.cpp's own server, Ollama, LM Studio beside a
/// router, vLLM.
const HERE: [&str; 5] = [
    "http://127.0.0.1:1234/v1",
    "http://127.0.0.1:8080/v1",
    "http://127.0.0.1:11434/v1",
    "http://127.0.0.1:1235/v1",
    "http://127.0.0.1:8000/v1",
];

/// Paths people copy along with an address.
const TAILS: [&str; 7] = [
    "/chat/completions",
    "/completions",
    "/responses",
    "/messages",
    "/models",
    "/api/tags",
    "/api/chat",
];

/// The services known by their address: host, API, id and name.
const HOSTED: [(&str, ProviderKind, &str, &str); 3] = [
    (
        "openrouter.ai",
        ProviderKind::OpenaiChat,
        "openrouter",
        "OpenRouter",
    ),
    (
        "api.openai.com",
        ProviderKind::OpenaiResponses,
        "openai",
        "OpenAI",
    ),
    (
        "api.anthropic.com",
        ProviderKind::Anthropic,
        "anthropic",
        "Anthropic",
    ),
];

/// The addresses to try for what was typed, the likeliest first; empty when it
/// is no address. With a key only the place that was named is tried, and never
/// in the clear unless it was typed that way.
fn places(typed: &str, keyed: bool) -> Vec<String> {
    let typed = typed
        .trim()
        .trim_matches(['"', '\'', '<', '>', ','])
        .trim_end_matches('.');
    if typed.is_empty() || typed.chars().any(char::is_whitespace) {
        return Vec::new();
    }
    let named = typed.contains("://");
    let whole = if named {
        typed.to_string()
    } else {
        format!("http://{typed}")
    };
    let Ok(mut url) = Url::parse(&whole) else {
        return Vec::new();
    };
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none_or(str::is_empty) {
        return Vec::new();
    }
    url.set_query(None);
    url.set_fragment(None);
    let mut path = url.path().trim_end_matches('/').to_string();
    while let Some(tail) = TAILS.iter().find(|t| path.ends_with(**t)) {
        path.truncate(path.len() - tail.len());
        path = path.trim_end_matches('/').to_string();
    }
    let paths: Vec<String> = if path.is_empty() {
        vec!["/v1".into(), String::new()]
    } else if path.ends_with("/v1") {
        vec![path]
    } else {
        vec![path.clone(), format!("{path}/v1")]
    };
    let own = internal_url(&url);
    let mut roots = Vec::new();
    let mut root = |scheme: &str, port: Option<u16>| {
        let host = url.host_str().unwrap_or_default();
        roots.push(match port {
            Some(p) => format!("{scheme}://{host}:{p}"),
            None => format!("{scheme}://{host}"),
        });
    };
    match (url.scheme(), url.port()) {
        // A service on the internet talks https; the clear is left for one that was typed so.
        ("http", None) if !own => {
            root("https", None);
            if named && !keyed {
                root("http", None);
            }
        }
        ("http", Some(p)) if !own && !named => {
            root("https", Some(p));
            if !keyed {
                root("http", Some(p));
            }
        }
        // Only the computer was named: the ports AI programs use, then its own.
        ("http", None) if !keyed => {
            for p in local::LAN_PORTS {
                root("http", Some(p));
            }
            root("http", None);
        }
        (scheme, port) => root(scheme, port),
    }
    roots
        .iter()
        .flat_map(|r| paths.iter().map(move |p| format!("{r}{p}")))
        .collect()
}

/// One model of an answer, whatever kind of API gave it.
struct Seen {
    id: String,
    /// In memory now. Only a llama.cpp router says that one isn't.
    loaded: bool,
    owner: String,
}

/// The model that answers at once: the one in memory. Any other would have to
/// be loaded first.
fn at_once(models: &[Seen]) -> &Seen {
    models.iter().find(|m| m.loaded).unwrap_or(&models[0])
}

/// Why nothing was added, the most telling reason last.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
enum Miss {
    Silent,
    NotAi,
    Trouble(u16),
    NoModels,
    Key,
}

impl Miss {
    fn of(e: &LlmError) -> Self {
        match (e.kind, e.status()) {
            (ErrorKind::Auth, _) => Miss::Key,
            (_, Some(s)) if s == 429 || s >= 500 => Miss::Trouble(s),
            (_, Some(_)) => Miss::NotAi,
            (_, None) => Miss::Silent,
        }
    }

    /// The word for apps and the sentence for the person.
    fn say(self, keyed: bool) -> (&'static str, String) {
        match self {
            Miss::Silent => ("silent", "Nothing answers at that address.".into()),
            Miss::NotAi => (
                "not_ai",
                "Something answers at that address, but it is not an AI.".into(),
            ),
            Miss::Trouble(s) => (
                "trouble",
                format!("It answers, but with an error ({s}). Try again in a moment."),
            ),
            Miss::NoModels => (
                "no_models",
                "It answers, but it has no model yet. Add one there first.".into(),
            ),
            Miss::Key if keyed => ("key_refused", "That key was not accepted.".into()),
            Miss::Key => ("needs_key", "This service asks for an API key.".into()),
        }
    }
}

fn hosted(url: &Url) -> Option<(ProviderKind, &'static str, &'static str)> {
    let host = url.host_str()?;
    HOSTED.iter().find(|h| h.0 == host).map(|h| (h.1, h.2, h.3))
}

/// The models of the server at `base`, or why there are none.
async fn ask(
    http: &reqwest::Client,
    kind: ProviderKind,
    base: &str,
    key: Option<&str>,
) -> Result<Vec<Seen>, Miss> {
    let list = if kind == ProviderKind::Anthropic {
        let headers: Vec<_> = key
            .map(|k| ("x-api-key".to_string(), k.to_string()))
            .into_iter()
            .collect();
        anthropic::list_models(http, base, &headers).await.map(|l| {
            l.into_iter()
                .map(|m| Seen {
                    id: m.id,
                    loaded: true,
                    owner: String::new(),
                })
                .collect::<Vec<_>>()
        })
    } else {
        let headers: Vec<_> = key
            .map(|k| ("authorization".to_string(), format!("Bearer {k}")))
            .into_iter()
            .collect();
        openai_chat::list_entries(http, base, &headers)
            .await
            .map(|l| {
                l.into_iter()
                    .map(|m| Seen {
                        id: m.id,
                        loaded: m.loaded,
                        owner: m.owner,
                    })
                    .collect()
            })
    }
    .map_err(|e| Miss::of(&e))?;
    if list.is_empty() {
        return Err(Miss::NoModels);
    }
    // OpenRouter shows its list to anybody: whether it takes the key is asked apart.
    if let Some(key) = key
        && Url::parse(base)
            .is_ok_and(|u| u.scheme() == "https" && u.host_str() == Some("openrouter.ai"))
        && http
            .get(format!("{base}/key"))
            .bearer_auth(key)
            .timeout(Duration::from_secs(8))
            .send()
            .await
            .is_ok_and(|r| matches!(r.status().as_u16(), 401 | 403))
    {
        return Err(Miss::Key);
    }
    Ok(list)
}

/// Same scheme, host, port and path: one server, however it was typed.
fn same_place(a: &str, b: &str) -> bool {
    let plain = |s: &str| {
        Url::parse(s).ok().map(|u| {
            let host = match u.host_str() {
                Some("localhost" | "[::1]") => "127.0.0.1".to_string(),
                h => h.unwrap_or_default().to_ascii_lowercase(),
            };
            (
                u.scheme().to_string(),
                host,
                u.port_or_known_default(),
                u.path().trim_end_matches('/').to_string(),
            )
        })
    };
    plain(a).is_some_and(|a| Some(a) == plain(b))
}

impl Inner {
    /// `connect_provider`: try `spec.base_url` (completed, see [`places`]) and
    /// add it when an AI answers. An empty `spec.id` and `spec.name` are found
    /// out. An address that is there already is asked again, not added twice.
    pub(super) async fn connect_provider(
        &self,
        spec: ProviderSpec,
    ) -> Result<ProviderConnect, ApiError> {
        if !matches!(
            spec.kind,
            ProviderKind::OpenaiChat | ProviderKind::OpenaiResponses | ProviderKind::Anthropic
        ) {
            return Err(bad(
                "only a service with an address of its own connects this way",
            ));
        }
        let key = spec
            .api_key
            .as_deref()
            .map(str::trim)
            .filter(|k| !k.is_empty());
        let places = places(&spec.base_url, key.is_some());
        if places.is_empty() {
            return Err(bad("Type an address like 192.168.1.20:11434."));
        }
        // Left to Tessera, the service's own API is used.
        let unnamed = spec.id.trim().is_empty();
        let kind = Url::parse(&places[0])
            .ok()
            .and_then(|u| hosted(&u))
            .filter(|_| unnamed)
            .map_or(spec.kind, |h| h.0);
        let http = self.providers.http().clone();
        let answers =
            futures::future::join_all(places.iter().map(|base| ask(&http, kind, base, key))).await;
        let mut miss = Miss::Silent;
        let mut found = None;
        for (base, answer) in places.iter().zip(answers) {
            match answer {
                Ok(models) => {
                    found = Some((base.clone(), models));
                    break;
                }
                Err(m) => miss = miss.max(m),
            }
        }
        let Some((base, models)) = found else {
            let (result, message) = miss.say(key.is_some());
            return Ok(ProviderConnect {
                result: result.into(),
                message,
                provider: None,
                model: None,
            });
        };
        let first = at_once(&models);
        let info = match self.provider_at(&base) {
            Some(c) if unnamed || c.id == spec.id.trim() => {
                if let Some(key) = key {
                    self.auth
                        .set(
                            &c.id,
                            Credential::ApiKey {
                                key: key.to_string(),
                            },
                        )
                        .map_err(internal)?;
                }
                self.providers.discover(Some(&c.id)).await;
                self.picked(&c.id);
                self.choose_default_by_tessera(format!("{}/{}", c.id, first.id));
                let _ = self.events.send(Event::ProvidersChanged);
                self.providers
                    .infos()
                    .into_iter()
                    .find(|p| p.id == c.id)
                    .ok_or_else(|| internal("provider vanished"))?
            }
            _ => {
                let (id, name) = if unnamed {
                    self.introduce(&base, &models[0].owner)
                } else {
                    (spec.id.clone(), spec.name.clone())
                };
                self.save_provider_first(
                    ProviderSpec {
                        id,
                        name: if spec.name.trim().is_empty() {
                            name
                        } else {
                            spec.name.clone()
                        },
                        kind,
                        base_url: base,
                        api_key: key.map(str::to_string),
                        discover: spec.discover,
                        models: spec.models,
                    },
                    Some(&first.id),
                )
                .await?
            }
        };
        Ok(ProviderConnect {
            result: "connected".into(),
            message: String::new(),
            provider: Some(info),
            model: Some(first.id.clone()),
        })
    }

    /// Look around for model servers: on this machine's usual ports when the
    /// server starts for the first time, so it works immediately, and with
    /// `asked` (somebody is connecting an AI right now) on the home network
    /// too. Only model lists are asked for; nothing loads a model. Returns the
    /// providers that answered, new or known.
    pub(super) async fn autodetect_local(&self, asked: bool) -> Vec<String> {
        let mut found = self.look_here(&HERE, asked).await;
        if asked {
            for f in local::find_on_lan(self.providers.http()).await {
                let id = match self.provider_at(&f.base_url) {
                    Some(c) => c.id,
                    None => {
                        let id = local::lan_provider_id(&f, |id| self.providers.exists(id));
                        let place = f.base_url.trim_start_matches("http://");
                        let place = place.trim_end_matches("/v1");
                        let name = format!("{} on {place}", f.server);
                        self.add_found(&id, name, &f.base_url, true);
                        id
                    }
                };
                found.push(id);
            }
        }
        let _ = self.store.kv_set("autodetected", "1");
        if !found.is_empty() {
            tracing::info!("detected local model servers: {found:?}");
        }
        found
    }

    /// The part of it on this machine, at `places`. Without `offer` nobody is
    /// there to ask: the first one that answers is what new chats use.
    async fn look_here(&self, places: &[&str], offer: bool) -> Vec<String> {
        let http = self.providers.http();
        let mut found = Vec::new();
        // All at once (Windows takes a second or two to say that nobody is
        // there, and a new server answers after this), heard in their order.
        let asked = places.iter().map(|base| async move {
            let answer = ask(http, ProviderKind::OpenaiChat, base, None).await;
            (*base, answer)
        });
        let mut answers: futures::stream::FuturesOrdered<_> = asked.collect();
        while let Some((base, answer)) = answers.next().await {
            let Ok(models) = answer else {
                continue;
            };
            let id = match self.provider_at(base) {
                Some(c) => c.id,
                None => {
                    let (id, name) = self.introduce(base, &models[0].owner);
                    self.add_found(&id, name, base, offer);
                    id
                }
            };
            if !offer {
                self.choose_default_by_tessera(format!("{id}/{}", at_once(&models).id));
            }
            found.push(id);
        }
        found
    }

    /// The service at this address, whatever it is called here.
    fn provider_at(&self, base: &str) -> Option<ProviderConfig> {
        self.providers
            .configs()
            .into_iter()
            .find(|c| c.kind != ProviderKind::ClaudeCode && same_place(&c.base_url, base))
    }

    /// Add a server nobody asked for. With `offer` it only stands in the list
    /// until somebody picks it, also when the answer is "Not now".
    fn add_found(&self, id: &str, name: String, base: &str, offer: bool) {
        if offer {
            self.mark_found(id, true);
        }
        self.providers.upsert(ProviderConfig {
            id: id.into(),
            name,
            kind: ProviderKind::OpenaiChat,
            base_url: base.into(),
            discover: true,
            models: vec![],
            headers: Default::default(),
            reasoning_replay: Default::default(),
            parallel: None,
        });
        let _ = self.persist_providers();
    }

    /// Somebody picked `provider` (or it is gone): it is like any other now.
    /// `false`: it was before.
    pub(super) fn picked(&self, provider: &str) -> bool {
        self.mark_found(provider, false)
    }

    fn mark_found(&self, provider: &str, found: bool) -> bool {
        let Some(waiting) = self.providers.mark_found(provider, found) else {
            return false;
        };
        let saved = serde_json::to_string(&waiting)
            .map_err(anyhow::Error::from)
            .and_then(|v| self.store.kv_set(FOUND, &v));
        if let Err(e) = saved {
            tracing::warn!("could not save which model servers were only found: {e}");
        }
        true
    }

    /// An id nobody has yet and a name a person recognizes: "Ollama" on this
    /// computer, "Ollama on 192.168.1.42:11434" on another one, "groq.com" on
    /// the internet.
    fn introduce(&self, base: &str, owner: &str) -> (String, String) {
        let taken = |id: &str| self.providers.exists(id);
        let free = |id: String| {
            if !taken(&id) {
                return id;
            }
            (2..)
                .map(|n| format!("{id}-{n}"))
                .find(|i| !taken(i))
                .unwrap_or(id)
        };
        let Ok(url) = Url::parse(base) else {
            return (free("ai".into()), "AI".into());
        };
        if let Some((_, id, name)) = hosted(&url) {
            return (free(id.into()), name.into());
        }
        let host = url.host_str().unwrap_or_default().to_string();
        if !internal_url(&url) {
            let name = host
                .trim_start_matches("www.")
                .trim_start_matches("api.")
                .to_string();
            return (free(name.replace('.', "-")), name);
        }
        let server = local::server_name(owner, url.port().unwrap_or_default());
        let place = url
            .port()
            .map_or(host.clone(), |port| format!("{host}:{port}"));
        let here = matches!(host.as_str(), "localhost" | "[::1]") || host.starts_with("127.");
        if here {
            let id = server.to_ascii_lowercase().replace([' ', '.'], "-");
            return (free(id), server.into());
        }
        let found = local::Found {
            base_url: format!("http://{place}/v1"),
            server,
            models: Vec::new(),
        };
        (
            free(local::lan_provider_id(&found, taken)),
            format!("{server} on {place}"),
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_was_typed_becomes_an_address() {
        let one = |t: &str| places(t, false);
        // An address and port, the way it stands on a note.
        assert_eq!(
            one("192.168.1.20:11434"),
            ["http://192.168.1.20:11434/v1", "http://192.168.1.20:11434"]
        );
        assert_eq!(
            one(" http://192.168.1.20:8080/v1/ "),
            ["http://192.168.1.20:8080/v1"]
        );
        // Copied with too much on it.
        for more in [
            "http://10.0.0.7:1234/v1/models",
            "http://10.0.0.7:1234/v1/chat/completions?x=1",
            "\"10.0.0.7:1234/v1\"",
        ] {
            assert_eq!(one(more), ["http://10.0.0.7:1234/v1"], "{more}");
        }
        // Only the computer: the ports AI programs use, then its own.
        let all = one("studio.local");
        assert_eq!(all[0], "http://studio.local:11434/v1");
        assert!(all.contains(&"http://studio.local:8000/v1".to_string()));
        assert_eq!(all.last().unwrap(), "http://studio.local");
        // On the internet: https, and the clear only where it was typed.
        assert_eq!(
            one("openrouter.ai/api/v1"),
            ["https://openrouter.ai/api/v1"]
        );
        assert_eq!(
            one("http://ai.example.com:8443/v1"),
            ["http://ai.example.com:8443/v1"]
        );
        for no in ["", "  ", "my computer", "ftp://10.0.0.7", "http://"] {
            assert!(one(no).is_empty(), "{no}");
        }
    }

    /// A key goes to the place that was typed and to no other port of it.
    #[test]
    fn a_key_goes_only_where_it_was_meant() {
        assert_eq!(
            places("studio.local", true),
            ["http://studio.local/v1", "http://studio.local"]
        );
        for typed in [
            "ai.example.com",
            "http://ai.example.com",
            "ai.example.com:8443",
        ] {
            assert!(
                places(typed, true)
                    .iter()
                    .all(|p| p.starts_with("https://")),
                "{typed}"
            );
        }
        assert_eq!(
            places("http://10.0.0.7:8080", true),
            ["http://10.0.0.7:8080/v1", "http://10.0.0.7:8080"]
        );
    }

    /// A model server that wants `key` (when given) and lists `body`.
    async fn serve(body: Value, key: Option<&'static str>) -> String {
        use axum::http::{HeaderMap, StatusCode};
        let app = axum::Router::new().route(
            "/v1/models",
            axum::routing::get(move |h: HeaderMap| {
                let body = body.clone();
                async move {
                    let given = h.get("authorization").and_then(|v| v.to_str().ok());
                    match key {
                        Some(k) if given != Some(&format!("Bearer {k}")) => {
                            Err(StatusCode::UNAUTHORIZED)
                        }
                        _ => Ok(axum::Json(body)),
                    }
                }
            }),
        );
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let place = listener.local_addr().unwrap().to_string();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        place
    }

    fn typed(address: &str, key: Option<&str>) -> Request {
        Request::ConnectProvider {
            spec: ProviderSpec {
                id: String::new(),
                name: String::new(),
                kind: ProviderKind::OpenaiChat,
                base_url: address.into(),
                api_key: key.map(str::to_string),
                discover: true,
                models: vec![],
            },
        }
    }

    async fn connect(engine: &Engine, address: &str, key: Option<&str>) -> ProviderConnect {
        serde_json::from_value(engine.handle(typed(address, key), None).await.unwrap()).unwrap()
    }

    /// The typo of a first evening: it says so, and nothing is added.
    #[tokio::test]
    async fn nothing_is_added_before_it_answers() {
        let (engine, _dir, _) = test_support::engine().await;
        let mut events = engine.subscribe();
        let before = engine.0.providers.infos().len();
        let closed = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap();
        let r = connect(&engine, &format!("http://{closed}/v1"), None).await;
        assert_eq!(
            (r.result.as_str(), r.message.as_str()),
            ("silent", "Nothing answers at that address.")
        );
        // A page and an AI without models: said apart, and not added either.
        let page = serve(json!({"hello": "world"}), None).await;
        assert_eq!(connect(&engine, &page, None).await.result, "not_ai");
        let empty = serve(json!({"object": "list", "data": null}), None).await;
        assert_eq!(connect(&engine, &empty, None).await.result, "no_models");
        assert!(r.provider.is_none());
        assert_eq!(engine.0.providers.infos().len(), before);
        let said: Vec<_> = std::iter::from_fn(|| events.try_recv().ok())
            .filter(|e| matches!(e, Event::Notice { .. } | Event::ProvidersChanged))
            .collect();
        assert!(said.is_empty(), "{said:?}");
        assert!(
            engine
                .handle(typed("my computer", None), None)
                .await
                .is_err()
        );
    }

    /// The address alone is enough: Tessera sees what answers, and new chats
    /// use the model that is in memory.
    #[tokio::test]
    async fn an_address_alone_is_enough() {
        let (engine, _dir, _) = test_support::engine().await;
        engine.0.config.write().default_model = None;
        let place = serve(
            json!({"object": "list", "data": [
                {"id": "big", "owned_by": "llamacpp", "status": {"value": "unloaded"}},
                {"id": "small", "owned_by": "llamacpp", "status": {"value": "loaded"}},
            ]}),
            None,
        )
        .await;
        let r = connect(&engine, &place, None).await;
        assert_eq!((r.result.as_str(), r.message.as_str()), ("connected", ""));
        assert_eq!(r.model.as_deref(), Some("small"));
        let p = r.provider.unwrap();
        assert_eq!((p.id.as_str(), p.name.as_str()), ("llama-cpp", "llama.cpp"));
        assert_eq!(p.base_url, format!("http://{place}/v1"));
        assert_eq!(p.models.len(), 2);
        assert_eq!(
            engine.0.config.read().default_model.as_deref(),
            Some("llama-cpp/small")
        );
        // Typed again, another way: still one.
        let port = place.rsplit(':').next().unwrap();
        let again = connect(&engine, &format!("http://localhost:{port}/"), None).await;
        assert_eq!(again.provider.unwrap().id, "llama-cpp");
        assert_eq!(
            engine
                .0
                .providers
                .infos()
                .iter()
                .filter(|p| p.name == "llama.cpp")
                .count(),
            1
        );
        // Another one of the same kind gets a name of its own.
        let other = serve(json!({"data": [{"id": "m", "owned_by": "llamacpp"}]}), None).await;
        assert_eq!(
            connect(&engine, &other, None).await.provider.unwrap().id,
            "llama-cpp-2"
        );
    }

    /// A server that nothing answers on yet, its AI running at `place` on this
    /// machine.
    async fn fresh_beside(owner: &str) -> (Engine, tempfile::TempDir, String) {
        let (engine, dir, _) = test_support::engine().await;
        engine.0.config.write().default_model = None;
        engine.0.providers.remove("fixture");
        let place = serve(
            json!({"object": "list", "data": [
                {"id": "big", "owned_by": owner, "status": {"value": "unloaded"}},
                {"id": "small", "owned_by": owner, "status": {"value": "loaded"}},
            ]}),
            None,
        )
        .await;
        (engine, dir, format!("http://{place}/v1"))
    }

    /// Look around as the app does while it asks for an AI (`offer`), or as
    /// the server does when it starts for the first time.
    async fn look(engine: &Engine, base: &str, offer: bool) -> Vec<String> {
        let found = engine.0.look_here(&[base], offer).await;
        for id in &found {
            engine.0.providers.discover(Some(id)).await;
        }
        found
    }

    /// A new server answers nobody before it has looked around: it waits as
    /// long as the slowest place takes, not as long as all of them together.
    #[tokio::test]
    async fn the_places_on_this_computer_are_asked_at_once() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        const NAMES: [&str; 5] = ["one", "two", "three", "four", "five"];
        let (engine, _dir, _) = test_support::engine().await;
        engine.0.config.write().default_model = None;
        engine.0.providers.remove("fixture");
        let door = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let place = door.local_addr().unwrap();
        // It answers when all five have come, the last one first.
        let here = Arc::new(tokio::sync::Barrier::new(NAMES.len()));
        tokio::spawn(async move {
            while let Ok((mut line, _)) = door.accept().await {
                let here = here.clone();
                tokio::spawn(async move {
                    let mut head = [0; 2048];
                    let n = line.read(&mut head).await.unwrap();
                    let head = String::from_utf8_lossy(&head[..n]).into_owned();
                    let at = |name: &&str| head.starts_with(&format!("GET /{name}/"));
                    let nth = NAMES.iter().position(at).unwrap();
                    here.wait().await;
                    tokio::time::sleep(Duration::from_millis(80 - 20 * nth as u64)).await;
                    let list = format!(r#"{{"data": [{{"id": "{}"}}]}}"#, NAMES[nth]);
                    let n = list.len();
                    let says = format!("HTTP/1.1 200 OK\r\nContent-Length: {n}\r\n\r\n{list}");
                    line.write_all(says.as_bytes()).await.unwrap();
                });
            }
        });
        let places = NAMES.map(|name| format!("http://{place}/{name}/v1"));
        let look = async {
            let places = places.each_ref().map(String::as_str);
            engine.0.look_here(&places, false).await
        };
        let found = tokio::time::timeout(Duration::from_secs(5), look).await;
        let found = found.expect("they are asked one after the other");
        let at = |id: &String| listed(&engine, id).base_url;
        assert_eq!(found.iter().map(at).collect::<Vec<_>>(), places);
        // The first in the list is what new chats use, not the first to answer.
        let default = engine.0.config.read().default_model.clone().unwrap();
        assert!(default.ends_with("/one"), "{default}");
    }

    fn listed(engine: &Engine, id: &str) -> ProviderInfo {
        let infos = engine.0.providers.infos();
        infos.into_iter().find(|p| p.id == id).unwrap()
    }

    /// What a new chat runs on, or why there is none.
    fn new_chat(engine: &Engine, dir: &tempfile::TempDir) -> Result<String, String> {
        let cwd = Some(dir.path().display().to_string());
        let rt = engine
            .0
            .create_session(cwd, None, None, SessionKind::Chat, None, None, None);
        rt.map(|rt| rt.st.lock().info.model.to_string())
            .map_err(|e| e.to_string())
    }

    /// "Not now" is an answer to what was found as well: it stays in the list,
    /// also over a restart, and no chat runs on it before somebody picks it.
    #[tokio::test]
    async fn what_was_found_waits_until_somebody_picks_it() {
        let (engine, dir, base) = fresh_beside("library").await;
        assert_eq!(look(&engine, &base, true).await, ["ollama"]);
        let p = listed(&engine, "ollama");
        assert_eq!((p.name.as_str(), p.models.len()), ("Ollama", 2));
        assert!(p.found && p.authenticated);
        let waits = "no model configured: Ollama was found, pick one of its models first";
        assert_eq!(new_chat(&engine, &dir), Err(waits.into()));
        assert!(!engine.0.setup_status().has_model);
        assert!(engine.0.providers.connected().iter().all(|p| !p.found));

        engine.0.store.kv_set("autodetected", "1").unwrap();
        drop(engine);
        let engine = Engine::open(Paths::at(dir.path()), EngineOptions { scheduler: false })
            .await
            .unwrap();
        assert!(listed(&engine, "ollama").found);
        assert_eq!(new_chat(&engine, &dir), Err(waits.into()));
        // Looked for again: still the same one, still waiting.
        assert_eq!(look(&engine, &base, true).await, ["ollama"]);
        assert!(listed(&engine, "ollama").found);

        // One tap in the app: tried again, then it is what new chats use.
        let r = connect(&engine, &base, None).await;
        assert!(!r.provider.unwrap().found);
        assert_eq!(new_chat(&engine, &dir).unwrap(), "ollama/small");
        assert_eq!(look(&engine, &base, true).await, ["ollama"]);
        assert!(!listed(&engine, "ollama").found);
    }

    /// Every other way of picking it, and taking it out of the list.
    #[tokio::test]
    async fn any_choice_of_a_found_server_makes_it_the_persons_own() {
        let model: ModelRef = "ollama/big".parse().unwrap();
        let fixed = Request::SetModelRole {
            role: "memory".into(),
            model: Some("ollama/big".into()),
        };
        let p = ProviderSpec {
            id: "ollama".into(),
            name: "Mine".into(),
            kind: ProviderKind::OpenaiChat,
            base_url: "http://127.0.0.1:9/v1".into(),
            api_key: None,
            discover: false,
            models: vec![],
        };
        for (request, then) in [
            (
                Request::SetDefaultModel {
                    model: model.clone(),
                },
                Some("ollama/big"),
            ),
            // Picked for something else, it is there for new chats too.
            (fixed, Some("ollama/big")),
            (Request::SaveProvider { spec: p }, None),
            (
                Request::RemoveProvider {
                    id: "ollama".into(),
                },
                None,
            ),
        ] {
            let (engine, dir, base) = fresh_beside("library").await;
            look(&engine, &base, true).await;
            let gone = matches!(request, Request::RemoveProvider { .. });
            engine.handle(request, None).await.unwrap();
            assert_eq!(engine.0.providers.exists("ollama"), !gone);
            assert_eq!(new_chat(&engine, &dir).ok().as_deref(), then);
            let waiting = engine.0.store.kv_get(FOUND).unwrap();
            assert_eq!(waiting.as_deref(), Some("[]"));
        }
    }

    /// A chat somebody put on it is a pick as well, and with nothing set new
    /// chats use the same model.
    #[tokio::test]
    async fn a_chat_on_a_found_server_picks_it() {
        let (engine, dir, base) = fresh_beside("library").await;
        look(&engine, &base, true).await;
        let cwd = Some(dir.path().display().to_string());
        let big = Some("ollama/big".parse().unwrap());
        let rt = engine
            .0
            .create_session(cwd, big, None, SessionKind::Chat, None, None, None)
            .unwrap();
        assert!(listed(&engine, "ollama").found);
        let session_id = rt.st.lock().info.id.clone();
        let mut events = engine.subscribe();
        let said = json!({"method": "send", "params": {
            "session_id": session_id, "content": [{"type": "text", "text": "Hello"}]}});
        engine
            .handle(serde_json::from_value(said).unwrap(), None)
            .await
            .unwrap();
        let told = async { while !matches!(events.recv().await, Ok(Event::ProvidersChanged)) {} };
        tokio::time::timeout(Duration::from_secs(20), told)
            .await
            .unwrap();
        assert!(!listed(&engine, "ollama").found);
        assert_eq!(
            engine.0.config.read().default_model.as_deref(),
            Some("ollama/big")
        );
    }

    /// Nobody is there to ask when a server starts for the first time, and one
    /// that is connected already stays as it is, whatever it is called.
    #[tokio::test]
    async fn a_first_start_and_what_is_connected_already_stay_as_they_were() {
        let (engine, dir, base) = fresh_beside("organization_owner").await;
        assert_eq!(look(&engine, &base, false).await, ["lm-studio"]);
        let p = listed(&engine, "lm-studio");
        assert_eq!((p.name.as_str(), p.found), ("LM Studio", false));
        assert_eq!(new_chat(&engine, &dir).unwrap(), "lm-studio/small");

        let (engine, dir, base) = fresh_beside("llamacpp").await;
        let mine = base.replace("127.0.0.1", "localhost");
        engine.0.providers.upsert(ProviderConfig {
            id: "desk".into(),
            name: "My desk".into(),
            kind: ProviderKind::OpenaiChat,
            base_url: mine.clone(),
            discover: true,
            models: vec![],
            headers: Default::default(),
            reasoning_replay: Default::default(),
            parallel: Some(2),
        });
        assert_eq!(look(&engine, &base, true).await, ["desk"]);
        let p = listed(&engine, "desk");
        assert_eq!((p.name.as_str(), p.found), ("My desk", false));
        assert_eq!(p.base_url, mine);
        let kept = engine.0.providers.configs();
        let kept = kept.iter().find(|c| c.id == "desk").unwrap();
        assert_eq!(kept.parallel, Some(2));
        assert_eq!(new_chat(&engine, &dir).unwrap(), "desk/big");
    }

    #[tokio::test]
    async fn a_key_is_asked_for_and_checked() {
        let (engine, _dir, _) = test_support::engine().await;
        let place = serve(
            json!({"data": [{"id": "m", "owned_by": "vllm"}]}),
            Some("right"),
        )
        .await;
        let r = connect(&engine, &place, None).await;
        assert_eq!(r.result, "needs_key");
        let r = connect(&engine, &place, Some("wrong")).await;
        assert_eq!(
            (r.result.as_str(), r.provider.is_none()),
            ("key_refused", true)
        );
        assert!(engine.0.auth.get("vllm").is_none());
        let r = connect(&engine, &place, Some(" right ")).await;
        assert_eq!(r.provider.unwrap().id, "vllm");
        assert!(matches!(
            engine.0.auth.get("vllm"),
            Some(Credential::ApiKey { key }) if key == "right"
        ));
    }
}
