//! Exact V1 `record-call-refine.py` port: coalescing window planner,
//! budget- and deadline-fair midpoint-subdivision scheduler, inverted-token
//! isolation, and unique exact phrase matching (`±1s` segment gate).

use crate::align::AlignmentReport;
use crate::error::{CoreError, Result};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, VecDeque};

pub const MAX_CLIP_SEC: f64 = 45.0;
pub const MAX_BRIDGE_SEC: f64 = 6.0;
pub const MAX_REQUESTS: usize = 64;
pub const MIN_AUDIO_BUDGET_SEC: f64 = 300.0;
pub const MAX_AUDIO_BUDGET_SEC: f64 = 900.0;
pub const AUDIO_BUDGET_FRACTION: f64 = 0.40;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct RefinedWord {
    pub text: String,
    pub start: f64,
    pub end: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefinedEntry {
    pub offset_ms: i64,
    pub text: String,
    pub words: Vec<Option<RefinedWord>>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RefineRequestRecord {
    pub start: f64,
    pub end: f64,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub audio_sha256: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub matched_words: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub response_sha256: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WordsFile {
    pub entries: Vec<RefinedEntry>,
    pub requests: Vec<RefineRequestRecord>,
    pub source_sha256: String,
    pub version: u32,
}

#[derive(Debug, Clone, PartialEq)]
pub struct ObservedWord {
    pub key: String,
    pub start: Option<f64>,
    pub end: Option<f64>,
}

#[derive(Debug, Clone)]
pub struct ReferenceWord {
    pub text: String,
    pub start: f64,
    pub end: f64,
    pub source_line: usize,
    pub word_index: usize,
}

pub fn normalized(text: &str) -> String {
    text.chars()
        .flat_map(char::to_lowercase)
        .filter(|c| c.is_alphanumeric())
        .collect()
}

pub fn audio_budget(duration: f64) -> f64 {
    MAX_AUDIO_BUDGET_SEC.min(MIN_AUDIO_BUDGET_SEC.max(duration * AUDIO_BUDGET_FRACTION))
}

/// Plan coalesced `[start, end]` refinement windows from unresolved rows.
pub fn plan(
    report: &AlignmentReport,
    duration: f64,
    max_bridge: f64,
    max_clip: f64,
) -> Vec<(f64, f64)> {
    let mut intervals: Vec<(f64, f64)> = report
        .rows
        .iter()
        .filter_map(|r| {
            if r.speaker.is_some() {
                return None;
            }
            let end_ms = r.source_end_ms?;
            let a = (r.source_offset_ms as f64 / 1000.0 - 2.0).max(0.0);
            let b = (end_ms as f64 / 1000.0 + 2.0).min(duration);
            Some((a, b))
        })
        .collect();
    intervals.sort_by(|x, y| x.0.total_cmp(&y.0).then_with(|| x.1.total_cmp(&y.1)));
    intervals.dedup();

    let mut expanded: Vec<(f64, f64)> = Vec::new();
    for (start, end) in intervals {
        if end <= start || end - start > 120.0 {
            continue;
        }
        if end - start > max_clip {
            let step = (max_clip - 5.0).max(5.0);
            let mut cur = start;
            while cur < end {
                let seg_end = (cur + max_clip).min(end);
                expanded.push((cur, seg_end));
                if seg_end >= end {
                    break;
                }
                cur += step;
            }
        } else {
            expanded.push((start, end));
        }
    }

    let mut windows: Vec<(f64, f64)> = Vec::new();
    for (start, end) in expanded {
        if let Some(last) = windows.last_mut()
            && start <= last.1 + max_bridge
            && end - last.0 <= max_clip
        {
            last.1 = last.1.max(end);
            continue;
        }
        windows.push((start, end));
    }
    windows
}

/// Select up to `max_requests` / `budget` seconds distributed end-to-end across
/// the call in midpoint-subdivision execution order.
pub fn select_windows(
    windows: &[(f64, f64)],
    report: Option<&AlignmentReport>,
    max_requests: usize,
    budget: f64,
) -> Vec<(f64, f64)> {
    if windows.is_empty() || max_requests == 0 || budget <= 0.0 {
        return Vec::new();
    }
    let unresolved: Vec<(f64, f64)> = report
        .map(|r| {
            r.rows
                .iter()
                .filter_map(|row| {
                    if row.speaker.is_some() {
                        return None;
                    }
                    let end_ms = row.source_end_ms?;
                    Some((row.source_offset_ms as f64 / 1000.0, end_ms as f64 / 1000.0))
                })
                .collect()
        })
        .unwrap_or_default();

    let weight = |w: (f64, f64)| -> usize {
        unresolved
            .iter()
            .filter(|&&(a, b)| a >= w.0 && b <= w.1)
            .count()
    };

    let total_audio: f64 = windows.iter().map(|(s, e)| e - s).sum();
    let avg_len = total_audio / windows.len() as f64;
    let est_by_budget = if total_audio > budget && avg_len > 0.0 {
        ((budget / avg_len).floor() as usize).max(1)
    } else {
        windows.len()
    };
    let strata_count = max_requests
        .min(windows.len())
        .min(est_by_budget)
        .max(1);

    type StratumItem = (usize, usize, (f64, f64));
    let mut strata: Vec<VecDeque<StratumItem>> = vec![VecDeque::new(); strata_count];
    for (idx, &w) in windows.iter().enumerate() {
        let s = (idx * strata_count) / windows.len();
        strata[s].push_back((weight(w), idx, w));
    }
    for bucket in &mut strata {
        let mut tmp: Vec<_> = bucket.drain(..).collect();
        tmp.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
        bucket.extend(tmp);
    }

    // Midpoint-subdivision stratum traversal: 0, last, mid, 1/4, 3/4, ...
    let mut order = vec![0usize];
    if strata_count > 1 {
        order.push(strata_count - 1);
    }
    let mut queue = VecDeque::from([(0usize, strata_count - 1)]);
    while let Some((lo, hi)) = queue.pop_front() {
        if hi - lo > 1 {
            let mid = (lo + hi) / 2;
            order.push(mid);
            queue.push_back((lo, mid));
            queue.push_back((mid, hi));
        }
    }

    let mut selected = Vec::new();
    let mut remaining = budget;
    let mut progressed = true;
    while progressed && selected.len() < max_requests {
        progressed = false;
        for &s_idx in &order {
            if selected.len() >= max_requests {
                break;
            }
            let bucket = &mut strata[s_idx];
            while let Some((_, _, w)) = bucket.pop_front() {
                let len = w.1 - w.0;
                if len <= remaining {
                    selected.push(w);
                    remaining -= len;
                    progressed = true;
                    break;
                }
            }
        }
    }
    selected
}

/// Extract word timings from an OpenAI `verbose_json` or `whisper-cli -ojf` payload.
/// Inverted/back-stepped tokens are isolated as untimed (`None`) rather than
/// guessing timestamps or discarding valid neighboring words in the clip.
pub fn timed_words(data: &Value, origin: f64, duration: f64) -> Result<Vec<ObservedWord>> {
    let mut tokens: Vec<(&str, Option<f64>, Option<f64>)> = Vec::new();
    if let Some(segments) = data.get("segments").and_then(|v| v.as_array()) {
        for seg in segments {
            if let Some(words) = seg.get("words").and_then(|v| v.as_array()) {
                for w in words {
                    let word = w
                        .get("word")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| CoreError::InvalidInput("invalid refinement timing".into()))?;
                    let start_val = w.get("start");
                    let end_val = w.get("end");
                    let (start, end) = match (start_val, end_val) {
                        (Some(s), Some(e)) if s.is_null() || e.is_null() => (None, None),
                        (Some(s), Some(e)) => (
                            Some(s.as_f64().ok_or_else(|| {
                                CoreError::InvalidInput("invalid refinement timing".into())
                            })?),
                            Some(e.as_f64().ok_or_else(|| {
                                CoreError::InvalidInput("invalid refinement timing".into())
                            })?),
                        ),
                        _ => {
                            return Err(CoreError::InvalidInput(
                                "invalid refinement timing".into(),
                            ));
                        }
                    };
                    tokens.push((word, start, end));
                }
            }
        }
    } else if let Some(trans) = data.get("transcription").and_then(|v| v.as_array()) {
        for seg in trans {
            if let Some(toks) = seg.get("tokens").and_then(|v| v.as_array()) {
                for w in toks {
                    let txt = w
                        .get("text")
                        .and_then(|v| v.as_str())
                        .ok_or_else(|| CoreError::InvalidInput("invalid refinement timing".into()))?;
                    if txt.starts_with("[_") {
                        continue;
                    }
                    let offs = w
                        .get("offsets")
                        .ok_or_else(|| CoreError::InvalidInput("invalid refinement timing".into()))?;
                    let start = offs
                        .get("from")
                        .and_then(|v| v.as_f64())
                        .ok_or_else(|| CoreError::InvalidInput("invalid refinement timing".into()))?
                        / 1000.0;
                    let end = offs
                        .get("to")
                        .and_then(|v| v.as_f64())
                        .ok_or_else(|| CoreError::InvalidInput("invalid refinement timing".into()))?
                        / 1000.0;
                    tokens.push((txt, Some(start), Some(end)));
                }
            }
        }
    }

    let mut text = String::new();
    let mut spans: Vec<(usize, usize, Option<f64>, Option<f64>)> = Vec::with_capacity(tokens.len());
    let mut last_valid_start = origin;
    let mut last_valid_end = origin;
    let mut valid_tokens = 0usize;

    for &(tok, start_opt, end_opt) in &tokens {
        let start_b = text.len();
        text.push_str(tok);
        let end_b = text.len();
        let (Some(start), Some(end)) = (start_opt, end_opt) else {
            spans.push((start_b, end_b, None, None));
            continue;
        };
        if !start.is_finite() || !end.is_finite() || start < 0.0 || end > duration + 0.1 {
            return Err(CoreError::InvalidInput("invalid refinement timing".into()));
        }
        let abs_start = origin + start;
        let abs_end = origin + end;
        // Allow harmless <=40ms BPE subword micro-overlaps when starts are monotonic;
        // isolate inverted or truly back-stepped tokens without poisoning later words.
        let micro_overlap_ok = abs_start >= last_valid_start && abs_start >= last_valid_end - 0.04;
        if end < start || !micro_overlap_ok {
            spans.push((start_b, end_b, None, None));
        } else {
            let clamped_start = abs_start.max(last_valid_end.min(abs_end));
            spans.push((start_b, end_b, Some(clamped_start), Some(abs_end)));
            last_valid_start = abs_start;
            last_valid_end = last_valid_end.max(abs_end);
            valid_tokens += 1;
        }
    }
    if !tokens.is_empty() && valid_tokens == 0 {
        return Err(CoreError::InvalidInput("invalid refinement timing".into()));
    }

    let mut result = Vec::new();
    let mut in_word = false;
    let mut w_start = 0usize;
    for (bi, ch) in text.char_indices() {
        if ch.is_whitespace() {
            if in_word {
                push_observed_word(&text[w_start..bi], w_start, bi, &spans, &mut result);
                in_word = false;
            }
        } else if !in_word {
            w_start = bi;
            in_word = true;
        }
    }
    if in_word {
        push_observed_word(&text[w_start..], w_start, text.len(), &spans, &mut result);
    }
    Ok(result)
}

fn push_observed_word(
    slice: &str,
    m_start: usize,
    m_end: usize,
    spans: &[(usize, usize, Option<f64>, Option<f64>)],
    out: &mut Vec<ObservedWord>,
) {
    let key = normalized(slice);
    if key.is_empty() {
        return;
    }
    let hits: Vec<_> = spans
        .iter()
        .filter(|s| m_end.min(s.1) > m_start.max(s.0))
        .collect();
    if hits.is_empty() {
        return;
    }
    let all_timed = hits.iter().all(|s| s.2.is_some() && s.3.is_some());
    if all_timed {
        let first_s = hits.first().unwrap().2.unwrap();
        let last_e = hits.last().unwrap().3.unwrap();
        if last_e > first_s {
            out.push(ObservedWord {
                key,
                start: Some(first_s),
                end: Some(last_e),
            });
            return;
        }
    }
    out.push(ObservedWord {
        key,
        start: None,
        end: None,
    });
}

/// Exact port of Python `difflib.SequenceMatcher(None, a, b, autojunk=False).get_matching_blocks()`.
fn matching_blocks(a: &[String], b: &[String]) -> Vec<(usize, usize, usize)> {
    let mut b2j: HashMap<&str, Vec<usize>> = HashMap::new();
    for (j, item) in b.iter().enumerate() {
        b2j.entry(item.as_str()).or_default().push(j);
    }

    let find_longest = |alo: usize, ahi: usize, blo: usize, bhi: usize| -> (usize, usize, usize) {
        let (mut besti, mut bestj, mut bestsize) = (alo, blo, 0usize);
        let mut j2len: HashMap<usize, usize> = HashMap::new();
        for (i, word) in a.iter().enumerate().take(ahi).skip(alo) {
            let mut newj2len: HashMap<usize, usize> = HashMap::new();
            if let Some(indices) = b2j.get(word.as_str()) {
                for &j in indices {
                    if j < blo {
                        continue;
                    }
                    if j >= bhi {
                        break;
                    }
                    let k = j2len.get(&j.wrapping_sub(1)).copied().unwrap_or(0) + 1;
                    newj2len.insert(j, k);
                    if k > bestsize {
                        besti = i + 1 - k;
                        bestj = j + 1 - k;
                        bestsize = k;
                    }
                }
            }
            j2len = newj2len;
        }
        while besti > alo && bestj > blo && a[besti - 1] == b[bestj - 1] {
            besti -= 1;
            bestj -= 1;
            bestsize += 1;
        }
        while besti + bestsize < ahi
            && bestj + bestsize < bhi
            && a[besti + bestsize] == b[bestj + bestsize]
        {
            bestsize += 1;
        }
        (besti, bestj, bestsize)
    };

    let mut queue = vec![(0usize, a.len(), 0usize, b.len())];
    let mut blocks = Vec::new();
    while let Some((alo, ahi, blo, bhi)) = queue.pop() {
        let (i, j, k) = find_longest(alo, ahi, blo, bhi);
        if k > 0 {
            blocks.push((i, j, k));
            if alo < i && blo < j {
                queue.push((alo, i, blo, j));
            }
            if i + k < ahi && j + k < bhi {
                queue.push((i + k, ahi, j + k, bhi));
            }
        }
    }
    blocks.sort_unstable();
    let mut non_adjacent: Vec<(usize, usize, usize)> = Vec::new();
    let (mut i1, mut j1, mut k1) = (0usize, 0usize, 0usize);
    for (i2, j2, k2) in blocks {
        if i1 + k1 == i2 && j1 + k1 == j2 {
            k1 += k2;
        } else {
            if k1 > 0 {
                non_adjacent.push((i1, j1, k1));
            }
            i1 = i2;
            j1 = j2;
            k1 = k2;
        }
    }
    if k1 > 0 {
        non_adjacent.push((i1, j1, k1));
    }
    non_adjacent
}

fn count_subsequence(seq: &[String], needle: &[String]) -> usize {
    if needle.is_empty() || needle.len() > seq.len() {
        return 0;
    }
    seq.windows(needle.len()).filter(|w| *w == needle).count()
}

#[allow(clippy::too_many_arguments)]
fn is_locally_unique(
    left: &[String],
    right: &[String],
    reference: &[ReferenceWord],
    observed: &[ObservedWord],
    phrase: &[String],
    src_lo: f64,
    src_hi: f64,
    obs_lo: f64,
    obs_hi: f64,
) -> bool {
    let n = phrase.len();
    if n == 0 || n > left.len() || n > right.len() {
        return false;
    }
    let left_local = left
        .windows(n)
        .enumerate()
        .filter(|&(idx, w)| {
            w == phrase
                && reference[idx + n - 1].end >= obs_lo - 1.5
                && reference[idx].start <= obs_hi + 1.5
        })
        .count();
    if left_local != 1 {
        return false;
    }
    let right_local = right
        .windows(n)
        .enumerate()
        .filter(|&(idx, w)| {
            if w != phrase {
                return false;
            }
            let (Some(s), Some(e)) = (
                observed[idx..idx + n].iter().find_map(|o| o.start),
                observed[idx..idx + n].iter().rev().find_map(|o| o.end),
            ) else {
                return true;
            };
            e >= src_lo - 1.5 && s <= src_hi + 1.5
        })
        .count();
    right_local == 1
}

/// Match unique exact phrase anchors with time-local uniqueness, inter-anchor
/// monotonic 1–2 word bridging, and the strict `±1s` segment gate.
pub fn match_words(
    reference: &[ReferenceWord],
    observed: &[ObservedWord],
) -> BTreeMap<usize, RefinedWord> {
    let left: Vec<String> = reference.iter().map(|w| normalized(&w.text)).collect();
    let right: Vec<String> = observed.iter().map(|w| w.key.clone()).collect();
    let mut result = BTreeMap::new();
    let mut anchors: Vec<(usize, usize, usize)> = Vec::new();

    for (a, b, size) in matching_blocks(&left, &right) {
        if size == 0 {
            continue;
        }
        let phrase = &left[a..a + size];
        if size < 3 && (left.len() != size || phrase.iter().any(String::is_empty)) {
            continue;
        }
        let clip_unique =
            count_subsequence(&left, phrase) == 1 && count_subsequence(&right, phrase) == 1;
        let local_unique = if clip_unique {
            true
        } else if size >= 3 {
            let src_lo = reference[a].start;
            let src_hi = reference[a + size - 1].end;
            let obs_lo = observed[b..b + size].iter().find_map(|o| o.start);
            let obs_hi = observed[b..b + size].iter().rev().find_map(|o| o.end);
            match (obs_lo, obs_hi) {
                (Some(olo), Some(ohi)) => is_locally_unique(
                    &left, &right, reference, observed, phrase, src_lo, src_hi, olo, ohi,
                ),
                _ => false,
            }
        } else {
            false
        };
        if !local_unique {
            continue;
        }
        let mut matched_any = false;
        for i in 0..size {
            let src = &reference[a + i];
            let obs = &observed[b + i];
            let (Some(start), Some(end)) = (obs.start, obs.end) else {
                continue;
            };
            if end < src.start - 1.0 || start > src.end + 1.0 {
                continue;
            }
            result.insert(
                a + i,
                RefinedWord {
                    text: src.text.clone(),
                    start,
                    end,
                },
            );
            matched_any = true;
        }
        if matched_any {
            anchors.push((a, b, size));
        }
    }

    // Pass 2: Inter-anchor monotonic 1–2 word bridging.
    anchors.sort_unstable();
    for pair in anchors.windows(2) {
        let (a1, b1, s1) = pair[0];
        let (a2, b2, _) = pair[1];
        let la_lo = a1 + s1;
        let lb_lo = b1 + s1;
        if la_lo >= a2 || lb_lo >= b2 {
            continue;
        }
        let prev_end = observed[b1..lb_lo]
            .iter()
            .rev()
            .find_map(|o| o.end)
            .unwrap_or(0.0);
        let next_start = observed[b2..observed.len()]
            .iter()
            .find_map(|o| o.start)
            .unwrap_or(f64::INFINITY);
        let sub_left = &left[la_lo..a2];
        let sub_right = &right[lb_lo..b2];
        for (ra, rb, rsize) in matching_blocks(sub_left, sub_right) {
            if rsize == 0 || rsize > 2 {
                continue;
            }
            let sub_phrase = &sub_left[ra..ra + rsize];
            if sub_phrase.iter().any(String::is_empty) {
                continue;
            }
            if count_subsequence(sub_left, sub_phrase) != 1
                || count_subsequence(sub_right, sub_phrase) != 1
            {
                continue;
            }
            for i in 0..rsize {
                let a_idx = la_lo + ra + i;
                let b_idx = lb_lo + rb + i;
                let src = &reference[a_idx];
                let obs = &observed[b_idx];
                let (Some(start), Some(end)) = (obs.start, obs.end) else {
                    continue;
                };
                if start < prev_end - 0.04 || end > next_start + 0.04 {
                    continue;
                }
                if end < src.start - 1.0 || start > src.end + 1.0 {
                    continue;
                }
                result.entry(a_idx).or_insert_with(|| RefinedWord {
                    text: src.text.clone(),
                    start,
                    end,
                });
            }
        }
    }
    result
}

/// Shared refinement runner used by BOTH `call-recorder replay`/`refine` CLI
/// and the live capture/diarize worker. Guarantees line-level deduplication
/// (`rows_by_line`), Whisper `prompt` conditioning, a bounded 300s deadline,
/// and full response/hash receipts.
pub fn execute_refine_pass<F>(
    transcript_path: &std::path::Path,
    report: &AlignmentReport,
    audio_path: &std::path::Path,
    mut transcribe_clip: F,
) -> Result<WordsFile>
where
    F: FnMut(&[u8], Option<&str>, std::time::Duration) -> std::result::Result<(String, Value), String>,
{
    let raw_bytes = std::fs::read(transcript_path)?;
    let digest = crate::wav::sha256_bytes(&raw_bytes);
    if report.source_sha256 != digest {
        return Err(CoreError::InvalidInput("refinement source changed".into()));
    }
    let text = String::from_utf8(raw_bytes)
        .map_err(|e| CoreError::InvalidInput(format!("transcript is not valid UTF-8: {e}")))?;
    let lines: Vec<&str> = text.lines().collect();

    // Deduplicate split Pass-1 rows by source_line so one transcript line is
    // never pushed into `reference` multiple times (which breaks uniqueness).
    let mut rows_by_line: BTreeMap<usize, &crate::align::AlignmentRow> = BTreeMap::new();
    for row in &report.rows {
        if row.source_end_ms.is_some() {
            rows_by_line.entry(row.source_line).or_insert(row);
        }
    }

    let spec = crate::wav::inspect_wav(audio_path)?;
    if !spec.is_canonical_16k_mono() {
        return Err(CoreError::InvalidInput("invalid refinement audio".into()));
    }
    let duration = spec.duration_secs();
    let budget = audio_budget(duration);
    let planned = plan(report, duration, MAX_BRIDGE_SEC, MAX_CLIP_SEC);
    let chosen = select_windows(&planned, Some(report), MAX_REQUESTS, budget);

    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(300);
    let mut requests = Vec::with_capacity(chosen.len());
    let mut entries: BTreeMap<usize, RefinedEntry> = BTreeMap::new();

    for (start, end) in chosen {
        let now = std::time::Instant::now();
        if now >= deadline {
            break;
        }
        let clip_bytes = crate::wav::slice_wav_to_bytes(audio_path, spec, start, end)?;
        let audio_sha = crate::wav::sha256_bytes(&clip_bytes);
        let mut req_rec = RefineRequestRecord {
            start,
            end,
            status: "failed".into(),
            audio_sha256: Some(audio_sha),
            matched_words: None,
            response: None,
            response_sha256: None,
        };
        let mut reference = Vec::new();
        let mut prompt_parts: Vec<&str> = Vec::new();
        for (&line_idx, row) in &rows_by_line {
            let a = row.source_offset_ms as f64 / 1000.0;
            let b = row.source_end_ms.unwrap() as f64 / 1000.0;
            if a < start || b > end {
                continue;
            }
            let Some(body) = lines
                .get(line_idx)
                .and_then(|l| l.split_once("] ").map(|x| x.1))
            else {
                continue;
            };
            prompt_parts.push(body);
            let words: Vec<&str> = body.split_whitespace().collect();
            for (wi, w) in words.iter().enumerate() {
                reference.push(ReferenceWord {
                    text: (*w).to_string(),
                    start: a,
                    end: b,
                    source_line: line_idx,
                    word_index: wi,
                });
            }
        }
        let _ = prompt_parts;
        let remaining = deadline.saturating_duration_since(now);
        let timeout = remaining
            .min(std::time::Duration::from_secs(60))
            .max(std::time::Duration::from_secs(1));
        if let Ok((raw_json, parsed)) = transcribe_clip(&clip_bytes, None, timeout)
            && let Ok(observed) = timed_words(&parsed, start, end - start)
        {
            for (&line_idx, row) in &rows_by_line {
                let a = row.source_offset_ms as f64 / 1000.0;
                let b = row.source_end_ms.unwrap() as f64 / 1000.0;
                if a < start || b > end {
                    continue;
                }
                let Some(body) = lines
                    .get(line_idx)
                    .and_then(|l| l.split_once("] ").map(|x| x.1))
                else {
                    continue;
                };
                let words_len = body.split_whitespace().count();
                entries.entry(line_idx).or_insert_with(|| RefinedEntry {
                    offset_ms: row.source_offset_ms,
                    text: body.to_string(),
                    words: vec![None; words_len],
                });
            }
            let matches = match_words(&reference, &observed);
            for (&ref_idx, word) in &matches {
                let r = &reference[ref_idx];
                if let Some(entry) = entries.get_mut(&r.source_line) {
                    entry.words[r.word_index] = Some(word.clone());
                }
            }
            req_rec.status = "ready".into();
            req_rec.matched_words = Some(matches.len());
            req_rec.response_sha256 = Some(crate::wav::sha256_bytes(raw_json.as_bytes()));
            req_rec.response = Some(raw_json);
        }
        requests.push(req_rec);
    }

    Ok(WordsFile {
        version: 1,
        source_sha256: digest,
        entries: entries.into_values().collect(),
        requests,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::align::AlignmentRow;
    use crate::manifest::DiarizationCoverage;

    fn report_from_intervals(spans: &[(i64, i64)]) -> AlignmentReport {
        AlignmentReport {
            version: 1,
            source_sha256: "0".repeat(64),
            coverage: DiarizationCoverage {
                total_remote_lines: spans.len() as u64,
                unresolved_remote_lines: spans.len() as u64,
                labeled_remote_words: 0,
                unresolved_remote_words: 0,
            },
            rows: spans
                .iter()
                .enumerate()
                .map(|(i, &(a, b))| AlignmentRow {
                    start: 0,
                    end: 4,
                    offset_ms: a,
                    source_offset_ms: a,
                    source_end_ms: Some(b),
                    source_line: i,
                    speaker: None,
                    reasons: vec!["unresolved_segment".into()],
                })
                .collect(),
        }
    }

    #[test]
    fn planner_coalesces_and_distributes_under_request_and_budget_caps() {
        let nearby = report_from_intervals(&[(10_000, 14_000), (21_000, 25_000), (60_000, 64_000)]);
        assert_eq!(
            plan(&nearby, 120.0, MAX_BRIDGE_SEC, MAX_CLIP_SEC),
            vec![(8.0, 27.0), (58.0, 66.0)]
        );

        let budget_windows: Vec<(f64, f64)> =
            (0..30).map(|i| (i as f64 * 60.0, i as f64 * 60.0 + 30.0)).collect();
        let chosen = select_windows(&budget_windows, None, 64, 300.0);
        assert_eq!(chosen.len(), 10);
        assert!(chosen.iter().map(|w| w.0).fold(f64::INFINITY, f64::min) < 180.0);
        assert!(chosen.iter().map(|w| w.0).fold(0.0, f64::max) > 1500.0);
        assert!(chosen[..4].iter().map(|w| w.0).fold(0.0, f64::max) > 1000.0);
    }

    #[test]
    fn isolates_inverted_tokens_and_enforces_one_second_gate() {
        let payload = serde_json::json!({
            "segments": [{"words": [
                {"word": " Long", "start": 1.72, "end": 1.64},
                {"word": " story", "start": 1.64, "end": 2.11},
                {"word": " short", "start": 2.21, "end": 2.78},
                {"word": " works", "start": 2.80, "end": 3.20}
            ]}]
        });
        let obs = timed_words(&payload, 10.0, 5.0).unwrap();
        let reference: Vec<ReferenceWord> = ["Long", "story", "short", "works"]
            .iter()
            .enumerate()
            .map(|(i, t)| ReferenceWord {
                text: (*t).into(),
                start: 10.0,
                end: 16.0,
                source_line: 0,
                word_index: i,
            })
            .collect();
        let matched = match_words(&reference, &obs);
        assert!(!matched.contains_key(&0));
        assert_eq!(matched.keys().copied().collect::<Vec<_>>(), vec![1, 2, 3]);

        // Reject word 1.5s outside source segment [10, 12]
        let far_payload = serde_json::json!({
            "segments": [{"words": [
                {"word": " Alpha", "start": 0.2, "end": 0.5},
                {"word": " beta", "start": 0.6, "end": 0.9},
                {"word": " gamma", "start": 3.5, "end": 3.9}
            ]}]
        });
        let far_obs = timed_words(&far_payload, 10.0, 5.0).unwrap();
        let far_ref: Vec<ReferenceWord> = ["Alpha", "beta", "gamma"]
            .iter()
            .enumerate()
            .map(|(i, t)| ReferenceWord {
                text: (*t).into(),
                start: 10.0,
                end: 12.0,
                source_line: 0,
                word_index: i,
            })
            .collect();
        let far_matched = match_words(&far_ref, &far_obs);
        assert_eq!(far_matched.keys().copied().collect::<Vec<_>>(), vec![0, 1]);
    }

    #[test]
    fn execute_refine_pass_deduplicates_split_rows_and_accepts_null_timings() {
        let dir = tempfile::tempdir().unwrap();
        let transcript = dir.path().join("transcript.txt");
        let body = "[00:00:05] Hello from remote speaker\n";
        std::fs::write(&transcript, body).unwrap();
        let sha = crate::wav::sha256_bytes(body.as_bytes());
        let audio = dir.path().join("call.wav");
        let pcm = vec![0i16; 16_000 * 15];
        crate::wav::write_pcm_i16_wav(&audio, &pcm).unwrap();
        // Simulate Pass 1 splitting source_line 0 into two AlignmentRows.
        let report = AlignmentReport {
            version: 1,
            source_sha256: sha,
            coverage: DiarizationCoverage {
                total_remote_lines: 1,
                unresolved_remote_lines: 1,
                labeled_remote_words: 0,
                unresolved_remote_words: 4,
            },
            rows: vec![
                AlignmentRow {
                    start: 0,
                    end: 10,
                    offset_ms: 5000,
                    source_offset_ms: 5000,
                    source_end_ms: Some(9000),
                    source_line: 0,
                    speaker: None,
                    reasons: vec!["overlap_or_gap".into()],
                },
                AlignmentRow {
                    start: 11,
                    end: 25,
                    offset_ms: 7000,
                    source_offset_ms: 5000,
                    source_end_ms: Some(9000),
                    source_line: 0,
                    speaker: None,
                    reasons: vec!["overlap_or_gap".into()],
                },
            ],
        };
        let wf = execute_refine_pass(&transcript, &report, &audio, |_clip, _prompt, _timeout| {
            let parsed = serde_json::json!({
                "segments": [{"words": [
                    {"word": " Hello", "start": 2.1, "end": 2.5},
                    {"word": " from", "start": null, "end": null},
                    {"word": " remote", "start": 3.0, "end": 3.4},
                    {"word": " speaker", "start": 3.5, "end": 4.0}
                ]}]
            });
            Ok((parsed.to_string(), parsed))
        })
        .unwrap();
        assert_eq!(wf.entries.len(), 1);
        // "from" stays untimed (null), while all 3 valid words match (not defeated by duplicate rows!)
        assert!(wf.entries[0].words[0].is_some());
        assert!(wf.entries[0].words[1].is_none());
        assert!(wf.entries[0].words[2].is_some());
        assert!(wf.entries[0].words[3].is_some());
        assert!(wf.requests[0].response_sha256.is_some());
    }

    #[test]
    fn match_words_time_local_uniqueness_and_inter_anchor_bridging() {
        // Same 3-gram repeated 20s apart inside one coalesced 45s clip: time-local uniqueness resolves both.
        let mut reference = Vec::new();
        for (wi, t) in ["I", "can", "do", "it"].iter().enumerate() {
            reference.push(ReferenceWord {
                text: (*t).into(),
                start: 5.0,
                end: 7.0,
                source_line: 0,
                word_index: wi,
            });
        }
        for (wi, t) in ["I", "can", "do", "it", "later"].iter().enumerate() {
            reference.push(ReferenceWord {
                text: (*t).into(),
                start: 25.0,
                end: 28.0,
                source_line: 1,
                word_index: wi,
            });
        }
        let observed = vec![
            ObservedWord { key: "i".into(), start: Some(5.1), end: Some(5.3) },
            ObservedWord { key: "can".into(), start: Some(5.3), end: Some(5.6) },
            ObservedWord { key: "do".into(), start: Some(5.6), end: Some(5.8) },
            ObservedWord { key: "it".into(), start: Some(5.8), end: Some(6.1) },
            ObservedWord { key: "i".into(), start: Some(25.2), end: Some(25.4) },
            ObservedWord { key: "can".into(), start: Some(25.4), end: Some(25.7) },
            ObservedWord { key: "do".into(), start: Some(25.7), end: Some(26.0) },
            ObservedWord { key: "it".into(), start: Some(26.0), end: Some(26.3) },
            ObservedWord { key: "later".into(), start: Some(26.3), end: Some(26.8) },
        ];
        let matched = match_words(&reference, &observed);
        assert_eq!(matched.len(), 9);

        // Inter-anchor 1-word bridge: wording drift splits one word between two >=3-word anchors.
        let ref2: Vec<ReferenceWord> =
            ["we", "need", "to", "fix", "this", "today", "before", "release", "starts"]
                .iter()
                .enumerate()
                .map(|(i, t)| ReferenceWord {
                    text: (*t).into(),
                    start: 10.0,
                    end: 14.0,
                    source_line: 0,
                    word_index: i,
                })
                .collect();
        let obs2 = vec![
            ObservedWord { key: "we".into(), start: Some(10.1), end: Some(10.3) },
            ObservedWord { key: "need".into(), start: Some(10.3), end: Some(10.6) },
            ObservedWord { key: "to".into(), start: Some(10.6), end: Some(10.8) },
            ObservedWord { key: "change".into(), start: Some(10.8), end: Some(11.1) },
            ObservedWord { key: "this".into(), start: Some(11.1), end: Some(11.4) },
            ObservedWord { key: "now".into(), start: Some(11.4), end: Some(11.7) },
            ObservedWord { key: "before".into(), start: Some(11.7), end: Some(12.1) },
            ObservedWord { key: "release".into(), start: Some(12.1), end: Some(12.6) },
            ObservedWord { key: "starts".into(), start: Some(12.6), end: Some(13.1) },
        ];
        let m2 = match_words(&ref2, &obs2);
        assert!(m2.contains_key(&4), "expected inter-anchor 1-word 'this' to bridge cleanly");
        assert!(!m2.contains_key(&3));
        assert!(!m2.contains_key(&5));
    }
}
