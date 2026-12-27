//! One connection owns its speech operations; cancel cannot reach another device.
use super::Outgoing;
use parking_lot::Mutex;
use std::{collections::HashMap, sync::Arc};
use tessera_core::{
    engine::Engine,
    voice::{Failure, Listen, ListenCache, Listener},
};
use tessera_proto::{ApiError, ErrorCode, Event, Request, Transcript};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Default)]
pub(super) struct Operations(Arc<Mutex<HashMap<String, CancellationToken>>>);
pub(super) struct Operation {
    owner: Operations,
    id: String,
    pub cancel: CancellationToken,
}
impl Operations {
    pub fn start(&self, request: &Request) -> Result<Option<Operation>, ApiError> {
        let id = match request {
            Request::Transcribe { operation, .. } | Request::Speak { operation, .. } => operation,
            _ => return Ok(None),
        };
        let Some(id) = id else {
            return Ok(None);
        };
        if id.is_empty() || id.len() > 128 {
            return Err(ApiError::new(
                ErrorCode::BadRequest,
                "Invalid voice operation id.",
            ));
        }
        let mut active = self.0.lock();
        if active.contains_key(id) {
            return Err(ApiError::new(
                ErrorCode::Busy,
                "Voice operation id is already active.",
            ));
        }
        let cancel = CancellationToken::new();
        active.insert(id.clone(), cancel.clone());
        Ok(Some(Operation {
            owner: self.clone(),
            id: id.clone(),
            cancel,
        }))
    }
    pub fn contains(&self, id: &str) -> bool {
        self.0.lock().contains_key(id)
    }

    pub fn active(&self) -> bool {
        !self.0.lock().is_empty()
    }

    pub fn cancel(&self, id: &str) {
        if let Some(cancel) = self.0.lock().get(id) {
            cancel.cancel();
        }
    }
}
impl Drop for Operation {
    fn drop(&mut self) {
        self.owner.0.lock().remove(&self.id);
    }
}

#[derive(Default)]
pub(super) struct Live {
    active: Option<(String, Listen)>,
    cache: ListenCache,
}

fn api(f: Failure) -> ApiError {
    let code = match f {
        Failure::Busy => ErrorCode::Busy,
        Failure::Bad(_) => ErrorCode::BadRequest,
        Failure::NotReady(_) => ErrorCode::NotFound,
        Failure::Failed(_) => ErrorCode::Provider,
    };
    ApiError::new(code, f.to_string())
}

impl Live {
    pub fn active(&self) -> bool {
        self.active.as_ref().is_some_and(|(_, live)| live.active())
    }

    pub fn contains(&self, id: &str) -> bool {
        self.active
            .as_ref()
            .is_some_and(|(current, live)| current == id && live.active())
    }

    pub async fn start(
        &mut self,
        engine: &Engine,
        device: &str,
        id: &str,
        language: Option<&str>,
        prewarm: bool,
        refine: bool,
    ) -> Result<(), ApiError> {
        if id.is_empty() || id.len() > 128 {
            return Err(ApiError::new(
                ErrorCode::BadRequest,
                "Invalid voice operation id.",
            ));
        }
        if self
            .active
            .as_ref()
            .is_some_and(|(current, stream)| current == id && stream.active())
        {
            return Err(api(Failure::Busy));
        }
        self.active = None;
        self.active = Some((
            id.into(),
            engine
                .listen_start_cached(device, language, Some(&self.cache), prewarm, refine)
                .await?,
        ));
        Ok(())
    }

    fn find(&mut self, id: &str) -> Result<&mut Listen, ApiError> {
        self.active
            .as_mut()
            .filter(|(current, _)| current == id)
            .map(|(_, live)| live)
            .ok_or_else(|| ApiError::new(ErrorCode::NotFound, "No live speech for this operation."))
    }

    pub fn audio(&mut self, id: &str, seq: u32, audio: &str) -> Result<(), ApiError> {
        self.find(id)?.audio(seq, audio).map_err(api)
    }

