//! What the server reads to show a chat full of pictures to a device that
//! asks for those it shows (`negotiate_pictures`). Counted by the system for
//! this process, so one test has it for itself.
#![cfg(target_os = "linux")]

mod common;

use common::*;
use tessera_proto::*;

/// Bytes this process has read, from the disk or out of the system's memory.
fn read() -> usize {
    let io = std::fs::read_to_string("/proc/self/io").unwrap();
    let line = io.lines().find_map(|l| l.strip_prefix("rchar: ")).unwrap();
    line.trim().parse().unwrap()
}

const MB: usize = 1 << 20;

/// A step that looked at these many pictures of 1 MB.
fn looked(n: usize, pictures: usize) -> EntryBody {
    let picture = |k: usize| ContentPart::Image {
        mime: "image/png".into(),
        data: format!("{:08}", n * 100 + k).repeat(MB / 8).into(),
    };
    let mut content = vec![ContentPart::text(format!("looked {n}"))];
    content.extend((0..pictures).map(picture));
    EntryBody::ToolResult {
        call_id: format!("call-{n}"),
        tool: "read".into(),
        content,
        is_error: false,
        artifact: None,
        details: None,
    }
}

/// What `ask` reads and answers. Beside it the server looks through what was
/// just written, for the search: of three times the one that read least.
macro_rules! least {
    ($ask:expr) => {{
        let (mut cost, mut answer) = (usize::MAX, None);
        for _ in 0..3 {
            let was = read();
            answer = Some($ask.await.unwrap());
            cost = cost.min(read() - was);
        }
        (cost, serde_json::from_value(answer.unwrap()).unwrap())
    }};
}

#[tokio::test]
async fn a_page_and_a_picture_read_what_they_show() {
    let h = harness(vec![], 400_000).await;
    let chat = h.session().await.id;
    let ask = |before_seq| Request::GetSessionPage {
        session_id: chat.clone(),
        before_seq,
        limit: Some(120),
    };
    for n in 0..60 {
        h.engine.store().append(&chat, looked(n, 1)).unwrap();
    }
    // The chat is opened, and gone up in once.
    let mut before = None;
    for _ in 0..2 {
        let (cost, page): (_, SessionSnapshot) =
            least!(h.engine.chat_with_pictures_apart(ask(before), "device"));
        let shown = page.entries.len();
        assert!(cost < 10 * MB, "{cost} bytes read for a page of {shown}");
        assert!((7..=8).contains(&shown), "{shown} messages");
        before = page.history_before;
    }
    // Ten pictures in one message, and one of them is looked at.
    let e = h.engine.store().append(&chat, looked(60, 10)).unwrap();
    let piece = Request::ReadSharedFile {
        id: format!("sent:{chat}:{}.{}:4", e.seq, e.ts),
        offset: 0,
        len: MB as u32,
    };
    let (cost, piece): (_, FileChunk) = least!(h.engine.handle(piece.clone(), None));
    assert_eq!((piece.size, piece.eof), ((MB / 4 * 3) as u64, true));
    assert!(piece.data.starts_with("00006003"), "another picture");
    assert!(cost < 12 * MB, "{cost} bytes read for one picture of ten");
}
