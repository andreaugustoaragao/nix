//! Milestone 2 inference server (`call-recorder serve`).

mod routes;
pub mod sanitize;

use axum::routing::{get, post};
use axum::Router;
use call_recorder_backends::{AsrBackend, DiarizerBackend};
use routes::{diarize, health, transcribe};
use std::net::SocketAddr;
use std::sync::Arc;
use thiserror::Error;
use tokio::net::TcpListener;
use tokio::signal;
use tokio::sync::Semaphore;

const DEFAULT_MAX_DIARIZE_BYTES: usize = 512 * 1024 * 1024;
const DEFAULT_MAX_ASR_BYTES: usize = 64 * 1024 * 1024;

#[derive(Clone)]
pub struct ServerConfig {
    pub bind: SocketAddr,
    pub asr: Option<Arc<dyn AsrBackend>>,
    pub diarizer: Option<Arc<dyn DiarizerBackend>>,
    pub asr_backend_name: String,
    pub diarizer_backend_name: String,
    pub enable_local_vad: bool,
    pub max_diarize_bytes: usize,
    pub max_asr_bytes: usize,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            bind: "127.0.0.1:8081".parse().expect("valid default bind"),
            asr: None,
            diarizer: None,
            asr_backend_name: "none".into(),
            diarizer_backend_name: "none".into(),
            enable_local_vad: true,
            max_diarize_bytes: DEFAULT_MAX_DIARIZE_BYTES,
            max_asr_bytes: DEFAULT_MAX_ASR_BYTES,
        }
    }
}

// ServerState holds trait-object backends (`dyn AsrBackend` / `dyn DiarizerBackend`).
pub struct ServerState {
    pub bind: SocketAddr,
    pub asr: Option<Arc<dyn AsrBackend>>,
    pub diarizer: Option<Arc<dyn DiarizerBackend>>,
    pub asr_backend_name: String,
    pub diarizer_backend_name: String,
    pub enable_local_vad: bool,
    pub max_diarize_bytes: usize,
    pub max_asr_bytes: usize,
    pub diarize_semaphore: Arc<Semaphore>,
}

impl ServerState {
    pub fn from_config(config: ServerConfig) -> Self {
        let max_diarize_bytes = if config.max_diarize_bytes == 0 {
            DEFAULT_MAX_DIARIZE_BYTES
        } else {
            config.max_diarize_bytes
        };
        let max_asr_bytes = if config.max_asr_bytes == 0 {
            DEFAULT_MAX_ASR_BYTES
        } else {
            config.max_asr_bytes
        };
        Self {
            bind: config.bind,
            asr: config.asr,
            diarizer: config.diarizer,
            asr_backend_name: config.asr_backend_name,
            diarizer_backend_name: config.diarizer_backend_name,
            enable_local_vad: config.enable_local_vad,
            max_diarize_bytes,
            max_asr_bytes,
            diarize_semaphore: Arc::new(Semaphore::new(1)),
        }
    }
}

#[derive(Debug, Error)]
pub enum ServerError {
    #[error("io error: {0}")]
    Io(#[from] std::io::Error),

    #[error("server error: {0}")]
    Message(String),
}

pub type Result<T, E = ServerError> = std::result::Result<T, E>;

pub fn build_router(state: Arc<ServerState>) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/v1/audio/transcriptions", post(transcribe))
        .route("/v1/audio/diarizations", post(diarize))
        .with_state(state)
}

pub async fn serve(config: ServerConfig) -> Result<()> {
    let state = Arc::new(ServerState::from_config(config));
    let bind = state.bind;
    let router = build_router(Arc::clone(&state));
    let listener = TcpListener::bind(bind).await?;
    axum::serve(listener, router)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .map_err(|err| ServerError::Message(err.to_string()))?;
    Ok(())
}

pub fn run_blocking(config: ServerConfig) -> Result<()> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|err| ServerError::Message(err.to_string()))?;
    runtime.block_on(serve(config))
}

/// Blocking entrypoint alias for CLI integration.
pub fn run(config: ServerConfig) -> Result<()> {
    run_blocking(config)
}

