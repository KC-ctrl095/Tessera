//! What a connection gets of the chats it doesn't hold (`follow_chats`). A device shows one or two chats while a dozen
//! are at work, and their pictures, outputs and words used to be nearly all it was sent: thrown away unread, and on a
//! slow line in the way of the chat somebody reads. It gets them when it opens such a chat, with its snapshot.

use std::collections::{HashMap, HashSet};

use tessera_proto::{EntryBody, Event, Request, StreamDelta};

/// More chats than any device holds. A connection that asks for more gets everything, like one that never said
/// `follow_chats`: this list has an end, and nothing is lost by it.
const MOST: usize = 4_096;

#[derive(Default)]
pub(crate) struct Followed {
    /// None: every chat (an app or terminal from before this).
    chats: Option<HashSet<String>>,
    /// The part of the reply that was last told of, in chats that aren't followed.
    parts: HashMap<String, (u8, u32)>,
}

impl Followed {
    /// Before the request is answered, in the order the requests came: what happens in a chat after its snapshot was
    /// made must find it here.
    pub fn asked(&mut self, request: &Request) {
        match request {
            Request::FollowChats { session_ids } => {
                self.parts.clear();
                self.chats =
                    (session_ids.len() <= MOST).then(|| session_ids.iter().cloned().collect());
            }
            Request::GetSession { session_id, .. } | Request::GetSessionPage { session_id, .. } => {
                self.follow(session_id)
            }
            _ => {}
        }
    }

    /// Also a chat made here: its device has all of it without asking.
    pub fn follow(&mut self, id: &str) {
        let Some(chats) = &mut self.chats else { return };
        self.parts.remove(id);
        chats.insert(id.to_string());
        if chats.len() > MOST {
            self.chats = None;
        }
    }

