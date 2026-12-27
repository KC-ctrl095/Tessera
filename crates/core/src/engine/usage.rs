//! Usage stats: one row per model response (`Store::record_usage`), summed
//! for `get_usage` and priced there with today's prices, so a price set
//! later applies to past requests too.

use super::*;
use crate::config::SubscriptionConfig;
use crate::pricing::{self, CLAUDE_CODE};
use crate::providers::facts::Priced;

const DAY_MS: u64 = 24 * 60 * 60 * 1000;
/// An average month, for prorating plan fees.
const MONTH_MS: f64 = 30.436_875 * DAY_MS as f64;

/// How a model is paid for and its price now.
#[derive(Clone, Copy)]
struct Rate {
    /// `None`: its provider is gone.
    billing: Option<Billing>,
    price: Option<Priced>,
    fast_price: Option<Priced>,
    /// Billed is what was recorded with each request: Claude Code bills
    /// per token only when it runs on an API key, which only it knows.
    recorded: bool,
}

impl Rate {
    fn price(&self, fast: bool) -> Option<Priced> {
        if fast {
            self.fast_price.or(self.price)
        } else {
            self.price
        }
    }

    fn fast_price_fallback(&self, g: &crate::store::UsageGroup) -> bool {
        let t = &g.totals;
        g.fast
            && self.fast_price.is_none()
            && self.price.is_some()
            && g.reported.is_none_or(|(_, tokens)| {
                tokens != [t.input, t.output, t.cache_read, t.cache_write]
            })
    }

    /// (billed, API-equivalent) cost of a group of requests.
    fn costs(&self, g: &crate::store::UsageGroup) -> (Option<f64>, Option<f64>) {
        let t = &g.totals;
        let price = self.price(g.fast);
        let api = match g.reported {
            // Unless you set a price, only tokens without a provider estimate use the list.
            Some((cost, [i, o, r, w]))
                if !price.is_some_and(|p| p.1.source == FactSource::Custom) =>
            {
                let rest = price.map(|Priced(p, _)| {
                    p.cost_of(
                        t.input.saturating_sub(i),
                        t.output.saturating_sub(o),
                        t.cache_read.saturating_sub(r),
                        t.cache_write.saturating_sub(w),
                    )
                });
                Some(cost + rest.unwrap_or(0.0))
            }
            _ => {
                price.map(|Priced(p, _)| p.cost_of(t.input, t.output, t.cache_read, t.cache_write))
            }
        };
        let billed = match self.billing {
            _ if self.recorded => t.cost_usd,
            Some(Billing::Subscription) => None,
            Some(_) => api,
            // Gone: what was recorded then.
            None => t.cost_usd,
        };
        (billed, api)
    }
}

impl Inner {
    pub(super) fn watch_subscription_plans(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        self.auth.on_plan(Arc::new(move |id, plan| {
            if let Some(inner) = weak.upgrade()
                && inner.follow_subscription(id, ProviderKind::OpenaiCodex, plan)
                && let Ok(rt) = tokio::runtime::Handle::try_current()
            {
                // Another plan offers other models: list them now, not hours
                // later (spawned: this runs inside the token refresh).
                let id = id.to_string();
                rt.spawn(async move {
                    inner.providers.discover(Some(&id)).await;
                });
            }
        }));
        // Bootstrap older configs from claims without a request. A saved
        // account check may be newer than this still-valid token.
        for cfg in self
            .providers
            .configs()
            .into_iter()
            .filter(|c| c.kind == ProviderKind::OpenaiCodex)
        {
            if self
                .config
                .read()
                .pricing
                .subscriptions
                .get(&cfg.id)
                .is_some_and(|s| s.detected_plan.is_some())
            {
                continue;
            }
            if let Some(Credential::Oauth { access, .. }) = self.auth.get(&cfg.id)
                && let Some(plan) = crate::auth::chatgpt_plan(&access)
            {
                self.follow_subscription(&cfg.id, cfg.kind, &plan);
            }
        }
    }

    /// Follow the account's plan (and its list price, `follow_plan`). `true`
    /// when the plan itself changed.
    pub(super) fn follow_subscription(&self, id: &str, kind: ProviderKind, plan: &str) -> bool {
        if self.providers.kind_of(id) != Some(kind) || pricing::standard_plan(kind, plan).is_none()
        {
            return false;
        }
        let mut c = self.config.write();
        let set = c.pricing.subscriptions.entry(id.into()).or_default();
        let before = set.detected_plan.clone();
        if !pricing::follow_plan(set, kind, plan, now_ms()) {
            return false;
        }
        let changed = before.is_some() && set.detected_plan != before;
        if let Err(e) = c.save(&self.paths) {
            tracing::warn!("saving subscription plan: {e}");
        }
        let _ = self.events.send(Event::ProvidersChanged);
        changed
    }
    pub(super) async fn refresh_subscription_plans(&self) {
        futures::join!(
            self.providers.recheck_chatgpt_plans(),
            self.claude_code_refresh_known()
        );
    }