    /// End in socket order. The engine bounds the live end and any second hearing together.
    pub fn end(
        &mut self,
        id: &str,
        refine: Option<(Engine, String, Option<String>)>,
    ) -> Result<impl Future<Output = Result<Transcript, ApiError>> + use<>, ApiError> {
        Engine::listen_end(self.find(id)?, refine)
    }

    pub fn cancel(&mut self, id: &str) {
        if self
            .active
            .as_ref()
            .is_some_and(|(current, _)| current == id)
        {
            self.clear();
        }
    }

    pub fn clear(&mut self) {
        self.active = None;
        self.cache.clear();
    }

    pub async fn words(&mut self) -> Option<Event> {
        let Some((operation, live)) = self.active.as_mut().filter(|(_, live)| !live.ended()) else {
            return std::future::pending().await;
        };
        if live.words.changed().await.is_err() || !live.active() {
            self.active = None;
            return None;
        }
        let words = live.words.borrow_and_update().clone();
        Some(Event::ListenWords {
            operation: operation.clone(),
            text: words.text,
            stable: words.stable,
            endpoint: words.endpoint,
        })
    }
}

/// A streamed `speak`: the pieces go to this connection alone, in order,
/// through its own bounded queue and ahead of the reply that ends them. A
/// device that reads slowly holds the voice back (the piece queue fills);
/// when the caller is dropped (`cancel_voice`, a closed connection) the
/// voice's work is dropped with it.
pub(super) async fn speak_streamed(
    engine: &Engine,
    out: &tokio::sync::mpsc::Sender<Outgoing>,
    operation: &str,
    text: &str,
    route: Option<&str>,
    listener: &Listener,
) -> Result<serde_json::Value, ApiError> {
    let (pieces, made) = tokio::sync::mpsc::channel(tessera_core::voice::SPEECH_QUEUE);
    let (spoken, forwarded) = tokio::join!(
        engine.speak_streamed(text, route, listener, pieces),
        forward(made, out, operation)
    );
    // Pieces that never reached the device void the sentence, however
    // well the voice made it.
    forwarded?;
    serde_json::to_value(spoken?).map_err(|e| ApiError::new(ErrorCode::Internal, e.to_string()))
}

/// Hand the voice's pieces to the connection, in order. A device that reads
/// slowly must hold the voice back, not fill this connection's queue (256
/// messages, megabytes of sound): the next piece waits until the queue is
/// nearly empty ([`room`]). One that takes nothing for
/// [`SPEECH_STALL`](tessera_core::voice::SPEECH_STALL) loses the sentence
/// with `provider`, also after the voice has finished it: the pieces still
/// held are dropped and the voice, if still at work, stops.
async fn forward(
    mut made: tokio::sync::mpsc::Receiver<tessera_core::voice::Piece>,
    out: &tokio::sync::mpsc::Sender<Outgoing>,
    operation: &str,
) -> Result<(), ApiError> {
    let mut seq = 0u32;
    while let Some(piece) = made.recv().await {
        let event = Event::SpeechPiece {
            operation: operation.into(),
            seq,
            sample_rate: piece.rate,
            format: tessera_core::voice::SPEECH_FORMAT.into(),
            audio: piece.base64(),
            pause: piece.pause,
        };
        seq += 1;
        let Ok(text) = serde_json::to_string(&tessera_proto::ServerMessage::Event { event }) else {
            break;
        };
        let handed = tokio::time::timeout(tessera_core::voice::SPEECH_STALL, async {
            room(out).await;
            out.send(text.into()).await.is_ok()
        })
        .await;
        match handed {
            Ok(true) => {}
            // The connection is gone: so is the reply's reader.
            Ok(false) => break,
            Err(_) => {
                made.close();
                return Err(ApiError::new(
                    ErrorCode::Provider,
                    "This device stopped taking the speech.",
                ));
            }
        }
    }
    Ok(())
}

