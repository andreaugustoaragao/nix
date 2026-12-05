//! Cross-channel acoustic echo / speaker-to-mic bleed detection & opt-in suppression.
//!
//! Compares synchronized 16 kHz mono `mic` and `call` PCM slices across realistic
//! loopback + room playback lags (`0..150 ms`). Only suppresses a `mic` frame when:
//! 1. `call` has active speech energy,
//! 2. normalized cross-correlation at the detected loopback lag is >= 0.72, and
//! 3. `mic` energy does not indicate simultaneous near-end double-talk.
//!
//! Raw fragments on disk are NEVER modified; suppression runs strictly on the
//! transient in-memory `mic` buffer sent to ASR when opted in.

use call_recorder_core::wav::SAMPLE_RATE;

const FRAME_SAMPLES: usize = (SAMPLE_RATE as usize * 30) / 1000; // 480 samples (30ms)
const MAX_LAG_SAMPLES: usize = (SAMPLE_RATE as usize * 150) / 1000; // 2400 samples (150ms)
const LAG_STEP_SAMPLES: usize = 32; // 2ms grid
const CALL_ACTIVE_RMS: f64 = 120.0;
const MIN_CORR: f64 = 0.72;
const DOUBLE_TALK_HEADROOM: f64 = 2.0; // +6 dB above estimated echo = preserve user speech

#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BleedReport {
    pub frames_total: usize,
    pub frames_suppressed: usize,
    pub best_lag_samples: usize,
    pub estimated_gain: f64,
}

/// Detect dominant loopback lag (`0..150ms`) and suppress purely correlated far-end
/// echo frames on `mic_pcm` in place while preserving near-end speech and double-talk.
pub fn suppress_mic_bleed(mic_pcm: &mut [i16], call_pcm: &[i16]) -> BleedReport {
    let n = mic_pcm.len().min(call_pcm.len());
    let frames_total = n / FRAME_SAMPLES;
    if frames_total == 0 {
        return BleedReport {
            frames_total: 0,
            frames_suppressed: 0,
            best_lag_samples: 0,
            estimated_gain: 0.0,
        };
    }

    // 1. Estimate global loopback lag across the window using coarse 2ms grid.
    let mut best_lag = 0usize;
    let mut best_corr = 0.0_f64;
    let mut best_gain = 0.0_f64;

    for lag in (0..=MAX_LAG_SAMPLES.min(n / 2)).step_by(LAG_STEP_SAMPLES) {
        let len = n - lag;
        let (mut dot, mut call_sq, mut mic_sq) = (0.0_f64, 0.0_f64, 0.0_f64);
        // Subsample by 4 (4 kHz) for fast lag search.
        for i in (0..len).step_by(4) {
            let c = f64::from(call_pcm[i]);
            let m = f64::from(mic_pcm[i + lag]);
            dot += c * m;
            call_sq += c * c;
            mic_sq += m * m;
        }
        if call_sq < 1e6 || mic_sq < 1e5 {
            continue;
        }
        let corr = dot.abs() / (call_sq.sqrt() * mic_sq.sqrt());
        if corr > best_corr {
            best_corr = corr;
            best_lag = lag;
            best_gain = dot.abs() / call_sq;
        }
    }

    if best_corr < MIN_CORR * 0.7 || best_gain <= 0.0 {
        return BleedReport {
            frames_total,
            frames_suppressed: 0,
            best_lag_samples: best_lag,
            estimated_gain: best_gain,
        };
    }

    // 2. Frame-by-frame echo vs double-talk gating at `best_lag`.
    let mut suppressed = 0usize;
    for f_idx in 0..frames_total {
        let m_start = f_idx * FRAME_SAMPLES;
        let m_end = m_start + FRAME_SAMPLES;
        if m_start < best_lag {
            continue;
        }
        let c_start = m_start - best_lag;
        let c_end = c_start + FRAME_SAMPLES;
        if c_end > call_pcm.len() || m_end > mic_pcm.len() {
            break;
        }
        let (mut dot, mut call_sq, mut mic_sq) = (0.0_f64, 0.0_f64, 0.0_f64);
        for k in 0..FRAME_SAMPLES {
            let c = f64::from(call_pcm[c_start + k]);
            let m = f64::from(mic_pcm[m_start + k]);
            dot += c * m;
            call_sq += c * c;
            mic_sq += m * m;
        }
        let call_rms = (call_sq / FRAME_SAMPLES as f64).sqrt();
        if call_rms < CALL_ACTIVE_RMS || mic_sq < 1.0 {
            continue;
        }
        let mic_rms = (mic_sq / FRAME_SAMPLES as f64).sqrt();
        let frame_corr = dot.abs() / (call_sq.sqrt() * mic_sq.sqrt());
        let expected_echo_rms = (best_gain * call_rms).max(1.0);
        if frame_corr >= MIN_CORR && mic_rms <= expected_echo_rms * DOUBLE_TALK_HEADROOM {
            mic_pcm[m_start..m_end].fill(0);
            suppressed += 1;
        }
    }

    BleedReport {
        frames_total,
        frames_suppressed: suppressed,
        best_lag_samples: best_lag,
        estimated_gain: best_gain,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine_wave(len: usize, freq_hz: f64, amp: f64) -> Vec<i16> {
        (0..len)
            .map(|i| {
                let t = i as f64 / f64::from(SAMPLE_RATE);
                (amp * (2.0 * std::f64::consts::PI * freq_hz * t).sin()) as i16
            })
            .collect()
    }

    #[test]
    fn suppresses_pure_delayed_echo_and_preserves_double_talk() {
        let len = SAMPLE_RATE as usize * 2;
        let lag = (SAMPLE_RATE as usize * 64) / 1000; // 64ms loopback lag (multiple of 2ms grid)
        let call = sine_wave(len, 440.0, 8000.0);

        // Case 1: pure delayed echo on mic (0.35x gain) -> should suppress cleanly.
        let mut mic_echo = vec![0i16; len];
        for i in lag..len {
            mic_echo[i] = (f64::from(call[i - lag]) * 0.35) as i16;
        }
        let rep = suppress_mic_bleed(&mut mic_echo, &call);
        assert_eq!(rep.best_lag_samples, lag);
        assert!(
            rep.frames_suppressed > rep.frames_total * 8 / 10,
            "expected echo suppression, got {rep:?}"
        );

        // Case 2: near-end user speaks loudly (independent 997 Hz tone) over far-end -> preserve!
        let user_voice = sine_wave(len, 997.0, 9000.0);
        let mut mic_double = vec![0i16; len];
        for i in lag..len {
            let mixed = f64::from(call[i - lag]) * 0.25 + f64::from(user_voice[i]);
            mic_double[i] = mixed.clamp(f64::from(i16::MIN), f64::from(i16::MAX)) as i16;
        }
        let rep2 = suppress_mic_bleed(&mut mic_double, &call);
        assert_eq!(
            rep2.frames_suppressed, 0,
            "double-talk must never be suppressed: {rep2:?}"
        );
    }
}
