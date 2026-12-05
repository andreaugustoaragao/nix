//! Exact V1 `record-call-align.py` port.
//!
//! Attributes retained transcript text using verified ASR word timings and
//! pyannote speaker segments. Never invents words or resolves simultaneous
//! speakers by majority duration.

use crate::error::{CoreError, Result};
use crate::manifest::DiarizationCoverage;
use crate::refine::{RefinedWord, WordsFile};
use crate::wav::{atomic_write, sha256_bytes};
use chrono::{DateTime, Duration, LocalResult, NaiveDate, NaiveDateTime, NaiveTime, TimeZone};
use chrono_tz::Tz;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::fs;
use std::path::Path;
use std::sync::LazyLock;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SpeakerSegment {
    pub start: f64,
    pub end: f64,
    pub speaker: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlignmentRow {
    pub end: usize,
    pub offset_ms: i64,
    pub reasons: Vec<String>,
    pub source_end_ms: Option<i64>,
    pub source_line: usize,
    pub source_offset_ms: i64,
    pub speaker: Option<String>,
    pub start: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AlignmentReport {
    pub coverage: DiarizationCoverage,
    pub rows: Vec<AlignmentRow>,
    pub source_sha256: String,
    pub version: u32,
}

#[derive(Debug, Clone)]
pub struct AlignOutput {
    pub rendered: String,
    pub offsets_ms: Vec<i64>,
    pub report: AlignmentReport,
}

/// Normalize a diarization HTTP response (`{"speaker_segments": [...]}`) into validated `Vec<SpeakerSegment>`.
pub fn normalize_diarization_response(raw_json: &str) -> Result<Vec<SpeakerSegment>> {
    let val: Value = serde_json::from_str(raw_json)?;
    let segments = val
        .get("speaker_segments")
        .and_then(|v| v.as_array())
        .ok_or_else(|| CoreError::InvalidInput("missing speaker_segments array".into()))?;
    let mut normalized = Vec::with_capacity(segments.len());
    for seg in segments {
        let start = seg
            .get("start")
            .and_then(|v| v.as_f64())
            .ok_or_else(|| CoreError::InvalidInput("invalid speaker segment start".into()))?;
        let end = seg
            .get("end")
            .and_then(|v| v.as_f64())
            .ok_or_else(|| CoreError::InvalidInput("invalid speaker segment end".into()))?;
        let speaker = seg
            .get("speaker")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or_else(|| CoreError::InvalidInput("invalid speaker segment speaker".into()))?;
        if !start.is_finite() || !end.is_finite() || start < 0.0 || end <= start {
            return Err(CoreError::InvalidInput("invalid speaker segment bounds".into()));
        }
        normalized.push(SpeakerSegment {
            start,
            end,
            speaker: speaker.to_string(),
        });
    }
    Ok(normalized)
}

#[derive(Debug, Clone, PartialEq)]
struct RawWord {
    start: Option<f64>,
    end: Option<f64>,
    token: String,
}
struct WindowReceiptData {
    intervals: HashMap<(i64, String), f64>,
    word_intervals: HashMap<(i64, String), Vec<RawWord>>,
}

fn load_window_receipts(windows_dir: &Path) -> Result<WindowReceiptData> {
    let mut intervals: HashMap<(i64, String), f64> = HashMap::new();
    let mut word_intervals: HashMap<(i64, String), Vec<RawWord>> = HashMap::new();
    if !windows_dir.is_dir() {
        return Ok(WindowReceiptData {
            intervals,
            word_intervals,
        });
    }
    let mut entries: Vec<_> = fs::read_dir(windows_dir)?
        .filter_map(|e| e.ok().map(|de| de.path()))
        .filter(|p| p.join("call.ok.json").is_file())
        .collect();
    entries.sort();

    for win_dir in entries {
        let receipt_path = win_dir.join("call.ok.json");
        let receipt: Value = serde_json::from_str(&fs::read_to_string(&receipt_path)?)?;
        let payload_bytes = fs::read(win_dir.join("call.json"))?;
        let expected_hash = receipt
            .get("outputHash")
            .and_then(|v| v.as_str())
            .ok_or_else(|| CoreError::InvalidInput("receipt missing outputHash".into()))?;
        if sha256_bytes(&payload_bytes) != expected_hash {
            return Err(CoreError::InvalidInput("call ASR receipt changed".into()));
        }
        let params = receipt
            .get("parameters")
            .ok_or_else(|| CoreError::InvalidInput("receipt missing parameters".into()))?;
        let origin = params
            .get("startMs")
            .and_then(|v| v.as_f64())
            .ok_or_else(|| CoreError::InvalidInput("invalid call ASR interval".into()))?;
        let limit = params
            .get("endMs")
            .and_then(|v| v.as_f64())
            .ok_or_else(|| CoreError::InvalidInput("invalid call ASR interval".into()))?;
        if !origin.is_finite() || !limit.is_finite() || origin < 0.0 || limit <= origin {
            return Err(CoreError::InvalidInput("invalid call ASR interval".into()));
        }
        let data: Value = serde_json::from_slice(&payload_bytes)?;
        let original_clock =
            params.get("wordTimestampsTimeline").and_then(|v| v.as_str()) == Some("original");

        let mut spans: Vec<(f64, f64, String, Option<&Vec<Value>>)> = Vec::new();
        if let Some(segs) = data.get("segments").and_then(|v| v.as_array()) {
            for s in segs {
                let st = s
                    .get("start")
                    .and_then(|v| v.as_f64())
                    .ok_or_else(|| CoreError::InvalidInput("invalid call ASR segment".into()))?;
                let en = s
                    .get("end")
                    .and_then(|v| v.as_f64())
                    .ok_or_else(|| CoreError::InvalidInput("invalid call ASR segment".into()))?;
                let txt = s
                    .get("text")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| CoreError::InvalidInput("invalid call ASR segment".into()))?;
                let raw_words = s.get("words").and_then(|v| v.as_array());
                let (eff_st, eff_en) =
                    crate::merge::effective_segment_bounds(st, en, raw_words.map(Vec::as_slice));
                let words = if original_clock { raw_words } else { None };
                spans.push((eff_st * 1000.0, eff_en * 1000.0, txt.to_string(), words));
            }
        } else if let Some(trans) = data.get("transcription").and_then(|v| v.as_array()) {
            for s in trans {
                let offs = s
                    .get("offsets")
                    .ok_or_else(|| CoreError::InvalidInput("invalid call ASR segment".into()))?;
                let st = offs
                    .get("from")
                    .and_then(|v| v.as_f64())
                    .ok_or_else(|| CoreError::InvalidInput("invalid call ASR segment".into()))?;
                let en = offs
                    .get("to")
                    .and_then(|v| v.as_f64())
                    .ok_or_else(|| CoreError::InvalidInput("invalid call ASR segment".into()))?;
                let txt = s
                    .get("text")
                    .and_then(|v| v.as_str())
                    .ok_or_else(|| CoreError::InvalidInput("invalid call ASR segment".into()))?;
                spans.push((st, en, txt.to_string(), None));
            }
        }

        let mut receipt_keys = Vec::with_capacity(spans.len());
        let invalid_word_timing = false;
        for (start, end, text, words_opt) in spans {
            if !start.is_finite()
                || !end.is_finite()
                || start < 0.0
                || end < start
                || origin + end > limit + 1000.0
            {
                return Err(CoreError::InvalidInput("invalid call ASR segment".into()));
            }
            let normalized_text = text.split_whitespace().collect::<Vec<_>>().join(" ");
            let key = ((origin + start).round() as i64, normalized_text);
            let bounded_end = (origin + end).min(limit) / 1000.0;
            intervals
                .entry(key.clone())
                .and_modify(|prev| *prev = prev.min(bounded_end))
                .or_insert(bounded_end);
            receipt_keys.push(key.clone());

            let mut candidate = Vec::new();
            if let Some(words) = words_opt {
                for w in words {
                    let a = w.get("start").and_then(|v| v.as_f64());
                    let b = w.get("end").and_then(|v| v.as_f64());
                    let tok = w.get("word").and_then(|v| v.as_str());
                    match (a, b, tok) {
                        (Some(a), Some(b), Some(tok))
                            if a.is_finite()
                                && b.is_finite()
                                && a >= start / 1000.0 - 0.01
                                && b >= a
                                && b <= end / 1000.0 + 0.01 =>
                        {
                            candidate.push(RawWord {
                                start: Some(origin / 1000.0 + a),
                                end: Some((origin / 1000.0 + b).min(limit / 1000.0)),
                                token: tok.to_string(),
                            });
                        }
                        (None, None, Some(tok)) => {
                            // Sanitized null word timing: keep this word untimed without
                            // invalidating sibling words in the segment.
                            candidate.push(RawWord {
                                start: None,
                                end: None,
                                token: tok.to_string(),
                            });
                        }
                        _ => {
                            // Isolate invalid word timing to this segment only rather than
                            // wiping valid word timings across the entire 45s window.
                            candidate.clear();
                            break;
                        }
                    }
                }
            }
            match word_intervals.get_mut(&key) {
                None => {
                    word_intervals.insert(key, candidate);
                }
                Some(prev) => {
                    if *prev != candidate {
                        prev.clear();
                    }
                }
            }
        }
        let _ = (receipt_keys, invalid_word_timing);
    }

    Ok(WindowReceiptData {
        intervals,
        word_intervals,
    })
}

fn speaker_at<'a>(segs: &'a [SpeakerSegment], t: f64, end: Option<f64>) -> Option<&'a str> {
    if let Some(end) = end
        && end > t {
            let mut overlaps: BTreeSet<&'a str> = BTreeSet::new();
            for s in segs {
                if end.min(s.end) > t.max(s.start) {
                    overlaps.insert(&s.speaker);
                }
            }
            if overlaps.len() == 1 {
                return overlaps.into_iter().next();
            }
            if overlaps.len() > 1 {
                return None;
            }
        }
    let mut active: BTreeSet<&'a str> = BTreeSet::new();
    for s in segs {
        if s.start <= t && t < s.end {
            active.insert(&s.speaker);
        }
    }
    if active.len() == 1 {
        return active.into_iter().next();
    }
    if !active.is_empty() {
        return None;
    }
    let mut hit: Option<&'a str> = None;
    let mut distance = f64::INFINITY;
    let mut tied = false;
    for s in segs {
        let bd = (t - s.start).abs().min((t - s.end).abs());
        if (bd - distance).abs() < 1e-9 {
            if let Some(h) = hit {
                tied = tied || h != s.speaker.as_str();
            }
        } else if bd < distance {
            hit = Some(s.speaker.as_str());
            distance = bd;
            tied = false;
        }
    }
    if distance <= 1.0 && !tied {
        hit
    } else {
        None
    }
}

