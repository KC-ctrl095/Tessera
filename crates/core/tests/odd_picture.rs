//! A tool server's picture whose base64 isn't quite right: a letter too many
//! behind it, or lines of 76 letters. Whether it can be shown or not, asking
//! for it never ends the server (the release build ends at any panic).
mod common;

use std::time::Duration;

use common::*;
use serde_json::{Value, json};
use tessera_proto::*;

const MB: u32 = 1 << 20;

/// 30,001 bytes: their base64 ends with two letters of padding.
fn picture() -> String {
    "QUJD".repeat(10_000) + "QQ=="
}

fn step(data: String) -> EntryBody {
    EntryBody::ToolResult {
        call_id: "call-1".into(),
        tool: "mcp__charts__draw".into(),
        content: vec![ContentPart::Image {
            mime: "image/png".into(),
            data: data.into(),
        }],
        is_error: false,
        artifact: None,
        details: None,
    }
}

/// What the app asks for when somebody opens the step.
fn ask(chat: &str, e: &Entry) -> Request {
    from(chat, e, 0, MB)
}

fn from(chat: &str, e: &Entry, offset: u64, len: u32) -> Request {
    Request::ReadSharedFile {
        id: format!("sent:{chat}:{}.{}:0", e.seq, e.ts),
        offset,
        len,
    }
}

#[tokio::test]
async fn letters_behind_the_padding_end_nothing() {
    let h = harness(vec![], 400_000).await;
    let chat = h.session().await.id;
    let whole = h.engine.store().append(&chat, step(picture())).unwrap();
    let piece = h.engine.handle(ask(&chat, &whole), None).await.unwrap();
    let piece: FileChunk = serde_json::from_value(piece).unwrap();
    assert_eq!((piece.size, piece.eof), (30_001, true));
    for tail in ["\0", "\"", "\\n", "%"] {
        let odd = h.engine.store().append(&chat, step(picture() + tail));
        let said = h.engine.handle(ask(&chat, &odd.unwrap()), None).await;
        assert!(said.is_err(), "{tail:?} behind it");
    }
}

/// A tool server over stdio: `draw` answers with a picture, `tail` behind it,
/// or in lines as Python's `encodebytes` and Ruby's `encode64` write it.
const CHARTS: &str = r#"
import base64, json, sys
for line in sys.stdin:
    msg = json.loads(line)
    if "id" not in msg:
        continue
    m = msg["method"]
    if m == "initialize":
        res = {"protocolVersion": "2025-06-18", "capabilities": {"tools": {}}, "serverInfo": {"name": "charts", "version": "1"}}
    elif m == "tools/list":
        res = {"tools": [{"name": "draw", "description": "Draw a chart.", "inputSchema": {"type": "object", "properties": {"tail": {"type": "string"}}}, "annotations": {"readOnlyHint": True}}]}
    elif m == "tools/call":
        tail, data = msg["params"]["arguments"]["tail"], bytes([7]) * 30001
        text = base64.encodebytes(data).decode() if tail == "lines" else base64.b64encode(data).decode() + tail
        res = {"content": [{"type": "image", "mimeType": "image/png", "data": text}]}
    else:
        res = {}
    print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": res}), flush=True)
"#;

/// The step a chat got from that server, and what the app gets of its picture.
async fn drawn(tail: &str) -> Result<Value, ApiError> {
    let script = vec![
        Reply::Tools(vec![("mcp__charts__draw".into(), json!({ "tail": tail }))]),
        Reply::Text("done".into()),
    ];
    let server = format!(
        "[[mcp]]\nname = \"charts\"\ncommand = \"python3\"\nargs = [\"-c\", '''{CHARTS}''']"
    );
    let h = harness_agent(script, 400_000, &server).await;
    for tries in 0.. {
        if h.engine.has_tool("mcp__charts__draw") {
            break;
        }
        assert!(tries < 200, "the tool server didn't connect");
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let chat = h.session().await.id;
    h.send(&chat, "Draw it").await;
    h.settle(&chat).await;
    let entries = h.entries(&chat).await;
    let step = entries.iter().find(|e| {
        matches!(&e.body, EntryBody::ToolResult { content, .. }
            if matches!(content.first(), Some(ContentPart::Image { .. })))
    });
    h.engine
        .handle(ask(&chat, step.expect("a picture")), None)
        .await
}

#[tokio::test]
async fn a_tool_server_ends_nothing_with_a_letter_too_many() {
    assert!(drawn("\0").await.is_err());
}

/// The browser read such a picture as long as it came inside its message.
#[tokio::test]
async fn a_picture_in_lines_is_shown() {
    let piece: FileChunk = serde_json::from_value(drawn("lines").await.unwrap()).unwrap();
    assert_eq!((piece.size, piece.eof), (30_001, true));
}

/// One that is in the chat already, however long its lines are.
#[tokio::test]
async fn a_picture_stored_in_lines_comes_in_pieces() {
    use base64::Engine as _;
    let base64 = base64::engine::general_purpose::STANDARD;
    let h = harness(vec![], 400_000).await;
    let chat = h.session().await.id;
    let whole = base64.decode(picture()).unwrap();
    for (width, end) in [(60, "\n"), (64, "\r\n"), (76, "\n")] {
        let letters = picture();
        let lines = letters.as_bytes().chunks(width);
        let lines = lines.map(|l| String::from_utf8_lossy(l) + end);
        let e = h.engine.store().append(&chat, step(lines.collect()));
        let (e, mut got) = (e.unwrap(), Vec::new());
        while got.len() < whole.len() {
            let next = from(&chat, &e, got.len() as u64, 7_000);
            let piece = h.engine.handle(next, None).await.unwrap();
            let piece: FileChunk = serde_json::from_value(piece).unwrap();
            assert_eq!(piece.size, 30_001);
            got.extend(base64.decode(piece.data).unwrap());
        }
        assert!(got == whole, "lines of {width}");
    }
}
