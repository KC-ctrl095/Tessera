//! The voice role does not enter the ordinary dispatcher or subscribe to its events.
use super::*;
use tessera_core::engine::voice_link::{Input, LinkEpoch};
use tessera_proto::VoiceLinkUpdate;
use tessera_proto::voice_link::{CHUNK_BYTES, CHUNK_MS, SAMPLE_RATE};
use tokio::time::{Instant, timeout};

#[derive(Deserialize)]
struct Envelope {
    id: u64,
    method: String,
}

fn authorized(method: &str) -> bool {
    matches!(
        method,
        "voice_link_open" | "voice_link_audio" | "voice_link_control" | "voice_link_close"
    )
}

fn denied() -> ApiError {
    ApiError::new(
        ErrorCode::Unauthorized,
        "This device can only use Voice Link.",
    )
}

fn bad_request() -> ApiError {
    ApiError::new(ErrorCode::BadRequest, "Invalid Voice Link request.")
}

struct Rate {
    balance: f64,
    time: Instant,
}
impl Rate {
    fn new(cap: f64) -> Self {
        Self {
            balance: cap,
            time: Instant::now(),
        }
    }
    fn take(&mut self, per_second: f64, cap: f64) -> bool {
        let now = Instant::now();
        self.balance =
            (self.balance + now.duration_since(self.time).as_secs_f64() * per_second).min(cap);
        self.time = now;
        if self.balance < 1.0 {
            return false;
        }
        self.balance -= 1.0;
        true
    }
}

struct Active {
    input: mpsc::Sender<Input>,
    updates: mpsc::Receiver<tessera_proto::VoiceLinkUpdate>,
    task: tokio::task::JoinHandle<()>,
    ineligible: LinkEpoch,
    seq: u32,
}

impl Drop for Active {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub(super) async fn connection(
    st: Arc<AppState>,
    mut socket: WebSocket,
    mut channel: Channel,
    authority: Arc<Authority>,
    revoked: broadcast::Receiver<String>,
    chat: String,
) {
    let cut = CancellationToken::new();
    let _cancel = cut.clone().drop_guard();
    tokio::spawn(watch_revocations(
        st.engine.clone(),
        authority.clone(),
        revoked,
        cut.clone(),
    ));
    let mut frames = Rate::new(32.0);
    let mut audio_rate = Rate::new(6.0);
    let mut active: Option<Active> = None;
    loop {
        let ineligible = active.as_ref().map(|a| a.ineligible.token().clone());
        let item = tokio::select! {
            biased;
            _ = cut.cancelled() => break,
            _ = async { ineligible.as_ref().expect("active link").cancelled().await }, if ineligible.is_some() => {
                active = None; // Drop the actor and any PCM already in its queue.
                ServerMessage::Event { event: Event::VoiceLink { update: VoiceLinkUpdate::Flush } }
            }
            update = async { active.as_mut().expect("active link").updates.recv().await }, if active.is_some() => {
                let Some(update) = update else { active = None; continue; };
                ServerMessage::Event { event: Event::VoiceLink { update } }
            }
            msg = timeout(Duration::from_secs(35), socket.recv()) => {
                let Ok(Some(Ok(msg))) = msg else { break };
                if !frames.take(24.0, 32.0) { break; }
                let wire = match msg {
                    Message::Binary(bytes) => bytes,
                    Message::Ping(_) | Message::Pong(_) => continue,
                    _ => break,
                };
                // All link messages are smaller than a single Noise frame. Do
                // not give a flood room to build a multipart upload.
                let Ok(Some(plain)) = channel.opener.open(&wire) else { break };
                let Ok(envelope) = serde_json::from_slice::<Envelope>(&plain) else { break };
                let id = envelope.id;
                let result = if !authorized(&envelope.method) {
                    Err(denied())
                } else {
                    match serde_json::from_slice::<ClientMessage>(&plain).map(|m| m.request) {
                        Ok(Request::VoiceLinkOpen(_)) => {
                            if active.is_some() {
                                Err(ApiError::new(ErrorCode::Busy, "Voice Link is already open."))
                            } else {
                                match open(&st, &authority, &chat, &cut) {
                                    Ok(session) => {
                                        active = Some(session);
                                        Ok(json!({ "sample_rate": SAMPLE_RATE, "chunk_ms": CHUNK_MS }))
                                    }
                                    Err(e) => Err(e),
                                }
                            }
                        }
                        Ok(Request::VoiceLinkAudio(chunk)) => {
                            if !audio_rate.take(10.0, 6.0) { break; }
                            let Some(ref mut a) = active else { break };
                            if chunk.seq != a.seq || chunk.audio.len() != CHUNK_BYTES.div_ceil(3) * 4 { break; }
                            let Ok(pcm) = tessera_secure::unb64(&chunk.audio) else { break };
                            if pcm.len() != CHUNK_BYTES || a.input.try_send(Input::Audio(pcm)).is_err() { break; }
                            let Some(next) = a.seq.checked_add(1) else { break };
                            a.seq = next;
                            Ok(Value::Null)
                        }
                        Ok(Request::VoiceLinkControl(control)) => {
                            match active.as_ref() {
                                Some(a) => {
                                    if a.input.try_send(Input::Control(control.action)).is_err() { break; }
                                    Ok(Value::Null)
                                }
                                None => Err(bad_request()),
                            }
                        }
                        Ok(Request::VoiceLinkClose) => { active = None; Ok(Value::Null) }
                        Ok(_) => Err(denied()),
                        Err(_) => Err(bad_request()),
                    }
                };
                match result {
                    Ok(result) => ServerMessage::Response { id, result },
                    Err(error) => ServerMessage::Failure { id, error },
                }
            }
        };
        if !matches!(
            while_live(
                &cut,
                timeout(
                    Duration::from_secs(2),
                    send_sealed(&mut socket, &mut channel.sealer, &item)
                )
            )
            .await,
            Some(Ok(Ok(())))
        ) {
            break;
        }
    }
}

fn open(
    st: &AppState,
    authority: &Arc<Authority>,
    chat: &str,
    cut: &CancellationToken,
) -> Result<Active, ApiError> {
    authority.check(&st.engine, cut)?;
    let lease = st.voice_links.claim(&authority.login.device)?;
    let ineligible = st.engine.voice_link_epoch(chat)?;
    #[cfg(test)]
    let fake = st.link_speech.clone();
    #[cfg(not(test))]
    let fake = None;
    let speech = if let Some(fake) = fake {
        fake
    } else {
        st.engine.check_voice_link()?;
        st.engine.local_voice_link_speech(&authority.login.device)
    };
    let (input, rx) = mpsc::channel(8);
    let (tx, updates) = mpsc::channel(8);
    let engine = st.engine.clone();
    let authority = authority.clone();
    let chat = chat.to_owned();
    let cut = cut.clone();
    let eligibility = ineligible.token().clone();
    let task = tokio::spawn(async move {
        let _lease = lease;
        tokio::select! {
            biased;
            _ = eligibility.cancelled() => {}
            _ = engine.run_voice_link(chat, speech, rx, tx, cut, || {
                !eligibility.is_cancelled() && authority.valid(&engine)
            }) => {}
        }
    });
    Ok(Active {
        input,
        updates,
        task,
        ineligible,
        seq: 0,
    })
}

#[cfg(test)]
mod tests;
