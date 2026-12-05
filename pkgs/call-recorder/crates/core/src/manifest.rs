//! V1-compatible `recording.json`, `.record-call/state.json`, coverage math,
//! and `status --json` payload definitions.

use crate::error::{CoreError, Failure, Result};
use crate::wav::sha256_file;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;
use std::fs;
use std::path::Path;
use std::sync::LazyLock;

pub const SIDES: [&str; 2] = ["call", "mic"];
pub const ACTIVE_STATUSES: [&str; 4] = ["starting", "recording", "finalizing", "diarizing"];
pub const EDGE_TOLERANCE_MS: f64 = 1_000.0;
pub const MIN_MINOR_GAP_DURATION_MS: f64 = 300_000.0;
pub const MAX_MINOR_GAP_MS: f64 = 2_000.0;
pub const MAX_MINOR_GAPS_PER_SIDE_MS: f64 = 5_000.0;
pub const MAX_MINOR_GAP_FRACTION: f64 = 0.005;
pub const MINOR_GAP_REASONS: [&str; 4] = [
    "capture_gap",
    "capture_restarted",
    "routing_uncertain",
    "microphone_source_uncertain",
];

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptDescriptor {
    pub path: String,
    pub sha256: String,
    pub bytes: u64,
    pub speech_turns: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceDescriptor {
    pub kind: String,
    pub transcript: Option<TranscriptDescriptor>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MissingGap {
    pub start_ms: f64,
    pub end_ms: f64,
    pub reason: String,
}

fn deserialize_null_as_nan<'de, D>(deserializer: D) -> std::result::Result<f64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let opt = Option::<f64>::deserialize(deserializer)?;
    Ok(opt.unwrap_or(f64::NAN))
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SideCoverage {
    #[serde(deserialize_with = "deserialize_null_as_nan")]
    pub capture_start_ms: f64,
    #[serde(deserialize_with = "deserialize_null_as_nan")]
    pub capture_end_ms: f64,
    pub captured_ms: f64,
    pub transcribed_ms: f64,
    #[serde(default)]
    pub missing: Vec<MissingGap>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample_clock_shortfall_ms: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sample_clock_drift_ppm: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture_end_unknown: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Coverage {
    pub complete: bool,
    pub duration_ms: f64,
    pub sides: BTreeMap<String, SideCoverage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub accepted_minor_gaps: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub capture_end_unknown: Option<bool>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingManifest {
    pub schema_version: u32,
    pub recording_id: String,
    pub revision: u64,
    pub status: String,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub finalized_at: Option<String>,
    pub time_zone: String,
    pub source: SourceDescriptor,
    pub coverage: Coverage,
    pub failure: Option<Failure>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FragmentRecord {
    pub path: String,
    pub start_ms: f64,
    pub end_ms: f64,
    pub sha256: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiarizationCoverage {
    pub total_remote_lines: u64,
    pub unresolved_remote_lines: u64,
    pub labeled_remote_words: u64,
    pub unresolved_remote_words: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiarizationState {
    pub status: String,
    #[serde(default)]
    pub attempts: u64,
    #[serde(default)]
    pub failure: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub coverage: Option<DiarizationCoverage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub started_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finished_at: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub speakers: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub transcript: Option<TranscriptDescriptor>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionState {
    pub recording_id: String,
    #[serde(default)]
    pub directory_base_name: Option<String>,
    #[serde(default)]
    pub directory_path: Option<String>,
    #[serde(default)]
    pub sink: String,
    #[serde(default)]
    pub unit: String,
    #[serde(default)]
    pub invocation_id: Option<String>,
    #[serde(default)]
    pub boot_id: String,
    #[serde(default)]
    pub runs: BTreeMap<String, Vec<Map<String, Value>>>,
    #[serde(default)]
    pub fragments: BTreeMap<String, Vec<FragmentRecord>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cleanup_completed_invocation_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub processed_transcript_sha: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub processed_transcript_path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub processed_revocation_pending: Option<bool>,
    #[serde(default)]
    pub whisper_server_url: String,
    #[serde(default)]
    pub diarization_server_url: String,
    #[serde(default)]
    pub diarization_model: String,
    #[serde(default = "default_turn_gap")]
    pub turn_gap: u64,
    #[serde(default)]
    pub model: String,
    #[serde(default)]
    pub finalization_stage: Option<String>,
    #[serde(default)]
    pub diarization: Option<DiarizationState>,
    #[serde(default)]
    pub capture_issues: Vec<Value>,
    #[serde(default)]
    pub routing_warning: Option<Value>,
    #[serde(default)]
    pub mic_source_warning: Option<Value>,
    #[serde(default)]
    pub last_published_transcript_sha: Option<String>,
    #[serde(default)]
    pub last_published_status: Option<String>,
    #[serde(default)]
    pub last_published_revision: Option<u64>,
    #[serde(default)]
    pub last_published_inbox_path: Option<String>,
    #[serde(default)]
    pub inbox_publish_error: Option<Value>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

fn default_turn_gap() -> u64 {
    8
}

pub fn read_manifest(dir: &Path) -> Result<RecordingManifest> {
    let raw = fs::read_to_string(dir.join("recording.json"))?;
    Ok(serde_json::from_str(&raw)?)
}

pub fn read_state(dir: &Path) -> Result<SessionState> {
    let raw = fs::read_to_string(dir.join(".record-call/state.json"))?;
    Ok(serde_json::from_str(&raw)?)
}

/// Exact V1 `format_missing_summary(coverage)`.
pub fn format_missing_summary(coverage: &Coverage) -> String {
    let mut pieces = Vec::new();
    let mut had_gap = false;
    for side in SIDES {
        let missing = coverage
            .sides
            .get(side)
            .map(|s| s.missing.as_slice())
            .unwrap_or(&[]);
        if missing.is_empty() {
            continue;
        }
        had_gap = true;
        let duration: f64 = missing
            .iter()
            .map(|g| (g.end_ms - g.start_ms).max(0.0))
            .sum();
        let label = if missing.len() == 1 { "gap" } else { "gaps" };
        pieces.push(format!(
            "{side}: {} {label} ({}ms)",
            missing.len(),
            duration.round() as i64
        ));
    }
    if !had_gap {
        return String::new();
    }
    for side in SIDES {
        let empty = coverage
            .sides
            .get(side)
            .map(|s| s.missing.is_empty())
            .unwrap_or(true);
        if empty {
            pieces.push(format!("{side}: none"));
        }
    }
    pieces.join("; ")
}

/// Exact V1 `transcript_is_diarized(transcript_path)`.
pub fn transcript_is_diarized(transcript_path: &str) -> bool {
    static RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^transcript\.diarized\.[0-9a-f]{32}\.turns\.txt$").unwrap());
    let name = Path::new(transcript_path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(transcript_path);
    RE.is_match(name)
}

/// Exact V1 `transcript_ready_without_coverage_warning(session)`.
pub fn transcript_ready_without_coverage_warning(
    dir: &Path,
    manifest: &RecordingManifest,
) -> bool {
    let cov = &manifest.coverage;
    if cov.capture_end_unknown == Some(true) {
        return false;
    }
    if manifest.time_zone.is_empty()
        || manifest.time_zone.len() > 100
        || manifest.time_zone.parse::<chrono_tz::Tz>().is_err()
    {
        return false;
    }
    if manifest.source.kind != "record-call" {
        return false;
    }
    let Some(transcript) = manifest.source.transcript.as_ref() else {
        return false;
    };
    if transcript.bytes == 0
        || transcript.bytes > 8_388_608
        || transcript.speech_turns == 0
        || transcript.speech_turns > 1_000_000
    {
        return false;
    }
    let status_ok = match manifest.status.as_str() {
        "ready" => manifest.failure.is_none() && cov.accepted_minor_gaps == Some(true),
        "incomplete" => manifest.failure.as_ref().is_some_and(|f| {
            f.stage == "capture" && f.code == "incomplete_audio_coverage" && !f.retryable
        }),
        _ => false,
    };
    if !status_ok {
        return false;
    }
    let duration = cov.duration_ms;
    if !duration.is_finite() || duration <= 0.0 {
        return false;
    }
    let minor = cov.accepted_minor_gaps == Some(true);
    let minor_budget = MAX_MINOR_GAPS_PER_SIDE_MS.min(duration * MAX_MINOR_GAP_FRACTION);
    if minor && duration < MIN_MINOR_GAP_DURATION_MS {
        return false;
    }
    let mut uncertainty = 0.0;
    let mut minor_count = 0usize;
    for name in SIDES {
        let Some(side) = cov.sides.get(name) else {
            return false;
        };
        if side.capture_end_unknown == Some(true) {
            return false;
        }
        let (start, end, captured, transcribed) = (
            side.capture_start_ms,
            side.capture_end_ms,
            side.captured_ms,
            side.transcribed_ms,
        );
        if ![start, end, captured, transcribed]
            .iter()
            .all(|v| v.is_finite() && *v >= 0.0)
            || end < start
            || captured > end - start + 1.0
            || (transcribed - captured).abs() > 1e-9
            || (manifest.status == "incomplete" && end > duration)
        {
            return false;
        }
        if let Some(shortfall) = side.sample_clock_shortfall_ms
            && (!shortfall.is_finite() || shortfall < 0.0 || shortfall > duration) {
                return false;
            }
        if side.missing.len() > 1000 {
            return false;
        }
        let mut gaps = vec![
            (0.0, duration.min(start)),
            (duration.min(end), duration),
        ];
        let mut previous_end = 0.0;
        let mut located_capture = 0.0;
        let mut minor_ms = 0.0;
        let mut known_capture_ms = 0.0;
        let mut continuous_start = 0.0;
        for gap in &side.missing {
            if !gap.start_ms.is_finite()
                || !gap.end_ms.is_finite()
                || gap.start_ms < 0.0
                || gap.start_ms >= gap.end_ms
                || gap.start_ms < previous_end
                || gap.reason == "not_transcribed"
            {
                return false;
            }
            if minor {
                if gap.start_ms > previous_end {
                    continuous_start = gap.start_ms;
                }
                if !MINOR_GAP_REASONS.contains(&gap.reason.as_str())
                    || gap.end_ms > duration
                    || gap.end_ms - continuous_start > MAX_MINOR_GAP_MS
                {
                    return false;
                }
                minor_ms += gap.end_ms - gap.start_ms;
                minor_count += 1;
                if gap.reason == "capture_gap" {
                    known_capture_ms += gap.end_ms - gap.start_ms;
                }
            }
            gaps.push((duration.min(gap.start_ms), duration.min(gap.end_ms)));
            if gap.reason == "capture_gap" {
                located_capture += (end.min(gap.end_ms) - start.max(gap.start_ms)).max(0.0);
            }
            previous_end = gap.end_ms;
        }
        if minor
            && (minor_ms > minor_budget
                || start > EDGE_TOLERANCE_MS
                || (end - duration).abs() > EDGE_TOLERANCE_MS
                || side.sample_clock_shortfall_ms.is_some()
                || (end - start - captured - known_capture_ms).abs() > 1.0)
        {
            return false;
        }
        gaps.sort_by(|a, b| a.0.total_cmp(&b.0).then_with(|| a.1.total_cmp(&b.1)));
        let (mut union, mut through) = (0.0_f64, 0.0_f64);
        for (gs, ge) in gaps {
            union += (ge - through.max(gs)).max(0.0);
            through = through.max(ge);
        }
        uncertainty += duration.min(union + (end - start - captured - located_capture).max(0.0));
    }
    if uncertainty >= 30_000.0
        || (minor && minor_count == 0)
        || (manifest.status == "incomplete" && uncertainty <= 0.0)
    {
        return false;
    }
    let transcript_path = dir.join(&transcript.path);
    let Ok(meta) = fs::symlink_metadata(&transcript_path) else {
        return false;
    };
    if !meta.file_type().is_file() || meta.len() != transcript.bytes {
        return false;
    }
    let Ok(hash) = sha256_file(&transcript_path) else {
        return false;
    };
    if hash != transcript.sha256 {
        return false;
    }
    fs::read_to_string(&transcript_path)
        .map(|s| s.chars().any(|c| !c.is_whitespace() && c != '\u{feff}'))
        .unwrap_or(false)
}

/// Build the V1-compatible `status --json` object for a recording directory (or idle when `None`).
pub fn build_status_json(dir: Option<&Path>) -> Result<Value> {
    let Some(dir) = dir else {
        return Ok(serde_json::json!({
            "status": "idle",
            "canStartRecording": true,
            "failure": Value::Null,
        }));
    };
    let manifest = read_manifest(dir)?;
    let state = read_state(dir)?;
    let mut obj = match serde_json::to_value(&manifest)? {
        Value::Object(m) => m,
        _ => return Err(CoreError::InvalidInput("manifest is not an object".into())),
    };
    let ready_no_warn = transcript_ready_without_coverage_warning(dir, &manifest);
    obj.insert(
        "transcriptReadyWithoutCoverageWarning".into(),
        Value::Bool(ready_no_warn),
    );
    obj.insert(
        "outputDir".into(),
        Value::String(dir.display().to_string()),
    );
    obj.insert("sinkName".into(), Value::String(state.sink.clone()));
    obj.insert(
        "captureIssues".into(),
        Value::Array(state.capture_issues.clone()),
    );
    obj.insert(
        "routingWarning".into(),
        state.routing_warning.clone().unwrap_or(Value::Null),
    );
    obj.insert(
        "micSourceWarning".into(),
        state.mic_source_warning.clone().unwrap_or(Value::Null),
    );
    let diar = state.diarization.clone().unwrap_or(DiarizationState {
        status: "pending".into(),
        attempts: 0,
        failure: None,
        coverage: None,
        started_at: None,
        finished_at: None,
        speakers: None,
        transcript: None,
        reason: None,
    });
    let mut status_str = manifest.status.clone();
    if status_str == "ready" && diar.status == "running" {
        status_str = "diarizing".into();
        obj.insert("status".into(), Value::String(status_str.clone()));
    }
    obj.insert("diarization".into(), serde_json::to_value(&diar)?);
    let can_start = if status_str == "diarizing" {
        true
    } else if status_str == "finalizing" {
        manifest.ended_at.is_some()
            && state.finalization_stage.as_deref() == Some("diarizing")
            && diar.status == "running"
    } else {
        !ACTIVE_STATUSES.contains(&status_str.as_str())
    };
    obj.insert("canStartRecording".into(), Value::Bool(can_start));
    let has_retained = state.fragments.values().any(|list| !list.is_empty())
        || dir.join("chunks").read_dir().ok().is_some_and(|mut it| {
            it.any(|e| {
                e.ok()
                    .and_then(|de| de.file_name().into_string().ok())
                    .is_some_and(|n| n.ends_with(".wav"))
            })
        });
    let salvageable =
        status_str == "incomplete" && manifest.ended_at.is_none() && has_retained;
    obj.insert("salvageable".into(), Value::Bool(salvageable));
    Ok(Value::Object(obj))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn missing_summary_formats_exact_v1_strings() {
        let mut sides = BTreeMap::new();
        sides.insert(
            "call".into(),
            SideCoverage {
                capture_start_ms: 0.0,
                capture_end_ms: 60_000.0,
                captured_ms: 60_000.0,
                transcribed_ms: 60_000.0,
                missing: vec![],
                sample_clock_shortfall_ms: None,
                sample_clock_drift_ppm: None,
                capture_end_unknown: None,
            },
        );
        sides.insert(
            "mic".into(),
            SideCoverage {
                capture_start_ms: 0.0,
                capture_end_ms: 60_000.0,
                captured_ms: 58_000.0,
                transcribed_ms: 58_000.0,
                missing: vec![MissingGap {
                    start_ms: 1000.0,
                    end_ms: 3000.0,
                    reason: "capture_gap".into(),
                }],
                sample_clock_shortfall_ms: None,
                sample_clock_drift_ppm: None,
                capture_end_unknown: None,
            },
        );
        let cov = Coverage {
            complete: false,
            duration_ms: 60_000.0,
            sides,
            accepted_minor_gaps: None,
            capture_end_unknown: None,
        };
        assert_eq!(
            format_missing_summary(&cov),
            "mic: 1 gap (2000ms); call: none"
        );
    }

    #[test]
    fn diarized_filename_matcher_matches_v1_regex() {
        assert!(transcript_is_diarized(
            "transcript.diarized.0123456789abcdef0123456789abcdef.turns.txt"
        ));
        assert!(!transcript_is_diarized(
            "transcript.attributed.0123456789abcdef0123456789abcdef.turns.txt"
        ));
        assert!(!transcript_is_diarized("transcript.turns.txt"));
    }
}
