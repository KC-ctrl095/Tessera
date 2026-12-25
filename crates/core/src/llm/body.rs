//! A model request on its way out. A chat with twenty screenshots sends 30 MB
//! with every step: they are not put into the request's JSON, but read one by
//! one while it is sent, so a request costs the memory of its words.

use std::borrow::Cow;
use std::collections::HashMap;
use std::sync::LazyLock;

use bytes::Bytes;
use futures::StreamExt;
use reqwest::header::{CONTENT_LENGTH, CONTENT_TYPE};
use serde_json::Value;
use tessera_proto::{ContentPart, Picture};

use super::{Msg, pictures};
use crate::tools::images::BIG;

/// Stands for a picture in a request's JSON, before the picture's number.
/// Nothing a chat says can contain it: it is made anew in every process and
/// never leaves it.
static MARK: LazyLock<String> =
    LazyLock::new(|| format!("[picture {}:", crate::util::random_token(24)));
const NUMBER: usize = 16;

/// A picture's base64 for the JSON of a request that [`post`] sends (a small
/// one itself, like any other text).
pub(super) fn picture(data: &Picture) -> Cow<'_, str> {
    if data.len() < BIG {
        return data.text().unwrap_or_default();
    }
    format!("{}{:0NUMBER$x}", *MARK, data.key()).into()
}

pub(super) fn image_data_url(mime: &str, data: &Picture) -> String {
    format!("data:{mime};base64,{}", picture(data))
}

enum Piece {
    Json(Bytes),
    Picture(Picture),
}

/// `body` as this request's JSON, with the pictures of `messages` in it. It is
/// taken: the reply can take minutes, and needs none of it.
pub(super) fn post(
    request: reqwest::RequestBuilder,
    body: Value,
    messages: &[Msg],
) -> reqwest::RequestBuilder {
    let request = request.header(CONTENT_TYPE, "application/json");
    let json = body.to_string();
    drop(body);
    if !json.contains(MARK.as_str()) {
        return request.body(json);
    }
    let pictures: HashMap<usize, &Picture> = messages
        .iter()
        .filter_map(pictures::parts)
        .flatten()
        .filter_map(|part| match part {
            ContentPart::Image { data, .. } => Some((data.key(), data)),
            ContentPart::Text { .. } => None,
        })
        .collect();
    let mut cuts = Vec::new();
    for (at, _) in json.match_indices(MARK.as_str()) {
        let number = at + MARK.len();
        let picture = json
            .get(number..number + NUMBER)
            .and_then(|n| usize::from_str_radix(n, 16).ok())
            .and_then(|n| pictures.get(&n));
        if let Some(picture) = picture {
            cuts.push((at, number + NUMBER, Picture::clone(picture)));
        }
    }
    let json = Bytes::from(json);
    let (mut pieces, mut length, mut from) = (Vec::new(), 0, 0);
    for (at, end, picture) in cuts {
        length += at - from + picture.len();
        pieces.push(Piece::Json(json.slice(from..at)));
        pieces.push(Piece::Picture(picture));
        from = end;
    }
    length += json.len() - from;
    pieces.push(Piece::Json(json.slice(from..)));
    let stream = futures::stream::iter(pieces).then(|piece| async move {
        match piece {
            Piece::Json(json) => Ok(json),
            Piece::Picture(picture) => tokio::task::spawn_blocking(move || {
                picture.text().map(|text| Bytes::from(text.into_owned()))
            })
            .await
            .unwrap_or_else(|e| Err(std::io::Error::other(e))),
        }
    });
    // Its length is known, so it is said: not every server takes a body
    // without one.
    request
        .header(CONTENT_LENGTH, length)
        .body(reqwest::Body::wrap_stream(stream))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// One request as a server reads it: its headers, and its body by the length they give.
    async fn received(send: impl FnOnce(String) -> reqwest::RequestBuilder) -> (String, String) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        let server = tokio::spawn(async move {
            let (mut s, _) = listener.accept().await.unwrap();
            let (mut got, mut buf) = (Vec::new(), vec![0; 65536]);
            loop {
                let n = s.read(&mut buf).await.unwrap();
                got.extend_from_slice(&buf[..n]);
                let Some(head) = got.windows(4).position(|w| w == b"\r\n\r\n") else {
                    continue;
                };
                let headers = String::from_utf8_lossy(&got[..head]).to_lowercase();
                let length: usize = headers
                    .lines()
                    .find_map(|l| l.strip_prefix("content-length: "))
                    .unwrap()
                    .parse()
                    .unwrap();
                if got.len() >= head + 4 + length {
                    s.write_all(b"HTTP/1.1 200 OK\r\ncontent-length: 0\r\n\r\n")
                        .await
                        .unwrap();
                    return (headers, String::from_utf8(got.split_off(head + 4)).unwrap());
                }
            }
        });
        send(url).send().await.unwrap();
        server.await.unwrap()
    }

    #[tokio::test]
    async fn pictures_are_sent_where_they_belong() {
        let big = |c: &str| Picture::from(c.repeat(BIG));
        let (a, b, small) = (big("QUJD"), big("REVG"), Picture::from("aGk="));
        let image = |data: &Picture| ContentPart::Image {
            mime: "image/png".into(),
            data: data.clone(),
        };
        let messages = [
            Msg::User(vec![ContentPart::text("look"), image(&a), image(&small)]),
            Msg::ToolResult {
                call_id: "1".into(),
                name: "read".into(),
                content: vec![image(&b), image(&a)],
                is_error: false,
            },
        ];
        let body = |of: &dyn Fn(&Picture) -> String| json!({"messages": [of(&a), {"text": "\"ä\"", "data": of(&small)}, of(&b), of(&a)], "stream": true});
        let marked = body(&|p| image_data_url("image/png", p));
        // Only words are in it, whatever the pictures weigh.
        assert!(marked.to_string().len() < 1024);
        let whole = body(&|p| format!("data:image/png;base64,{}", p.text().unwrap())).to_string();
        let http = reqwest::Client::new();
        let (headers, got) = received(|url| post(http.post(url), marked, &messages)).await;
        assert!(got == whole, "the pictures are not in place");
        assert!(headers.contains("content-type: application/json"));
        assert!(!headers.contains("transfer-encoding"), "{headers}");

        // Words alone go out as they are.
        let words = json!({"messages": ["hello"]});
        let said = words.to_string();
        let (_, got) = received(|url| post(http.post(url), words, &messages)).await;
        assert_eq!(got, said);
    }
}
