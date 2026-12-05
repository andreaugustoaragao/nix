//! Local subprocess diarization backends (FluidAudio worker + sherpa-onnx CLI).

use crate::{BackendError, DiarizeResponse, DiarizerBackend, Result};
use call_recorder_core::align::normalize_diarization_response;
use serde_json::json;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::Duration;
use tempfile::tempdir;

const MAX_WORKER_JSON_BYTES: u64 = 16 * 1024 * 1024;

/// FluidAudio offline worker contract: `<worker> <audio.wav> <output.json>`.
#[derive(Debug, Clone)]
pub struct SubprocessFluidAudioDiarizer {
    pub worker: PathBuf,
}

impl SubprocessFluidAudioDiarizer {
    pub fn new(worker: impl Into<PathBuf>) -> Self {
        Self {
            worker: worker.into(),
        }
    }
}

impl DiarizerBackend for SubprocessFluidAudioDiarizer {
    fn diarize_wav(
        &self,
        wav_path: &Path,
        _model: &str,
        timeout: Duration,
    ) -> Result<DiarizeResponse> {
        let dir = tempdir().map_err(BackendError::Io)?;
        let output = dir.path().join("result.json");
        let status = Command::new(&self.worker)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .arg(wav_path)
            .arg(&output)
            .status()
            .map_err(BackendError::Io)?;
        if !status.success() {
            return Err(BackendError::Other(
                "fluidaudio worker exited with failure".into(),
            ));
        }
        let _ = timeout;
        let meta = std::fs::metadata(&output)?;
        if meta.len() > MAX_WORKER_JSON_BYTES {
            return Err(BackendError::Other("oversized diarization result".into()));
        }
        let raw_json = std::fs::read_to_string(&output)?;
        let segments = normalize_diarization_response(&raw_json)?;
        Ok(DiarizeResponse { raw_json, segments })
    }
}

fn parse_sherpa_line(line: &str) -> Option<(f64, f64, String)> {
    let (left, speaker) = line.rsplit_once(' ')?;
    if !speaker.starts_with("speaker_") {
        return None;
    }
    let id = &speaker[8..];
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let (start_s, end_s) = left.split_once(" -- ")?;
    let start: f64 = start_s.parse().ok()?;
    let end: f64 = end_s.parse().ok()?;
    Some((start, end, speaker.to_string()))
}

/// Parses sherpa-onnx offline speaker diarization stdout into `speaker_segments` JSON.
#[derive(Debug, Clone)]
pub struct SubprocessSherpaOnnxDiarizer {
    pub binary: PathBuf,
    pub pyannote_model: PathBuf,
    pub embedding_model: PathBuf,
    pub segmentation_threads: u32,
    pub embedding_threads: u32,
}

impl SubprocessSherpaOnnxDiarizer {
    pub fn new(
        binary: impl Into<PathBuf>,
        pyannote_model: impl Into<PathBuf>,
        embedding_model: impl Into<PathBuf>,
    ) -> Self {
        Self {
            binary: binary.into(),
            pyannote_model: pyannote_model.into(),
            embedding_model: embedding_model.into(),
            segmentation_threads: 4,
            embedding_threads: 4,
        }
    }
}

impl DiarizerBackend for SubprocessSherpaOnnxDiarizer {
    fn diarize_wav(
        &self,
        wav_path: &Path,
        _model: &str,
        timeout: Duration,
    ) -> Result<DiarizeResponse> {
        let output = Command::new(&self.binary)
            .stdin(Stdio::null())
            .arg(format!(
                "--segmentation.pyannote-model={}",
                self.pyannote_model.display()
            ))
            .arg(format!("--embedding.model={}", self.embedding_model.display()))
            .arg(format!(
                "--segmentation.num-threads={}",
                self.segmentation_threads
            ))
            .arg(format!(
                "--embedding.num-threads={}",
                self.embedding_threads
            ))
            .arg(wav_path)
            .output()
            .map_err(BackendError::Io)?;
        let _ = timeout;
        if !output.status.success() {
            return Err(BackendError::Other(
                "sherpa-onnx diarization exited with failure".into(),
            ));
        }
        let stdout = String::from_utf8_lossy(&output.stdout);
        let mut speaker_segments = Vec::new();
        for line in stdout.lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            let Some((start, end, speaker)) = parse_sherpa_line(line) else {
                continue;
            };
            speaker_segments.push(json!({
                "start": start,
                "end": end,
                "speaker": speaker,
            }));
        }
        if speaker_segments.is_empty() {
            return Err(BackendError::Other(
                "sherpa-onnx produced no speaker segments".into(),
            ));
        }
        let raw_json = serde_json::to_string(&json!({ "speaker_segments": speaker_segments }))?;
        let segments = normalize_diarization_response(&raw_json)?;
        Ok(DiarizeResponse { raw_json, segments })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sherpa_line_parser_matches_record_call_shape() {
        let (start, end, speaker) = parse_sherpa_line("0.12 -- 1.34 speaker_2").unwrap();
        assert_eq!(start, 0.12);
        assert_eq!(end, 1.34);
        assert_eq!(speaker, "speaker_2");
    }
}