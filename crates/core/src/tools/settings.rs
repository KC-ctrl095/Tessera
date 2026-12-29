//! `settings`: read Tessera's settings and change everyday ones (model
//! roles, memory, context, language servers…) with the user's approval,
//! instead of editing hidden files. Security, network, provider and
//! credential settings stay with the user.

use futures::future::BoxFuture;
use serde_json::{Value, json};
use tessera_proto::PermissionMode;

use super::{Approve, BotMove, Tool, ToolCtx, ToolKind, ToolOutput, opt_str};

/// Settings an agent may propose changing (a dotted prefix or exact key).
const SETTABLE: &[&str] = &[
    "default_model",
    "utility_model",
    "models.",
    "prices.",
    "pricing.",
    "agent.",
    "context.",
    "memory.",
    "skills.disabled",
    "lsp.",
    "web.search",
    "web.chain",
    "browser.enabled",
    "browser.headless",
    "browser.idle_minutes",
    "browser.max_tabs",
    "browser.freeze_seconds",
    "browser.scale",
    "server.name",
    // This chat's helper limits (`engine/helper_limits.rs`).
    "chat.helpers",
    "chat.helper_steps",
    "chat.helper_minutes",
];

/// Longest value (as JSON) an approval shows whole.
const MAX_VALUE: usize = 2000;

/// Inside the prefixes above, still the user's alone: the permission mode
/// new chats get, and anything naming a place requests or files go to.
const NEVER: &[&str] = &["agent.permission", "agent.pass_env"];

/// Why an agent may not change `key`, if it may not.
pub fn refusal(key: &[String]) -> Option<String> {
    let dotted = key.join(".");
    let allowed = SETTABLE.iter().any(|p| match p.strip_suffix('.') {
        Some(section) => key.len() > 1 && key[0] == section,
        None => dotted == *p,
    }) && !NEVER
        .iter()
        .any(|n| dotted == *n || dotted.starts_with(&format!("{n}.")))
        && !key.iter().any(|k| {
            let k = k.to_ascii_lowercase();
            k.contains("url") || k.contains("path") || k == "headers"
        });
    (!allowed).then(|| {
        format!(
            "`{dotted}` is not a setting agents may change (security, network, providers, credentials and permissions are the user's). \
             Tell the user where to change it: Settings in the app, or `config.toml`."
        )
    })
}

/// What the approval card says. Whatever the change is called, when it puts
/// bots on another model (the default, a role, a table of roles, the utility
/// model, a role another role links to) the card names each bot and the
/// model its existing chats switch to at their next message: the person
/// approving must read that, since it can send a chat's history to another
/// provider. `moves` is worked out from the settings as they would be, not
/// from the key's name. `helper`: the model titles, summaries of long chats
/// and the memory review would newly be made by, which reads parts of
/// every chat. `fallback`: the change is to the models a chat goes on with
/// when its own keeps failing.
fn approval_reason(moves: &[BotMove], helper: Option<&str>, fallback: bool) -> String {
    let mut text = String::from("Changes Tessera's settings.");
    let mut models: Vec<&tessera_proto::ModelRef> = Vec::new();
    for m in moves {
        if !models.contains(&&m.model) {
            models.push(&m.model);
        }
    }
    for model in models {
        let bots: Vec<&str> = moves
            .iter()
            .filter(|m| m.model == *model)
            .map(|m| m.bot.as_str())
            .collect();
        let (who, whose) = match bots.as_slice() {
            [one] => (one.to_string(), "its"),
            [most @ .., last] => (format!("{} and {last}", most.join(", ")), "their"),
            [] => continue,
        };
        text.push_str(&format!(
            " {who}, and {whose} existing chats, will switch to {model} at their next message."
        ));
    }
    if fallback {
        text.push_str(
            " When a chat's model keeps failing, the chat goes on with these models for the rest of that turn, also on another provider.",
        );
    }
    if let Some(model) = helper {
        text.push_str(&format!(
            " Titles, summaries of long chats and the background memory review will be made by {model}: parts of every chat go to it."
        ));
    }
    text
}

/// `models.roles.fast`, `prices."openai/gpt-5.5"` → path segments.
pub fn parse_key(key: &str) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quoted = false;
    for c in key.trim().chars() {
        match c {
            '"' => quoted = !quoted,
            '.' if !quoted => out.push(std::mem::take(&mut cur)),
            c => cur.push(c),
        }
    }
    out.push(cur);
    if quoted || out.iter().any(String::is_empty) {
        return Err(format!(
            "`{key}` is not a setting name like `memory.enabled` or `prices.\"openai/gpt-5.5\"`"
        ));
    }
    Ok(out)
}