/// Non-whitespace word token with both char indices (for V1 JSON parity) and byte slices.
struct TextWord<'a> {
    char_start: usize,
    char_end: usize,
    text: &'a str,
}

fn split_text_words(text: &str) -> Vec<TextWord<'_>> {
    let mut words = Vec::new();
    let mut in_word = false;
    let mut byte_start = 0;
    let mut char_start = 0;
    let mut char_idx = 0;
    for (byte_idx, ch) in text.char_indices() {
        if ch.is_whitespace() {
            if in_word {
                words.push(TextWord {
                    char_start,
                    char_end: char_idx,
                    text: &text[byte_start..byte_idx],
                });
                in_word = false;
            }
        } else if !in_word {
            byte_start = byte_idx;
            char_start = char_idx;
            in_word = true;
        }
        char_idx += 1;
    }
    if in_word {
        words.push(TextWord {
            char_start,
            char_end: char_idx,
            text: &text[byte_start..],
        });
    }
    words
}

fn word_spans(text: &str, words: &[RawWord]) -> Vec<(usize, usize, Option<f64>, Option<f64>)> {
    if words.is_empty() {
        return Vec::new();
    }
    let compact: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    let joined: String = words
        .iter()
        .flat_map(|w| w.token.chars().filter(|c| !c.is_whitespace()))
        .collect();
    if compact != joined {
        return Vec::new();
    }
    let mut tokens = Vec::new();
    let mut cursor = 0usize;
    for w in words {
        let size = w.token.chars().filter(|c| !c.is_whitespace()).count();
        if size > 0 {
            tokens.push((cursor, cursor + size, w.start, w.end));
            cursor += size;
        }
    }
    let mut result = Vec::new();
    let mut cursor = 0usize;
    for tw in split_text_words(text) {
        let size = tw.text.chars().count();
        let hits: Vec<_> = tokens
            .iter()
            .filter(|t| (cursor + size).min(t.1) > cursor.max(t.0))
            .collect();
        if hits.is_empty() {
            return Vec::new();
        }
        let timed_hits: Vec<(f64, f64)> = hits
            .iter()
            .filter_map(|t| match (t.2, t.3) {
                (Some(a), Some(b)) => Some((a, b)),
                _ => None,
            })
            .collect();
        if timed_hits.len() == hits.len() {
            let min_s = timed_hits
                .iter()
                .map(|t| t.0)
                .fold(f64::INFINITY, f64::min);
            let max_e = timed_hits
                .iter()
                .map(|t| t.1)
                .fold(f64::NEG_INFINITY, f64::max);
            result.push((tw.char_start, tw.char_end, Some(min_s), Some(max_e)));
        } else {
            result.push((tw.char_start, tw.char_end, None, None));
        }
        cursor += size;
    }
    let mut prev_timed: Option<(f64, f64)> = None;
    for &(_, _, s_opt, e_opt) in &result {
        if let (Some(s), Some(e)) = (s_opt, e_opt) {
            if let Some((ps, pe)) = prev_timed
                && (s < ps || e < pe)
            {
                return Vec::new();
            }
            prev_timed = Some((s, e));
        }
    }
    result
}

