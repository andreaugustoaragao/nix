use crate::sanitize::sanitize_asr_response;
use crate::ServerState;
use axum::body::Body;
use axum::extract::{FromRequest, Multipart, State};
use axum::http::{header, Request, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use call_recorder_backends::BackendError;
use call_recorder_backends::TranscribeOptions;
use call_recorder_core::wav::{self, WavSpec};
use call_recorder_vad::active_vad_detector;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tempfile::NamedTempFile;
use tokio::sync::{SemaphorePermit};

pub async fn health(State(state): State<Arc<ServerState>>) -> impl IntoResponse {
    Json(json!({
        "status": "ok",
        "asr": {
            "configured": state.asr.is_some(),
            "backend": state.asr_backend_name,
        },
        "diarizer": {
            "configured": state.diarizer.is_some(),
            "backend": state.diarizer_backend_name,
        },
    }))
}

pub async fn transcribe(State(state): State<Arc<ServerState>>, mut multipart: Multipart) -> Response {
    if state.asr.is_none() {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"error": "asr_unconfigured"})),
        )
            .into_response();
    }

    let mut wav_bytes: Option<Vec<u8>> = None;
    let mut language = "en".to_string();
    let mut vad = false;
    let mut temperature = 0.0_f32;

    while let Ok(Some(field)) = multipart.next_field().await {
        let name = field.name().unwrap_or("").to_string();
        match name.as_str() {
            "file" => {
                let data = match field.bytes().await {
                    Ok(b) => b,
                    Err(_) => {
                        return (
                            StatusCode::BAD_REQUEST,
                            Json(json!({"error": "invalid_multipart"})),
                        )
                            .into_response();
                    }
                };
                if data.len() > state.max_asr_bytes {
                    return (
                        StatusCode::PAYLOAD_TOO_LARGE,
                        Json(json!({"error": "audio_too_large"})),
                    )
                        .into_response();
                }
                wav_bytes = Some(data.to_vec());
            }
            "language" => {
                if let Ok(text) = field.text().await
                    && !text.is_empty()
                {
                    language = text;
                }
            }
            "vad" => {
                if let Ok(text) = field.text().await {
                    vad = matches!(text.as_str(), "true" | "1" | "yes");
                }
            }
            "temperature" => {
                if let Ok(text) = field.text().await
                    && let Ok(v) = text.parse::<f32>()
                {
                    temperature = v;
                }
            }
            _ => {}
        }
    }

    let Some(wav_bytes) = wav_bytes else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "missing_file"})),
        )
            .into_response();
    };

    let spec = match validate_wav_bytes(&wav_bytes) {
        Ok(s) => s,
        Err(message) => {
            return (
                StatusCode::UNPROCESSABLE_ENTITY,
                Json(json!({"error": message})),
            )
                .into_response();
        }
    };

    let duration = spec.duration_secs();
    if state.enable_local_vad && vad {
        let pcm = match read_pcm_from_validated_wav(&wav_bytes, spec) {
            Ok(p) => p,
            Err(message) => {
                return (
                    StatusCode::UNPROCESSABLE_ENTITY,
                    Json(json!({"error": message})),
                )
                    .into_response();
            }
        };
        let (vad_detector, _) = active_vad_detector();
        let spans = match vad_detector.detect(&pcm) {
            Ok(s) => s,
            Err(e) => {
                return (
                    StatusCode::INTERNAL_SERVER_ERROR,
                    Json(json!({"error": e.to_string()})),
                )
                    .into_response();
            }
        };
        if spans.is_empty() {
            return Json(json!({
                "task": "transcribe",
                "language": language,
                "duration": duration,
                "text": "",
                "segments": [],
            }))
            .into_response();
        }
    }

    let backend = Arc::clone(state.asr.as_ref().unwrap());
    let opts = TranscribeOptions {
        language,
        vad,
        temperature,
        timeout: Duration::from_secs(120),
        prompt: None,
    };

    let transcript = tokio::task::spawn_blocking(move || {
        backend.transcribe_wav(&wav_bytes, &opts)
    })
    .await;

    match transcript {
        Ok(Ok(resp)) => {
            let mut parsed = sanitize_asr_response(resp.parsed, Some(duration));
            if let Some(obj) = parsed.as_object_mut() {
                obj.entry("duration".to_string())
                    .or_insert(json!(duration));
            }
            Json(parsed).into_response()
        }
        Ok(Err(BackendError::HttpStatus { status, body })) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({"error": "asr_failed", "upstream_status": status, "detail": body})),
        )
            .into_response(),
        Ok(Err(err)) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({"error": "asr_failed", "detail": err.to_string()})),
        )
            .into_response(),
        Err(join_err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error": join_err.to_string()})),
        )
            .into_response(),
    }
}