    /// What a session's own turns count as.
    pub(super) fn usage_kind(info: &SessionInfo) -> &'static str {
        match info.kind {
            _ if info.internal => "memory",
            SessionKind::Subagent => "subagent",
            SessionKind::Job => "job",
            SessionKind::Chat | SessionKind::Channel => "chat",
        }
    }

    /// Record a model response (not for private chats, not when it used
    /// nothing, e.g. stopped before the first token). Never fails the caller.
    pub(super) fn log_usage(
        &self,
        session_id: Option<&str>,
        model: &ModelRef,
        kind: &str,
        usage: &Usage,
        fast: bool,
    ) {
        self.log_usage_reported(session_id, model, kind, usage, fast, None);
    }

    /// [`log_usage`](Self::log_usage) with the API-equivalent cost the
    /// provider reported itself (Claude Code's `total_cost_usd`), which the
    /// usage stats prefer to list prices unless the user set a price.
    pub(super) fn log_usage_reported(
        &self,
        session_id: Option<&str>,
        model: &ModelRef,
        kind: &str,
        usage: &Usage,
        fast: bool,
        api_cost: Option<f64>,
    ) {
        if usage.input + usage.output + usage.cache_read + usage.cache_write == 0 {
            return;
        }
        let record = crate::store::UsageRecord {
            session_id,
            model,
            kind,
            usage,
            fast,
            api_cost: api_cost.filter(|c| c.is_finite() && *c >= 0.0),
        };
        if let Err(e) = self.store.record_usage(&record) {
            tracing::warn!("recording usage: {e}");
        }
        // Bridged helpers are separate usage rows, but their chat's counter
        // includes them too. Claude Code's own Agent usage already includes
        // its children, so only Tessera-run helpers contribute here.
        self.providers
            .catalog_miss(model, fast, &self.config.read());
        let parent = session_id.and_then(|id| self.rt(id).ok()).and_then(|rt| {
            let st = rt.st.lock();
            (st.info.parent_call.is_some() && st.internal.subagent.is_some())
                .then(|| st.info.parent_id.clone())
                .flatten()
        });
        if let Some(parent) = parent.and_then(|id| self.rt(&id).ok()) {
            {
                let mut st = parent.st.lock();
                let u = &mut st.info.usage;
                u.input += usage.input;
                u.output += usage.output;
                u.cache_read += usage.cache_read;
                u.cache_write += usage.cache_write;
                if let Some(cost) = usage
                    .cost_usd
                    .or_else(|| self.billed_price(model, fast).map(|p| p.cost(usage)))
                {
                    *u.cost_usd.get_or_insert(0.0) += cost;
                }
            }
            // Its context counter is still the parent model's window, not
            // the helper's (which may have an entirely different size).
            self.save(&parent);
        }
    }

    pub(super) async fn refresh_catalog(&self, missing: bool) -> bool {
        if self.catalog.refresh(missing).await {
            let _ = self.events.send(Event::ProvidersChanged);
            true
        } else {
            false
        }
    }

    pub(super) fn with_model_rates(&self, mut providers: Vec<ProviderInfo>) -> Vec<ProviderInfo> {
        let configs = self.providers.configs();
        let config = self.config.read();
        for p in &mut providers {
            for m in &mut p.models {
                let rate = self.rate(&configs, &config, &p.id, &m.id);
                let facts = crate::providers::facts::facts(m);
                for (key, value, rate) in [
                    ("price", &mut facts.price, rate.price),
                    ("fast_price", &mut facts.fast_price, rate.fast_price),
                ] {
                    if let Some(rate) = rate {
                        *value = Some(rate.0);
                        facts.sources.insert(key.into(), rate.1);
                    }
                }
            }
        }
        providers
    }

    /// How `provider`'s `model` is paid for and its price now.
    fn rate(
        &self,
        configs: &[ProviderConfig],
        config: &Config,
        provider: &str,
        model: &str,
    ) -> Rate {
        let m = ModelRef {
            provider: provider.into(),
            model: model.into(),
        };
        let cfg = configs.iter().find(|c| c.id == provider);
        // A Claude account signed in to Claude Code with an API key (or a cloud
        // provider) is billed per token, not to a plan.
        let claude_api_key = |cfg: &ProviderConfig| {
            self.providers
                .claude_code(&self.providers.claude_account(cfg).key())
                .is_some_and(|d| d.signed_in && d.api_key)
        };
        let billing = match cfg {
            Some(cfg)
                if (cfg.id == CLAUDE_CODE || cfg.kind == ProviderKind::ClaudeCode)
                    && claude_api_key(cfg) =>
            {
                Some(Billing::Api)
            }
            Some(cfg) => Some(pricing::billing(
                cfg,
                self.auth.get(provider).as_ref(),
                config,
            )),
            None if provider == CLAUDE_CODE => Some(Billing::Subscription),
            None => None,
        };
        let (price, fast_price) =
            self.providers
                .resolved_prices(config, cfg, &m, billing != Some(Billing::Local));
        Rate {
            billing,
            price,
            fast_price,
            // Any Claude account's requests: Claude Code reports their cost.
            recorded: provider == CLAUDE_CODE
                || cfg.is_some_and(|c| c.kind == ProviderKind::ClaudeCode),
        }
    }

    /// What a response from `m` is billed per token (`Usage::cost_usd`):
    /// nothing for plans, and only prices the user set for local servers.
    pub(super) fn billed_price(&self, m: &ModelRef, fast: bool) -> Option<Price> {
        let configs = self.providers.configs();
        let rate = self.rate(&configs, &self.config.read(), &m.provider, &m.model);
        match rate.billing {
            Some(Billing::Subscription) => None,
            _ => rate.price(fast).map(|p| p.0),
        }
    }

    /// `get_usage`, `set_subscription` and `set_model_price`.
    pub(super) async fn usage_request(&self, req: Request) -> ApiResult {
        match req {
            Request::GetUsage {
                from,
                to,
                utc_offsets,
                days_from,
            } => {
                check_offsets(&utc_offsets)?;
                self.refresh_subscription_plans().await;
                let days_from = days_from.as_deref().unwrap_or_default();
                let report = self.usage_report(from, to, &utc_offsets, days_from)?;
                let model_rows = report.by_model_tier.as_ref().unwrap_or(&report.by_model);
                let missing = !report.unpriced.is_empty()
                    || model_rows.iter().any(|m| {
                        m.fast == Some(true)
                            && m.billing != Some(Billing::Local)
                            && (m.price.is_none() || m.fast_price_fallback == Some(true))
                    });
                if missing
                    && self.config.read().pricing.catalog
                    && let Some(me) = self.me.upgrade()
                {
                    let task = tokio::spawn(async move { me.refresh_catalog(true).await });
                    // A background refresh may have supplied the prices while
                    // this one waited for the shared download lock.
                    if let Ok(Ok(_)) =
                        tokio::time::timeout(std::time::Duration::from_secs(4), task).await
                    {
                        return to_value(self.usage_report(
                            Some(report.from),
                            Some(report.to),
                            &utc_offsets,
                            days_from,
                        )?);
                    }
                }
                to_value(report)
            }
            Request::SetSubscription {
                provider,
                plan,
                monthly_usd,
            } => {
                let provider = provider.trim().to_string();
                if !(self.providers.exists(&provider) || provider == CLAUDE_CODE) {
                    return Err(bad(format!("there is no provider `{provider}`")));
                }
                let plan = plan
                    .map(|p| p.split_whitespace().collect::<Vec<_>>().join(" "))
                    .filter(|p| !p.is_empty());
                if plan.as_ref().is_some_and(|p| p.chars().count() > 80) {
                    return Err(bad("the plan's name is too long (80 characters at most)"));
                }
                if monthly_usd.is_some_and(|m| !(m.is_finite() && (0.0..=100_000.0).contains(&m))) {
                    return Err(bad("the monthly fee is US dollars, from 0 to 100000"));
                }
                let mut c = self.config.write();
                let set = c.pricing.subscriptions.entry(provider.clone()).or_default();
                // Explicit fees are overrides, even when equal to a list price.
                set.auto_monthly_usd = None;
                set.plan = plan.or_else(|| set.detected_plan.clone());
                set.monthly_usd = monthly_usd;
                if set.plan.is_none() && monthly_usd.is_none() {
                    c.pricing.subscriptions.remove(&provider);
                }
                c.save(&self.paths).map_err(internal)?;
                Ok(Value::Null)
            }
            Request::SetModelPrice {
                provider,
                model,
                price,
            } => {
                let (provider, model) = (provider.trim(), model.trim());
                if provider.is_empty() || model.is_empty() || provider.contains('/') {
                    return Err(bad("name the model as a provider id and a model id"));
                }
                if price.is_some_and(|p| !p.is_valid()) {
                    return Err(bad(
                        "prices are US dollars per million tokens, from 0 to 100000",
                    ));
                }
                let key = format!("{provider}/{model}");
                let mut c = self.config.write();
                match price {
                    Some(p) => c.prices.insert(key, p),
                    None => c.prices.remove(&key),
                };
                c.save(&self.paths).map_err(internal)?;
                let _ = self.events.send(Event::ProvidersChanged);
                Ok(Value::Null)
            }
            _ => Err(bad("not a usage request")),
        }
    }

    /// Usage from `from` to `to`, by the asking device's days (`offsets`,
    /// see `Request::GetUsage`; empty: this computer's), told one by one
    /// from `days_from` on (empty: all of them).
    pub(super) fn usage_report(
        &self,
        from: Option<u64>,
        to: Option<u64>,
        offsets: &[UtcOffset],
        days_from: &str,
    ) -> Result<UsageReport, ApiError> {
        let to = to.unwrap_or_else(now_ms);
        let from = from.unwrap_or(to.saturating_sub(30 * DAY_MS));
        if from > to {
            return Err(bad("`from` is after `to`"));
        }
        let groups = self
            .store
            .usage_groups(from, to, offsets, false)
            .map_err(internal)?;
        // One day is shown by its hours (25 of them when summer time ends).
        let hours = (to - from <= DAY_MS + DAY_MS / 24)
            .then(|| self.store.usage_groups(from, to, offsets, true))
            .transpose()
            .map_err(internal)?;
        let configs = self.providers.configs();
        let config = self.config.read().clone();
        let mut rates: HashMap<(String, String), Rate> = HashMap::new();
        let mut total = UsageTotals::default();
        let mut by_model: Vec<ModelUsage> = Vec::new();
        let mut by_model_tier = groups.iter().any(|g| g.fast).then(Vec::new);
        let mut by_kind: Vec<KindUsage> = Vec::new();
        let mut by_day: Vec<DayUsage> = Vec::new();
        let mut by_hour = hours.is_some().then(Vec::new);
        let model_slot = |list: &mut Vec<ModelUsage>,
                          g: &crate::store::UsageGroup,
                          billing,
                          fast,
                          price: Option<Priced>|
         -> usize {
            if let Some(i) = list
                .iter()
                .position(|m| m.provider == g.provider && m.model == g.model && m.fast == fast)
            {
                return i;
            }
            list.push(ModelUsage {
                provider: g.provider.clone(),
                model: g.model.clone(),
                totals: UsageTotals::default(),
                billing,
                price: price.map(|p| p.0),
                price_source: price.and_then(Priced::legacy),
                price_origin: price.map(|p| p.1),
                fast,
                fast_price_fallback: None,
            });
            list.len() - 1
        };
        // Groups come ordered by day (or hour).
        let add_time =
            |list: &mut Vec<DayUsage>, g: &crate::store::UsageGroup, t: &UsageTotals, billing| {
                if list.last().is_none_or(|d| d.day != g.day) {
                    list.push(DayUsage {
                        day: g.day.clone(),
                        totals: UsageTotals::default(),
                        models: Vec::new(),
                    });
                }
                let day = list.last_mut().expect("just pushed");
                add_totals(&mut day.totals, t);
                let i = model_slot(&mut day.models, g, billing, None, None);
                add_totals(&mut day.models[i].totals, t);
            };
        for g in &groups {
            let rate = *rates
                .entry((g.provider.clone(), g.model.clone()))
                .or_insert_with(|| self.rate(&configs, &config, &g.provider, &g.model));
            let mut t = g.totals.clone();
            (t.cost_usd, t.api_cost_usd) = rate.costs(g);
            let fallback = rate.fast_price_fallback(g);
            t.api_fast_price_fallback = fallback.then_some(true);
            // Removed providers and Claude Code use the historical billed value.
            t.cost_fast_price_fallback = (fallback
                && !rate.recorded
                && matches!(rate.billing, Some(Billing::Api | Billing::Local)))
            .then_some(true);
            add_totals(&mut total, &t);
            let i = model_slot(&mut by_model, g, rate.billing, None, rate.price);
            add_totals(&mut by_model[i].totals, &t);
            if let Some(rows) = &mut by_model_tier {
                let price = if g.fast && !fallback {
                    rate.fast_price
                } else {
                    rate.price(g.fast)
                };
                let i = model_slot(rows, g, rate.billing, g.fast.then_some(true), price);
                add_totals(&mut rows[i].totals, &t);
                if fallback {
                    rows[i].fast_price_fallback = Some(true);
                    // Other groups for this model may all have reported cost.
                    rows[i].price = price.map(|p| p.0);
                    rows[i].price_source = price.and_then(Priced::legacy);
                    rows[i].price_origin = price.map(|p| p.1);
                }
            }
            match by_kind.iter_mut().find(|k| k.kind == g.kind) {
                Some(k) => add_totals(&mut k.totals, &t),
                None => by_kind.push(KindUsage {
                    kind: g.kind.clone(),
                    totals: t.clone(),
                }),
            }
            if g.day.as_str() >= days_from {
                add_time(&mut by_day, g, &t, rate.billing);
            }
        }
        for g in hours.iter().flatten() {
            let rate = *rates
                .entry((g.provider.clone(), g.model.clone()))
                .or_insert_with(|| self.rate(&configs, &config, &g.provider, &g.model));
            let mut t = g.totals.clone();
            (t.cost_usd, t.api_cost_usd) = rate.costs(g);
            add_time(by_hour.get_or_insert_default(), g, &t, rate.billing);
        }
        let mut unpriced: Vec<_> = by_model_tier
            .as_ref()
            .unwrap_or(&by_model)
            .iter()
            .filter(|m| {
                m.price.is_none()
                    && m.totals.api_cost_usd.is_none()
                    && matches!(m.billing, Some(Billing::Api | Billing::Subscription))
            })
            .map(|m| format!("{}/{}", m.provider, m.model))
            .collect();
        unpriced.sort();
        unpriced.dedup();
        let weight = |t: &UsageTotals| t.input + t.output + t.cache_read + t.cache_write;
        by_model.sort_by_key(|m| std::cmp::Reverse(weight(&m.totals)));
        if let Some(rows) = &mut by_model_tier {
            let rank: HashMap<_, _> = by_model
                .iter()
                .enumerate()
                .map(|(i, m)| ((m.provider.as_str(), m.model.as_str()), i))
                .collect();
            rows.sort_by_key(|m| (rank[&(m.provider.as_str(), m.model.as_str())], m.fast));
        }
        by_kind.sort_by_key(|k| std::cmp::Reverse(k.totals.requests));
        for d in by_day.iter_mut().chain(by_hour.iter_mut().flatten()) {
            d.models
                .sort_by_key(|m| std::cmp::Reverse(weight(&m.totals)));
        }
        // A plan's fee counts from the first recorded request: "All" (from 0)
        // or a range reaching back before Tessera was used isn't billed for
        // time nobody used it.
        let first = self.store.first_usage().map_err(internal)?;
        let start = first.map_or(to, |first| from.max(first.min(to)));
        let subscriptions = self.subscriptions(&configs, &config, &by_model, to - start);
        Ok(UsageReport {
            from,
            to,
            total,
            by_model,
            by_model_tier,
            by_kind,
            by_day,
            by_hour,
            unpriced,
            subscriptions,
            first,
        })
    }

    /// Providers billed by plan that are signed in (Claude Code: set up and
    /// signed in), used in the period, have a plan set, or reported limits
    /// that haven't reset yet, with the plan's share of the period and its
    /// limits.
    fn subscriptions(
        &self,
        configs: &[ProviderConfig],
        config: &Config,
        by_model: &[ModelUsage],
        period_ms: u64,
    ) -> Vec<SubscriptionInfo> {
        let infos = self.providers.infos();
        let now = now_ms();
        let limits_of = |id: &str| {
            let l = self.providers.plan_limits().get(id, now);
            let current = l.credits.is_some() || l.windows.iter().any(|l| l.resets_at.is_some());
            (l, current)
        };
        let mut out = Vec::new();
        for cfg in configs {
            let set = config.pricing.subscriptions.get(&cfg.id);
            let used: Vec<&ModelUsage> = by_model.iter().filter(|m| m.provider == cfg.id).collect();
            let plan = pricing::billing(cfg, self.auth.get(&cfg.id).as_ref(), config)
                == Billing::Subscription;
            let ready = infos.iter().any(|p| p.id == cfg.id && p.authenticated);
            let (limits, current) = limits_of(&cfg.id);
            if !plan || (set.is_none() && used.is_empty() && !ready && !current) {
                continue;
            }
            let label = infos.iter().find(|p| p.id == cfg.id).map_or_else(
                || {
                    if cfg.name.is_empty() {
                        cfg.id.clone()
                    } else {
                        cfg.name.clone()
                    }
                },
                |p| p.name.clone(),
            );
            out.push(subscription(
                cfg.id.clone(),
                label,
                set,
                &used,
                period_ms,
                limits,
                self.subscription_note(cfg, set, ready),
            ));
        }
        // Claude Code's usage is kept when it isn't set up any more.
        if !out.iter().any(|s| s.provider == CLAUDE_CODE) {
            let set = config.pricing.subscriptions.get(CLAUDE_CODE);
            let used: Vec<&ModelUsage> = by_model
                .iter()
                .filter(|m| m.provider == CLAUDE_CODE)
                .collect();
            let (limits, current) = limits_of(CLAUDE_CODE);
            if set.is_some() || !used.is_empty() || current {
                let label = "Claude (your subscription)".to_string();
                out.push(subscription(
                    CLAUDE_CODE.into(),
                    label,
                    set,
                    &used,
                    period_ms,
                    limits,
                    Some("Not signed in. Showing the last saved plan.".into()),
                ));
            }
        }
        out
    }

    fn subscription_note(
        &self,
        cfg: &ProviderConfig,
        set: Option<&SubscriptionConfig>,
        ready: bool,
    ) -> Option<String> {
        if !ready {
            return Some("Not signed in. Showing the last saved plan.".into());
        }
        let source = match cfg.kind {
            ProviderKind::OpenaiCodex if set.is_some_and(|s| s.detected_plan.is_some()) => {
                "Follows your ChatGPT account. Checked at most every 10 minutes when Usage opens, and periodically."
            }
            ProviderKind::OpenaiCodex => {
                "ChatGPT did not report a supported plan. Your manual choice is kept."
            }
            ProviderKind::ClaudeCode => {
                let raw = self
                    .providers
                    .claude_code(&self.providers.claude_account(cfg).key())
                    .and_then(|d| d.plan);
                match raw.as_deref() {
                    Some(raw) if pricing::standard_plan(cfg.kind, raw).is_some() => {
                        "Follows the plan reported by your Claude Code. Checked when Usage opens (at most every 10 minutes) and while you use Claude."
                    }
                    _ => "Claude Code did not report a supported plan. Your manual choice is kept.",
                }
            }
            _ => "No automatic plan source is available. Your manual choice is kept.",
        };
        let fee = if set.is_some_and(|s| {
            s.monthly_usd.is_some()
                && (s.auto_monthly_usd.is_none() || s.monthly_usd != s.auto_monthly_usd)
        }) {
            " Your custom monthly price is kept until the plan changes."
        } else {
            ""
        };
        Some(format!("{source}{fee}"))
    }
}

