//! A notification in two lines, the same in the app and on the phone: whose
//! news it is, by the name that chat, bot or schedule has now, and what it
//! wants or says ("Where should the tomatoes go next year?").
//!
//! The title and text a row came with stay beside them: rows are grouped by
//! those, and older apps show them.

use super::super::chat_now::why_stopped;
use super::*;

/// What a private chat's entry says: what kind of news it is, nothing of it.
fn in_private(kind: &str) -> &'static str {
    match kind {
        "approval" | "secret" | "question" | "sign_in" => "Needs you",
        "finished" => "Finished",
        "error" => "Stopped",
        _ => "New activity",
    }
}

/// What it wants or says, in one line. `name`: the schedule's, which the text
/// of its own entries begins with.
pub(super) fn says(kind: &str, title: &str, body: &str, name: &str) -> String {
    let told = |verb: &str, what: &str| {
        let what = crate::util::plain_preview(what, "", BODY_MAX);
        if what.is_empty() {
            verb.to_string()
        } else {
            format!("{verb}: {what}")
        }
    };
    let both = || {
        let body = crate::util::plain_preview(body, title, BODY_MAX);
        if body.is_empty() {
            title.to_string()
        } else if title.is_empty() {
            body
        } else if title.ends_with(['.', '!', '?', ':', '…']) {
            format!("{title} {body}")
        } else {
            format!("{title}. {body}")
        }
    };
    let failed = |why: &str| {
        let (why, _) = why_stopped(why);
        if why.starts_with("Stopped") {
            why
        } else {
            format!("Failed: {why}")
        }
    };
    const PAUSED: &str = "Paused: Reply to go on";
    match (kind, title) {
        // Which service it is for is never said outside of the chat.
        ("secret", "Password or sign-in needed") => "Needs a password or sign-in".into(),
        // "Worked 2 min. Fixed the watering plan."
        ("finished", "Finished") => {
            let after = body.strip_prefix("Worked ").and_then(|b| b.split_once('.'));
            told("Finished", after.map_or(body, |(_, said)| said))
        }
        // "After 2 min: Birch is busy."
        ("error", "Stopped by an error") => {
            let after = body.strip_prefix("After ").and_then(|b| b.split_once(": "));
            failed(after.map_or(body, |(_, why)| why))
        }
        ("error", "Paused") => PAUSED.into(),
        // Its text says what it waits for, and until when.
        ("", "Waiting for the model" | "Waiting for your Claude plan's limit")
            if !body.is_empty() =>
        {
            crate::util::plain_preview(body, "", BODY_MAX)
        }
        ("job", _) if title.starts_with("Scheduled task ") => {
            let of_it = body.strip_prefix(name).unwrap_or(body);
            let of_it = of_it.strip_prefix(": ").unwrap_or(of_it).trim();
            match &title["Scheduled task ".len()..] {
                "failed" if !of_it.is_empty() => failed(of_it),
                "paused" => PAUSED.into(),
                "recovered" => "Works again".into(),
                how => told(
                    &crate::util::capital(how),
                    of_it.strip_suffix('.').unwrap_or(of_it),
                ),
            }
        }
        ("reminder", _) => format!("Reminder: {}", both()),
        ("helper", _) => told(title, body),
        ("test", _) => "This is a test".into(),
        _ => both(),
    }
}

/// The names one list shows: a chat with many rows is looked up once.
#[derive(Default)]
pub(super) struct Names {
    known: HashMap<String, Option<String>>,
    jobs: Option<Vec<Job>>,
}

impl Names {
    /// The name the source `key` has now: a bot's, a schedule's or a chat's.
    pub(super) fn of(&mut self, inner: &Inner, key: &str, chat: Option<&str>) -> Option<String> {
        if let Some(known) = self.known.get(key) {
            return known.clone();
        }
        let name = if let Some(bot) = key.strip_prefix("bot_") {
            inner.find_bot(bot).map(|b| b.name)
        } else if key.starts_with("job_") {
            // A schedule's runs come under its ID with "job_" before it, the
            // checks it makes itself under the ID alone.
            let run = key.strip_prefix("job_");
            self.jobs
                .get_or_insert_with(|| inner.store.jobs().unwrap_or_default())
                .iter()
                .find(|j| j.id == key || Some(j.id.as_str()) == run)
                .map(|j| j.name.clone())
        } else {
            chat.and_then(|c| inner.chat_title(c)).map(|(title, bot)| {
                let title = match title.trim() {
                    "" => "Untitled chat",
                    title => title,
                };
                // Bots are known by their names, not by those of their chats.
                match bot.and_then(|b| inner.find_bot(&b)) {
                    Some(bot) => format!("{} · {title}", bot.name),
                    None => title.to_string(),
                }
            })
        };
        let name = name
            .map(|n| plain_line(&n, 80))
            .filter(|name| !name.is_empty());
        self.known.insert(key.into(), name.clone());
        name
    }
}

