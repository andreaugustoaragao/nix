//! Pluggable `AsrBackend` and `DiarizerBackend` traits + HTTP and local CLI implementations.

pub mod http_asr;
pub mod http_diarizer;
pub mod local_asr;
pub mod local_diarizer;

use call_recorder_core::align::SpeakerSegment;
use serde_json::Value;
use std::time::Duration;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum BackendError {
    #[error("http error: {0}")]
    Http(#[from] reqwest::Error),

    #[error("server returned HTTP {status}: {body}")]
    HttpStatus { status: u16, body: String },

    #[error("json error: {0}")]
    Json(#[from] serde_json::Error),

    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("core error: {0}")]
    Core(#[from] call_recorder_core::CoreError),

    #[error("backend error: {0}")]
    Other(String),
}

pub type Result<T, E = BackendError> = std::result::Result<T, E>;

#[derive(Debug, Clone)]
pub struct TranscribeOptions {
    pub language: String,
    pub vad: bool,
    pub temperature: f32,
    pub timeout: Duration,
    pub prompt: Option<String>,
}

impl Default for TranscribeOptions {
    fn default() -> Self {
        Self {
            language: "en".into(),
            vad: false,
            temperature: 0.0,
            timeout: Duration::from_secs(60),
            prompt: None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct AsrResponse {
    pub raw_json: String,
    pub parsed: Value,
}

pub trait AsrBackend: Send + Sync {
    /// Transcribe a 16 kHz mono WAV byte buffer and return raw + parsed verbose_json.
    fn transcribe_wav(&self, wav_bytes: &[u8], opts: &TranscribeOptions) -> Result<AsrResponse>;
}

#[derive(Debug, Clone)]
pub struct DiarizeResponse {
    pub raw_json: String,
    pub segments: Vec<SpeakerSegment>,
}

pub trait DiarizerBackend: Send + Sync {
    /// Diarize a 16 kHz mono WAV file path and return normalized speaker segments.
    fn diarize_wav(
        &self,
        wav_path: &std::path::Path,
        model: &str,
        timeout: Duration,
    ) -> Result<DiarizeResponse>;
}
