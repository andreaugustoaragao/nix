//! Local `whisper-cli` subprocess and HTTP proxy ASR backends.

use crate::http_asr::HttpAsrBackend;
use crate::{AsrBackend, AsrResponse, BackendError, Result, TranscribeOptions};
use call_recorder_core::wav;
use serde_json::{json, Value};
use std::ffi::OsStr;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tempfile::tempdir;

/// Sanitize OpenAI `verbose_json` ASR payloads: fix null language and null out
/// invalid/inverted/back-stepped word timestamps without deleting words from `words[]`.
pub fn sanitize_asr_response(mut value: Value, clip_duration_sec: Option<f64>) -> Value {
    fix_language_field(&mut value);
    let duration = clip_duration_sec.or_else(|| value.get("duration").and_then(Value::as_f64));

    let Some(segments) = value.get_mut("segments").and_then(Value::as_array_mut) else {
        return value;
    };

    let mut prev_valid_end = 0.0_f64;
    for segment in segments {
        let Some(words) = segment.get_mut("words").and_then(Value::as_array_mut) else {
            continue;
        };
        for word in words.iter_mut() {
            let valid = match (
                word.get("start").and_then(Value::as_f64),
                word.get("end").and_then(Value::as_f64),
            ) {
                (Some(start), Some(end))
                    if start.is_finite()
                        && end.is_finite()
                        && start >= 0.0
                        && end >= start
                        && start >= prev_valid_end
                        && duration.is_none_or(|dur| end <= dur + 0.1) =>
                {
                    prev_valid_end = end;
                    true
                }
                _ => false,
            };
            if !valid
                && let Some(obj) = word.as_object_mut()
            {
                obj.insert("start".into(), Value::Null);
                obj.insert("end".into(), Value::Null);
            }
        }
    }
    value
}

fn fix_language_field(value: &mut Value) {
    let needs_default = value
        .get("language")
        .is_none_or(|lang| lang.is_null() || lang.as_str().is_some_and(str::is_empty));
    if needs_default {
        value["language"] = json!("en");
    }
}

/// Invokes `whisper-cli` locally (`-ojf`) and normalizes output to OpenAI `segments` shape.
#[derive(Debug, Clone)]
pub struct SubprocessWhisperCli {
    pub binary: PathBuf,
    pub model: PathBuf,
    pub vad_model: Option<PathBuf>,
}

impl SubprocessWhisperCli {
    pub fn new(
        binary: impl Into<PathBuf>,
        model: impl Into<PathBuf>,
        vad_model: Option<PathBuf>,
    ) -> Self {
        Self {
            binary: binary.into(),
            model: model.into(),
            vad_model,
        }
    }
}

impl AsrBackend for SubprocessWhisperCli {
    fn transcribe_wav(&self, wav_bytes: &[u8], opts: &TranscribeOptions) -> Result<AsrResponse> {
        let dir = tempdir().map_err(BackendError::Io)?;
        let wav_path = dir.path().join("clip.wav");
        std::fs::write(&wav_path, wav_bytes)?;
        let out_prefix = dir.path().join("out");

        let mut cmd = Command::new(&self.binary);
        cmd.stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .arg("-m")
            .arg(&self.model)
            .arg("-l")
            .arg(&opts.language)
            .arg("-ojf")
            .arg("-of")
            .arg(&out_prefix)
            .arg("-f")
            .arg(&wav_path);

        if opts.vad
            && let Some(vad_model) = &self.vad_model
        {
            cmd.arg("--vad").arg("--vad-model").arg(vad_model);
        }

        let status = cmd.status()?;
        if !status.success() {
            return Err(BackendError::Other(format!(
                "whisper-cli exited with {status}"
            )));
        }

        let json_path = find_whisper_json_output(dir.path(), &out_prefix)?;
        let raw = std::fs::read_to_string(&json_path)?;
        let parsed: Value = serde_json::from_str(&raw)?;
        let normalized = normalize_whisper_cli_json(parsed);
        let raw_json = serde_json::to_string(&normalized)?;
        Ok(AsrResponse {
            raw_json,
            parsed: normalized,
        })
    }
}

fn find_whisper_json_output(dir: &Path, out_prefix: &Path) -> Result<PathBuf> {
    let expected = out_prefix.with_extension("json");
    if expected.is_file() {
        return Ok(expected);
    }
    let stem = out_prefix
        .file_name()
        .and_then(OsStr::to_str)
        .unwrap_or("out");
    let alt = dir.join(format!("{stem}.json"));
    if alt.is_file() {
        return Ok(alt);
    }
    Err(BackendError::Other(
        "whisper-cli did not emit JSON output".into(),
    ))
}

