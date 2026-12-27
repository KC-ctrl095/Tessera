//! Resolve facts for one exact provider and model, without saving resolved values as edits.
use super::*;
use crate::config::Config;
use crate::pricing::{self, Catalog};
use tessera_proto::{FactOrigin, FactSource, ModelFacts, Price, PriceSource};

pub(crate) fn origin(source: FactSource) -> FactOrigin {
    FactOrigin {
        source,
        checked_at: (source == FactSource::Provider).then(crate::util::now_ms),
        stale: false,
    }
}

pub(crate) fn facts(m: &mut ModelInfo) -> &mut ModelFacts {
    m.facts.get_or_insert_with(ModelFacts::default)
}

pub(crate) fn mark(m: &mut ModelInfo, field: &str) {
    facts(m)
        .sources
        .insert(field.into(), origin(FactSource::Provider));
}

impl Providers {
    pub(crate) fn inventory_scope(&self, cfg: &ProviderConfig) -> Option<[u8; 32]> {
        use sha2::{Digest, Sha256};
        let common = (&cfg.id, cfg.kind, &cfg.base_url, &cfg.headers);
        let bytes = if cfg.kind == ProviderKind::ClaudeCode {
            let d = self.claude_of(cfg)?;
            if !d.signed_in {
                return None;
            }
            serde_json::to_vec(&(common, d.path, d.version, d.account, d.api_key)).ok()?
        } else {
            if !self.authenticated(cfg) {
                return None;
            }
            match self.auth.get(&cfg.id) {
                Some(Credential::Oauth {
                    account_id: Some(id),
                    ..
                }) if !id.is_empty() => serde_json::to_vec(&(common, id)).ok()?,
                cred => serde_json::to_vec(&(common, cred)).ok()?,
            }
        };
        Some(Sha256::digest(bytes).into())
    }

    pub(super) fn inventory_matches(&self, p: &ProviderState) -> bool {
        p.listed_once
            && p.inventory_scope.is_some()
            && p.inventory_scope == self.inventory_scope(&p.cfg)
    }

