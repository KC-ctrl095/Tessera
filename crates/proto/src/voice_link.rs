//! Small, connection-scoped messages for a voice device.
use super::*;

pub const SAMPLE_RATE: u32 = 16_000;
pub const CHUNK_MS: u32 = 100;
pub const CHUNK_BYTES: usize = (SAMPLE_RATE * CHUNK_MS / 1000 * 2) as usize;
pub const MAX_REQUEST_BYTES: usize = 8 * 1024;

wire! {
    #[serde(deny_unknown_fields)]
    pub struct VoiceLinkOpen {}

    #[serde(deny_unknown_fields)]
    pub struct VoiceLinkAudio {
        pub seq: u32,
        /// Base64 of one mono signed 16-bit little-endian PCM chunk.
        pub audio: String,
    }

    #[serde(deny_unknown_fields)]
    pub struct VoiceLinkControl {
        pub action: VoiceLinkAction,
    }

    #[serde(rename_all = "snake_case")]
    pub enum VoiceLinkAction { Interrupt, Mute, Unmute, End }

    #[serde(rename_all = "snake_case")]
    pub enum VoiceLinkState { Listening, Thinking, Speaking, Idle }

    #[serde(tag = "kind", rename_all = "snake_case")]
    pub enum VoiceLinkUpdate {
        State { state: VoiceLinkState },
        Words { text: String },
        Audio { audio: String },
        /// Cancel queued playback. A hardware player should also flush its own buffer.
        Flush,
        Error { message: String },
    }
}