async fn shutdown_signal() {
    let ctrl_c = async {
        signal::ctrl_c()
            .await
            .expect("failed to install Ctrl+C handler");
    };

    #[cfg(unix)]
    let terminate = async {
        signal::unix::signal(signal::unix::SignalKind::terminate())
            .expect("failed to install SIGTERM handler")
            .recv()
            .await;
    };

    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        () = ctrl_c => {},
        () = terminate => {},
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use call_recorder_backends::http_asr::HttpAsrBackend;
    use call_recorder_backends::http_diarizer::HttpDiarizerBackend;
    use call_recorder_backends::{
        AsrResponse, DiarizeResponse, Result as BackendResult, TranscribeOptions,
    };
    use call_recorder_core::align::normalize_diarization_response;
    use call_recorder_core::wav::{self, SAMPLE_RATE};
    use reqwest::multipart;
    use serde_json::{json, Value};
    use std::path::Path;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    fn silence_wav_1s() -> Vec<u8> {
        let samples = vec![0i16; SAMPLE_RATE as usize];
        let pcm: Vec<u8> = samples.iter().flat_map(|s| s.to_le_bytes()).collect();
        wav::encode_pcm_bytes_wav(&pcm).unwrap()
    }

    fn tone_wav_1s() -> Vec<u8> {
        let samples: Vec<i16> = (0..SAMPLE_RATE as usize)
            .map(|i| if i % 1000 < 500 { 4000 } else { -4000 })
            .collect();
        let pcm: Vec<u8> = samples.iter().flat_map(|s| s.to_le_bytes()).collect();
        wav::encode_pcm_bytes_wav(&pcm).unwrap()
    }

    async fn spawn_server(state: ServerState) -> (SocketAddr, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let router = build_router(Arc::new(state));
        let handle = tokio::spawn(async move {
            axum::serve(listener, router).await.unwrap();
        });
        tokio::time::sleep(Duration::from_millis(20)).await;
        (addr, handle)
    }

    #[derive(Clone)]
    struct MockAsr {
        calls: Arc<AtomicUsize>,
        payload: Value,
    }

    impl AsrBackend for MockAsr {
        fn transcribe_wav(
            &self,
            _wav_bytes: &[u8],
            _opts: &TranscribeOptions,
        ) -> BackendResult<AsrResponse> {
            self.calls.fetch_add(1, Ordering::SeqCst);
            let raw_json = serde_json::to_string(&self.payload).unwrap();
            Ok(AsrResponse {
                raw_json,
                parsed: self.payload.clone(),
            })
        }
    }

    #[derive(Clone)]
    struct MockDiarizer {
        delay: Duration,
    }

    impl DiarizerBackend for MockDiarizer {
        fn diarize_wav(
            &self,
            _wav_path: &Path,
            _model: &str,
            _timeout: Duration,
        ) -> BackendResult<DiarizeResponse> {
            if !self.delay.is_zero() {
                std::thread::sleep(self.delay);
            }
            let raw_json = r#"{"speaker_segments":[{"start":0.1,"end":0.3,"speaker":"S1"}]}"#
                .to_string();
            let segments = normalize_diarization_response(&raw_json)?;
            Ok(DiarizeResponse { raw_json, segments })
        }
    }

    fn test_state(asr: Option<Arc<dyn AsrBackend>>, diarizer: Option<Arc<dyn DiarizerBackend>>) -> ServerState {
        ServerState {
            bind: "127.0.0.1:0".parse().unwrap(),
            asr,
            diarizer,
            asr_backend_name: "mock-asr".into(),
            diarizer_backend_name: "mock-diarizer".into(),
            enable_local_vad: true,
            max_diarize_bytes: 8 * 1024 * 1024,
            max_asr_bytes: 8 * 1024 * 1024,
            diarize_semaphore: Arc::new(Semaphore::new(1)),
        }
    }

    #[tokio::test]
    async fn health_reports_backend_configuration() {
        let (addr, handle) = spawn_server(test_state(None, None)).await;
        let resp = reqwest::get(format!("http://{addr}/health"))
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["status"], "ok");
        assert_eq!(body["asr"]["configured"], false);
        handle.abort();
    }

    #[tokio::test]
    async fn transcription_short_circuits_silence_with_local_vad() {
        let calls = Arc::new(AtomicUsize::new(0));
        let asr = Arc::new(MockAsr {
            calls: Arc::clone(&calls),
            payload: json!({"segments": [], "text": "hallucination"}),
        });
        let (addr, handle) = spawn_server(test_state(Some(asr), None)).await;

        let form = multipart::Form::new()
            .part(
                "file",
                multipart::Part::bytes(silence_wav_1s())
                    .file_name("clip.wav")
                    .mime_str("audio/wav")
                    .unwrap(),
            )
            .text("vad", "true")
            .text("language", "en");

        let resp = reqwest::Client::new()
            .post(format!("http://{addr}/v1/audio/transcriptions"))
            .multipart(form)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["text"], "");
        assert_eq!(calls.load(Ordering::SeqCst), 0);
        handle.abort();
    }

    #[tokio::test]
    async fn transcription_sanitizes_inverted_word_timestamps() {
        let asr = Arc::new(MockAsr {
            calls: Arc::new(AtomicUsize::new(0)),
            payload: json!({
                "language": null,
                "duration": 1.0,
                "text": "hello world",
                "segments": [{
                    "text": "hello world",
                    "words": [
                        {"word": "hello", "start": 0.0, "end": 0.3},
                        {"word": "bad", "start": 0.4, "end": 0.2},
                        {"word": "world", "start": 0.2, "end": 0.8}
                    ]
                }]
            }),
        });
        let (addr, handle) = spawn_server(test_state(Some(asr), None)).await;
        let form = multipart::Form::new()
            .part(
                "file",
                multipart::Part::bytes(tone_wav_1s())
                    .file_name("clip.wav")
                    .mime_str("audio/wav")
                    .unwrap(),
            )
            .text("vad", "false")
            .text("language", "en");
        let resp = reqwest::Client::new()
            .post(format!("http://{addr}/v1/audio/transcriptions"))
            .multipart(form)
            .send()
            .await
            .unwrap();
        assert_eq!(resp.status(), 200);
        let body: Value = resp.json().await.unwrap();
        assert_eq!(body["language"], "en");
        let words = body["segments"][0]["words"].as_array().unwrap();
        assert_eq!(words.len(), 3);
        assert_eq!(words[0]["word"], "hello");
        assert_eq!(words[0]["start"], 0.0);
        assert_eq!(words[1]["word"], "bad");
        assert!(words[1]["start"].is_null() && words[1]["end"].is_null());
        assert_eq!(words[2]["word"], "world");
        assert!(words[2]["start"].is_null() && words[2]["end"].is_null());
        handle.abort();
    }

    #[tokio::test]
    async fn transcription_http_asr_client_round_trip_via_spawn_blocking() {
        let asr = Arc::new(MockAsr {
            calls: Arc::new(AtomicUsize::new(0)),
            payload: json!({
                "language": "en",
                "duration": 1.0,
                "text": "ok",
                "segments": [{"text": "ok", "start": 0.0, "end": 0.4}]
            }),
        });
        let (addr, handle) = spawn_server(test_state(Some(asr), None)).await;
        let url = format!("http://{addr}/v1/audio/transcriptions");
        let wav = tone_wav_1s();
        let parsed = tokio::task::spawn_blocking(move || {
            let backend = HttpAsrBackend::new(&url).unwrap();
            let opts = TranscribeOptions::default();
            backend.transcribe_wav(&wav, &opts)
        })
        .await
        .unwrap()
        .unwrap();
        assert_eq!(parsed.parsed["text"], "ok");
        handle.abort();
    }

    #[tokio::test]
    async fn diarization_raw_wav_and_multipart_and_invalid_wav() {
        let diarizer = Arc::new(MockDiarizer {
            delay: Duration::ZERO,
        });
        let (addr, handle) = spawn_server(test_state(None, Some(diarizer))).await;
        let client = reqwest::Client::new();
        let wav = tone_wav_1s();

        let raw = client
            .post(format!("http://{addr}/v1/audio/diarizations"))
            .header("Content-Type", "audio/wav")
            .body(wav.clone())
            .send()
            .await
            .unwrap();
        assert_eq!(raw.status(), 200);
        let body: Value = raw.json().await.unwrap();
        assert_eq!(body["speaker_segments"][0]["speaker"], "S1");

        let mp = multipart::Form::new().part(
            "file",
            multipart::Part::bytes(wav.clone())
                .file_name("session.wav")
                .mime_str("audio/wav")
                .unwrap(),
        );
        let mp_resp = client
            .post(format!("http://{addr}/v1/audio/diarizations"))
            .multipart(mp)
            .send()
            .await
            .unwrap();
        assert_eq!(mp_resp.status(), 200);

        let bad = client
            .post(format!("http://{addr}/v1/audio/diarizations"))
            .header("Content-Type", "audio/wav")
            .body(vec![0u8; 100])
            .send()
            .await
            .unwrap();
        assert_eq!(bad.status(), 422);

        handle.abort();
    }

    #[tokio::test]
    async fn diarization_returns_worker_busy_when_inference_slot_taken() {
        let diarizer = Arc::new(MockDiarizer {
            delay: Duration::from_millis(800),
        });
        let (addr, handle) = spawn_server(test_state(None, Some(diarizer))).await;
        let client = reqwest::Client::new();
        let wav = tone_wav_1s();
        let url = format!("http://{addr}/v1/audio/diarizations");

        let client_bg = client.clone();
        let wav_bg = wav.clone();
        let url_bg = url.clone();
        let slow = tokio::spawn(async move {
            client_bg
                .post(url_bg)
                .header("Content-Type", "audio/wav")
                .body(wav_bg)
                .send()
                .await
        });

        tokio::time::sleep(Duration::from_millis(150)).await;
        let busy = client
            .post(&url)
            .header("Content-Type", "audio/wav")
            .body(wav)
            .send()
            .await
            .unwrap();
        assert_eq!(busy.status(), 503);
        assert_eq!(busy.json::<Value>().await.unwrap()["error"], "worker_busy");
        let _ = slow.await;
        handle.abort();
    }

    #[tokio::test]
    async fn diarization_http_diarizer_client_round_trip() {
        let diarizer = Arc::new(MockDiarizer {
            delay: Duration::ZERO,
        });
        let (addr, handle) = spawn_server(test_state(None, Some(diarizer))).await;
        let url = format!("http://{addr}/v1/audio/diarizations");
        let wav = tone_wav_1s();
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("session.wav");
        std::fs::write(&path, &wav).unwrap();

        let resp = tokio::task::spawn_blocking(move || {
            let backend = HttpDiarizerBackend::new(&url).unwrap();
            backend.diarize_wav(&path, "unused", Duration::from_secs(30))
        })
        .await
        .unwrap()
        .unwrap();
        assert_eq!(resp.segments[0].speaker, "S1");
        handle.abort();
    }
}