fn normalize_whisper_cli_json(mut value: Value) -> Value {
    if value.get("segments").and_then(Value::as_array).is_some() {
        fix_language_field(&mut value);
        return value;
    }
    let Some(transcription) = value.get("transcription").and_then(Value::as_array) else {
        fix_language_field(&mut value);
        return value;
    };

    let mut segments = Vec::with_capacity(transcription.len());
    for (idx, seg) in transcription.iter().enumerate() {
        let mut text = String::new();
        let mut words = Vec::new();
        if let Some(tokens) = seg.get("tokens").and_then(Value::as_array) {
            for tok in tokens {
                let Some(token_text) = tok.get("text").and_then(Value::as_str) else {
                    continue;
                };
                if token_text.starts_with("[_") {
                    continue;
                }
                let (start, end) = match tok.get("offsets") {
                    Some(offs) => {
                        let from = offs.get("from").and_then(Value::as_f64).unwrap_or(0.0) / 1000.0;
                        let to = offs.get("to").and_then(Value::as_f64).unwrap_or(from) / 1000.0;
                        (from, to)
                    }
                    None => (0.0, 0.0),
                };
                text.push_str(token_text);
                words.push(json!({
                    "word": token_text,
                    "start": start,
                    "end": end,
                }));
            }
        }
        let (start, end) = segment_bounds(&words);
        segments.push(json!({
            "id": idx,
            "start": start,
            "end": end,
            "text": text,
            "words": words,
        }));
    }
    value["segments"] = Value::Array(segments);
    if let Some(obj) = value.as_object_mut() {
        obj.remove("transcription");
    }
    fix_language_field(&mut value);
    value
}

fn segment_bounds(words: &[Value]) -> (f64, f64) {
    let mut start = f64::INFINITY;
    let mut end = 0.0_f64;
    for w in words {
        if let Some(s) = w.get("start").and_then(Value::as_f64) {
            start = start.min(s);
        }
        if let Some(e) = w.get("end").and_then(Value::as_f64) {
            end = end.max(e);
        }
    }
    if !start.is_finite() {
        (0.0, end)
    } else {
        (start, end)
    }
}

/// Proxies to an upstream HTTP ASR server with optional client-side VAD and response sanitization.
#[derive(Debug, Clone)]
pub struct ProxyAsrBackend {
    inner: HttpAsrBackend,
    pub enable_local_vad: bool,
}

impl ProxyAsrBackend {
    pub fn new(inner: HttpAsrBackend, enable_local_vad: bool) -> Self {
        Self {
            inner,
            enable_local_vad,
        }
    }
}

impl AsrBackend for ProxyAsrBackend {
    fn transcribe_wav(&self, wav_bytes: &[u8], opts: &TranscribeOptions) -> Result<AsrResponse> {
        let duration = wav_duration_secs(wav_bytes)?;
        if self.enable_local_vad && opts.vad && !wav_has_speech(wav_bytes)? {
            return empty_verbose_json(&opts.language, duration);
        }
        let resp = self.inner.transcribe_wav(wav_bytes, opts)?;
        let parsed = sanitize_asr_response(resp.parsed, Some(duration));
        let raw_json = serde_json::to_string(&parsed)?;
        Ok(AsrResponse { raw_json, parsed })
    }
}

fn wav_duration_secs(wav_bytes: &[u8]) -> Result<f64> {
    let spec = wav::inspect_wav_bytes(wav_bytes)?;
    Ok(spec.duration_secs())
}

fn wav_has_speech(wav_bytes: &[u8]) -> Result<bool> {
    wav::has_audio_activity_bytes(wav_bytes).map_err(BackendError::Core)
}

fn empty_verbose_json(language: &str, duration: f64) -> Result<AsrResponse> {
    let parsed = json!({
        "task": "transcribe",
        "language": language,
        "duration": duration,
        "text": "",
        "segments": [],
    });
    let raw_json = serde_json::to_string(&parsed)?;
    Ok(AsrResponse {
        raw_json,
        parsed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_strips_inverted_words_and_fixes_language() {
        let input = json!({
            "language": null,
            "duration": 2.0,
            "segments": [{
                "text": "hello world",
                "words": [
                    {"word": "hello", "start": 0.0, "end": 0.4},
                    {"word": "bad", "start": 0.5, "end": 0.4},
                    {"word": "world", "start": 0.3, "end": 0.9},
                    {"word": "ok", "start": 1.0, "end": 1.2},
                ]
            }]
        });
        let out = sanitize_asr_response(input, Some(2.0));
        assert_eq!(out["language"], "en");
        let words = out["segments"][0]["words"].as_array().unwrap();
        assert_eq!(words.len(), 4);
        assert_eq!(words[0]["word"], "hello");
        assert_eq!(words[0]["start"], 0.0);
        assert_eq!(words[1]["word"], "bad");
        assert!(words[1]["start"].is_null() && words[1]["end"].is_null());
        assert_eq!(words[2]["word"], "world");
        assert!(words[2]["start"].is_null() && words[2]["end"].is_null());
        assert_eq!(words[3]["word"], "ok");
        assert_eq!(words[3]["start"], 1.0);
    }

    #[test]
    fn normalizes_whisper_cli_transcription_shape() {
        let input = json!({
            "transcription": [{
                "tokens": [
                    {"text": "hi", "offsets": {"from": 0, "to": 200}}
                ]
            }]
        });
        let out = normalize_whisper_cli_json(input);
        let seg = &out["segments"][0];
        assert_eq!(seg["text"], "hi");
        assert_eq!(seg["words"][0]["start"], 0.0);
        assert_eq!(seg["words"][0]["end"], 0.2);
    }

    #[test]
    fn silence_pcm_has_no_speech_activity() {
        let samples = vec![0i16; wav::SAMPLE_RATE as usize];
        let bytes: Vec<u8> = samples.iter().flat_map(|s| s.to_le_bytes()).collect();
        let wav = wav::encode_pcm_bytes_wav(&bytes).unwrap();
        assert!(!wav_has_speech(&wav).unwrap());
    }
}