    /// The event as this connection gets it, if it does.
    pub fn event(&mut self, event: Event) -> Option<Event> {
        let Some(chats) = &self.chats else {
            return Some(event);
        };
        if event.session_id().is_none_or(|id| chats.contains(id)) {
            return Some(event);
        }
        Some(match event {
            Event::EntryAdded { session_id, entry } => match entry.body {
                // A helper's report and an error are what a notification says.
                EntryBody::Notice { .. } => Event::EntryAdded { session_id, entry },
                EntryBody::User {
                    author: Some(ref author),
                    ..
                } if author.starts_with("subagent:") => Event::EntryAdded { session_id, entry },
                body => Event::EntryNoted {
                    session_id,
                    seq: entry.seq,
                    call_id: match body {
                        EntryBody::ToolResult { call_id, .. } => Some(call_id),
                        _ => None,
                    },
                },
            },
            Event::EntriesChanged { .. } | Event::ToolOutput { .. } => return None,
            // The clocks of an opened chat ("Thought for 4s") start with the first piece of a part.
            Event::StreamDelta {
                session_id,
                mut delta,
            } => {
                let part = match &mut delta {
                    StreamDelta::Text { index, text } => {
                        text.clear();
                        (0, *index)
                    }
                    StreamDelta::Thinking { index, text, .. } => {
                        text.clear();
                        (1, *index)
                    }
                    StreamDelta::ToolCall {
                        index, arguments, ..
                    } => {
                        arguments.clear();
                        (2, *index)
                    }
                };
                if self.parts.insert(session_id.clone(), part) == Some(part) {
                    return None;
                }
                Event::StreamDelta { session_id, delta }
            }
            // As in the list: the plan and the notes of a chat come with it.
            Event::SessionUpdated { mut session } => {
                session.task = None;
                Event::SessionUpdated { session }
            }
            Event::StreamStarted { .. }
            | Event::StreamEnded { .. }
            | Event::SessionRemoved { .. } => {
                if let Some(id) = event.session_id() {
                    self.parts.remove(id);
                }
                event
            }
            event => event,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::{Value, json};

    fn event(v: Value) -> Event {
        serde_json::from_value(v).unwrap()
    }

    fn told(f: &mut Followed, v: Value) -> Value {
        f.event(event(v)).map_or(Value::Null, |e| json!(e))
    }

    fn entry(chat: &str, seq: u64, body: Value) -> Value {
        let mut entry = json!({ "seq": seq, "ts": 1 });
        entry
            .as_object_mut()
            .unwrap()
            .extend(body.as_object().unwrap().clone());
        json!({ "type": "entry_added", "session_id": chat, "entry": entry })
    }

    fn result(chat: &str, seq: u64, text: &str) -> Value {
        entry(
            chat,
            seq,
            json!({ "kind": "tool_result", "call_id": "c1", "tool": "bash", "is_error": false,
                "content": [{ "type": "text", "text": text }] }),
        )
    }

    fn delta(chat: &str, part: &str, index: u32, text: &str) -> Value {
        json!({ "type": "stream_delta", "session_id": chat, "delta": { "part": part, "index": index, "text": text } })
    }

    #[test]
    fn a_connection_that_never_asked_gets_everything() {
        let mut f = Followed::default();
        f.asked(&Request::GetSession {
            session_id: "a".into(),
            since_seq: None,
        });
        for v in [
            result("b", 4, "words"),
            delta("b", "text", 0, "wo"),
            delta("b", "text", 0, "rds"),
            json!({ "type": "tool_output", "session_id": "b", "call_id": "c1", "chunk": "x" }),
        ] {
            assert_eq!(told(&mut f, v.clone()), v);
        }
    }

    #[test]
    fn of_a_chat_nobody_opened_comes_what_the_lists_need() {
        let mut f = Followed::default();
        f.asked(&Request::FollowChats {
            session_ids: vec!["a".into()],
        });
        let words = "words ".repeat(20_000);
        assert_eq!(told(&mut f, result("a", 4, &words)), result("a", 4, &words));
        assert_eq!(
            told(&mut f, result("b", 4, &words)),
            json!({ "type": "entry_noted", "session_id": "b", "seq": 4, "call_id": "c1" })
        );
        assert_eq!(
            told(
                &mut f,
                entry("b", 5, json!({ "kind": "user", "content": [] }))
            ),
            json!({ "type": "entry_noted", "session_id": "b", "seq": 5 })
        );
        for v in [
            json!({ "type": "tool_output", "session_id": "b", "call_id": "c1", "chunk": words }),
            json!({ "type": "entries_changed", "session_id": "b", "entries": [] }),
        ] {
            assert_eq!(told(&mut f, v), Value::Null);
        }
        // Said outside the app too, by a phone's own notifications.
        for v in [
            entry(
                "b",
                6,
                json!({ "kind": "notice", "level": "error", "text": "The model is busy." }),
            ),
            entry(
                "b",
                7,
                json!({ "kind": "user", "author": "subagent:s1", "content": [{ "type": "text", "text": "Done." }] }),
            ),
            json!({ "type": "tool_started", "session_id": "b", "call_id": "c2", "name": "bash" }),
            json!({ "type": "session_removed", "session_id": "c" }),
            json!({ "type": "providers_changed" }),
        ] {
            assert_eq!(told(&mut f, v.clone()), v);
        }
    }

    #[test]
    fn a_reply_elsewhere_says_only_when_it_goes_on_to_something_else() {
        let mut f = Followed::default();
        f.asked(&Request::FollowChats {
            session_ids: vec![],
        });
        let start = json!({ "type": "stream_started", "session_id": "b", "model": { "provider": "x", "model": "m" } });
        assert_eq!(told(&mut f, start.clone()), start);
        assert_eq!(
            told(&mut f, delta("b", "thinking", 0, "hm")),
            delta("b", "thinking", 0, "")
        );
        assert_eq!(told(&mut f, delta("b", "thinking", 0, "hm")), Value::Null);
        // Another chat's reply has its own place.
        assert_eq!(
            told(&mut f, delta("c", "text", 0, "a")),
            delta("c", "text", 0, "")
        );
        assert_eq!(
            told(&mut f, delta("b", "text", 1, "a")),
            delta("b", "text", 1, "")
        );
        assert_eq!(told(&mut f, delta("b", "text", 1, "b")), Value::Null);
        // The next reply begins anew.
        assert_eq!(told(&mut f, start.clone()), start);
        assert_eq!(
            told(&mut f, delta("b", "text", 1, "b")),
            delta("b", "text", 1, "")
        );
    }

    #[test]
    fn asking_for_a_chat_or_making_it_follows_it_until_the_list_is_named_anew() {
        let mut f = Followed::default();
        f.asked(&Request::FollowChats {
            session_ids: vec![],
        });
        f.asked(&Request::GetSession {
            session_id: "a".into(),
            since_seq: Some(3),
        });
        f.asked(&Request::GetSessionPage {
            session_id: "b".into(),
            before_seq: None,
            limit: None,
        });
        f.follow("c");
        for chat in ["a", "b", "c"] {
            assert_eq!(
                told(&mut f, result(chat, 4, "words")),
                result(chat, 4, "words")
            );
        }
        f.asked(&Request::FollowChats {
            session_ids: vec!["b".into()],
        });
        assert_eq!(told(&mut f, result("a", 5, "words"))["type"], "entry_noted");
        assert_eq!(
            told(&mut f, result("b", 5, "words")),
            result("b", 5, "words")
        );
    }

    #[test]
    fn the_list_has_an_end_and_then_everything_comes() {
        let mut f = Followed::default();
        f.asked(&Request::FollowChats {
            session_ids: (0..MOST).map(|n| n.to_string()).collect(),
        });
        assert_eq!(told(&mut f, result("x", 4, "words"))["type"], "entry_noted");
        f.follow("one more");
        assert_eq!(
            told(&mut f, result("x", 5, "words")),
            result("x", 5, "words")
        );
        f.asked(&Request::FollowChats {
            session_ids: (0..=MOST).map(|n| n.to_string()).collect(),
        });
        assert_eq!(
            told(&mut f, result("x", 6, "words")),
            result("x", 6, "words")
        );
    }
}
