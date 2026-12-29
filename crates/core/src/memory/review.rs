//! Extra limits on unattended edits. Work notes and profiles can live in
//! different directories. Keep only recent content IDs, not copies of facts.
use super::*;
use std::collections::BTreeMap;

type Recent = BTreeMap<String, u64>;

impl Memory {
    fn recent_path(&self, t: MemoryTarget) -> PathBuf {
        self.file(t).with_extension("reviews.json")
    }

    fn recent(&self, t: MemoryTarget) -> Result<Recent, Refusal> {
        let data = read_optional(self.recent_path(t))?;
        if data.is_empty() {
            return Ok(Recent::new());
        }
        let mut recent: Recent = serde_json::from_str(&data).map_err(|_| storage_refusal())?;
        let now = crate::util::now_ms();
        recent.retain(|_, at| now.saturating_sub(*at) < 3_600_000);
        Ok(recent)
    }

    pub(crate) fn review_blocks(&self) -> (String, String) {
        let _g = CHANGE.lock();
        let render = |t| {
            let recent = self.recent(t).unwrap_or_default();
            self.entries(t)
                .iter()
                .map(|e| {
                    let id = entry_id(t, e);
                    let recent = if recent.contains_key(&id) {
                        ", rewritten in last hour"
                    } else {
                        ""
                    };
                    // Said in the list itself, where the review reads it.
                    let rule = if is_instruction(e) {
                        ", may be the user's rule: keep as written"
                    } else {
                        ""
                    };
                    format!("[{id}{recent}{rule}] {}", crate::scan::scan(e).text)
                })
                .collect::<Vec<_>>()
                .join(SEP)
        };
        let mut user = render(MemoryTarget::User);
        if self.personal {
            let personal = render(MemoryTarget::Personal);
            if !personal.is_empty() {
                user.push_str(&format!("\nPersonal (personal:true):\n{personal}"));
            }
        } else {
            user.push_str("\nPersonal unavailable: skip private facts.");
        }
        (user, render(MemoryTarget::Memory))
    }

    /// Called under CHANGE, after validation and before writing. Recording the
    /// new ID first cannot leave a rewritten entry without its cooldown.
    pub(super) fn check_rewrite(
        &self,
        t: MemoryTarget,
        old: &[&str],
        new: &str,
        correction: bool,
        preview: bool,
    ) -> Result<(), Refusal> {
        let mut recent = self.recent(t)?;
        let words = keywords(new);
        for entry in old {
            let id = entry_id(t, entry);
            if !correction && recent.contains_key(&id) {
                return Err(Refusal::new(
                    Cause::Permission,
                    format!(
                        "Leave {id} alone for an hour. Only if a new fact contradicts it, replace just that entry with `old` set to `correct:{id}`."
                    ),
                ));
            }
            // A rule the user gave keeps its words. Squeezing it into
            // shorthand or folding it into another entry to make room is how
            // instructions stopped being followed. Only a new fact that
            // contradicts it replaces it (`correct:`).
            if !correction && is_instruction(entry) {
                return Err(Refusal::new(
                    Cause::Permission,
                    format!(
                        "{id} may be a rule the user gave: leave it as written, don't merge or shorten it. Save the new fact as its own entry, or skip it if there is no room."
                    ),
                ));
            }
            if overlap(&words, entry) == 0 {
                return Err(Refusal::new(
                    Cause::Permission,
                    "Keep unrelated entries. A replacement must name the same subject as each entry it replaces.",
                ));
            }
        }
        if !preview {
            recent.insert(entry_id(t, new), crate::util::now_ms());
            let bytes = serde_json::to_vec(&recent).map_err(|_| storage_refusal())?;
            crate::config::write_atomic(&self.recent_path(t), &bytes, true)
                .map_err(|_| storage_refusal())?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A full store used to push the review into squeezing the user's rules
    /// into shorthand, or folding them into other entries, to make room.
    /// A rule keeps its words; only a new fact that contradicts it replaces it.
    #[test]
    fn a_review_never_merges_or_shortens_a_rule_the_user_gave() {
        let dir = tempfile::tempdir().unwrap();
        let reviewer = || Memory::new(dir.path().to_owned(), 400, 200).scoped(true, true);
        let t = MemoryTarget::Memory;
        let rule = "Prints: never print without asking first";
        let fact = "Prints go through the small printer";
        reviewer().set(t, &[rule, fact].join(SEP)).unwrap();
        let (rule_id, fact_id) = (entry_id(t, rule), entry_id(t, fact));
        assert!(reviewer().review_blocks().1.contains(&format!(
            "[{rule_id}, may be the user's rule: keep as written]"
        )));
        // Shortened to make room.
        let err = reviewer()
            .apply(
                t,
                MemoryOp::Replace {
                    old: &rule_id,
                    new: "Prints: ask first",
                },
            )
            .unwrap_err();
        assert_eq!(err.cause, Cause::Permission);
        assert!(err.fix.contains("leave it as written"), "{}", err.fix);
        // Merged with its neighbour.
        assert!(
            reviewer()
                .apply(
                    t,
                    MemoryOp::ReplaceMany {
                        ids: vec![rule_id.as_str(), fact_id.as_str()],
                        new: "Prints: small printer; ask first",
                    },
                )
                .is_err()
        );
        assert_eq!(reviewer().entries(t), [rule, fact], "both as they were");
        // The user changed the rule: a correction replaces it.
        reviewer()
            .apply(
                t,
                MemoryOp::Replace {
                    old: &format!("correct:{rule_id}"),
                    new: "Prints: print without asking, say so afterwards",
                },
            )
            .unwrap();
        // The agent in the chat, asked by the user, may still rewrite a rule.
        let agent = Memory::new(dir.path().to_owned(), 400, 200);
        agent
            .apply(
                t,
                MemoryOp::Replace {
                    old: &fact_id,
                    new: "Prints never skip the small printer",
                },
            )
            .unwrap();
        agent
            .apply(
                t,
                MemoryOp::Replace {
                    old: "never skip",
                    new: "Prints go through the small one",
                },
            )
            .unwrap();
    }

    #[test]
    fn reviews_keep_neighbours_and_require_a_correction_for_a_recent_rewrite() {
        let dir = tempfile::tempdir().unwrap();
        let reviewer = || Memory::new(dir.path().to_owned(), 200, 100).scoped(true, true);
        let t = MemoryTarget::Memory;
        let first = "Garden has two trees";
        let second = "Garden has roses";
        let neighbour = "Books are sorted by title";
        reviewer()
            .set(t, &[first, second, neighbour].join(SEP))
            .unwrap();
        assert!(reviewer().apply(t, MemoryOp::Remove(neighbour)).is_err());
        let ids = [first, second, neighbour].map(|e| entry_id(t, e));
        let merge = |n| MemoryOp::ReplaceMany {
            ids: ids[..n].iter().map(String::as_str).collect(),
            new: "Garden: two trees and roses",
        };
        assert!(reviewer().apply(t, merge(3)).is_err());
        reviewer().apply(t, merge(2)).unwrap();
        let fact = "Garden: two trees and roses";
        let rewrite = |old| MemoryOp::Replace {
            old,
            new: "Garden: three trees and roses",
        };
        assert!(reviewer().apply(t, rewrite(fact)).is_err());
        assert!(
            reviewer()
                .review_blocks()
                .1
                .contains("rewritten in last hour")
        );
        reviewer()
            .apply(t, rewrite(&format!("correct:{}", entry_id(t, fact))))
            .unwrap();
        assert_eq!(
            reviewer().entries(t),
            ["Garden: three trees and roses", neighbour]
        );
    }
}