/// Return just the requested value, or nearby names without their values.
pub(crate) fn get_value(root: &toml::Value, key: &[String]) -> Result<String, String> {
    fn keys(root: &toml::Value, path: &str, out: &mut Vec<String>) {
        if let Some(table) = root.as_table() {
            for (k, v) in table {
                let k = if k.contains('.') {
                    format!("\"{k}\"")
                } else {
                    k.clone()
                };
                let full = if path.is_empty() {
                    k
                } else {
                    format!("{path}.{k}")
                };
                keys(v, &full, out);
                out.push(full);
            }
        }
    }
    let dotted = key.join(".");
    if let Some(value) = key.iter().try_fold(root, |at, k| at.get(k)) {
        return Ok(format!("{dotted} = {value}"));
    }
    let mut names = Vec::new();
    keys(root, "", &mut names);
    let target = crate::util::one_line(&dotted.to_ascii_lowercase(), 128);
    names.sort_by_cached_key(|n| {
        (
            crate::util::edit_distance(&target, &n.to_ascii_lowercase()),
            n.clone(),
        )
    });
    names.truncate(5);
    Err(format!(
        "No setting `{}`. Closest: {}.",
        crate::util::one_line(&dotted, 128),
        names.join(", ")
    ))
}

pub struct Settings;