impl Inner {
    /// The chat's name now and whose it is, without loading it.
    fn chat_title(&self, chat: &str) -> Option<(String, Option<String>)> {
        let live = self.sessions.lock().get(chat).cloned();
        match live {
            Some(rt) => {
                let info = &rt.st.lock().info;
                Some((info.title.clone(), info.bot_id.clone()))
            }
            None => self.store.session_title(chat).ok().flatten(),
        }
    }

    /// Fill in both lines. A private chat's say nothing of what goes on there.
    pub(super) fn two_lines(&self, n: &mut UserNotification, names: &mut Names) {
        if n.private {
            n.who = "Private chat".into();
            n.says = in_private(&n.kind).into();
            return;
        }
        let key = match n.source_key.as_str() {
            "" => n.session_id.as_deref().unwrap_or_default(),
            key => key,
        };
        n.who = if n.kind == "digest" {
            let hourly = self.notification_policy().is_ok_and(|p| p.hourly);
            if hourly {
                "Hourly summary"
            } else {
                "Daily summary"
            }
            .into()
        } else {
            names
                .of(self, key, n.session_id.as_deref())
                .or_else(|| Some(n.from.clone()).filter(|from| !from.is_empty()))
                .unwrap_or_else(|| "Tessera".into())
        };
        // One from before the words were kept with it.
        if n.says.is_empty() {
            n.says = says(&n.kind, &n.title, &n.body, &n.who);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_entry_says_what_it_wants_in_one_line_without_marks_or_commands() {
        for (kind, title, body, line) in [
            (
                "finished",
                "Finished",
                "Worked 2 min. **Fixed** the watering plan. It runs at 3.30 now.",
                "Finished: Fixed the watering plan. It runs at 3.30 now.",
            ),
            ("finished", "Finished", "Worked 1 h 5 min.", "Finished"),
            (
                "error",
                "Stopped by an error",
                "After 3 min: Birch 2.5 is busy. HTTP 429: rate limit reached",
                "Failed: Birch 2.5 is busy",
            ),
            (
                "error",
                "Stopped by an error",
                "After 45 s: Something nobody has seen before: /tmp/x",
                "Stopped with an error",
            ),
            (
                "error",
                "Paused",
                "It stopped short and waits for a message to continue.",
                "Paused: Reply to go on",
            ),
            (
                "secret",
                "Password or sign-in needed",
                "Open the chat to enter it securely.",
                "Needs a password or sign-in",
            ),
            (
                "job",
                "Scheduled task failed",
                "Price watch: heater: The model is overloaded",
                "Failed: The model is busy",
            ),
            (
                "job",
                "Scheduled task failed",
                "Price watch: heater",
                "Failed",
            ),
            (
                "job",
                "Scheduled task recovered",
                "Price watch: heater",
                "Works again",
            ),
            (
                "job",
                "Scheduled task ended",
                "Price watch: heater: it ran once, as set.",
                "Ended: it ran once, as set",
            ),
            (
                "job",
                "Scheduled task interrupted",
                "Price watch: heater: The server stopped while it ran; open its chat to continue.",
                "Interrupted: The server stopped while it ran; open its chat to continue",
            ),
            (
                "",
                "Waiting for the model",
                "Birch hasn't answered for 5 min. Still trying for up to 2 h more.",
                "Birch hasn't answered for 5 min. Still trying for up to 2 h more.",
            ),
            // Each device puts the time in its own zone (lib/claude-limit.ts),
            // by how the text begins.
            (
                "",
                "Waiting for your Claude plan's limit",
                "Your Claude plan's 5-hour limit is reached. It resets at 2026-10-12T16:00:00Z. I'll continue then; Stop cancels the wait.",
                "Your Claude plan's 5-hour limit is reached. It resets at 2026-10-12T16:00:00Z. I'll continue then; Stop cancels the wait.",
            ),
            (
                "error",
                "Stopped by an error",
                "After 2 h 5 min: Your Claude plan's weekly limit is reached. It resets at 2026-10-12T16:00:00Z.",
                "Failed: Usage limit reached",
            ),
            // A check's own output, whatever it is about.
            ("job", "$74 now", "Down from $92", "$74 now. Down from $92"),
            (
                "message",
                "Backup done",
                "All three disks\nare copied.",
                "Backup done. All three disks are copied.",
            ),
            ("", "Lunch?", "At one.", "Lunch? At one."),
            (
                "reminder",
                "Water the tomatoes",
                "",
                "Reminder: Water the tomatoes",
            ),
            (
                "helper",
                "2 helpers reported back",
                "Reviewer, Tester (didn't finish)",
                "2 helpers reported back: Reviewer, Tester (didn't finish)",
            ),
        ] {
            assert_eq!(says(kind, title, body, "Price watch: heater"), line);
        }
    }
}