fn word_speaker<'a>(segs: &'a [SpeakerSegment], start: f64, end: f64) -> Option<&'a str> {
    if end <= start {
        return None;
    }
    let mut hits: Vec<&SpeakerSegment> = Vec::new();
    let mut speakers: BTreeSet<&'a str> = BTreeSet::new();
    for s in segs {
        if end.min(s.end) > start.max(s.start) {
            hits.push(s);
            speakers.insert(&s.speaker);
        }
    }
    if speakers.len() != 1 {
        return None;
    }
    let mut intervals: Vec<(f64, f64)> = hits
        .iter()
        .map(|s| (start.max(s.start), end.min(s.end)))
        .collect();
    intervals.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.total_cmp(&b.1)));
    let (mut covered, mut prev_end) = (0.0, start);
    for (a, b) in intervals {
        covered += (b - a.max(prev_end)).max(0.0);
        prev_end = prev_end.max(b);
    }
    if covered >= (end - start) * 0.5 {
        speakers.into_iter().next()
    } else {
        None
    }
}

struct Part {
    start: usize,
    end: usize,
    offset_ms: Option<i64>,
    raw_speaker: Option<String>,
    reasons: Vec<String>,
}

fn refine_line(
    segs: &[SpeakerSegment],
    text: &str,
    words: &[RawWord],
    verified: Option<&[Option<RefinedWord>]>,
) -> Result<Vec<Part>> {
    let spans = if let Some(verified) = verified {
        let tws = split_text_words(text);
        if verified.len() != tws.len() {
            return Err(CoreError::InvalidInput("invalid refined word count".into()));
        }
        let mut out = Vec::with_capacity(tws.len());
        for (tw, opt_w) in tws.iter().zip(verified.iter()) {
            match opt_w {
                None => out.push((tw.char_start, tw.char_end, None, None)),
                Some(w)
                    if w.text == tw.text
                        && w.start.is_finite()
                        && w.end.is_finite()
                        && w.start >= 0.0
                        && w.start < w.end =>
                {
                    out.push((tw.char_start, tw.char_end, Some(w.start), Some(w.end)));
                }
                _ => return Err(CoreError::InvalidInput("invalid refined word".into())),
            }
        }
        out
    } else {
        word_spans(text, words)
    };
    if spans.is_empty() {
        return Ok(Vec::new());
    }
    let labels: Vec<Option<&str>> = spans
        .iter()
        .map(|&(_, _, a, b)| match (a, b) {
            (Some(a), Some(b)) => word_speaker(segs, a, b),
            _ => None,
        })
        .collect();
    let mut resolved = labels.clone();
    let mut reasons: Vec<&'static str> = labels
        .iter()
        .map(|x| if x.is_some() { "word" } else { "overlap_or_gap" })
        .collect();

    for (i, &(_, _, start_opt, end_opt)) in spans.iter().enumerate() {
        let (Some(start), Some(end)) = (start_opt, end_opt) else {
            continue;
        };
        if labels[i].is_some() || i == 0 || i + 1 == spans.len() {
            continue;
        }
        let Some(neighbor) = labels[i - 1] else {
            continue;
        };
        if labels[i + 1] != Some(neighbor) {
            continue;
        }
        let trim = 0.04_f64.min((end - start) * 0.1);
        let conflicts: Vec<&SpeakerSegment> = segs
            .iter()
            .filter(|s| s.speaker != neighbor && end.min(s.end) > start.max(s.start))
            .collect();
        if !conflicts.is_empty() {
            if trim > 0.0
                && word_speaker(segs, start + trim, end - trim) == Some(neighbor)
                && conflicts
                    .iter()
                    .all(|s| s.end <= start + trim || s.start >= end - trim)
            {
                resolved[i] = Some(neighbor);
                reasons[i] = "boundary_context";
            }
        } else {
            let left_max = segs
                .iter()
                .filter(|s| s.speaker == neighbor && s.end <= start)
                .map(|s| s.end)
                .fold(f64::NEG_INFINITY, f64::max);
            let right_min = segs
                .iter()
                .filter(|s| s.speaker == neighbor && s.start >= end)
                .map(|s| s.start)
                .fold(f64::INFINITY, f64::min);
            if left_max.is_finite() && right_min.is_finite() && right_min - left_max <= 0.2 {
                resolved[i] = Some(neighbor);
                reasons[i] = "gap_context";
            }
        }
    }

    // Uncontested phrase-edge collar (<= 120ms): recover pyannote/VBx VAD onset/offset
    // clipping on the first or last word of a line ONLY when zero other speakers exist
    // within +-250ms and the adjacent word is already confidently attributed to `spk`.
    let can_recover_edge = |idx: usize, adj_idx: usize, spk: &str| -> bool {
        let (_, _, Some(start), Some(end)) = spans[idx] else {
            return false;
        };
        let (_, _, Some(adj_start), Some(adj_end)) = spans[adj_idx] else {
            return false;
        };
        let word_gap = if idx < adj_idx {
            (adj_start - end).max(0.0)
        } else {
            (start - adj_end).max(0.0)
        };
        if word_gap > 0.15 {
            return false;
        }
        let other_nearby = segs
            .iter()
            .any(|s| s.speaker != spk && (end + 0.25) > s.start && s.end > (start - 0.25));
        if other_nearby {
            return false;
        }
        segs.iter()
            .any(|s| s.speaker == spk && (end + 0.12) >= s.start && s.end >= (start - 0.12))
    };
    if spans.len() >= 2 {
        if resolved[0].is_none()
            && let Some(spk) = resolved[1]
            && can_recover_edge(0, 1, spk)
        {
            resolved[0] = Some(spk);
            reasons[0] = "edge_collar_uncontested";
        }
        let last = spans.len() - 1;
        if resolved[last].is_none()
            && let Some(spk) = resolved[last - 1]
            && can_recover_edge(last, last - 1, spk)
        {
            resolved[last] = Some(spk);
            reasons[last] = "edge_collar_uncontested";
        }
    }
    let text_chars = text.chars().count();
    let mut parts: Vec<Part> = Vec::new();
    for (i, (&(_, b_raw, start_opt, _), (&spk, &reason))) in spans
        .iter()
        .zip(resolved.iter().zip(reasons.iter()))
        .enumerate()
    {
        let a = if i == 0 { 0 } else { spans[i - 1].1 };
        let b = if i + 1 == spans.len() {
            text_chars
        } else {
            b_raw
        };
        let spk_owned = spk.map(str::to_string);
        if let Some(last) = parts.last_mut()
            && last.raw_speaker == spk_owned {
                last.end = b;
                if !last.reasons.iter().any(|r| r == reason) {
                    last.reasons.push(reason.to_string());
                }
                continue;
            }
        parts.push(Part {
            start: a,
            end: b,
            offset_ms: start_opt.map(|s| (s * 1000.0).round() as i64),
            raw_speaker: spk_owned,
            reasons: vec![reason.to_string()],
        });
    }
    Ok(parts)
}

