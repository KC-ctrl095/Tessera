//! `Speak` with `stream`: the server's own voice sends a sentence in pieces
//! while it is being made (`voice/stream.rs`). Cloud voices answer whole.
use super::*;
use crate::voice::{Piece, Voice};

impl Engine {
    /// Like `speak`, for the connection that asked for a streamed reply.
    /// The pieces go into `pieces`, in order; the result ends them (its
    /// `pieces` says how many there were) or, when no piece was sent, is
    /// the whole audio as an unstreamed `speak` returns it. `listener`: the
    /// device that asked and the reply it named (`Request::Speak::reply`).
    pub async fn speak_streamed(
        &self,
        text: &str,
        engine: Option<&str>,
        listener: &crate::voice::Listener,
        pieces: tokio::sync::mpsc::Sender<Piece>,
    ) -> Result<SpeechAudio, ApiError> {
        let inner = &self.0;
        let (v, generation) = {
            let config = inner.config.read();
            (config.voice.clone(), inner.voice.piper_generation())
        };
        // Only the server's own voice streams. Everything else, the checks
        // of the text included, is `speak` as it always was.
        if text.chars().count() > MAX_SPEAK_CHARS
            || text.trim().is_empty()
            || !matches!(speak_route(v.engine(), engine), Ok(Route::Server))
        {
            return inner.speak(text, engine, listener).await;
        }
        let voice_id =
            Voice::voice_for(&v.server_voice, &crate::voice::server_language(&v.language));
        let spoken = inner
            .voice
            .speak_streamed(text, voice_id, generation, listener, &pieces)
            .await
            .map_err(failure)?;
        Ok(SpeechAudio {
            audio: String::new(),
            mime: "audio/pcm".into(),
            ms: spoken.ms,
            pieces: spoken.pieces,
        })
    }
}
