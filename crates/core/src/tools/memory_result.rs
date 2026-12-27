//! Memory tool arguments, action results and the turn-local refusal cache.

use std::collections::VecDeque;

use parking_lot::Mutex;
use serde_json::{Value, json};
use tessera_proto::MemoryTarget;

use super::{ToolCtx, ToolOutput};
use crate::memory::{Cause, Change, Memory, MemoryOp, Refusal, Stamp};

type Parsed<'a> = (MemoryTarget, Option<MemoryOp<'a>>, bool);

fn target(args: &Value) -> Result<MemoryTarget, Refusal> {
    let t = match args.get("target") {
        None => Ok(MemoryTarget::Memory),
        Some(v) if v == "memory" => Ok(MemoryTarget::Memory),
        Some(v) if v == "user" => Ok(MemoryTarget::User),
        _ => Err(Refusal::new(
            Cause::UnknownTarget,
            "Set `target` to `memory` or `user`.",
        )),
    }?;
    match args.get("personal") {
        None | Some(Value::Bool(false)) => Ok(t),
        Some(Value::Bool(true)) if t == MemoryTarget::User => Ok(MemoryTarget::Personal),
        _ => Err(invalid("Use `personal: true` only with `target: user`.")),
    }
}

fn invalid(fix: &str) -> Refusal {
    Refusal::new(Cause::InvalidInput, fix)
}

fn parse(args: &Value) -> Result<Parsed<'_>, Refusal> {
    let obj = args
        .as_object()
        .ok_or_else(|| invalid("Send a JSON object with `target` and `action`."))?;
    let t = target(args)?;
    if obj.keys().any(|k| {
        !matches!(
            k.as_str(),
            "target" | "personal" | "action" | "preview" | "old" | "content"
        )
    }) {
        return Err(invalid(
            "Use only `target`, `personal`, `action`, `old`, `content` and `preview`.",
        ));
    }
    let action = match args.get("action") {
        None => "add",
        Some(v) => v
            .as_str()
            .ok_or_else(|| invalid("Set `action` to `list`, `add`, `replace` or `remove`."))?,
    };
    let preview = match args.get("preview") {
        None => false,
        Some(v) => v
            .as_bool()
            .ok_or_else(|| invalid("Give `preview` as true or false, or omit it."))?,
    };
    let content = match args.get("content") {
        None => None,
        Some(v) => Some(
            v.as_str()
                .ok_or_else(|| invalid("Give `content` as one fact in a string."))?,
        ),
    };
    let old = args.get("old");
    let op = match action {
        "list" => {
            if content.is_some() || old.is_some() || preview {
                return Err(invalid(
                    "For `list`, give only `target`, `action` and optionally `personal`.",
                ));
            }
            None
        }
        "add" => {
            if old.is_some() {
                return Err(invalid(
                    "Omit `old` for `add`, or use `replace` to update entries.",
                ));
            }
            Some(MemoryOp::Add(content.ok_or_else(|| {
                invalid("Give the fact to save in `content`.")
            })?))
        }
        "replace" | "remove" => {
            let old = old.ok_or_else(|| invalid("Give `old` as an entry ID, a unique substring, or an array of IDs from `list`."))?;
            let ids = || -> Result<Vec<&str>, Refusal> {
                let bad = || {
                    invalid(
                        "Give `old` as a nonempty ID array, an ID, or a unique substring. Use `list` for IDs.",
                    )
                };
                let array = old.as_array().filter(|a| !a.is_empty()).ok_or_else(bad)?;
                array.iter().map(|v| v.as_str().ok_or_else(bad)).collect()
            };
            Some(if action == "replace" {
                let new = content.ok_or_else(|| {
                    invalid("Give the replacement fact in `content`, or use `remove`.")
                })?;
                if let Some(old) = old.as_str() {
                    MemoryOp::Replace { old, new }
                } else {
                    MemoryOp::ReplaceMany { ids: ids()?, new }
                }
            } else if let Some(old) = old.as_str() {
                if content.is_some() {
                    return Err(invalid(
                        "Omit `content` to remove an entry, or give `old` as an ID array to remove and save together.",
                    ));
                }
                MemoryOp::Remove(old)
            } else {
                MemoryOp::RemoveMany {
                    ids: ids()?,
                    add: content,
                }
            })
        }
        _ => {
            return Err(invalid(
                "Set `action` to `list`, `add`, `replace` or `remove`.",
            ));
        }
    };
    Ok((t, op, preview))
}

