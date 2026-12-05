//! Silero VAD v5.1.2 ONNX inference via `ort` (`load-dynamic`, `pkgs.onnxruntime`).
//!
//! Operates on 16 kHz mono 16-bit PCM using 512-sample (32 ms) frames with 64 samples
//! of left context (`[1, 576]` input tensor) and recurrent LSTM state (`[2, 1, 128]`),
//! resetting recurrent state cleanly for each independent clip.

use crate::{SpeechSpan, VadDetector, VadError};
use call_recorder_core::wav::SAMPLE_RATE;
use ort::session::Session;
use ort::value::Tensor;
use std::path::Path;
use std::sync::{Arc, Mutex, OnceLock};

const WINDOW_SAMPLES: usize = 512; // 32 ms at 16 kHz
const CONTEXT_SAMPLES: usize = 64; // 4 ms context prefix required by Silero VAD v5
const INPUT_LEN: usize = CONTEXT_SAMPLES + WINDOW_SAMPLES; // 576
const STATE_LEN: usize = 2 * 128; // [2, 1, 128]

/// Cached process-wide Silero VAD v5 ONNX session (loaded once on first use).
static CACHED_SILERO: OnceLock<Option<Arc<SileroVadOnnx>>> = OnceLock::new();

pub struct SileroVadOnnx {
    session: Mutex<Session>,
    pub speech_threshold: f32,
    pub neg_threshold: f32,
    pub min_speech_ms: usize,
    pub min_silence_ms: usize,
    pub pad_ms: usize,
}

impl SileroVadOnnx {
    /// Load Silero VAD v5 ONNX weights from `model_path`.
    /// Requires `ORT_DYLIB_PATH` (or default dynamic linker search path) to locate `libonnxruntime.so`.
    pub fn from_file(model_path: &Path) -> Result<Self, VadError> {
        if !model_path.is_file() {
            return Err(VadError::Inference(format!(
                "silero vad model not found: {}",
                model_path.display()
            )));
        }
        let session = Session::builder()
            .map_err(|e| VadError::Inference(format!("ort session builder: {e}")))?
            .with_intra_threads(1)
            .map_err(|e| VadError::Inference(format!("ort intra threads: {e}")))?
            .commit_from_file(model_path)
            .map_err(|e| VadError::Inference(format!("load silero onnx: {e}")))?;

        Ok(Self {
            session: Mutex::new(session),
            speech_threshold: 0.50,
            neg_threshold: 0.35,
            min_speech_ms: 250,
            min_silence_ms: 350,
            pad_ms: 200,
        })
    }

    /// Return the process-wide cached Silero VAD v5 session if `RECORD_CALL_SILERO_VAD_MODEL`
    /// points to an existing ONNX model and `libonnxruntime.so` loads cleanly.
    pub fn try_global() -> Option<Arc<Self>> {
        CACHED_SILERO
            .get_or_init(|| {
                let path = std::env::var("RECORD_CALL_SILERO_VAD_MODEL").ok()?;
                if path.is_empty() {
                    return None;
                }
                Self::from_file(Path::new(&path)).ok().map(Arc::new)
            })
            .clone()
    }

    /// Score each 32 ms (512-sample) frame and return speech probabilities in `0.0..=1.0`.
    pub fn frame_probabilities(&self, samples: &[i16]) -> Result<Vec<f32>, VadError> {
        if samples.is_empty() {
            return Ok(Vec::new());
        }
        let mut session = self
            .session
            .lock()
            .map_err(|_| VadError::Inference("silero session mutex poisoned".into()))?;

        let mut state = vec![0.0_f32; STATE_LEN];
        let mut context = [0.0_f32; CONTEXT_SAMPLES];
        let sr_tensor = Tensor::from_array(([1_usize], vec![i64::from(SAMPLE_RATE)]))
            .map_err(|e| VadError::Inference(format!("sr tensor: {e}")))?;

        let num_frames = samples.len().div_ceil(WINDOW_SAMPLES);
        let mut probs = Vec::with_capacity(num_frames);

        for chunk in samples.chunks(WINDOW_SAMPLES) {
            let mut input_buf = vec![0.0_f32; INPUT_LEN];
            input_buf[..CONTEXT_SAMPLES].copy_from_slice(&context);
            for (i, &s) in chunk.iter().enumerate() {
                input_buf[CONTEXT_SAMPLES + i] = f32::from(s) / 32768.0;
            }
            // Update 64-sample context tail for next frame.
            context.copy_from_slice(&input_buf[INPUT_LEN - CONTEXT_SAMPLES..]);

            let input_tensor = Tensor::from_array(([1_usize, INPUT_LEN], input_buf))
                .map_err(|e| VadError::Inference(format!("input tensor: {e}")))?;
            let state_tensor = Tensor::from_array(([2_usize, 1_usize, 128_usize], state))
                .map_err(|e| VadError::Inference(format!("state tensor: {e}")))?;

            let outputs = session
                .run(ort::inputs![
                    "input" => input_tensor,
                    "state" => state_tensor,
                    "sr" => &sr_tensor,
                ])
                .map_err(|e| VadError::Inference(format!("silero run: {e}")))?;

            let (_, out_slice) = outputs["output"]
                .try_extract_tensor::<f32>()
                .map_err(|e| VadError::Inference(format!("extract output: {e}")))?;
            let prob = out_slice.first().copied().unwrap_or(0.0);
            probs.push(prob);

            let (_, next_state) = outputs["stateN"]
                .try_extract_tensor::<f32>()
                .map_err(|e| VadError::Inference(format!("extract stateN: {e}")))?;
            state = next_state.to_vec();
        }
        Ok(probs)
    }
}