impl Tool for Settings {
    fn name(&self) -> &'static str {
        "settings"
    }
    fn description(&self) -> String {
        "Tessera settings: `get`, or `set` a `key` to a JSON `value` (null resets), after user approval. \
         Chat helper limits: only when asked. Security, providers and credentials are the user's."
            .into()
    }
    fn schema(&self) -> Value {
        json!({
            "type": "object",
            "properties": {
                "action": {"type": "string", "enum": ["get", "set"]},
                "key": {"type": "string"},
                "value": {}
            },
            "required": ["action"]
        })
    }
    fn kind(&self) -> ToolKind {
        ToolKind::Meta
    }
    fn concurrent(&self, args: &Value) -> bool {
        opt_str(args, "action") != Some("set")
    }
    fn summary(&self, args: &Value) -> String {
        // Shown whole when approving: the user must see exactly what is set.
        match (opt_str(args, "action"), opt_str(args, "key")) {
            (Some("set"), Some(k)) => {
                format!("{k} = {}", args.get("value").unwrap_or(&Value::Null))
            }
            _ => "show settings".into(),
        }
    }
    fn run<'a>(&'a self, args: Value, ctx: &'a ToolCtx) -> BoxFuture<'a, ToolOutput> {
        Box::pin(async move {
            if opt_str(&args, "action") != Some("set") {
                let key = match args.get("key") {
                    None | Some(Value::Null) => None,
                    Some(Value::String(k)) => match parse_key(k) {
                        Ok(key) => Some(key),
                        Err(e) => return ToolOutput::error(e),
                    },
                    _ => return ToolOutput::error("`key` must be a setting name."),
                };
                return match ctx.host.settings(&ctx.session_id, key.as_deref()) {
                    Ok(text) => ToolOutput::text(text),
                    Err(e) => ToolOutput::error(e),
                };
            }
            let Some(key) = opt_str(&args, "key") else {
                return ToolOutput::error("Missing `key`.");
            };
            let path = match parse_key(key) {
                Ok(p) => p,
                Err(e) => return ToolOutput::error(e),
            };
            if let Some(why) = refusal(&path) {
                return ToolOutput::error(why);
            }
            if ctx.host.permission(&ctx.session_id) == PermissionMode::ReadOnly {
                return ToolOutput::error("This session is read-only; settings were not changed.");
            }
            let value = args.get("value").cloned().unwrap_or(Value::Null);
            if value.to_string().len() > MAX_VALUE {
                return ToolOutput::error(
                    "That value is too long to approve here; ask the user to change it in config.toml.",
                );
            }
            // Worked out now and applied only as approved: a change that
            // moves other bots by the time it is made moves none of them.
            let moves = ctx.host.setting_moves(&path, &value);
            let helper = ctx.host.setting_helper_model(&path, &value);
            // `[models.fallback]`: where a turn continues when a model fails.
            let fallback = path.len() > 1 && path[0] == "models" && path[1] == "fallback";
            // Always the user's decision, whatever the permission mode.
            let allowed = ctx
                .host
                .approve_reason(Approve {
                    session_id: ctx.session_id.clone(),
                    call_id: ctx.call_id.clone(),
                    tool: "settings".into(),
                    summary: self.summary(&args),
                    reason: approval_reason(&moves, helper.as_deref(), fallback),
                    // "For the session" covers this exact change only.
                    key: format!("settings:{}={value}", path.join(".")),
                    always: true,
                    cancel: ctx.cancel.clone(),
                    arguments: serde_json::json!({}),
                    // A change that moves chats or what reads them is read
                    // and approved each time: an earlier yes was to what the
                    // card said then.
                    once: !moves.is_empty() || helper.is_some() || fallback,
                })
                .await;
            if let Err(why) = allowed {
                return ToolOutput::error(why);
            }
            match ctx
                .host
                .change_setting(&ctx.session_id, &path, &value, &moves)
            {
                Ok(text) => ToolOutput::text(text),
                Err(e) => ToolOutput::error(e),
            }
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The card names each bot a change moves and where its chats go.
    #[test]
    fn the_card_names_the_bots_whose_chats_switch() {
        let mv = |bot: &str, model: &str| BotMove {
            bot_id: format!("bot-{bot}"),
            bot: bot.into(),
            model: model.parse().unwrap(),
        };
        assert_eq!(
            approval_reason(&[], None, false),
            "Changes Tessera's settings."
        );
        assert_eq!(
            approval_reason(&[], None, true),
            "Changes Tessera's settings. When a chat's model keeps failing, the chat goes on with these models for the rest of that turn, also on another provider."
        );
        assert_eq!(
            approval_reason(&[], Some("cloud/large"), false),
            "Changes Tessera's settings. Titles, summaries of long chats and the background memory review will be made by cloud/large: parts of every chat go to it."
        );
        assert_eq!(
            approval_reason(&[mv("Scout", "cloud/large")], None, false),
            "Changes Tessera's settings. Scout, and its existing chats, will switch to cloud/large at their next message."
        );
        assert_eq!(
            approval_reason(
                &[
                    mv("Scout", "cloud/large"),
                    mv("Relay", "local/small"),
                    mv("Nova", "cloud/large"),
                    mv("Forge", "cloud/large"),
                ],
                None,
                false
            ),
            "Changes Tessera's settings. Scout, Nova and Forge, and their existing chats, will switch to cloud/large at their next message. Relay, and its existing chats, will switch to local/small at their next message."
        );
    }

    #[test]
    fn key_lookup_is_bounded_and_never_returns_values_for_a_miss() {
        let root: toml::Table =
            toml::from_str("[agent]\nmax_steps = 1234\n[other]\nunrelated = 'omit me'").unwrap();
        let root = toml::Value::Table(root);
        assert_eq!(
            get_value(&root, &parse_key("agent.max_steps").unwrap()).unwrap(),
            "agent.max_steps = 1234"
        );
        let err = get_value(&root, &parse_key("agent.max_step").unwrap()).unwrap_err();
        assert!(err.contains("Closest: agent.max_steps"), "{err}");
        assert!(!err.contains("1234") && !err.contains("omit me"), "{err}");
    }

    #[test]
    fn keys_parse_and_only_everyday_settings_are_open() {
        assert_eq!(parse_key("memory.enabled").unwrap(), ["memory", "enabled"]);
        assert_eq!(
            parse_key("prices.\"openai/gpt-5.5\".input").unwrap(),
            ["prices", "openai/gpt-5.5", "input"]
        );
        assert!(parse_key("a..b").is_err() && parse_key("\"x").is_err());
        let ok = |k: &str| refusal(&parse_key(k).unwrap()).is_none();
        for k in [
            "memory.enabled",
            "models.fast",
            "default_model",
            "agent.max_steps",
            "lsp.enabled",
            "chat.helpers",
            "chat.helper_steps",
            "chat.helper_minutes",
        ] {
            assert!(ok(k), "{k}");
        }
        for k in [
            "security.sandbox",
            "security",
            "agent.permission",
            "agent.pass_env",
            "agent.pass_env.0",
            // The freedom new chats get on every device: the user's alone.
            "security.default_permission",
            "server.bind",
            // "Open Tessera in a web browser": the user's alone.
            "server.web_access",
            "provider",
            "mcp",
            "web.searxng_url",
            "browser.path",
            "skills.extra_dirs",
            "voice.base_url",
            "models",
            // The user's own terminals: never an agent's to turn on.
            "terminal.access",
            "terminal",
            "chat",
            "chat.permission",
        ] {
            assert!(!ok(k), "{k}");
        }
    }
}
