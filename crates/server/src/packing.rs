//! What goes to a device packed (docs/PROTOCOL.md, "Packed messages"), when
//! the device said that it opens such messages.

use tessera_proto::e2e::Unpacks;
use tessera_proto::{Event, Request};
use tessera_secure::Packed;

/// From here on packing is work for a thread of its own.
const LONG: usize = 256 << 10;

/// Answers that are packed: what chats, lists and notes say, where that saves
/// a fifth or more. Named one by one: above all no answer with a credential
/// in it (a pairing code, the server's access headers, a sign-in) is ever
/// packed.
pub(super) fn answer(request: &Request) -> bool {
    matches!(
        request,
        Request::ListSessions { .. }
            | Request::ListSessionPage { .. }
            | Request::GetSession { .. }
            | Request::GetSessionPage { .. }
            | Request::Search { .. }
            | Request::ListBoards { .. }
            | Request::GetBoard { .. }
            | Request::ListNotes
            | Request::GetNote { .. }
            | Request::NoteHistory { .. }
            | Request::GetNoteVersion { .. }
            | Request::GetGuide { .. }
            | Request::ListBots
            | Request::ListJobs
            | Request::ListJobRuns { .. }
            | Request::ListSkills { .. }
            | Request::ReadSkill { .. }
            | Request::ListProviders { .. }
            | Request::GetUsage { .. }
            | Request::ListNotificationInbox
    )
}

/// The same of what happens: what comes often or is long.
pub(super) fn event(event: &Event) -> bool {
    matches!(
        event,
        Event::SessionUpdated { .. }
            | Event::EntryAdded { .. }
            | Event::EntryNoted { .. }
            | Event::EntriesChanged { .. }
            | Event::StreamStarted { .. }
            | Event::StreamDelta { .. }
            | Event::ToolStarted { .. }
            | Event::ToolOutput { .. }
    )
}

/// `text`, and packed where the device gains by it.
pub(super) async fn pack(text: String, unpacks: Option<Unpacks>) -> (String, Option<Packed>) {
    let Some(device) = unpacks.filter(|device| text.len() >= device.from as usize) else {
        return (text, None);
    };
    let pack = move |text: String| {
        let packed = tessera_secure::pack(text.as_bytes(), device.words);
        (text, packed)
    };
    if text.len() < LONG {
        return pack(text);
    }
    tokio::task::spawn_blocking(move || pack(text))
        .await
        .unwrap_or_default()
}
