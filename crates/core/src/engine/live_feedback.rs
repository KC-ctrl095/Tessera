use tessera_proto::{AuthMethod, Entry, EntryBody, NoticeLevel, SessionKind, StopReason};

use super::{Inner, Rt};
use crate::llm::transport::Failure;

pub(super) fn burst(count: usize) -> String {
    format!(
        "{} The user sent {count} messages while you worked. Give the usable answer or blocking question in one visible line first, then work.",
        tessera_proto::MESSAGE_BURST,
    )
}

pub(super) fn previous_failure(entries: &[Entry]) -> Option<String> {
    let mut user = false;
    for e in entries.iter().rev() {
        match &e.body {
            EntryBody::User { author: None, .. } => user = true,
            EntryBody::Assistant { stop, .. } if user && *stop != StopReason::Aborted => {
                return None;
            }
            EntryBody::Notice {
                level: NoticeLevel::Error,
                text,
                ..
            } if user => {
                let why = Failure::ALL
                    .into_iter()
                    .map(Failure::sentence)
                    .find(|s| text.starts_with(s))?;
                return Some(format!(
                    "[Tessera: The last turn failed. {why} The chat and received results were kept. Check unfinished actions before repeating them.]"
                ));
            }
            _ => {}
        }
    }
    None
}

impl Inner {
    pub(super) fn recovery_offer(&self, rt: &Rt, failure: Failure) -> String {
        let (info, current, pinned) = {
            let st = rt.st.lock();
            (
                st.info.clone(),
                self.effective_model(&st),
                st.info.private
                    || st.info.daybreak
                    || st.info.internal
                    || st.info.working_for.is_some(),
            )
        };
        let retry = if failure == Failure::Auth {
            "Sign in again in Settings → Models, then send a message to try again."
        } else {
            "Send a message to try again."
        };
        // The first line is for the person, and the apps have buttons for what follows it.
        let mut offer = format!("{}\n{retry}", failure.sentence());
        if pinned || info.kind != SessionKind::Chat {
            return offer;
        }
        for p in self.providers.connected() {
            if !p.authenticated || p.offline || p.id == current.provider {
                continue;
            }
            let Some(m) = p.models.iter().find(|m| m.cyber_access_programs.is_empty()) else {
                continue;
            };
            let alternative = tessera_proto::ModelRef {
                provider: p.id.clone(),
                model: m.id.clone(),
            };
            let own = self.providers.own_server(&p.id);
            let privacy = if own {
                "the chat goes to your configured server"
            } else {
                "the chat goes to a different provider or account"
            };
            let cost = if let Some(price) = self.billed_price(&alternative, false) {
                format!(
                    "${:.2} in and ${:.2} out per million tokens",
                    price.input, price.output
                )
            } else {
                match p.auth {
                    AuthMethod::Oauth => "uses that account's plan or usage credits".into(),
                    AuthMethod::ApiKey => "may bill that API account; price not available".into(),
                    AuthMethod::None => "no price is configured for this server".into(),
                }
            };
            offer.push_str(&format!(
                " Or pick {alternative} in the model menu. With that choice, {privacy} ({cost})."
            ));
            break;
        }
        offer
    }
}