pub(crate) fn is_memory(name: &str) -> bool {
    name == "memory" || crate::claude_code::native_name(name) == Some("memory")
}

pub(crate) fn replayed(details: Option<&Value>) -> bool {
    details
        .and_then(|d| d.get("memory_replay"))
        .and_then(Value::as_bool)
        == Some(true)
}

pub(crate) fn refusal(err: &Refusal, preview: bool) -> ToolOutput {
    let prefix = if preview {
        "Preview rejected. NOT saved"
    } else {
        "Not saved"
    };
    let mut details = json!({"cause": err.cause.word()});
    if let Some(n) = err.chars_to_free {
        details["chars_to_free"] = json!(n);
    }
    ToolOutput::error(format!("{prefix}: {}", err.fix)).with_details(details)
}

/// What the user reads when a save found no room.
pub(crate) fn no_room(target: MemoryTarget, used: usize, limit: u32) -> String {
    let what = match target {
        MemoryTarget::Memory => "the agent's notes are",
        MemoryTarget::User => "your profile is",
        MemoryTarget::Personal => "your personal profile is",
    };
    format!(
        "Not saved to memory: {what} full ({used} of {limit} characters used), so nothing was remembered. Make room in Settings → Memory & skills, or ask the agent to merge older entries."
    )
}

/// What the user is told when one entry is longer than its whole store.
pub(crate) fn too_long(target: MemoryTarget, limit: u32) -> String {
    let what = match target {
        MemoryTarget::Memory => "the agent's notes hold",
        MemoryTarget::User => "your profile holds",
        MemoryTarget::Personal => "your personal profile holds",
    };
    format!(
        "Not saved to memory: that entry is too long ({what} {limit} characters in all), so nothing was remembered. Ask for a shorter note, or raise the size in Settings → Memory & skills."
    )
}

#[derive(Default)]
pub(crate) struct Refusals(Mutex<VecDeque<Previous>>);

struct Previous {
    key: String,
    stamp: Option<Stamp>,
    err: Refusal,
    preview: bool,
}

impl Previous {
    fn replay(&self, args: &Value, memory: Option<&Memory>) -> Option<ToolOutput> {
        if let Some(stamp) = &self.stamp
            && memory?.stamp(target(args).ok()?).as_ref() != Some(stamp)
        {
            return None;
        }
        let mut out = refusal(&self.err, self.preview);
        if let Some(tessera_proto::ContentPart::Text { text }) = out.content.first_mut() {
            text.push_str("\nNothing changed since: change the call.");
        }
        out.details.as_mut().unwrap()["memory_replay"] = json!(true);
        Some(out)
    }
}

fn key(args: &Value) -> String {
    // An exact call key, without retaining untrusted write arguments.
    crate::util::sha256_hex(args.to_string().as_bytes())
}

impl Refusals {
    pub(crate) fn replay(&self, args: &Value, ctx: &ToolCtx) -> Option<ToolOutput> {
        let key = key(args);
        // Do not call the host under the cache lock.
        let needs_memory = self.0.lock().iter().find(|r| r.key == key)?.stamp.is_some();
        let memory = needs_memory.then(|| ctx.host.memory(&ctx.session_id));
        self.0
            .lock()
            .iter()
            .find(|r| r.key == key)?
            .replay(args, memory.as_deref())
    }
}

