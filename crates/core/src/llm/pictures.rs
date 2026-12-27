use sha2::{Digest, Sha256};
use tessera_proto::{ContentPart, FactSource, ModelInfo, Picture};

use super::{Msg, Said};

pub(crate) const REJECTED: &str = "[Picture omitted after the model provider rejected it.]";

/// A false default from the facts layer is not evidence of no vision.
pub(crate) fn cannot_see(info: &ModelInfo) -> bool {
    !info.vision
        && info
            .facts
            .as_ref()
            .and_then(|f| f.sources.get("vision"))
            .is_some_and(|o| o.source != FactSource::Builtin)
}

pub(crate) fn unavailable(model: &str) -> String {
    format!("{model} cannot see pictures. Switch the model, or describe what matters.")
}

pub(crate) fn replace(parts: &mut [ContentPart], text: &str) -> bool {
    let mut changed = false;
    for part in parts {
        if matches!(part, ContentPart::Image { .. }) {
            *part = ContentPart::text(text);
            changed = true;
        }
    }
    changed
}

pub(crate) fn parts(message: &Msg) -> Option<&[ContentPart]> {
    match message.said() {
        Said::User(parts) | Said::ToolResult { content: parts, .. } => Some(parts),
        Said::Assistant(_) => None,
    }
}

/// For changing the pictures of a message. `None`: it has none.
pub(crate) fn parts_mut(message: &mut Msg) -> Option<&mut [ContentPart]> {
    let picture = |p: &ContentPart| matches!(p, ContentPart::Image { .. });
    if !parts(message)?.iter().any(picture) {
        return None;
    }
    match message.own() {
        Msg::User(parts) | Msg::ToolResult { content: parts, .. } => Some(parts),
        _ => None,
    }
}

pub(crate) fn id(part: &ContentPart) -> Option<String> {
    match part {
        ContentPart::Image { data, .. } => digest(data).map(|d| crate::guard::hex(&d)),
        ContentPart::Text { .. } => None,
    }
}

fn digest(data: &Picture) -> Option<[u8; 32]> {
    data.digest(|text| Sha256::digest(text).into()).ok()
}

/// A provider can report the total for a batch without distinguishing images.
/// Reuse it only for the same ordered batch, never divide it among the images.
pub(crate) fn batch<'a>(parts: impl Iterator<Item = &'a ContentPart>) -> Option<[u8; 32]> {
    let mut hash = Sha256::new();
    let mut seen = false;
    for part in parts {
        if let ContentPart::Image { mime, data } = part {
            hash.update(mime.len().to_le_bytes());
            hash.update(mime);
            hash.update(digest(data)?);
            seen = true;
        }
    }
    seen.then(|| hash.finalize().into())
}

/// Leave the newest picture. With only one picture there is nothing older to drop.
pub(crate) fn drop_oldest(messages: &mut [Msg]) -> Option<String> {
    let count = messages
        .iter()
        .filter_map(parts)
        .flatten()
        .filter(|p| matches!(p, ContentPart::Image { .. }))
        .count()
        .checked_sub(1)?;
    if count == 0 {
        return None;
    }
    let which = if count == 1 {
        "the oldest picture".into()
    } else {
        format!("the {count} oldest pictures")
    };
    let note = format!("The request was too large. Left out {which}; kept the newest.");
    for (i, part) in messages
        .iter_mut()
        .filter_map(parts_mut)
        .flatten()
        .filter(|p| matches!(p, ContentPart::Image { .. }))
        .take(count)
        .enumerate()
    {
        *part = ContentPart::text(if i == 0 {
            note.as_str()
        } else {
            "[Older picture left out.]"
        });
    }
    Some(note)
}
