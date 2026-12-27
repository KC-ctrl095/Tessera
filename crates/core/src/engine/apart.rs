//! Messages without their big pictures, for a device that asks for those it
//! shows (`negotiate_pictures`). A tool's picture is seen when somebody opens
//! its step: until then it is a line of text, not megabytes on a phone's
//! connection, and one screenshot no longer fills a page of the history.
use super::*;

tokio::task_local! {
    static APART: ();
}

/// Whether the request being answered comes from such a device.
pub(super) fn wanted() -> bool {
    APART.try_with(|()| ()).is_ok()
}

impl Engine {
    /// `get_session` and `get_session_page` for such a device.
    pub async fn chat_with_pictures_apart(&self, req: Request, device: &str) -> ApiResult {
        APART.scope((), self.handle(req, Some(device))).await
    }
}

/// What such a device hears of a message.
pub fn pictures_apart(mut event: Event) -> Event {
    match &mut event {
        Event::EntryAdded { session_id, entry } => {
            crate::store::tell_of_pictures(session_id, entry);
        }
        Event::EntriesChanged {
            session_id,
            entries,
        } => {
            for entry in entries {
                crate::store::tell_of_pictures(session_id, entry);
            }
        }
        _ => {}
    }
    event
}