fn slice_chars(s: &str, start_char: usize, end_char: usize) -> &str {
    let mut byte_start = s.len();
    let mut byte_end = s.len();
    for (ci, (bi, _)) in s.char_indices().enumerate() {
        if ci == start_char {
            byte_start = bi;
        }
        if ci == end_char {
            byte_end = bi;
            break;
        }
    }
    if start_char >= end_char || byte_start >= s.len() {
        ""
    } else {
        &s[byte_start..byte_end]
    }
}

fn resolve_wall_epoch(
    first_day: NaiveDate,
    zone: Tz,
    epoch: i64,
    previous: f64,
    h: u32,
    mi: u32,
    s: u32,
) -> Result<f64> {
    let clock = NaiveTime::from_hms_opt(h, mi, s)
        .ok_or_else(|| CoreError::InvalidInput("invalid transcript clock".into()))?;
    for day_offset in 0..3 {
        let day = first_day + Duration::days(day_offset);
        let naive = NaiveDateTime::new(day, clock);
        let mut candidates = Vec::new();
        match zone.from_local_datetime(&naive) {
            LocalResult::Single(dt) => {
                let ts = dt.timestamp() as f64;
                if ts >= (epoch - 1) as f64 && ts >= previous - 5.0 {
                    candidates.push(ts);
                }
            }
            LocalResult::Ambiguous(a, b) => {
                for dt in [a, b] {
                    let ts = dt.timestamp() as f64;
                    if ts >= (epoch - 1) as f64 && ts >= previous - 5.0 {
                        candidates.push(ts);
                    }
                }
            }
            LocalResult::None => {}
        }
        if let Some(best) = candidates.into_iter().reduce(f64::min) {
            return Ok(best);
        }
    }
    Err(CoreError::InvalidInput(
        "transcript time cannot be aligned".into(),
    ))
}