pub(crate) fn run(args: &Value, ctx: &ToolCtx, cache: Option<&Refusals>) -> ToolOutput {
    let preview = args.get("preview").and_then(Value::as_bool) == Some(true);
    if let Err(why) = ctx.authorize_mutation(&super::meta::MemoryTool, args) {
        return refusal(&Refusal::new(Cause::Permission, why), preview);
    }
    let parsed = parse(args);
    let memory = parsed.is_ok().then(|| ctx.host.memory(&ctx.session_id));
    let secrets = ctx.host.secrets();
    let redact_patterns = ctx.host.redact_patterns();
    let redact = |s: &str| super::redaction::text(s, &secrets, redact_patterns);
    let mut cache = cache.map(|c| c.0.lock());
    let key = cache.as_ref().map(|_| key(args));
    // Claude Code can dispatch more than one call before seeing the first
    // result. Check again under the same lock used to remember refusals.
    if let Some(previous) = cache
        .as_ref()
        .and_then(|c| c.iter().find(|r| Some(&r.key) == key.as_ref()))
        && let Some(out) = previous.replay(args, memory.as_deref())
    {
        return out;
    }
    // A real save (not a preview or a list), and to which store.
    let saving = parsed
        .as_ref()
        .ok()
        .filter(|(_, op, preview)| op.is_some() && !preview)
        .map(|(target, _, _)| *target);
    let (stamp, result) = match parsed {
        Err(err) => (None, Err(err)),
        Ok((target, op, preview)) => {
            let memory = memory.as_ref().unwrap();
            match op {
                None => {
                    return match memory.describe(target) {
                        Ok(text) => ToolOutput::text(text),
                        Err(err) => refusal(&err, false),
                    };
                }
                Some(op) if preview => memory.attempt(target, op, true, &redact),
                Some(op) => match ctx
                    .admission
                    .run(|| Ok(memory.attempt(target, op, false, &redact)))
                {
                    Ok(result) => result,
                    Err(e) => (None, Err(Refusal::new(Cause::Permission, e.to_string()))),
                },
            }
        }
    };
    // The user asked for something to be remembered. If there was no room and
    // the turn ends without a save, they are told (`ToolHost::memory_save`):
    // until now only the model learned that it did not stick.
    let told = match (&result, saving, memory.as_ref()) {
        // A save clears what was pending for its own store only: a work
        // note saved after a profile rule found no room must not hide that.
        (Ok(Change::Saved(_)), Some(target), _) => Some((target, None)),
        (Err(err), Some(target), Some(memory)) if err.cause == Cause::Full => Some((
            target,
            Some(no_room(
                target,
                memory.read(target).chars().count(),
                memory.limit(target),
            )),
        )),
        (Err(err), Some(target), Some(memory)) if err.cause == Cause::TooLong => {
            Some((target, Some(too_long(target, memory.limit(target)))))
        }
        _ => None,
    };
    let out = match result {
        Ok(Change::Saved(usage)) => {
            ToolOutput::text(format!("Saved: {usage}. No need to repeat it."))
                .with_details(json!({"memory_changed": true}))
        }
        Ok(Change::Preview(text)) => ToolOutput::text(text),
        Ok(Change::Duplicate(id)) => {
            ToolOutput::text(format!("Already saved as {id}. Nothing changed."))
                .with_details(json!({"cause": Cause::Duplicate.word()}))
        }
        Err(err) => {
            let out = refusal(&err, preview);
            if let (Some(c), Some(key)) = (&mut cache, key)
                && !matches!(err.cause, Cause::Storage | Cause::Permission)
            {
                c.retain(|r| r.key != key);
                if c.len() == 64 {
                    c.pop_front();
                }
                c.push_back(Previous {
                    key,
                    stamp,
                    err,
                    preview,
                });
            }
            out
        }
    };
    // Not under the cache lock: the host takes the chat's own.
    drop(cache);
    if let Some((target, no_room)) = told {
        ctx.host.memory_save(&ctx.session_id, target, no_room);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn unknown_target_and_malformed_arguments_are_not_defaulted() {
        for args in [json!({"target":"notes"}), json!({"target":null})] {
            let err = parse(&args).err().unwrap();
            assert_eq!(err.cause, Cause::UnknownTarget);
            assert_eq!(err.fix, "Set `target` to `memory` or `user`.");
        }
        for args in [
            json!([]),
            json!({"action":8}),
            json!({"action":"save"}),
            json!({"preview":"true"}),
            json!({"action":"replace","old":[null],"content":"fact"}),
            json!({"action":"remove","old":[]}),
            json!({"action":"remove","old":"word","content":"fact"}),
            json!({"action":"list", "old":"word"}),
            json!({"action":"add","ids":[]}),
        ] {
            assert_eq!(
                parse(&args).err().unwrap().cause,
                Cause::InvalidInput,
                "{args}"
            );
        }
        assert!(matches!(
            parse(&json!({"action":"replace","old":"cats","content":"dogs"})),
            Ok((MemoryTarget::Memory, Some(MemoryOp::Replace { .. }), false))
        ));
    }
}