/// Wait until at most a few messages wait in a connection's queue (as many
/// as the voice's own piece queue holds), or the connection is gone.
async fn room(out: &tokio::sync::mpsc::Sender<Outgoing>) {
    let most = tessera_core::voice::SPEECH_QUEUE;
    while !out.is_closed() && out.max_capacity() - out.capacity() > most {
        tokio::time::sleep(std::time::Duration::from_millis(20)).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A slow device: speech waits for it instead of piling up.
    #[tokio::test]
    async fn speech_waits_while_a_connections_queue_is_long() {
        let (out, mut read) = tokio::sync::mpsc::channel::<Outgoing>(256);
        for _ in 0..40 {
            out.send(String::from("piece").into()).await.unwrap();
        }
        let waiting = room(&out);
        tokio::pin!(waiting);
        let early = tokio::time::timeout(std::time::Duration::from_millis(100), &mut waiting).await;
        assert!(early.is_err(), "40 messages queued and speech went on");
        // The device reads: with eight left there is room again.
        for _ in 0..32 {
            read.recv().await.unwrap();
        }
        tokio::time::timeout(std::time::Duration::from_secs(2), &mut waiting)
            .await
            .expect("room after the device caught up");
        // A connection that is gone doesn't hold anything.
        for _ in 0..40 {
            out.send(String::from("piece").into()).await.unwrap();
        }
        drop(read);
        tokio::time::timeout(std::time::Duration::from_secs(2), room(&out))
            .await
            .expect("a closed connection must not be waited for");
    }

    fn piece() -> tessera_core::voice::Piece {
        tessera_core::voice::Piece {
            rate: 24_000,
            pcm: vec![1; 2_400],
            pause: false,
        }
    }

    /// A connection that stays open and reads nothing: a very short
    /// sentence the voice has already finished still ends, with the
    /// documented error, once the device took nothing for the stall time;
    /// and a voice still at work is stopped (its pieces are refused).
    #[tokio::test(start_paused = true)]
    async fn a_device_that_takes_nothing_loses_even_a_finished_sentence() {
        let stall = tessera_core::voice::SPEECH_STALL;
        let (out, _read) = tokio::sync::mpsc::channel::<Outgoing>(256);
        for _ in 0..40 {
            out.send(String::from("piece").into()).await.unwrap();
        }
        // The voice made its one piece and is done.
        let (pieces, made) = tokio::sync::mpsc::channel(tessera_core::voice::SPEECH_QUEUE);
        pieces.send(piece()).await.unwrap();
        drop(pieces);
        let began = tokio::time::Instant::now();
        let ended = tokio::time::timeout(stall * 6, forward(made, &out, "op"))
            .await
            .expect("the speech waited for the device forever");
        let error = ended.unwrap_err();
        assert_eq!(error.code, ErrorCode::Provider);
        assert_eq!(error.message, "This device stopped taking the speech.");
        let waited = began.elapsed();
        assert!(
            waited >= stall && waited < stall + std::time::Duration::from_secs(1),
            "{waited:?}"
        );

        // The voice still at work: once the device is given up on, its
        // next piece is refused at once and it stops.
        let (pieces, made) = tokio::sync::mpsc::channel(tessera_core::voice::SPEECH_QUEUE);
        pieces.send(piece()).await.unwrap();
        let (forwarded, refused) = tokio::join!(forward(made, &out, "op"), async {
            tokio::time::sleep(stall * 2).await;
            pieces.send(piece()).await.is_err()
        });
        assert!(forwarded.is_err());
        assert!(
            refused,
            "the voice could go on making a sentence nobody takes"
        );
    }

    #[test]
    fn operation_admission_and_cancel_are_scoped_until_guard_drop() {
        let first = Operations::default();
        let other = Operations::default();
        let request = Request::Speak {
            text: "test".into(),
            engine: None,
            operation: Some("fixture".into()),
            stream: false,
            reply: None,
        };
        let op = first.start(&request).unwrap().unwrap();
        assert!(first.active());
        assert!(first.start(&request).is_err());
        other.cancel("fixture");
        assert!(!op.cancel.is_cancelled());
        first.cancel("fixture");
        assert!(op.cancel.is_cancelled());
        assert!(first.active());
        drop(op);
        assert!(!first.active());
        assert!(first.start(&request).is_ok());
    }
}
