//! Overlapping sliding-window ASR merge + audio validation (V1 `mergePy` / session parity).

use crate::error::{CoreError, Result};
use crate::manifest::FragmentRecord;
use crate::wav::{inspect_wav, read_pcm_i16, sha256_file, WavSpec, SAMPLE_RATE};
use chrono::DateTime;
use chrono_tz::Tz;
use serde_json::Value;
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

#[derive(Debug, Clone, PartialEq)]
pub struct MergeOutput {
    pub rendered: String,
    pub offsets_ms: Vec<i64>,
    pub line_count: usize,
}

fn is_finite_number(value: &Value) -> Option<f64> {
    match value {
        Value::Number(n) => n.as_f64().filter(|v| v.is_finite()),
        _ => None,
    }
}

fn collapse_segment_text(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Resolve effective `(start_sec, end_sec)` for a Whisper segment.
///
/// When `whisper-server` runs with `vad=false` over a long utterance, it can
/// emit collapsed segment timestamps (`[4.64, 4.74]` repeated across segments
/// 1..N) while `segment.words` retains the true monotonic word timestamps.
/// Fall back to the word span whenever the nominal segment interval is
/// collapsed or disagrees with its own words.
pub fn effective_segment_bounds(
    seg_start: f64,
    seg_end: f64,
    words: Option<&[Value]>,
) -> (f64, f64) {
    let Some(words) = words else {
        return (seg_start, seg_end);
    };
    let mut w_min = f64::INFINITY;
    let mut w_max = f64::NEG_INFINITY;
    for w in words {
        let a = w.get("start").and_then(is_finite_number);
        let b = w.get("end").and_then(is_finite_number);
        if let (Some(a), Some(b)) = (a, b)
            && a >= 0.0
            && b >= a
        {
            w_min = w_min.min(a);
            w_max = w_max.max(b);
        }
    }
    if w_min.is_finite()
        && w_max.is_finite()
        && w_max >= w_min
        && (w_min > seg_end + 0.25 || (seg_end <= seg_start + 0.25 && w_max > seg_end + 0.5))
    {
        return (w_min, w_max);
    }
    (seg_start, seg_end)
}

fn load_segments(
    data: Option<&Value>,
    prefix: &str,
    win_off_sec: f64,
    emit_lo_sec: f64,
    emit_hi_sec: f64,
) -> Vec<(f64, String, String)> {
    let Some(data) = data else {
        return Vec::new();
    };
    let Some(obj) = data.as_object() else {
        return Vec::new();
    };

    let (raw_segments, times_in_ms) = if let Some(transcription) = obj.get("transcription") {
        let Some(list) = transcription.as_array() else {
            return Vec::new();
        };
        (list.clone(), true)
    } else if let Some(segments) = obj.get("segments") {
        let Some(list) = segments.as_array() else {
            return Vec::new();
        };
        (list.clone(), false)
    } else {
        return Vec::new();
    };

    let mut out = Vec::new();
    for segment in raw_segments {
        let Some(seg) = segment.as_object() else {
            continue;
        };
        let t = if times_in_ms {
            seg.get("offsets")
                .and_then(|o| o.as_object())
                .and_then(|o| is_finite_number(o.get("from").unwrap_or(&Value::Null)))
                .map(|from| from / 1000.0)
                .unwrap_or(0.0)
        } else {
            let seg_start = is_finite_number(seg.get("start").unwrap_or(&Value::Null)).unwrap_or(0.0);
            let seg_end = is_finite_number(seg.get("end").unwrap_or(&Value::Null)).unwrap_or(seg_start);
            let words = seg.get("words").and_then(|v| v.as_array()).map(Vec::as_slice);
            effective_segment_bounds(seg_start, seg_end, words).0
        };
        let text = seg
            .get("text")
            .and_then(|v| v.as_str())
            .map(collapse_segment_text)
            .unwrap_or_default();
        if text.is_empty() {
            continue;
        }
        let abs_t = t + win_off_sec;
        if abs_t < emit_lo_sec {
            continue;
        }
        if emit_hi_sec >= 0.0 && abs_t >= emit_hi_sec {
            continue;
        }
        out.push((abs_t, prefix.to_string(), text));
    }
    out
}

fn format_stamp(abs_t: f64, started_at_epoch: f64, zone: Tz) -> String {
    if started_at_epoch > 0.0 {
        let epoch = started_at_epoch + abs_t;
        let secs = epoch.floor() as i64;
        let nanos = ((epoch - secs as f64) * 1e9)
            .round()
            .clamp(0.0, 999_999_999.0) as u32;
        let dt = DateTime::from_timestamp(secs, nanos)
            .or_else(|| DateTime::from_timestamp(secs, 0))
            .map(|d| d.with_timezone(&zone));
        if let Some(dt) = dt {
            return dt.format("%H:%M:%S").to_string();
        }
    }
    let total = abs_t.max(0.0).floor() as i64;
    let h = total / 3600;
    let m = (total % 3600) / 60;
    let sec = total % 60;
    format!("{h:02}:{m:02}:{sec:02}")
}

/// Validate a Whisper JSON payload (OpenAI `segments` or whisper-cli `transcription`).
pub fn validate_asr(data: &Value, duration_ms: Option<f64>) -> Result<usize> {
    let obj = data.as_object().ok_or_else(|| {
        CoreError::contract("transcription", "invalid_asr_output", true, "invalid ASR object")
    })?;
    if obj.contains_key("error") {
        return Err(CoreError::contract(
            "transcription",
            "invalid_asr_output",
            true,
            "ASR response contains error",
        ));
    }

  let (key, segments) = if obj.contains_key("transcription") {
        let Some(list) = obj.get("transcription").and_then(|v| v.as_array()) else {
            return Err(CoreError::contract(
                "transcription",
                "invalid_asr_output",
                true,
                "transcription is not a list",
            ));
        };
        ("transcription", list)
    } else if obj.contains_key("segments") {
        let Some(list) = obj.get("segments").and_then(|v| v.as_array()) else {
            return Err(CoreError::contract(
                "transcription",
                "invalid_asr_output",
                true,
                "segments is not a list",
            ));
        };
        ("segments", list)
    } else {
        return Err(CoreError::contract(
            "transcription",
            "invalid_asr_output",
            true,
            "missing segments/transcription",
        ));
    };

    let mut spoken = 0usize;
    for segment in segments {
        let Some(seg) = segment.as_object() else {
            return Err(CoreError::contract(
                "transcription",
                "invalid_asr_output",
                true,
                "segment is not an object",
            ));
        };
        let (start, end) = if key == "transcription" {
            let offsets = seg.get("offsets").and_then(|v| v.as_object()).ok_or_else(|| {
                CoreError::contract("transcription", "invalid_asr_output", true, "missing offsets")
            })?;
            let start = is_finite_number(offsets.get("from").unwrap_or(&Value::Null)).ok_or_else(
                || {
                    CoreError::contract(
                        "transcription",
                        "invalid_asr_output",
                        true,
                        "invalid start",
                    )
                },
            )?;
            let end = is_finite_number(offsets.get("to").unwrap_or(&Value::Null)).ok_or_else(|| {
                CoreError::contract(
                    "transcription",
                    "invalid_asr_output",
                    true,
                    "invalid end",
                )
            })?;
            (start, end)
        } else {
            let start = is_finite_number(seg.get("start").unwrap_or(&Value::Null)).ok_or_else(
                || {
                    CoreError::contract(
                        "transcription",
                        "invalid_asr_output",
                        true,
                        "invalid start",
                    )
                },
            )?;
            let end = is_finite_number(seg.get("end").unwrap_or(&Value::Null)).ok_or_else(|| {
                CoreError::contract(
                    "transcription",
                    "invalid_asr_output",
                    true,
                    "invalid end",
                )
            })?;
            (start, end)
        };
        if start < 0.0 || end < start {
            return Err(CoreError::contract(
                "transcription",
                "invalid_asr_output",
                true,
                "inverted segment bounds",
            ));
        }
        if let Some(duration_ms) = duration_ms {
            let multiplier = if key == "transcription" { 1.0 } else { 1000.0 };
            if end * multiplier > duration_ms + 1000.0 {
                return Err(CoreError::contract(
                    "transcription",
                    "invalid_asr_output",
                    true,
                    "segment exceeds audio duration",
                ));
            }
        }
        let text = seg.get("text").and_then(|v| v.as_str()).ok_or_else(|| {
            CoreError::contract(
                "transcription",
                "invalid_asr_output",
                true,
                "segment text missing",
            )
        })?;
        if !text.trim().is_empty() {
            spoken += 1;
        }
    }
    Ok(spoken)
}

/// Fast 1 kHz downsampled RMS + peak activity check (V1 `has_audio_activity` parity).
pub fn has_audio_activity(wav_path: &Path) -> Result<bool> {
    let spec = inspect_wav(wav_path)?;
    let samples = read_pcm_i16(wav_path)?;
    if samples.is_empty() {
        return Ok(false);
    }
    let step = (spec.sample_rate / 1000).max(1) as usize;
    let sampled: Vec<i16> = samples.iter().step_by(step).copied().collect();
    if sampled.is_empty() {
        return Ok(false);
    }
    let sum_sq: f64 = sampled.iter().map(|&s| f64::from(s) * f64::from(s)).sum();
    let rms = (sum_sq / sampled.len() as f64).sqrt();
    let active_count = sampled.iter().filter(|&&s| s.abs() >= 200).count();
    let active_ratio = active_count as f64 / sampled.len() as f64;
    Ok(rms >= 30.0 && active_ratio >= 0.0005)
}

/// Merge call + optional mic Whisper JSON payloads for a sliding window (exact V1 `mergePy` port).
#[allow(clippy::too_many_arguments)]
pub fn merge_window(
    call_json: Option<&Value>,
    mic_json: Option<&Value>,
    win_off_sec: f64,
    emit_lo_sec: f64,
    call_emit_hi_sec: f64,
    mic_emit_hi_sec: f64,
    started_at_epoch: f64,
    zone: Tz,
) -> Result<MergeOutput> {
    let mut entries = load_segments(call_json, "", win_off_sec, emit_lo_sec, call_emit_hi_sec);
    entries.extend(load_segments(
        mic_json,
        "Me: ",
        win_off_sec,
        emit_lo_sec,
        mic_emit_hi_sec,
    ));
    entries.sort_by(|a, b| a.0.total_cmp(&b.0));

    let mut lines = Vec::with_capacity(entries.len());
    let mut offsets_ms = Vec::with_capacity(entries.len());
    for (abs_t, prefix, text) in entries {
        offsets_ms.push((abs_t * 1000.0).round() as i64);
        let stamp = format_stamp(abs_t, started_at_epoch, zone);
        lines.push(format!("[{stamp}] {prefix}{text}"));
    }
    let line_count = lines.len();
    let rendered = if lines.is_empty() {
        String::new()
    } else {
        format!("{}\n", lines.join("\n"))
    };
    Ok(MergeOutput {
        rendered,
        offsets_ms,
        line_count,
    })
}

fn read_fragment_pcm(
    path: &Path,
    spec: WavSpec,
    frag_start_ms: f64,
    lo_ms: f64,
    hi_ms: f64,
) -> Result<Vec<u8>> {
    let start_frame = ((lo_ms - frag_start_ms) * 16.0).round().max(0.0) as u64;
    let frame_count = ((hi_ms - lo_ms) * 16.0).round().max(0.0) as usize;
    let byte_len = frame_count * 2;
    let mut file = File::open(path)?;
    file.seek(SeekFrom::Start(
        spec.data_offset + start_frame * 2,
    ))?;
    let mut pcm = vec![0u8; byte_len];
    file.read_exact(&mut pcm)?;
    Ok(pcm)
}

/// Assemble exact `[start_ms, end_ms]` 16 kHz mono WAV bytes in memory from hash-verified fragments.
pub fn assemble_window_audio_bytes(
    fragments: &[FragmentRecord],
    start_ms: f64,
    end_ms: f64,
) -> Result<Vec<u8>> {
    let byte_len = ((end_ms - start_ms) * 16.0).round() as usize * 2;
    let mut data = vec![0u8; byte_len];

    for fragment in fragments {
        let lo = start_ms.max(fragment.start_ms);
        let hi = end_ms.min(fragment.end_ms);
        if hi <= lo {
            continue;
        }
        let path = Path::new(&fragment.path);
        let meta = fs::symlink_metadata(path)?;
        if meta.file_type().is_symlink() {
            return Err(CoreError::contract(
                "recovery",
                "audio_changed",
                false,
                "fragment path is a symlink",
            ));
        }
        let digest = sha256_file(path)?;
        if digest != fragment.sha256 {
            return Err(CoreError::contract(
                "recovery",
                "audio_changed",
                false,
                "fragment sha256 mismatch",
            ));
        }
        let spec = inspect_wav(path)?;
        if !spec.is_canonical_16k_mono() || spec.sample_rate != SAMPLE_RATE {
            return Err(CoreError::contract(
                "recovery",
                "audio_changed",
                false,
                "fragment is not canonical 16 kHz mono PCM",
            ));
        }
        let samples = read_fragment_pcm(path, spec, fragment.start_ms, lo, hi)?;
        let offset = ((lo - start_ms) * 16.0).round() as usize * 2;
        let end = offset + samples.len();
        if end <= data.len() {
            data[offset..end].copy_from_slice(&samples);
        }
    }
    crate::wav::encode_pcm_bytes_wav(&data)
}

/// Assemble exact `[start_ms, end_ms]` 16 kHz mono WAV from hash-verified fragments.
pub fn write_window_audio(
    fragments: &[FragmentRecord],
    start_ms: f64,
    end_ms: f64,
    destination: &Path,
) -> Result<()> {
    let wav_bytes = assemble_window_audio_bytes(fragments, start_ms, end_ms)?;
    crate::wav::atomic_write(destination, &wav_bytes)
}

fn line_track_and_tokens(line: &str) -> Option<(bool, Vec<String>)> {
    let (_, body) = line.split_once("] ")?;
    let (is_mic, text) = match body.strip_prefix("Me: ") {
        Some(rest) => (true, rest),
        None => (false, body),
    };
    let tokens: Vec<String> = text
        .split_whitespace()
        .map(|w| {
            w.chars()
                .flat_map(char::to_lowercase)
                .filter(|c| c.is_alphanumeric())
                .collect::<String>()
        })
        .filter(|w| !w.is_empty())
        .collect();
    Some((is_mic, tokens))
}

fn is_same_track_seam_duplicate(a: &[String], b: &[String]) -> bool {
    if a.len() < 2 || b.len() < 2 {
        return false;
    }
    let (shorter, longer) = if a.len() <= b.len() { (a, b) } else { (b, a) };
    if longer.starts_with(shorter) || longer.ends_with(shorter) {
        return true;
    }
    let mut j = 0usize;
    let mut matched = 0usize;
    for tok in shorter {
        while j < longer.len() && &longer[j] != tok {
            j += 1;
        }
        if j < longer.len() {
            matched += 1;
            j += 1;
        }
    }
    (matched as f64 / shorter.len() as f64) >= 0.78
        && (shorter.len() as f64 / longer.len() as f64) >= 0.50
}

/// Return the length `k` of the longest exact token suffix of `prev` that equals
/// the prefix of `cur` (`1 <= k < cur.len()`), or `0` if none.
fn suffix_prefix_token_overlap(prev: &[String], cur: &[String]) -> usize {
    let max_k = prev.len().min(cur.len().saturating_sub(1));
    for k in (1..=max_k).rev() {
        if prev[prev.len() - k..] == cur[..k] {
            return k;
        }
    }
    0
}

/// Strip the first `drop_tokens` alphanumeric-bearing whitespace words from a rendered
/// transcript line (`[HH:MM:SS] ...` or `[HH:MM:SS] Me: ...`), preserving the header.
fn trim_leading_line_tokens(line: &str, drop_tokens: usize) -> Option<String> {
    let split_idx = line.find("] ")? + 2;
    let (stamp, body) = line.split_at(split_idx);
    let (speaker, text) = match body.strip_prefix("Me: ") {
        Some(rest) => ("Me: ", rest),
        None => ("", body),
    };
    let mut seen = 0usize;
    let mut kept = Vec::new();
    for word in text.split_whitespace() {
        let has_alnum = word.chars().any(char::is_alphanumeric);
        if seen < drop_tokens {
            if has_alnum {
                seen += 1;
            }
            continue;
        }
        kept.push(word);
    }
    if kept.is_empty() {
        return None;
    }
    Some(format!("{stamp}{speaker}{}", kept.join(" ")))
}

/// Find the absolute start offset (ms) of the first retained word after dropping
/// `drop_tokens` leading alphanumeric words from a remote (`call`) segment in
/// `windows/{win_idx:06}/call.json`.
fn first_retained_remote_word_offset_ms(
    windows_dir: &Path,
    win_idx: usize,
    orig_off_ms: i64,
    orig_line: &str,
    drop_tokens: usize,
) -> Option<i64> {
    let win_dir = windows_dir.join(format!("{win_idx:06}"));
    let ok_val: Value =
        serde_json::from_str(&fs::read_to_string(win_dir.join("call.ok.json")).ok()?).ok()?;
    let origin_ms = ok_val
        .get("parameters")
        .and_then(|p| p.get("startMs"))
        .and_then(is_finite_number)?;
    let call_val: Value =
        serde_json::from_str(&fs::read_to_string(win_dir.join("call.json")).ok()?).ok()?;
    let (_, orig_body) = orig_line.split_once("] ")?;
    let orig_norm = collapse_segment_text(orig_body);
    let segs = call_val.get("segments")?.as_array()?;
    for seg in segs {
        let st = seg.get("start").and_then(is_finite_number)?;
        let en = seg.get("end").and_then(is_finite_number).unwrap_or(st);
        let raw_words = seg.get("words").and_then(|v| v.as_array())?;
        let (eff_st, _) = effective_segment_bounds(st, en, Some(raw_words.as_slice()));
        let seg_off = (origin_ms + eff_st * 1000.0).round() as i64;
        let txt = seg
            .get("text")
            .and_then(|v| v.as_str())
            .map(collapse_segment_text)?;
        if (seg_off - orig_off_ms).abs() > 15 || txt != orig_norm {
            continue;
        }
        // Map character offset of the first retained whitespace word in `orig_norm`
        // onto `raw_words` (which may split a single word into BPE subword tokens).
        let trimmed_line = trim_leading_line_tokens(orig_line, drop_tokens)?;
        let (_, trimmed_body) = trimmed_line.split_once("] ")?;
        let target_compact: String = trimmed_body.chars().filter(|c| !c.is_whitespace()).collect();
        let full_compact: String = orig_norm.chars().filter(|c| !c.is_whitespace()).collect();
        if !full_compact.ends_with(&target_compact) {
            return None;
        }
        let skip_chars = full_compact.chars().count() - target_compact.chars().count();
        let mut cursor = 0usize;
        for w in raw_words {
            let tok = w.get("word").and_then(|v| v.as_str()).unwrap_or("");
            let tok_len = tok.chars().filter(|c| !c.is_whitespace()).count();
            if tok_len == 0 {
                continue;
            }
            if cursor >= skip_chars {
                let ws = w.get("start").and_then(is_finite_number)?;
                return Some((origin_ms + ws * 1000.0).round() as i64);
            }
            cursor += tok_len;
        }
    }
    None
}

/// Reconcile same-track window-seam duplicates across consecutive sliding windows.
///
/// Strictly compares ONLY the trailing line of window `k` against the leading line
/// of window `k + 1` on the **exact same track** (`call` with `call`, `mic` with `mic`):
/// - Full/near-duplicate within `<= 3_000 ms` keeps the longer transcription.
/// - Exact suffix/prefix overlap across a sentence crossing the window boundary
///   (`>= 3` tokens within `<= 12_000 ms`, or `>= 2` tokens within `<= 3_000 ms`)
///   trims the duplicated prefix from window `k + 1`. For remote (`call`) lines,
///   trimming only runs when `windows_dir` provides the first retained word's
///   exact timestamp so `align_transcript` never attributes the retained suffix
///   to a discarded prefix's speaker.
///
/// Never deletes cross-speaker turns (`Speaker 1: Yes.` + `Me: Yes.`) or mid-window repeats.
pub fn reconcile_window_seams(windows: &[(String, Vec<i64>)]) -> (String, Vec<i64>) {
    reconcile_window_seams_with_receipts(windows, None)
}

pub fn reconcile_window_seams_with_receipts(
    windows: &[(String, Vec<i64>)],
    windows_dir: Option<&Path>,
) -> (String, Vec<i64>) {
    let mut out_lines: Vec<String> = Vec::new();
    let mut out_offsets: Vec<i64> = Vec::new();

    for (win_idx, (text, offsets)) in windows.iter().enumerate() {
        let lines: Vec<&str> = text.lines().filter(|l| !l.trim().is_empty()).collect();
        for (li, &line) in lines.iter().enumerate() {
            let off = offsets.get(li).copied().unwrap_or(0);
            if win_idx > 0
                && li == 0
                && let (Some(prev_line), Some(&prev_off)) = (out_lines.last(), out_offsets.last())
                && let (Some((prev_mic, prev_toks)), Some((cur_mic, cur_toks))) =
                    (line_track_and_tokens(prev_line), line_track_and_tokens(line))
                && prev_mic == cur_mic
            {
                let delta = off - prev_off;
                if delta.abs() <= 3_000 && is_same_track_seam_duplicate(&prev_toks, &cur_toks) {
                    if cur_toks.len() > prev_toks.len() {
                        *out_lines.last_mut().unwrap() = line.to_string();
                        *out_offsets.last_mut().unwrap() = off;
                    }
                    continue;
                }
                let overlap = suffix_prefix_token_overlap(&prev_toks, &cur_toks);
                let min_overlap = if delta.abs() <= 3_000 { 2 } else { 3 };
                if (-1_000..=12_000).contains(&delta)
                    && overlap >= min_overlap
                    && let Some(trimmed) = trim_leading_line_tokens(line, overlap)
                {
                    if cur_mic {
                        out_lines.push(trimmed);
                        out_offsets.push(off);
                        continue;
                    }
                    if let Some(wdir) = windows_dir
                        && let Some(new_off) = first_retained_remote_word_offset_ms(
                            wdir, win_idx, off, line, overlap,
                        )
                    {
                        out_lines.push(trimmed);
                        out_offsets.push(new_off);
                        continue;
                    }
                }
            }
            out_lines.push(line.to_string());
            out_offsets.push(off);
        }
    }
    let rendered = if out_lines.is_empty() {
        String::new()
    } else {
        format!("{}\n", out_lines.join("\n"))
    };
    (rendered, out_offsets)
}
#[cfg(test)]
mod tests {
    use super::*;
    use chrono::TimeZone;
    use crate::wav::{sha256_bytes, write_pcm_i16_wav};
    use serde_json::json;
    use tempfile::tempdir;

    #[test]
    fn validate_asr_accepts_both_shapes_and_rejects_bad_bounds() {
        let seg = json!({
            "segments": [
                {"start": 0.0, "end": 1.0, "text": " hi "},
                {"start": 1.0, "end": 1.5, "text": ""},
            ]
        });
        assert_eq!(validate_asr(&seg, Some(1500.0)).unwrap(), 1);

        let cli = json!({
            "transcription": [
                {"offsets": {"from": 0, "to": 500}, "text": "ok"}
            ]
        });
        assert_eq!(validate_asr(&cli, Some(500.0)).unwrap(), 1);

        let err = json!({"error": "boom"});
        assert!(validate_asr(&err, None).is_err());

        let late = json!({"segments": [{"start": 0.0, "end": 10.0, "text": "x"}]});
        assert!(validate_asr(&late, Some(8000.0)).is_err());

        let inv = json!({"segments": [{"start": 2.0, "end": 1.0, "text": "x"}]});
        assert!(validate_asr(&inv, None).is_err());
    }

    #[test]
    fn has_audio_activity_detects_silence_and_signal() {
        let dir = tempdir().unwrap();
        let silent = dir.path().join("silent.wav");
        write_pcm_i16_wav(&silent, &vec![0i16; 16_000]).unwrap();
        assert!(!has_audio_activity(&silent).unwrap());

        let loud: Vec<i16> = (0..16_000).map(|i| ((i % 400) as i16) * 50).collect();
        let active = dir.path().join("active.wav");
        write_pcm_i16_wav(&active, &loud).unwrap();
        assert!(has_audio_activity(&active).unwrap());
    }

    #[test]
    fn merge_window_respects_emit_boundaries_and_mic_prefix() {
        let call = json!({
            "segments": [
                {"start": 0.0, "end": 1.0, "text": "call\nline"},
                {"start": 9.0, "end": 10.0, "text": "late"},
            ]
        });
        let mic = json!({
            "transcription": [
                {"offsets": {"from": 1000, "to": 2000}, "text": "  me  "},
            ]
        });
        let out = merge_window(
            Some(&call),
            Some(&mic),
            10.0,
            10.0,
            15.0,
            15.0,
            0.0,
            chrono_tz::UTC,
        )
        .unwrap();
        assert_eq!(out.line_count, 2);
        assert!(out.rendered.contains("[00:00:10] call line"));
        assert!(out.rendered.contains("[00:00:11] Me: me"));
        assert!(!out.rendered.contains("late"));
        assert_eq!(out.offsets_ms, vec![10_000, 11_000]);
    }

    #[test]
    fn merge_window_uses_wall_clock_when_epoch_positive() {
        let call = json!({"segments": [{"start": 1.0, "end": 2.0, "text": "x"}]});
        let epoch = 1_700_000_000.0;
        let out = merge_window(
            Some(&call),
            None,
            0.0,
            0.0,
            -1.0,
            -1.0,
            epoch,
            chrono_tz::UTC,
        )
        .unwrap();
        let expected = chrono_tz::UTC
            .timestamp_opt(epoch as i64 + 1, 0)
            .single()
            .unwrap()
            .format("%H:%M:%S")
            .to_string();
        assert!(out.rendered.contains(&format!("[{expected}] x")));
    }

    #[test]
    fn write_window_audio_rejects_tampered_hash() {
        let dir = tempdir().unwrap();
        let frag_path = dir.path().join("frag.wav");
        let samples: Vec<i16> = (0..800).map(|i| (i % 100) as i16).collect();
        write_pcm_i16_wav(&frag_path, &samples).unwrap();
        let _good_hash = sha256_file(&frag_path).unwrap();
        let bad_frag = FragmentRecord {
            path: frag_path.to_string_lossy().into_owned(),
            start_ms: 0.0,
            end_ms: 50.0,
            sha256: sha256_bytes(b"not-the-file"),
        };
        let dest = dir.path().join("window.wav");
        let err = write_window_audio(&[bad_frag], 0.0, 50.0, &dest).unwrap_err();
        match err {
            CoreError::Contract { code, .. } => assert_eq!(code, "audio_changed"),
            other => panic!("unexpected error: {other:?}"),
        }
    }

    #[test]
    fn write_window_audio_assembles_expected_slice() {
        let dir = tempdir().unwrap();
        let frag_path = dir.path().join("frag.wav");
        let samples: Vec<i16> = (0..1600).map(|i| i as i16).collect();
        write_pcm_i16_wav(&frag_path, &samples).unwrap();
        let hash = sha256_file(&frag_path).unwrap();
        let frag = FragmentRecord {
            path: frag_path.to_string_lossy().into_owned(),
            start_ms: 0.0,
            end_ms: 100.0,
            sha256: hash,
        };
        let dest = dir.path().join("window.wav");
        write_window_audio(&[frag], 10.0, 60.0, &dest).unwrap();
        let read = read_pcm_i16(&dest).unwrap();
        assert_eq!(read.len(), 800);
        assert_eq!(read[0], 160);
    }

    #[test]
    fn reconcile_window_seams_preserves_cross_speaker_and_genuine_repeats() {
        let cross = vec![
            ("[00:00:29] Yes.\n".into(), vec![29_000]),
            ("[00:00:30] Me: Yes.\n".into(), vec![30_000]),
        ];
        let (text, offs) = reconcile_window_seams(&cross);
        assert_eq!(text.lines().count(), 2);
        assert_eq!(offs, vec![29_000, 30_000]);

        let repeat = vec![(
            "[00:00:10] We need to ship this.\n[00:00:12] We need to ship this.\n".into(),
            vec![10_000, 12_000],
        )];
        let (text2, offs2) = reconcile_window_seams(&repeat);
        assert_eq!(text2.lines().count(), 2);
        assert_eq!(offs2, vec![10_000, 12_000]);

        let seam = vec![
            ("[00:00:29] Let me know if you".into(), vec![29_000]),
            (
                "[00:00:30] Let me know if you need anything else.\n".into(),
                vec![30_000],
            ),
        ];
        let (text3, offs3) = reconcile_window_seams(&seam);
        assert_eq!(text3, "[00:00:30] Let me know if you need anything else.\n");
        assert_eq!(offs3, vec![30_000]);
    }

    #[test]
    fn merge_window_uses_word_bounds_when_whisper_collapses_segment_timestamps() {
        // Exact pattern emitted by whisper-server with vad=false on a 45s window:
        // segments 1..3 collapse to [4.64, 4.74] while segment.words keeps true times.
        let win0 = serde_json::json!({
            "segments": [
                {
                    "start": 0.83, "end": 4.64,
                    "text": " Quick test.",
                    "words": [{"word": " Quick", "start": 0.0, "end": 2.0}, {"word": " test.", "start": 2.0, "end": 4.5}]
                },
                {
                    "start": 4.64, "end": 4.74,
                    "text": " Before the seam.",
                    "words": [{"word": " Before", "start": 26.68, "end": 28.0}, {"word": " seam.", "start": 28.0, "end": 29.5}]
                },
                {
                    "start": 4.64, "end": 4.74,
                    "text": " Past the thirty second cut.",
                    "words": [{"word": " Past", "start": 33.90, "end": 35.0}, {"word": " cut.", "start": 35.0, "end": 37.5}]
                }
            ]
        });
        let out = merge_window(
            None,
            Some(&win0),
            0.0,
            0.0,
            30.0,
            30.0,
            0.0,
            chrono_tz::UTC,
        )
        .unwrap();
        assert!(out.rendered.contains("Quick test."), "{}", out.rendered);
        assert!(out.rendered.contains("Before the seam."), "{}", out.rendered);
        assert!(
            !out.rendered.contains("Past the thirty second cut."),
            "segment whose words start at 33.9s must not leak into [0, 30s) emit window: {}",
            out.rendered
        );
        assert_eq!(out.offsets_ms, vec![830, 26_680]);
    }

    #[test]
    fn two_window_seam_reconciliation_retains_both_halves_and_emits_overlap_once() {
        // Two-window replay matching 20261205-145830 windows 000000 + 000001:
        // window 0 seg 6 spans 26.68..33.90s across the 30s seam; window 1 seg 0
        // starts at 30.83s repeating "that it works well".
        let win0 = serde_json::json!({
            "segments": [
                {
                    "start": 4.64, "end": 4.74,
                    "text": " go beyond 45 seconds and that it works well.",
                    "words": [
                        {"word": " go", "start": 26.68, "end": 27.2},
                        {"word": " well.", "start": 33.1, "end": 33.9}
                    ]
                },
                {
                    "start": 4.64, "end": 4.74,
                    "text": " It doesn't consume too much resources and it doesn't show",
                    "words": [
                        {"word": " It", "start": 33.9, "end": 34.2},
                        {"word": " show", "start": 37.1, "end": 37.51}
                    ]
                }
            ]
        });
        let win1 = serde_json::json!({
            "segments": [
                {
                    "start": 0.83, "end": 4.64,
                    "text": " that it works well, it doesn't consume too much resources,",
                    "words": [
                        {"word": " that", "start": 0.0, "end": 0.5},
                        {"word": " resources,", "start": 5.0, "end": 5.64}
                    ]
                }
            ]
        });
        let m0 = merge_window(None, Some(&win0), 0.0, 0.0, 30.0, 30.0, 0.0, chrono_tz::UTC).unwrap();
        let m1 = merge_window(None, Some(&win1), 30.0, 30.0, 60.0, 60.0, 0.0, chrono_tz::UTC).unwrap();
        let (reconciled, offsets) =
            reconcile_window_seams(&[(m0.rendered, m0.offsets_ms), (m1.rendered, m1.offsets_ms)]);
        assert!(
            reconciled.contains("go beyond 45 seconds and"),
            "missing window 0 prefix: {reconciled}"
        );
        assert!(
            reconciled.contains("it doesn't consume too much resources,"),
            "missing window 1 suffix: {reconciled}"
        );
        assert_eq!(
            reconciled.to_lowercase().matches("that it works well").count(),
            1,
            "overlap phrase must appear exactly once: {reconciled}"
        );
        assert_eq!(offsets, vec![26_680, 30_830]);

        // When the actual 20261205-145830 recording exists locally, verify read-only replay too.
        let r0 = Path::new("/home/aragao/recordings/calls/20261205-145830/.record-call/windows/000000/mic.json");
        let r1 = Path::new("/home/aragao/recordings/calls/20261205-145830/.record-call/windows/000001/mic.json");
        if r0.is_file() && r1.is_file() {
            let j0: Value = serde_json::from_str(&fs::read_to_string(r0).unwrap()).unwrap();
            let j1: Value = serde_json::from_str(&fs::read_to_string(r1).unwrap()).unwrap();
            let rm0 = merge_window(None, Some(&j0), 0.0, 0.0, 30.0, 30.0, 0.0, chrono_tz::UTC).unwrap();
            let rm1 = merge_window(None, Some(&j1), 30.0, 30.0, 60.0, 60.0, 0.0, chrono_tz::UTC).unwrap();
            let (full, _) = reconcile_window_seams(&[(rm0.rendered, rm0.offsets_ms), (rm1.rendered, rm1.offsets_ms)]);
            assert!(full.contains("go beyond 45 seconds and"), "{full}");
            assert!(full.contains("it doesn't consume too much resources"), "{full}");
            assert_eq!(
                full.to_lowercase().matches("that it works well").count(),
                1,
                "real 20261205-145830 replay still duplicated overlap: {full}"
            );
        }
    }
}