pub async fn diarize(State(state): State<Arc<ServerState>>, request: Request<Body>) -> Response {
    if state.diarizer.is_none() {
        return (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"error": "diarizer_unconfigured"})),
        )
            .into_response();
    }

    let permit = match state.diarize_semaphore.try_acquire() {
        Ok(p) => p,
        Err(_) => {
            return (
                StatusCode::SERVICE_UNAVAILABLE,
                Json(json!({"error": "worker_busy"})),
            )
                .into_response();
        }
    };

    let content_type = request
        .headers()
        .get(header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    let mime = content_type.split(';').next().unwrap_or("").trim();

    if mime == "audio/wav" {
        diarize_raw_wav(state.clone(), request, permit).await
    } else if mime.starts_with("multipart/form-data") {
        diarize_multipart(state.clone(), request, permit).await
    } else {
        (
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            Json(json!({"error": "wav_required"})),
        )
            .into_response()
    }
}

async fn diarize_raw_wav(
    state: Arc<ServerState>,
    request: Request<Body>,
    permit: SemaphorePermit<'_>,
) -> Response {
    let _permit = permit;
    let headers = request.headers().clone();
    if headers.contains_key(header::TRANSFER_ENCODING) {
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({"error": "invalid_audio_size"})),
        )
            .into_response();
    }
    let size = headers
        .get(header::CONTENT_LENGTH)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.parse::<usize>().ok())
        .unwrap_or(0);
    if !(44..=state.max_diarize_bytes).contains(&size) {
        return (
            StatusCode::PAYLOAD_TOO_LARGE,
            Json(json!({"error": "invalid_audio_size"})),
        )
            .into_response();
    }

    let body = match axum::body::to_bytes(request.into_body(), state.max_diarize_bytes + 1).await
    {
        Ok(b) => b,
        Err(_) => {
            return (
                StatusCode::PAYLOAD_TOO_LARGE,
                Json(json!({"error": "invalid_audio_size"})),
            )
                .into_response();
        }
    };
    if body.len() != size {
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({"error": "invalid_audio_or_result"})),
        )
            .into_response();
    }

    run_diarize_on_wav_bytes(state, &body, "").await
}

async fn diarize_multipart(
    state: Arc<ServerState>,
    request: Request<Body>,
    permit: SemaphorePermit<'_>,
) -> Response {
    let _permit = permit;
    let mut multipart = match Multipart::from_request(request, &()).await {
        Ok(m) => m,
        Err(rejection) => return rejection.into_response(),
    };

    let mut wav_bytes: Option<Vec<u8>> = None;
    let mut model = String::new();
    while let Ok(Some(field)) = multipart.next_field().await {
        let name = field.name().unwrap_or("").to_string();
        match name.as_str() {
            "file" => {
                let data = match field.bytes().await {
                    Ok(b) => b,
                    Err(_) => {
                        return (
                            StatusCode::BAD_REQUEST,
                            Json(json!({"error": "invalid_multipart"})),
                        )
                            .into_response();
                    }
                };
                if data.len() > state.max_diarize_bytes {
                    return (
                        StatusCode::PAYLOAD_TOO_LARGE,
                        Json(json!({"error": "invalid_audio_size"})),
                    )
                        .into_response();
                }
                wav_bytes = Some(data.to_vec());
            }
            "model" => {
                if let Ok(text) = field.text().await {
                    model = text;
                }
            }
            _ => {}
        }
    }

    let Some(wav_bytes) = wav_bytes else {
        return (
            StatusCode::BAD_REQUEST,
            Json(json!({"error": "missing_file"})),
        )
            .into_response();
    };

    run_diarize_on_wav_bytes(state, &wav_bytes, &model).await
}