    pub(super) fn model_ids<'a>(&self, p: &'a ProviderState) -> Vec<&'a str> {
        if self.inventory_matches(p) {
            p.discovered.iter().map(|m| m.id.as_str()).collect()
        } else {
            p.cfg.models.iter().map(|m| m.id.as_str()).collect()
        }
    }

    pub(crate) fn restore_cli_models(
        &self,
        cfg: &ProviderConfig,
        scope: [u8; 32],
        models: Vec<ModelInfo>,
    ) {
        if self.inventory_scope(cfg) == Some(scope) {
            self.set_discovered(&cfg.id, models);
            if let Some(p) = self.state.write().iter_mut().find(|p| p.cfg == *cfg) {
                p.inventory_stale = true;
            }
        }
    }

    pub(crate) fn forget_inventory(&self, id: &str) {
        if let Some(p) = self.state.write().iter_mut().find(|p| p.cfg.id == id) {
            p.discovered.clear();
            p.listed_once = false;
            p.inventory_scope = None;
            p.fast_rejected.clear();
        }
        self.save_lists();
    }

    pub(crate) fn catalog_miss(&self, m: &ModelRef, fast: bool, config: &Config) {
        let Some(cat) = &self.catalog else { return };
        let configs = self.configs();
        let Some(cfg) = configs.iter().find(|cfg| cfg.id == m.provider) else {
            return;
        };
        if pricing::catalog_home(cfg).is_none() {
            return;
        }
        let (standard, priority) = self.resolved_prices(config, Some(cfg), m, true);
        let info = self.model_info(m);
        if standard.is_none()
            || fast
                && (priority.is_none()
                    || info.as_ref().is_some_and(|i| {
                        i.facts
                            .as_ref()
                            .and_then(|f| f.sources.get("fast"))
                            .is_none_or(|o| o.source == FactSource::Builtin)
                    }))
        {
            cat.request_missing();
        }
    }

    pub(crate) fn with_catalog(mut self, catalog: Option<Arc<Catalog>>) -> Self {
        self.catalog = catalog;
        self
    }

    pub(crate) fn resolved_prices(
        &self,
        config: &Config,
        cfg: Option<&ProviderConfig>,
        m: &ModelRef,
        hosted: bool,
    ) -> (Option<Priced>, Option<Priced>) {
        let fallback = config.price_with_source(m, hosted);
        if let Some((price, PriceSource::Custom)) = fallback {
            let p = Some(Priced(price, origin(FactSource::Custom)));
            return (p, p);
        }
        let live = hosted
            .then(|| cfg.and_then(|c| self.model_info(m).filter(|_| c.id == m.provider)))
            .flatten();
        let provider = live.as_ref().and_then(|m| m.facts.as_ref());
        // What an alias (Claude Code's `mythos`) runs as.
        let resolved = provider
            .and_then(|f| f.resolved_model.as_deref())
            .unwrap_or(&m.model);
        let catalog = hosted
            .then_some(self.catalog.as_ref())
            .flatten()
            .and_then(|cat| {
                let home = cfg.and_then(pricing::catalog_home).or_else(|| {
                    (cfg.is_none() && m.provider == pricing::CLAUDE_CODE).then_some("anthropic")
                });
                cat.entry(home, resolved)
            });
        let short = m.model.rsplit('/').next().unwrap_or(&m.model);
        let builtin = |fast| {
            hosted
                .then(|| crate::config::builtin_price(&[&m.model, short, resolved], fast))
                .flatten()
        };
        let price = |fast| {
            let field = if fast { "fast_price" } else { "price" };
            provider
                .and_then(|f| {
                    let rate = if fast { f.fast_price } else { f.price };
                    rate.zip(f.sources.get(field).copied())
                        .map(|(p, o)| Priced(p, o))
                })
                .or_else(|| {
                    catalog.as_ref().and_then(|(m, o)| {
                        (if fast { m.fast_price } else { m.price }).map(|p| Priced(p, *o))
                    })
                })
                .or_else(|| {
                    (!fast)
                        .then_some(fallback)
                        .flatten()
                        .map(|(p, _)| p)
                        .or_else(|| builtin(fast))
                        .map(|p| Priced(p, origin(FactSource::Builtin)))
                })
        };
        (price(false), price(true))
    }

    pub(super) fn resolved_model(
        &self,
        p: &ProviderState,
        id: &str,
        chosen: &HashMap<String, ThinkingLevel>,
    ) -> ModelInfo {
        let active = self.inventory_matches(p);
        let row = active
            .then(|| p.discovered.iter().find(|m| m.id == id))
            .flatten();
        let mut out = row
            .cloned()
            .unwrap_or_else(|| default_info(&p.cfg, id, None));
        let mut f = out.facts.take().unwrap_or_default();
        if p.inventory_stale
            || p.offline
            || p.checked_at
                .is_some_and(|at| crate::util::now_ms().saturating_sub(at) >= 24 * 60 * 60 * 1000)
        {
            for source in f.sources.values_mut() {
                source.stale = true;
            }
        }
        let catalog = self.catalog.as_ref().and_then(|cat| {
            cat.entry(
                pricing::catalog_home(&p.cfg),
                f.resolved_model.as_deref().unwrap_or(id),
            )
        });
        // A listing that does not say is not evidence for a family-name guess.
        // Keep conservative dispatch defaults, but don't present them as measured facts.
        let live = row.is_some() && !own_server(&p.cfg);
        let fallback_allowed = !live;
        if live {
            if !f.sources.contains_key("context_window") && p.cfg.kind != ProviderKind::ClaudeCode {
                out.context_window = 128_000;
            }
            if !f.sources.contains_key("max_output") && p.cfg.kind != ProviderKind::ClaudeCode {
                out.max_output = 32_768;
            }
            if !f.sources.contains_key("vision") {
                out.vision = false;
            }
            if !f.sources.contains_key("reasoning") {
                out.reasoning = false;
            }
            if !f.sources.contains_key("efforts") {
                out.thinking.clear();
                out.default_thinking = ThinkingLevel::Auto;
            }
        }
        if let Some((c, source)) = catalog {
            macro_rules! fill {
                ($key:literal, $dest:expr, $value:expr) => {
                    if let Some(v) = $value
                        && !f.sources.contains_key($key)
                    {
                        $dest = v;
                        f.sources.insert($key.into(), source);
                    }
                };
            }
            fill!("name", out.name, c.name);
            fill!(
                "context_window",
                out.context_window,
                c.limit.context.filter(|v| *v > 0)
            );
            fill!(
                "max_output",
                out.max_output,
                c.limit.output.filter(|v| *v > 0)
            );
            fill!(
                "input_limit",
                f.input_limit,
                c.limit.input.filter(|v| *v > 0).map(Some)
            );
            fill!(
                "catalog_context",
                f.catalog_context,
                c.limit.context.filter(|v| *v > 0).map(Some)
            );
            fill!("attachment", f.attachment, c.attachment.map(Some));
            fill!("tool_call", f.tool_call, c.tool_call.map(Some));
            fill!("release_date", f.release_date, c.release_date.map(Some));
            fill!(
                "vision",
                out.vision,
                c.input_modalities
                    .as_ref()
                    .map(|a| a.iter().any(|v| v == "image"))
            );
            fill!(
                "input_modalities",
                f.input_modalities,
                c.input_modalities.map(Some)
            );
            fill!(
                "output_modalities",
                f.output_modalities,
                c.output_modalities.map(Some)
            );
            fill!("reasoning", out.reasoning, c.reasoning);
            if let Some(opts) = c.reasoning_options
                && !f.sources.contains_key("efforts")
            {
                let efforts: Vec<_> = opts
                    .into_iter()
                    .filter(|o| o.kind == "effort")
                    .flat_map(|o| o.values.unwrap_or_default())
                    .collect();
                out.thinking = effort_options(&efforts);
                out.default_thinking = ThinkingLevel::Auto;
                f.efforts = Some(efforts);
                f.sources.insert("efforts".into(), source);
            }
            // For an exact catalog row, absence of a mode is not a positive signal.
            fill!(
                "fast",
                out.fast,
                Some(c.fast.is_some_and(|h| h.supported(p.cfg.kind)))
            );
        }
        if !f.sources.contains_key("context_window")
            && let Some(input) = f.input_limit
        {
            // For budgeting, the reported input cap is a safe ceiling when the total is not known.
            out.context_window = input;
        }
        if fallback_allowed || p.cfg.kind == ProviderKind::ClaudeCode {
            for field in [
                "name",
                "context_window",
                "max_output",
                "vision",
                "reasoning",
                "efforts",
            ] {
                f.sources
                    .entry(field.into())
                    .or_insert_with(|| origin(FactSource::Builtin));
            }
        }
        // Use the old priority-tier rule only when neither live source answered.
        if !f.sources.contains_key("fast") && can_fast(p.cfg.kind) {
            out.fast = fast_tier(p.cfg.kind);
            mark_origin(&mut f, "fast", FactSource::Builtin);
        }
        out.fast &= can_fast(p.cfg.kind);
        if let Some((scope, at)) = p.fast_rejected.get(id)
            && self.inventory_scope(&p.cfg) == Some(*scope)
        {
            out.fast = false;
            f.sources.insert(
                "fast".into(),
                FactOrigin {
                    checked_at: Some(*at),
                    ..origin(FactSource::Provider)
                },
            );
        }
        if let Some((window, at)) = p.window_tokens(id).zip(p.checked_at) {
            out.context_window = window;
            f.sources.insert(
                "context_window".into(),
                FactOrigin {
                    checked_at: Some(at),
                    stale: p.offline,
                    ..origin(FactSource::Provider)
                },
            );
        }
        p.local_thinking(&mut out);
        if matches!(p.controls(id), Some((_, false))) {
            mark_origin(&mut f, "reasoning", FactSource::Provider);
            mark_origin(&mut f, "efforts", FactSource::Provider);
        }
        if let Some(mc) = p.cfg.models.iter().find(|mc| mc.id == id) {
            let preset = match p.cfg.kind {
                ProviderKind::OpenaiCodex => codex_preset().models.contains(mc),
                ProviderKind::ClaudeCode => crate::claude_code::preset().models.contains(mc),
                _ => false,
            };
            let source = if preset {
                FactSource::Builtin
            } else {
                FactSource::Custom
            };
            macro_rules! overlay {
                ($field:ident) => {
                    if let Some(value) = &mc.$field
                        && (!preset
                            || f.sources
                                .get(stringify!($field))
                                .is_none_or(|o| o.source == FactSource::Builtin))
                    {
                        out.$field = value.to_owned();
                        mark_origin(&mut f, stringify!($field), source);
                    }
                };
            }
            overlay!(name);
            overlay!(context_window);
            overlay!(max_output);
            overlay!(reasoning);
            overlay!(vision);
            // A model edit may disable a mode but cannot establish eligibility.
            if mc.fast == Some(false) && !preset {
                out.fast = false;
                mark_origin(&mut f, "fast", source);
            }
        }
        // Nobody stated a limit: what the window leaves room for.
        if own_server(&p.cfg)
            && f.sources
                .get("max_output")
                .is_none_or(|o| !matches!(o.source, FactSource::Provider | FactSource::Custom))
        {
            out.max_output = (out.context_window / 4).min(OWN_REPLY);
            mark_origin(&mut f, "max_output", FactSource::Builtin);
        }
        if !out.reasoning {
            out.thinking.clear();
        }
        out.last_thinking = chosen.get(&format!("{}/{}", p.cfg.id, id)).copied();
        out.context_warning = p.window_warning(id);
        f.retired = active && row.is_none();
        if f.retired {
            out.fast = false;
            f.replacement = p.discovered.first().map(|m| m.id.clone());
        }
        out.facts = Some(f);
        out
    }
}

fn mark_origin(f: &mut ModelFacts, field: &str, source: FactSource) {
    f.sources.insert(field.into(), origin(source));
}

pub(crate) fn can_fast(kind: ProviderKind) -> bool {
    fast_tier(kind) || kind == ProviderKind::ClaudeCode
}

pub(crate) fn effort_options(efforts: &[String]) -> Vec<tessera_proto::ThinkingOption> {
    efforts
        .iter()
        .filter_map(|e| {
            let level = crate::thinking::level_from_effort(e)?;
            Some(tessera_proto::ThinkingOption {
                level,
                label: e.clone(),
                hint: String::new(),
            })
        })
        .collect()
}

#[derive(Clone, Copy)]
pub(crate) struct Priced(pub Price, pub FactOrigin);

impl Priced {
    // Keep the legacy enum closed for installed apps.
    pub(crate) fn legacy(self) -> Option<PriceSource> {
        match self.1.source {
            FactSource::Provider => None,
            FactSource::Custom => Some(PriceSource::Custom),
            FactSource::Catalog => Some(PriceSource::Catalog),
            FactSource::Builtin => Some(PriceSource::Builtin),
        }
    }
}