/// A device's time zone as `get_usage` takes it: a few changes of offset
/// (summer time, twice a year), each a real offset (±18 h), in order.
fn check_offsets(offsets: &[UtcOffset]) -> Result<(), ApiError> {
    if offsets.len() > 400 {
        return Err(bad("`utc_offsets`: at most 400 changes"));
    }
    if offsets
        .iter()
        .any(|o| !(-18 * 60..=18 * 60).contains(&o.minutes))
    {
        return Err(bad(
            "`utc_offsets`: offsets are minutes from UTC, at most 18 hours",
        ));
    }
    if offsets.windows(2).any(|w| w[1].since < w[0].since) {
        return Err(bad("`utc_offsets`: oldest first"));
    }
    Ok(())
}

fn subscription(
    provider: String,
    label: String,
    set: Option<&SubscriptionConfig>,
    used: &[&ModelUsage],
    period_ms: u64,
    limits: crate::limits::Snapshot,
    plan_note: Option<String>,
) -> SubscriptionInfo {
    let monthly_usd = set.and_then(|s| s.monthly_usd);
    let api: Vec<f64> = used.iter().filter_map(|m| m.totals.api_cost_usd).collect();
    SubscriptionInfo {
        provider,
        label,
        plan: set.and_then(|s| s.plan.clone()),
        monthly_usd,
        period_usd: monthly_usd.map(|m| m * period_ms as f64 / MONTH_MS),
        requests: used.iter().map(|m| m.totals.requests).sum(),
        api_cost_usd: (!api.is_empty()).then(|| api.iter().sum()),
        api_fast_price_fallback: used
            .iter()
            .any(|m| m.totals.api_fast_price_fallback == Some(true))
            .then_some(true),
        limits: limits.windows,
        credits: limits.credits,
        plan_note,
        plan_changes: set.map(|s| s.plan_changes.clone()).unwrap_or_default(),
    }
}

