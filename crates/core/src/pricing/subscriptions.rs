//! Only plan names and public monthly list prices leave the credential layer.
use crate::config::SubscriptionConfig;
use tessera_proto::ProviderKind;

/// Monthly USD, per seat for Business and Team. Enterprise is negotiated.
/// ChatGPT's ids are the ones its sign-in and usage check report (the Codex
/// CLI's `KnownPlan`): `prolite`, `pro` and `promax` are the $100, $200 and
/// $500 Pro tiers. Claude's former Max 5x and Max 20x identifiers remain
/// accepted, and Claude Code's `planTier` reports them that way.
pub fn standard_plan(kind: ProviderKind, raw: &str) -> Option<(&'static str, Option<f64>)> {
    let name = raw
        .trim()
        .to_ascii_lowercase()
        .replace('×', "x")
        .replace(' ', "");
    match (kind, name.as_str()) {
        (ProviderKind::OpenaiCodex, "free") => Some(("Free", Some(0.0))),
        (ProviderKind::OpenaiCodex, "go" | "chatgptgo") => Some(("Go", Some(8.0))),
        (ProviderKind::OpenaiCodex, "plus" | "chatgptplus") => Some(("Plus", Some(20.0))),
        (ProviderKind::OpenaiCodex, "prolite" | "pro100") => Some(("Pro 100", Some(100.0))),
        (ProviderKind::OpenaiCodex, "pro" | "chatgptpro" | "pro200") => {
            Some(("Pro 200", Some(200.0)))
        }
        (ProviderKind::OpenaiCodex, "promax" | "pro500") => Some(("Pro 500", Some(500.0))),
        (ProviderKind::OpenaiCodex, "business" | "team") => Some(("Business", Some(25.0))),
        (ProviderKind::OpenaiCodex, "enterprise") => Some(("Enterprise", None)),
        (ProviderKind::ClaudeCode, "pro" | "default_claude_pro") => Some(("Pro", Some(20.0))),
        (
            ProviderKind::ClaudeCode,
            "max" | "max5x" | "maxx5x" | "max_5x" | "default_claude_max_5x",
        ) => Some(("Max", Some(100.0))),
        (
            ProviderKind::ClaudeCode,
            "ultra" | "max20x" | "maxx20x" | "max_20x" | "default_claude_max_20x",
        ) => Some(("Ultra", Some(200.0))),
        (ProviderKind::ClaudeCode, "team") => Some(("Team", Some(30.0))),
        _ => None,
    }
}

/// Apply a known account plan. A fee the user supplied (including fees in
/// older configs) is kept while the plan stays the same; when the account
/// moves to another plan, the fee follows the new plan's list price, since a
/// fee chosen for the old plan says nothing about the new one. Dates are
/// detection dates, not billing dates.
pub fn follow_plan(set: &mut SubscriptionConfig, kind: ProviderKind, raw: &str, at: u64) -> bool {
    let Some((plan, usd)) = standard_plan(kind, raw) else {
        return false;
    };
    let before = set.clone();
    let previous = set.detected_plan.as_deref().or(set.plan.as_deref());
    let changed = previous.is_some_and(|previous| !same_plan(previous, plan));
    let automatic = changed
        || set.monthly_usd.is_none()
        || (set.auto_monthly_usd.is_some() && set.monthly_usd == set.auto_monthly_usd);
    if let Some(previous) = previous.filter(|_| changed) {
        let service = if kind == ProviderKind::OpenaiCodex {
            "ChatGPT"
        } else {
            "Claude"
        };
        let date =
            time::OffsetDateTime::from_unix_timestamp((at / 1000).min(i64::MAX as u64) as i64)
                .ok()
                .and_then(|d| {
                    d.format(time::macros::format_description!("[year]-[month]-[day]"))
                        .ok()
                })
                .unwrap_or_default();
        set.plan_changes.push(format!(
            "{service} plan changed from {previous} to {plan} on {date}"
        ));
        if set.plan_changes.len() > 12 {
            set.plan_changes.remove(0);
        }
    }
    set.plan = Some(plan.into());
    set.detected_plan = Some(plan.into());
    if automatic {
        set.monthly_usd = usd;
        set.auto_monthly_usd = usd;
    }
    *set != before
}