async fn run_diarize_on_wav_bytes(
    state: Arc<ServerState>,
    wav_bytes: &[u8],
    model: &str,
) -> Response {
    if let Err(message) = validate_wav_bytes(wav_bytes) {
        return (
            StatusCode::UNPROCESSABLE_ENTITY,
            Json(json!({"error": message})),
        )
            .into_response();
    }

    let mut tmp = match NamedTempFile::new() {
        Ok(t) => t,
        Err(err) => {
            return (
                StatusCode::INTERNAL_SERVER_ERROR,
                Json(json!({"error": err.to_string()})),
            )
                .into_response();
        }
    };
    if let Err(err) = std::io::Write::write_all(&mut tmp, wav_bytes) {
        return (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error": err.to_string()})),
        )
            .into_response();
    }
    let path = tmp.into_temp_path();

    let backend = Arc::clone(state.diarizer.as_ref().unwrap());
    let model = model.to_string();
    let path_buf = path.to_path_buf();
    let timeout = Duration::from_secs(7200);

    let diarized = tokio::task::spawn_blocking(move || {
        backend.diarize_wav(&path_buf, &model, timeout)
    })
    .await;

    match diarized {
        Ok(Ok(resp)) => {
            let parsed: Value = serde_json::from_str(&resp.raw_json).unwrap_or_else(|_| {
                json!({ "speaker_segments": resp.segments })
            });
            if let Some(segs) = parsed.get("speaker_segments") {
                Json(json!({ "speaker_segments": segs })).into_response()
            } else {
                Json(parsed).into_response()
            }
        }
        Ok(Err(BackendError::HttpStatus { status, body })) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({"error": "diarization_failed", "upstream_status": status, "detail": body})),
        )
            .into_response(),
        Ok(Err(_)) => (
            StatusCode::BAD_GATEWAY,
            Json(json!({"error": "diarization_failed"})),
        )
            .into_response(),
        Err(join_err) => (
            StatusCode::INTERNAL_SERVER_ERROR,
            Json(json!({"error": join_err.to_string()})),
        )
            .into_response(),
    }
}

fn validate_wav_bytes(wav_bytes: &[u8]) -> Result<WavSpec, &'static str> {
    if wav_bytes.len() < 44 {
        return Err("invalid_audio_or_result");
    }
    let spec = wav::inspect_wav_bytes(wav_bytes).map_err(|_| "invalid_audio_or_result")?;
    if !spec.is_canonical_16k_mono() || spec.num_frames() == 0 {
        return Err("invalid_audio_or_result");
    }
    Ok(spec)
}

fn read_pcm_from_validated_wav(wav_bytes: &[u8], spec: WavSpec) -> Result<Vec<i16>, &'static str> {
    let start = spec.data_offset as usize;
    let end = start + spec.data_bytes as usize;
    if end > wav_bytes.len() {
        return Err("invalid_audio_or_result");
    }
    let pcm_bytes = &wav_bytes[start..end];
    let mut samples = Vec::with_capacity(pcm_bytes.len() / 2);
    for pair in pcm_bytes.as_chunks::<2>().0 {
        samples.push(i16::from_le_bytes([pair[0], pair[1]]));
    }
    Ok(samples)
}