fn format_local_hms(epoch_sec: f64, zone: Tz) -> String {
    let secs = epoch_sec.floor() as i64;
    let nanos = ((epoch_sec - secs as f64) * 1e9).round().clamp(0.0, 999_999_999.0) as u32;
    let dt = DateTime::from_timestamp(secs, nanos)
        .unwrap_or_else(|| DateTime::from_timestamp(secs, 0).unwrap())
        .with_timezone(&zone);
    dt.format("%H:%M:%S").to_string()
}

/// Run V1-compatible transcript alignment in memory.
pub fn align_transcript(
    transcript_path: &Path,
    segs: &[SpeakerSegment],
    epoch: i64,
    zone: Tz,
    offsets_ms: Option<&[f64]>,
    refined: Option<&WordsFile>,
) -> Result<AlignOutput> {
    static LINE_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^\[(\d\d):(\d\d):(\d\d)\] (.*)$").unwrap());

    let raw_bytes = fs::read(transcript_path)?;
    let source_sha256 = sha256_bytes(&raw_bytes);
    let raw_text = String::from_utf8(raw_bytes)
        .map_err(|e| CoreError::InvalidInput(format!("transcript is not valid UTF-8: {e}")))?;

    let mut refined_map: HashMap<(i64, String), &[Option<RefinedWord>]> = HashMap::new();
    if let Some(words_file) = refined {
        if words_file.source_sha256 != source_sha256 {
            return Err(CoreError::InvalidInput("alignment source changed".into()));
        }
        for entry in &words_file.entries {
            refined_map.insert((entry.offset_ms, entry.text.clone()), &entry.words);
        }
    }

    let windows_dir = transcript_path
        .parent()
        .map(|p| p.join(".record-call/windows"))
        .unwrap_or_default();
    let receipts = load_window_receipts(&windows_dir)?;

    let first_day = DateTime::from_timestamp(epoch, 0)
        .ok_or_else(|| CoreError::InvalidInput("invalid start epoch".into()))?
        .with_timezone(&zone)
        .date_naive();
    let mut previous = epoch as f64;

    let mut canonical: BTreeMap<String, String> = BTreeMap::new();
    let mut canonical_next = 1usize;
    let mut label = |raw: Option<String>| -> Option<String> {
        let r = raw?;
        if let Some(existing) = canonical.get(&r) {
            return Some(existing.clone());
        }
        let assigned = format!("Speaker {canonical_next}");
        canonical_next += 1;
        canonical.insert(r, assigned.clone());
        Some(assigned)
    };

    let mut report = AlignmentReport {
        version: 1,
        source_sha256,
        rows: Vec::new(),
        coverage: DiarizationCoverage {
            total_remote_lines: 0,
            unresolved_remote_lines: 0,
            labeled_remote_words: 0,
            unresolved_remote_words: 0,
        },
    };

    let mut rendered: Vec<(i64, String, bool)> = Vec::new();
    let mut line_count = 0usize;

    for (source_line, raw_ln) in raw_text.split_inclusive('\n').enumerate() {
        let stripped = raw_ln.trim_end_matches('\n');
        let Some(caps) = LINE_RE.captures(stripped) else {
            let last_off = rendered.last().map(|r| r.0).unwrap_or(-1);
            rendered.push((last_off, raw_ln.to_string(), false));
            continue;
        };
        let h_str = &caps[1];
        let m_str = &caps[2];
        let s_str = &caps[3];
        let rest = &caps[4];

        let rel = if let Some(offs) = offsets_ms {
            let off = *offs
                .get(line_count)
                .ok_or_else(|| CoreError::InvalidInput("invalid transcript offset".into()))?;
            if !off.is_finite() || off < 0.0 {
                return Err(CoreError::InvalidInput("invalid transcript offset".into()));
            }
            off / 1000.0
        } else {
            let wall = resolve_wall_epoch(
                first_day,
                zone,
                epoch,
                previous,
                h_str.parse().unwrap(),
                m_str.parse().unwrap(),
                s_str.parse().unwrap(),
            )?;
            previous = previous.max(wall);
            wall - epoch as f64
        };
        line_count += 1;

        let rel_ms = (rel * 1000.0).round() as i64;
        if rest.starts_with("Me: ") {
            rendered.push((rel_ms, format!("[{h_str}:{m_str}:{s_str}] {rest}\n"), true));
            continue;
        }

        let key = (rel_ms, rest.to_string());
        let (seg_end, matched_words): (Option<f64>, Vec<RawWord>) =
            if let Some(&end) = receipts.intervals.get(&key) {
                let w = receipts.word_intervals.get(&key).cloned().unwrap_or_default();
                (Some(end), w)
            } else {
                lookup_trimmed_suffix_receipt(&receipts, rel, rest)
            };
        let spk = speaker_at(segs, rel, seg_end).map(str::to_string);
        let mut parts = if spk.is_none() {
            refine_line(segs, rest, &matched_words, refined_map.get(&key).copied())?
        } else {
            Vec::new()
        };
        if parts.is_empty() {
            parts.push(Part {
                start: 0,
                end: rest.chars().count(),
                offset_ms: Some(rel_ms),
                raw_speaker: spk.clone(),
                reasons: vec![if spk.is_some() {
                    "segment".into()
                } else {
                    "unresolved_segment".into()
                }],
            });
        }
        if parts.len() == 1 {
            parts[0].offset_ms = Some(rel_ms);
        }
        report.coverage.total_remote_lines += 1;
        if parts.iter().any(|p| p.raw_speaker.is_none()) {
            report.coverage.unresolved_remote_lines += 1;
        }

        let mut previous_offset = rel_ms;
        let is_split = parts.len() > 1;
        for part in parts {
            let offset_ms = part.offset_ms.unwrap_or(previous_offset).max(previous_offset);
            previous_offset = offset_ms;
            let source_end_ms = seg_end.map(|e| (e * 1000.0).round() as i64);
            let speaker = label(part.raw_speaker);
            let text = slice_chars(rest, part.start, part.end).trim();
            let word_count = text.split_whitespace().count() as u64;
            if speaker.is_some() {
                report.coverage.labeled_remote_words += word_count;
            } else {
                report.coverage.unresolved_remote_words += word_count;
            }
            let stamp = if is_split {
                format_local_hms(epoch as f64 + offset_ms as f64 / 1000.0, zone)
            } else {
                format!("{h_str}:{m_str}:{s_str}")
            };
            let display_speaker = speaker.as_deref().unwrap_or("Unknown speaker");
            rendered.push((
                offset_ms,
                format!("[{stamp}] {display_speaker}: {text}\n"),
                true,
            ));
            report.rows.push(AlignmentRow {
                end: part.end,
                offset_ms,
                reasons: part.reasons,
                source_end_ms,
                source_line,
                source_offset_ms: rel_ms,
                speaker,
                start: part.start,
            });
        }
    }

    if let Some(offs) = offsets_ms
        && line_count != offs.len() {
            return Err(CoreError::InvalidInput(
                "transcript offset count mismatch".into(),
            ));
        }

    rendered.sort_by_key(|row| row.0);
    let mut out_text = String::with_capacity(raw_text.len() + 256);
    let mut out_offsets = Vec::with_capacity(rendered.len());
    for (off, text, timed) in rendered {
        out_text.push_str(&text);
        if timed {
            out_offsets.push(off);
        }
    }

    Ok(AlignOutput {
        rendered: out_text,
        offsets_ms: out_offsets,
        report,
    })
}