/// The same plan under the name an older version saved it as.
fn same_plan(saved: &str, plan: &str) -> bool {
    saved == plan
        || matches!(
            (saved, plan),
            ("Pro", "Pro 200") | ("Max 20×", "Ultra") | ("Max 5×", "Max")
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn upgrades_downgrades_and_manual_fees() {
        let mut s = SubscriptionConfig::default();
        assert!(follow_plan(&mut s, ProviderKind::OpenaiCodex, "pro", 0));
        assert_eq!(s.monthly_usd, Some(200.0));
        assert!(!follow_plan(&mut s, ProviderKind::OpenaiCodex, "pro", 0));
        follow_plan(&mut s, ProviderKind::OpenaiCodex, "plus", 0);
        assert_eq!(s.monthly_usd, Some(20.0));
        assert_eq!(
            s.plan_changes,
            ["ChatGPT plan changed from Pro 200 to Plus on 1970-01-01"]
        );
        // A fee edited in config, or by an older client, is kept while the
        // plan stays the same...
        s.monthly_usd = Some(17.0);
        assert!(!follow_plan(&mut s, ProviderKind::OpenaiCodex, "plus", 0));
        assert_eq!(s.monthly_usd, Some(17.0));
        // ...and follows the list price once the account changes plan.
        follow_plan(&mut s, ProviderKind::OpenaiCodex, "prolite", 0);
        assert_eq!(s.plan.as_deref(), Some("Pro 100"));
        assert_eq!(s.monthly_usd, Some(100.0));
        s.monthly_usd = Some(17.0);
        follow_plan(&mut s, ProviderKind::OpenaiCodex, "enterprise", 0);
        assert_eq!(s.monthly_usd, None, "never invent negotiated prices");
        let before = s.clone();
        assert!(!follow_plan(
            &mut s,
            ProviderKind::OpenaiCodex,
            "unknown",
            0
        ));
        assert_eq!(s, before);
        let mut enterprise = SubscriptionConfig::default();
        follow_plan(&mut enterprise, ProviderKind::OpenaiCodex, "enterprise", 0);
        assert_eq!(
            enterprise.monthly_usd, None,
            "never invent negotiated prices"
        );
    }

    #[test]
    fn chatgpt_plan_ids_name_every_tier_and_a_downgrade_leaves_no_old_fee() {
        for (raw, name, fee) in [
            ("free", "Free", Some(0.0)),
            ("go", "Go", Some(8.0)),
            ("plus", "Plus", Some(20.0)),
            ("prolite", "Pro 100", Some(100.0)),
            ("pro", "Pro 200", Some(200.0)),
            ("promax", "Pro 500", Some(500.0)),
            ("business", "Business", Some(25.0)),
            ("enterprise", "Enterprise", None),
        ] {
            assert_eq!(
                standard_plan(ProviderKind::OpenaiCodex, raw),
                Some((name, fee)),
                "{raw}"
            );
        }
        // A fee kept from a plan before must not show beside another plan.
        let mut s = SubscriptionConfig {
            plan: Some("Pro".into()),
            detected_plan: Some("Pro".into()),
            monthly_usd: Some(200.0),
            ..Default::default()
        };
        follow_plan(&mut s, ProviderKind::OpenaiCodex, "pro", 0);
        assert!(s.plan_changes.is_empty(), "a renamed plan is no change");
        assert_eq!(
            (s.plan.as_deref(), s.monthly_usd),
            (Some("Pro 200"), Some(200.0))
        );
        follow_plan(&mut s, ProviderKind::OpenaiCodex, "free", 0);
        assert_eq!(
            (s.plan.as_deref(), s.monthly_usd),
            (Some("Free"), Some(0.0))
        );
        follow_plan(&mut s, ProviderKind::OpenaiCodex, "plus", 0);
        assert_eq!(
            (s.plan.as_deref(), s.monthly_usd),
            (Some("Plus"), Some(20.0))
        );
        assert_eq!(
            s.plan_changes,
            [
                "ChatGPT plan changed from Pro 200 to Free on 1970-01-01",
                "ChatGPT plan changed from Free to Plus on 1970-01-01"
            ]
        );
    }
    #[test]
    fn claude_current_and_legacy_identifiers_use_current_names_and_prices() {
        for (raw, name, fee) in [
            ("pro", "Pro", 20.0),
            ("default_claude_pro", "Pro", 20.0),
            ("max", "Max", 100.0),
            ("max_5x", "Max", 100.0),
            ("Max 5×", "Max", 100.0),
            ("default_claude_max_5x", "Max", 100.0),
            ("ultra", "Ultra", 200.0),
            ("max_20x", "Ultra", 200.0),
            ("Max 20×", "Ultra", 200.0),
            ("default_claude_max_20x", "Ultra", 200.0),
            ("team", "Team", 30.0),
        ] {
            assert_eq!(
                standard_plan(ProviderKind::ClaudeCode, raw),
                Some((name, Some(fee))),
                "{raw}"
            );
        }
        let mut s = SubscriptionConfig::default();
        for raw in ["pro", "max", "ultra", "max_5x"] {
            assert!(follow_plan(&mut s, ProviderKind::ClaudeCode, raw, 0));
        }
        assert_eq!(s.plan.as_deref(), Some("Max"));
        assert_eq!(s.monthly_usd, Some(100.0));
        assert_eq!(s.plan_changes.len(), 3);
        s.monthly_usd = Some(75.0);
        assert!(!follow_plan(&mut s, ProviderKind::ClaudeCode, "max", 0));
        assert_eq!(s.monthly_usd, Some(75.0), "kept for the same plan");
        follow_plan(&mut s, ProviderKind::ClaudeCode, "ultra", 0);
        assert_eq!(s.monthly_usd, Some(200.0), "a new plan, its list price");
        // Saved under the name of an older version: not a change.
        let mut old = SubscriptionConfig {
            plan: Some("Max 20×".into()),
            detected_plan: Some("Max 20×".into()),
            monthly_usd: Some(180.0),
            ..Default::default()
        };
        follow_plan(&mut old, ProviderKind::ClaudeCode, "max_20x", 0);
        assert!(old.plan_changes.is_empty());
        assert_eq!(
            (old.plan.as_deref(), old.monthly_usd),
            (Some("Ultra"), Some(180.0))
        );
    }
}