impl VadDetector for SileroVadOnnx {
    fn detect(&self, samples: &[i16]) -> Result<Vec<SpeechSpan>, VadError> {
        let probs = self.frame_probabilities(samples)?;
        if probs.is_empty() {
            return Ok(Vec::new());
        }
        let frame_sec = WINDOW_SAMPLES as f64 / f64::from(SAMPLE_RATE); // 0.032 s
        let total_sec = samples.len() as f64 / f64::from(SAMPLE_RATE);
        let min_speech_frames = ((self.min_speech_ms as f64 / 1000.0) / frame_sec)
            .ceil()
            .max(1.0) as usize;
        let min_silence_frames = ((self.min_silence_ms as f64 / 1000.0) / frame_sec)
            .ceil()
            .max(1.0) as usize;
        let pad_sec = self.pad_ms as f64 / 1000.0;

        let mut raw_spans: Vec<(usize, usize)> = Vec::new();
        let mut in_speech = false;
        let mut speech_start = 0usize;
        let mut silence_run = 0usize;

        for (i, &p) in probs.iter().enumerate() {
            if !in_speech {
                if p >= self.speech_threshold {
                    in_speech = true;
                    speech_start = i;
                    silence_run = 0;
                }
            } else if p < self.neg_threshold {
                silence_run += 1;
                if silence_run >= min_silence_frames {
                    let speech_end = i + 1 - silence_run;
                    if speech_end.saturating_sub(speech_start) >= min_speech_frames {
                        raw_spans.push((speech_start, speech_end));
                    }
                    in_speech = false;
                    silence_run = 0;
                }
            } else {
                silence_run = 0;
            }
        }
        if in_speech {
            let speech_end = probs.len().saturating_sub(silence_run);
            if speech_end.saturating_sub(speech_start) >= min_speech_frames {
                raw_spans.push((speech_start, speech_end));
            }
        }

        let mut merged: Vec<SpeechSpan> = Vec::new();
        for (sf, ef) in raw_spans {
            let start = (sf as f64 * frame_sec - pad_sec).max(0.0);
            let end = (ef as f64 * frame_sec + pad_sec).min(total_sec);
            if let Some(last) = merged.last_mut()
                && start <= last.end_sec
            {
                last.end_sec = last.end_sec.max(end);
                continue;
            }
            merged.push(SpeechSpan {
                start_sec: start,
                end_sec: end,
            });
        }
        Ok(merged)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn silero_detects_silence_and_real_speech_when_model_present() {
        let Ok(model) = std::env::var("RECORD_CALL_SILERO_VAD_MODEL") else {
            return;
        };
        if model.is_empty() || !Path::new(&model).is_file() {
            return;
        }
        let vad = SileroVadOnnx::from_file(Path::new(&model)).expect("load silero v5.1.2 onnx");
        // 2 seconds of digital silence -> 0 speech spans, low probabilities.
        let silence = vec![0i16; 32_000];
        let sil_probs = vad.frame_probabilities(&silence).unwrap();
        assert!(!sil_probs.is_empty());
        let max_sil = sil_probs.iter().copied().fold(0.0_f32, f32::max);
        assert!(max_sil < 0.25, "silence max prob too high: {max_sil}");
        assert!(vad.detect(&silence).unwrap().is_empty());

        // Real speech smoke check when sample recording exists locally.
        let sample = Path::new(
            "/home/aragao/recordings/calls/20261203-140220-transcribed/chunks/call_000000.wav",
        );
        if sample.is_file() {
            let bytes = std::fs::read(sample).unwrap();
            let pcm = call_recorder_core::wav::read_wav_pcm_bytes(&bytes).unwrap();
            let spans = vad.detect(&pcm).unwrap();
            assert!(
                !spans.is_empty(),
                "expected Silero VAD to detect speech in real call chunk"
            );
        }
    }
}