/// Write aligned transcript + `.offsets.json` + `.alignment.json` atomically.
pub fn write_align_outputs(out_path: &Path, output: &AlignOutput) -> Result<()> {
    atomic_write(out_path, output.rendered.as_bytes())?;
    let offsets_path = out_path.with_extension("offsets.json");
    let align_path = out_path.with_extension("alignment.json");
    let mut offsets_json = serde_json::to_string(&output.offsets_ms)?;
    offsets_json.push('\n');
    atomic_write(&offsets_path, offsets_json.as_bytes())?;
    let mut report_json = serde_json::to_string(&output.report)?;
    report_json.push('\n');
    atomic_write(&align_path, report_json.as_bytes())?;
    Ok(())
}

fn lookup_trimmed_suffix_receipt(
    receipts: &WindowReceiptData,
    rel_sec: f64,
    trimmed_text: &str,
) -> (Option<f64>, Vec<RawWord>) {
    let target_compact: String = trimmed_text
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    if target_compact.is_empty() {
        return (None, Vec::new());
    }
    let mut found: Option<(f64, Vec<RawWord>)> = None;
    for (k, words) in &receipts.word_intervals {
        if words.is_empty() {
            continue;
        }
        let full_compact: String = words
            .iter()
            .flat_map(|w| w.token.chars().filter(|c| !c.is_whitespace()))
            .collect();
        if !full_compact.ends_with(&target_compact) {
            continue;
        }
        let skip_chars = full_compact.chars().count() - target_compact.chars().count();
        let mut cursor = 0usize;
        let mut start_idx = None;
        for (idx, w) in words.iter().enumerate() {
            let tok_len = w.token.chars().filter(|c| !c.is_whitespace()).count();
            if tok_len == 0 {
                continue;
            }
            if cursor == skip_chars {
                start_idx = Some(idx);
                break;
            }
            if cursor > skip_chars {
                break;
            }
            cursor += tok_len;
        }
        let Some(si) = start_idx else {
            continue;
        };
        let slice = &words[si..];
        let Some(first_start) = slice.iter().find_map(|w| w.start) else {
            continue;
        };
        if (first_start - rel_sec).abs() > 0.02 {
            continue;
        }
        let Some(&end) = receipts.intervals.get(k) else {
            continue;
        };
        if found.is_some() {
            return (None, Vec::new());
        }
        found = Some((end, slice.to_vec()));
    }
    match found {
        Some((end, w)) => (Some(end), w),
        None => (None, Vec::new()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::tempdir;

    #[test]
    fn preserves_me_and_marks_simultaneous_crosstalk_unknown() {
        let dir = tempdir().unwrap();
        let tpath = dir.path().join("transcript.txt");
        fs::write(
            &tpath,
            "[15:00:05] Hello from remote\n[15:00:10] Both talking now\n[15:00:12] Me: Local reply\n",
        )
        .unwrap();
        let segs = vec![
            SpeakerSegment {
                start: 4.0,
                end: 8.0,
                speaker: "SPEAKER_00".into(),
            },
            SpeakerSegment {
                start: 9.0,
                end: 13.0,
                speaker: "SPEAKER_00".into(),
            },
            SpeakerSegment {
                start: 9.5,
                end: 13.0,
                speaker: "SPEAKER_01".into(),
            },
        ];
        let out = align_transcript(
            &tpath,
            &segs,
            1_700_000_000,
            chrono_tz::UTC,
            Some(&[5000.0, 10000.0, 12000.0]),
            None,
        )
        .unwrap();
        assert!(out.rendered.contains("Speaker 1: Hello from remote"));
        assert!(out.rendered.contains("Unknown speaker: Both talking now"));
        assert!(out.rendered.contains("Me: Local reply"));
        assert_eq!(out.report.coverage.labeled_remote_words, 3);
        assert_eq!(out.report.coverage.unresolved_remote_words, 3);
    }

    #[test]
    fn edge_collar_recovers_uncontested_leading_and_trailing_word_but_blocks_crosstalk() {
        let segs_clean = vec![SpeakerSegment {
            start: 10.10,
            end: 11.40,
            speaker: "SPEAKER_00".into(),
        }];
        let verified = vec![
            Some(RefinedWord { text: "So".into(), start: 10.00, end: 10.10 }),
            Some(RefinedWord { text: "this".into(), start: 10.15, end: 10.60 }),
            Some(RefinedWord { text: "works".into(), start: 10.70, end: 11.35 }),
            Some(RefinedWord { text: "now".into(), start: 11.40, end: 11.50 }),
        ];
        let parts = refine_line(&segs_clean, "So this works now", &[], Some(&verified)).unwrap();
        assert_eq!(parts.len(), 1);
        assert_eq!(parts[0].raw_speaker.as_deref(), Some("SPEAKER_00"));
        assert!(parts[0].reasons.iter().any(|r| r == "edge_collar_uncontested"));

        // With another speaker within +-250ms of leading word, edge collar MUST veto.
        let segs_contested = vec![
            SpeakerSegment { start: 9.50, end: 9.85, speaker: "SPEAKER_01".into() },
            SpeakerSegment { start: 10.10, end: 11.40, speaker: "SPEAKER_00".into() },
        ];
        let parts2 = refine_line(&segs_contested, "So this works now", &[], Some(&verified)).unwrap();
        assert_eq!(parts2[0].raw_speaker, None, "contested edge word must stay Unknown");
    }

    #[test]
    fn empty_speaker_segments_response_preserves_remote_words_unattributed_without_failing() {
        let segs = normalize_diarization_response(r#"{"speaker_segments":[]}"#).unwrap();
        assert!(segs.is_empty());
        assert!(normalize_diarization_response(r#"{}"#).is_err());
        assert!(
            normalize_diarization_response(r#"{"speaker_segments":[{"start":2.0,"end":1.0,"speaker":"S0"}]}"#)
                .is_err()
        );

        let dir = tempfile::tempdir().unwrap();
        let transcript = dir.path().join("transcript.txt");
        fs::write(&transcript, "[00:00:01] Hello there\n[00:00:03] Me: Hi back\n").unwrap();
        let out = align_transcript(&transcript, &segs, 1_700_000_000, chrono_tz::UTC, Some(&[1000.0, 3000.0]), None).unwrap();
        assert_eq!(out.report.coverage.labeled_remote_words, 0);
        assert_eq!(out.report.coverage.unresolved_remote_words, 2);
        assert!(out.rendered.contains("Unknown speaker: Hello there"));
        assert!(out.rendered.contains("Me: Hi back"));
    }

    #[test]
    fn remote_seam_prefix_trim_advances_offset_and_preserves_new_speaker_attribution() {
        let dir = tempfile::tempdir().unwrap();
        let wdir = dir.path().join(".record-call/windows");
        fs::create_dir_all(wdir.join("000001")).unwrap();

        let call_json = serde_json::json!({
            "segments": [{
                "start": 0.83,
                "end": 5.00,
                "text": " that it works well, now Speaker two replies.",
                "words": [
                    {"word": " that", "start": 0.83, "end": 1.10},
                    {"word": " it", "start": 1.10, "end": 1.30},
                    {"word": " works", "start": 1.30, "end": 1.60},
                    {"word": " well,", "start": 1.60, "end": 1.95},
                    {"word": " now", "start": 2.20, "end": 2.60},
                    {"word": " Speaker", "start": 2.60, "end": 3.40},
                    {"word": " two", "start": 3.40, "end": 4.00},
                    {"word": " replies.", "start": 4.00, "end": 5.00}
                ]
            }]
        });
        let call_raw = call_json.to_string();
        fs::write(wdir.join("000001/call.json"), &call_raw).unwrap();
        let ok = serde_json::json!({
            "outputHash": crate::wav::sha256_bytes(call_raw.as_bytes()),
            "parameters": {"startMs": 30_000.0, "endMs": 60_000.0, "emitEndMs": 60_000.0},
            "wordTimestampsTimeline": "original"
        });
        fs::write(wdir.join("000001/call.ok.json"), ok.to_string()).unwrap();

        let win0 = (
            "[00:00:26] go beyond 45 seconds and that it works well.\n".to_string(),
            vec![26_680],
        );
        let win1 = (
            "[00:00:30] that it works well, now Speaker two replies.\n".to_string(),
            vec![30_830],
        );
        let (reconciled, offsets) =
            crate::merge::reconcile_window_seams_with_receipts(&[win0, win1], Some(&wdir));
        assert_eq!(
            offsets,
            vec![26_680, 32_200],
            "trimmed remote line must advance to first retained word offset"
        );
        assert!(reconciled.contains("now Speaker two replies."), "{reconciled}");
        assert_eq!(
            reconciled.to_lowercase().matches("that it works well").count(),
            1
        );

        let transcript = dir.path().join("transcript.txt");
        fs::write(&transcript, &reconciled).unwrap();
        // Speaker 1 ends right at the trim (32.0s); Speaker 2 starts at 32.1s.
        let segs = vec![
            SpeakerSegment { start: 26.0, end: 32.0, speaker: "SPEAKER_00".into() },
            SpeakerSegment { start: 32.1, end: 36.0, speaker: "SPEAKER_01".into() },
        ];
        let offs_f64: Vec<f64> = offsets.iter().map(|&v| v as f64).collect();
        let out = align_transcript(
            &transcript,
            &segs,
            1_700_000_000,
            chrono_tz::UTC,
            Some(&offs_f64),
            None,
        )
        .unwrap();
        assert!(
            out.rendered
                .contains("Speaker 1: go beyond 45 seconds and that it works well."),
            "{}",
            out.rendered
        );
        assert!(
            out.rendered.contains("Speaker 2: now Speaker two replies."),
            "retained remote sentence after trim must be attributed to Speaker 2, not Speaker 1:\n{}",
            out.rendered
        );
    }
}