fn add_totals(a: &mut UsageTotals, b: &UsageTotals) {
    a.requests += b.requests;
    a.input += b.input;
    a.output += b.output;
    a.cache_read += b.cache_read;
    a.cache_write += b.cache_write;
    if let Some(c) = b.cost_usd {
        *a.cost_usd.get_or_insert(0.0) += c;
    }
    if let Some(c) = b.api_cost_usd {
        *a.api_cost_usd.get_or_insert(0.0) += c;
    }
    a.cost_fast_price_fallback = a.cost_fast_price_fallback.or(b.cost_fast_price_fallback);
    a.api_fast_price_fallback = a.api_fast_price_fallback.or(b.api_fast_price_fallback);
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::UsageGroup;

    fn group(input: u64, output: u64, read: u64, write: u64) -> UsageGroup {
        UsageGroup {
            day: "2026-10-01".into(),
            provider: "p".into(),
            model: "m".into(),
            kind: "chat".into(),
            fast: false,
            totals: UsageTotals {
                requests: 1,
                input,
                output,
                cache_read: read,
                cache_write: write,
                cost_usd: Some(99.0),
                ..Default::default()
            },
            reported: None,
        }
    }

    fn rate(billing: Option<Billing>, price: Option<Priced>) -> Rate {
        Rate {
            billing,
            price,
            fast_price: None,
            recorded: false,
        }
    }

    const M: u64 = 1_000_000;

    #[tokio::test]
    async fn subscription_claim_changes_are_per_account_and_survive_logout() {
        use base64::Engine as _;
        let (e, dir, _) = super::super::test_support::engine().await;
        let second =
            e.0.add_account(ProviderKind::OpenaiCodex, "Work")
                .await
                .unwrap();
        for mut cfg in
            e.0.providers
                .configs()
                .into_iter()
                .filter(|c| c.kind == ProviderKind::OpenaiCodex)
        {
            cfg.discover = false; // Fake JWTs must never reach a real catalog.
            e.0.providers.upsert(cfg);
        }
        let signed_in = |id: &str, plan: &str| {
            let claims = json!({"https://api.openai.com/auth":{"chatgpt_plan_type":plan}});
            e.0.auth
                .set(
                    id,
                    Credential::Oauth {
                        access: format!(
                            "fixture-jwt-header.{}.s",
                            base64::engine::general_purpose::URL_SAFE_NO_PAD
                                .encode(claims.to_string())
                        ),
                        refresh: String::new(),
                        expires: u64::MAX,
                        account_id: None,
                        email: None,
                    },
                )
                .unwrap();
        };
        signed_in(CODEX_PROVIDER, "pro");
        signed_in(&second.id, "plus");
        // Token refresh saves through the same AuthStore::set observer.
        signed_in(CODEX_PROVIDER, "plus");
        let report = e.0.usage_report(None, None, &[], "").unwrap();
        let first = report
            .subscriptions
            .iter()
            .find(|s| s.provider == CODEX_PROVIDER)
            .unwrap();
        assert_eq!(first.monthly_usd, Some(20.0));
        assert!(first.plan_changes[0].contains("from Pro 200 to Plus on"));
        assert!(
            report
                .subscriptions
                .iter()
                .find(|s| s.provider == second.id)
                .unwrap()
                .plan_changes
                .is_empty()
        );
        e.0.usage_request(Request::SetSubscription {
            provider: CODEX_PROVIDER.into(),
            plan: Some("Plus".into()),
            monthly_usd: Some(20.0),
        })
        .await
        .unwrap();
        signed_in(CODEX_PROVIDER, "pro");
        assert_eq!(
            e.config().pricing.subscriptions[CODEX_PROVIDER].monthly_usd,
            Some(200.0),
            "a fee chosen for Plus doesn't carry over to another plan"
        );
        e.0.usage_request(Request::SetSubscription {
            provider: CODEX_PROVIDER.into(),
            plan: Some("Pro 200".into()),
            monthly_usd: Some(150.0),
        })
        .await
        .unwrap();
        signed_in(CODEX_PROVIDER, "pro");
        assert_eq!(
            e.config().pricing.subscriptions[CODEX_PROVIDER].monthly_usd,
            Some(150.0),
            "an explicit fee survives while the plan stays the same"
        );
        e.0.auth.remove(CODEX_PROVIDER).unwrap();
        let report = e.0.usage_report(None, None, &[], "").unwrap();
        let first = report
            .subscriptions
            .iter()
            .find(|s| s.provider == CODEX_PROVIDER)
            .unwrap();
        assert!(
            first
                .plan_note
                .as_deref()
                .unwrap()
                .starts_with("Not signed in")
        );
        assert_eq!(first.plan.as_deref(), Some("Pro 200"));
        let saved = Config::load(&Paths::at(dir.path())).unwrap();
        assert_eq!(
            saved.pricing.subscriptions[CODEX_PROVIDER]
                .plan_changes
                .len(),
            2
        );
        assert!(
            !std::fs::read_to_string(dir.path().join("config.toml"))
                .unwrap()
                .contains("fixture-jwt-header.")
        );
    }

    #[test]
    fn costs_follow_billing_cache_rates_and_reported_figures() {
        let sonnet = Price::new(3.0, 15.0, 0.3, 3.75);
        let g = group(M, M, 10 * M, 2 * M);
        let all = 3.0 + 15.0 + 10.0 * 0.3 + 2.0 * 3.75;
        let close = |a: Option<f64>, b: f64| a.is_some_and(|a| (a - b).abs() < 1e-9);
        // Per token: billed is what it costs at API prices.
        let (billed, api) = rate(
            Some(Billing::Api),
            Some(Priced(
                sonnet,
                crate::providers::facts::origin(FactSource::Builtin),
            )),
        )
        .costs(&g);
        assert!(close(billed, all) && close(api, all), "{billed:?} {api:?}");
        // A plan: nothing billed per token, the API price for comparison.
        let (billed, api) = rate(
            Some(Billing::Subscription),
            Some(Priced(
                sonnet,
                crate::providers::facts::origin(FactSource::Catalog),
            )),
        )
        .costs(&g);
        assert!(billed.is_none() && close(api, all));
        // Cache reads and writes cost the input price when not given.
        let flat = Price {
            input: 1.0,
            output: 2.0,
            ..Default::default()
        };
        let (_, api) = rate(
            Some(Billing::Api),
            Some(Priced(
                flat,
                crate::providers::facts::origin(FactSource::Custom),
            )),
        )
        .costs(&g);
        assert!(close(api, 1.0 + 2.0 + 10.0 + 2.0));
        // Unknown price: no cost at all.
        assert_eq!(rate(Some(Billing::Api), None).costs(&g), (None, None));
        assert_eq!(rate(Some(Billing::Local), None).costs(&g), (None, None));
        // A provider that is gone keeps the cost recorded then.
        assert_eq!(rate(None, None).costs(&g).0, Some(99.0));
        // Claude Code reported its own cost for half the input: that figure,
        // plus the price list for the rest…
        let mut g2 = group(2 * M, 0, 0, 0);
        g2.reported = Some((0.5, [M, 0, 0, 0]));
        let opus = Price::new(4.0, 20.0, 0.2, 5.0);
        let (billed, api) = rate(
            Some(Billing::Subscription),
            Some(Priced(
                opus,
                crate::providers::facts::origin(FactSource::Builtin),
            )),
        )
        .costs(&g2);
        assert!(billed.is_none() && close(api, 0.5 + 4.0));
        // …or just the figure when the price is unknown…
        let (_, api) = rate(Some(Billing::Subscription), None).costs(&g2);
        assert!(close(api, 0.5));
        // A custom rate replaces the estimate for the same tokens.
        let (_, api) = rate(
            Some(Billing::Subscription),
            Some(Priced(
                opus,
                crate::providers::facts::origin(FactSource::Custom),
            )),
        )
        .costs(&g2);
        assert!(close(api, 2.0 * 4.0));
        // Claude Code on an API key records what it billed; on a plan, nothing.
        let mut cc = rate(
            Some(Billing::Subscription),
            Some(Priced(
                opus,
                crate::providers::facts::origin(FactSource::Builtin),
            )),
        );
        cc.recorded = true;
        g2.totals.cost_usd = Some(0.5);
        assert_eq!(cc.costs(&g2).0, Some(0.5));
        g2.totals.cost_usd = None;
        assert_eq!(cc.costs(&g2).0, None);
    }

    #[test]
    fn totals_sum_known_costs_only() {
        let mut a = UsageTotals::default();
        add_totals(
            &mut a,
            &UsageTotals {
                requests: 2,
                input: 5,
                api_cost_usd: Some(1.5),
                ..Default::default()
            },
        );
        add_totals(
            &mut a,
            &UsageTotals {
                requests: 1,
                input: 1,
                ..Default::default()
            },
        );
        assert_eq!((a.requests, a.input), (3, 6));
        assert_eq!((a.cost_usd, a.api_cost_usd), (None, Some(1.5)));
    }
}
