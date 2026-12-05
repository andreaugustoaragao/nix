//! Voice Activity Detection (VAD) trait + pure-Rust RMS energy VAD.
//!
//! Milestone 1 provides the `VadDetector` trait and a deterministic, zero-dependency
//! `EnergyVad` for skipping pure-silence regions without altering original PCM sample
//! offsets. An optional ONNX Silero VAD v5 implementation plugs into the same trait.

pub mod bleed;
pub mod silero;

use call_recorder_core::wav::SAMPLE_RATE;
use std::sync::Arc;
use thiserror::Error;

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SpeechSpan {
    pub start_sec: f64,
    pub end_sec: f64,
}

#[derive(Debug, Error)]
pub enum VadError {
    #[error("vad inference failed: {0}")]
    Inference(String),
}

pub trait VadDetector: Send + Sync {
    /// Detect speech spans in 16 kHz mono 16-bit PCM samples, returning timeline-accurate
    /// `[start_sec, end_sec]` spans in the original PCM clock.
    fn detect(&self, samples: &[i16]) -> Result<Vec<SpeechSpan>, VadError>;
}

/// Pure-Rust adaptive RMS energy VAD (30ms frames, hangover + padding).
#[derive(Debug, Clone)]
pub struct EnergyVad {
    pub rms_threshold: f32,
    pub min_speech_ms: usize,
    pub min_silence_ms: usize,
    pub pad_ms: usize,
}

impl Default for EnergyVad {
    fn default() -> Self {
        Self {
            rms_threshold: 0.008,
            min_speech_ms: 180,
            min_silence_ms: 400,
            pad_ms: 200,
        }
    }
}

impl VadDetector for EnergyVad {
    fn detect(&self, samples: &[i16]) -> Result<Vec<SpeechSpan>, VadError> {
        if samples.is_empty() {
            return Ok(Vec::new());
        }
        let frame_ms = 30usize;
        let frame_len = (SAMPLE_RATE as usize * frame_ms) / 1000; // 480 samples
        let total_sec = samples.len() as f64 / f64::from(SAMPLE_RATE);
        let min_speech_frames = (self.min_speech_ms / frame_ms).max(1);
        let min_silence_frames = (self.min_silence_ms / frame_ms).max(1);
        let pad_sec = self.pad_ms as f64 / 1000.0;

        let mut active = Vec::with_capacity(samples.len() / frame_len + 1);
        for chunk in samples.chunks(frame_len) {
            let energy: f64 = chunk
                .iter()
                .map(|&s| {
                    let f = f64::from(s) / 32768.0;
                    f * f
                })
                .sum();
            let rms = (energy / chunk.len() as f64).sqrt() as f32;
            active.push(rms >= self.rms_threshold);
        }

        let mut raw_spans: Vec<(usize, usize)> = Vec::new();
        let mut in_speech = false;
        let mut speech_start = 0usize;
        let mut silence_run = 0usize;

        for (i, &is_voice) in active.iter().enumerate() {
            if is_voice {
                if !in_speech {
                    in_speech = true;
                    speech_start = i;
                }
                silence_run = 0;
            } else if in_speech {
                silence_run += 1;
                if silence_run >= min_silence_frames {
                    let speech_end = i + 1 - silence_run;
                    if speech_end.saturating_sub(speech_start) >= min_speech_frames {
                        raw_spans.push((speech_start, speech_end));
                    }
                    in_speech = false;
                    silence_run = 0;
                }
            }
        }
        if in_speech {
            let speech_end = active.len().saturating_sub(silence_run);
            if speech_end.saturating_sub(speech_start) >= min_speech_frames {
                raw_spans.push((speech_start, speech_end));
            }
        }

        let mut merged: Vec<SpeechSpan> = Vec::new();
        for (sf, ef) in raw_spans {
            let start = ((sf * frame_ms) as f64 / 1000.0 - pad_sec).max(0.0);
            let end = ((ef * frame_ms) as f64 / 1000.0 + pad_sec).min(total_sec);
            if let Some(last) = merged.last_mut()
                && start <= last.end_sec {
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

/// Zero-mask non-speech samples in-place while preserving exact original sample offsets.
pub fn mask_silence_in_place(samples: &mut [i16], spans: &[SpeechSpan]) {
    if spans.is_empty() {
        samples.fill(0);
        return;
    }
    let mut cursor = 0usize;
    for span in spans {
        let s = ((span.start_sec * f64::from(SAMPLE_RATE)).floor().max(0.0) as usize)
            .min(samples.len());
        let e = ((span.end_sec * f64::from(SAMPLE_RATE)).ceil().max(0.0) as usize)
            .min(samples.len());
        if s > cursor {
            samples[cursor..s].fill(0);
        }
        cursor = cursor.max(e);
    }
    if cursor < samples.len() {
        samples[cursor..].fill(0);
    }
}

/// Return the active VAD detector: cached Silero VAD v5 ONNX when
/// `RECORD_CALL_SILERO_VAD_MODEL` is configured and loadable, else `EnergyVad`.
/// Returns `(detector, is_silero)`.
pub fn active_vad_detector() -> (Arc<dyn VadDetector>, bool) {
    if let Some(silero) = silero::SileroVadOnnx::try_global() {
        (silero, true)
    } else {
        (Arc::new(EnergyVad::default()), false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_tone_and_ignores_silence() {
        let mut pcm = vec![0i16; 16_000 * 4];
        // 1.0s..2.0s active tone
        for s in &mut pcm[16_000..32_000] {
            *s = 4000;
        }
        let spans = EnergyVad::default().detect(&pcm).unwrap();
        assert_eq!(spans.len(), 1);
        assert!(spans[0].start_sec <= 1.0);
        assert!(spans[0].end_sec >= 2.0);
    }
}
