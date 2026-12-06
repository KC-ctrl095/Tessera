//! Bounded catalog downloads, including chunked replies and paginated lists.
use super::{ErrorKind, LlmError};

pub(super) const MAX_BYTES: usize = 8 * 1024 * 1024;

pub(super) async fn text(
    mut response: reqwest::Response,
    remaining: &mut usize,
) -> Result<String, LlmError> {
    let too_large = || LlmError::new(ErrorKind::Fatal, "The model list is larger than 8 MB.");
    if response
        .content_length()
        .is_some_and(|n| n > *remaining as u64)
    {
        return Err(too_large());
    }
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(LlmError::network)? {
        if chunk.len() > *remaining {
            return Err(too_large());
        }
        *remaining -= chunk.len();
        body.extend_from_slice(&chunk);
    }
    String::from_utf8(body).map_err(|_| LlmError::new(ErrorKind::Fatal, "Invalid model list text."))
}

#[cfg(test)]
mod tests {
    use super::*;
    use axum::{Router, body::Body, routing::get};

    #[tokio::test]
    async fn all_catalog_adapters_bound_fixed_and_chunked_replies() {
        for chunked in [false, true] {
            let app = Router::new().fallback(get(move || async move {
                if chunked {
                    Body::from_stream(futures::stream::iter(
                        (0..9).map(|_| Ok::<_, std::io::Error>(vec![b' '; 1024 * 1024])),
                    ))
                } else {
                    Body::from(vec![b' '; MAX_BYTES + 1])
                }
            }));
            let listener = tokio::net::TcpListener::bind("127.0.0.1:18254")
                .await
                .unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let task = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
            let http = reqwest::Client::new();
            assert!(
                super::super::openai_chat::list_entries(&http, &url, &[])
                    .await
                    .err()
                    .unwrap()
                    .to_string()
                    .contains("8 MB")
            );
            assert!(
                super::super::anthropic::list_models(&http, &url, &[])
                    .await
                    .err()
                    .unwrap()
                    .to_string()
                    .contains("8 MB")
            );
            assert!(
                super::super::responses::codex_models(&http, &url, &[])
                    .await
                    .err()
                    .unwrap()
                    .to_string()
                    .contains("8 MB")
            );
            task.abort();
            let _ = task.await;
        }
    }
}
