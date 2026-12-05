//! V1-compatible coverage calculation & minor-gap acceptance.

use crate::manifest::{
    Coverage, FragmentRecord, MissingGap, RecordingManifest, SideCoverage, SourceDescriptor,
    EDGE_TOLERANCE_MS, MAX_MINOR_GAP_FRACTION, MAX_MINOR_GAP_MS, MAX_MINOR_GAPS_PER_SIDE_MS,
    MIN_MINOR_GAP_DURATION_MS, MINOR_GAP_REASONS, SIDES,
};
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Span {
    pub start_ms: f64,
    pub end_ms: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GapRecord {
    pub side: String,
    pub start_ms: f64,
    pub end_ms: f64,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PactlModule {
    pub index: u32,
    pub name: String,
    pub argument: String,
}

fn capture_end_tolerance(_duration_ms: f64) -> f64 {
    EDGE_TOLERANCE_MS
}

fn unset_ms() -> f64 {
    f64::NAN
}

fn is_unset_ms(v: f64) -> bool {
    v.is_nan()
}

pub fn intervals(items: &[Span]) -> Vec<Span> {
    let mut sorted: Vec<Span> = items
        .iter()
        .filter(|s| s.end_ms > s.start_ms)
        .cloned()
        .collect();
    sorted.sort_by(|a, b| a.start_ms.total_cmp(&b.start_ms));

    let mut result: Vec<Span> = Vec::new();
    for item in sorted {
        if let Some(last) = result.last_mut()
            && item.start_ms <= last.end_ms + 0.0625
        {
            last.end_ms = last.end_ms.max(item.end_ms);
        } else {
            result.push(item);
        }
    }
    result
}

pub fn interval_size(items: &[Span]) -> f64 {
    let merged = intervals(items);
    let sum: f64 = merged.iter().map(|s| s.end_ms - s.start_ms).sum();
    (sum * 10_000.0).round() / 10_000.0
}

pub fn intersect_fragments(
    fragments: &[FragmentRecord],
    start_ms: f64,
    end_ms: f64,
) -> Vec<Span> {
    fragments
        .iter()
        .filter(|f| f.end_ms > start_ms && f.start_ms < end_ms)
        .map(|f| Span {
            start_ms: start_ms.max(f.start_ms),
            end_ms: end_ms.min(f.end_ms),
        })
        .collect()
}

pub fn uncovered(captured: &[Span], covered: &[Span]) -> Vec<MissingGap> {
    let mut missing = Vec::new();
    for span in intervals(captured) {
        let mut cursor = span.start_ms;
        for done in intervals(covered) {
            if done.end_ms <= cursor || done.start_ms >= span.end_ms {
                continue;
            }
            if done.start_ms > cursor {
                missing.push(MissingGap {
                    start_ms: cursor,
                    end_ms: done.start_ms,
                    reason: "not_transcribed".into(),
                });
            }
            cursor = cursor.max(done.end_ms);
        }
        if cursor < span.end_ms {
            missing.push(MissingGap {
                start_ms: cursor,
                end_ms: span.end_ms,
                reason: "not_transcribed".into(),
            });
        }
    }
    missing
}

fn gap_reason_rank(reason: &str) -> (i32, &str) {
    if reason == "not_transcribed" {
        (0, reason)
    } else if !MINOR_GAP_REASONS.contains(&reason) {
        (1, reason)
    } else if reason == "capture_gap" {
        (2, reason)
    } else {
        (3, reason)
    }
}

pub fn bounded_missing(items: &[MissingGap], duration_ms: f64) -> Vec<MissingGap> {
    let mut clipped = Vec::new();
    for item in items {
        let start = item.start_ms.max(0.0);
        let end = item.end_ms.min(duration_ms);
        if start < end {
            clipped.push(MissingGap {
                start_ms: start,
                end_ms: end,
                reason: item.reason.clone(),
            });
        }
    }

    let mut points: Vec<f64> = clipped
        .iter()
        .flat_map(|item| [item.start_ms, item.end_ms])
        .collect();
    points.sort_by(|a, b| a.total_cmp(b));
    points.dedup_by(|a, b| (*a - *b).abs() < f64::EPSILON);

    let mut result: Vec<MissingGap> = Vec::new();
    for window in points.windows(2) {
        let start = window[0];
        let end = window[1];
        if end <= start {
            continue;
        }
        let active: Vec<&str> = clipped
            .iter()
            .filter(|item| item.start_ms <= start && item.end_ms >= end)
            .map(|item| item.reason.as_str())
            .collect();
        if active.is_empty() {
            continue;
        }
        let reason = active
            .into_iter()
            .min_by_key(|r| gap_reason_rank(r))
            .unwrap()
            .to_string();
        if let Some(last) = result.last_mut()
            && (last.end_ms - start).abs() < f64::EPSILON
            && last.reason == reason
        {
            last.end_ms = end;
        } else {
            result.push(MissingGap {
                start_ms: start,
                end_ms: end,
                reason,
            });
        }
    }
    result
}

pub fn accepts_minor_gaps(
    coverage: &Coverage,
    gaps: &[GapRecord],
    captured: &std::collections::BTreeMap<String, Vec<Span>>,
    transcribed: &std::collections::BTreeMap<String, Vec<Span>>,
) -> bool {
    let duration = coverage.duration_ms;
    if coverage.complete || duration < MIN_MINOR_GAP_DURATION_MS {
        return false;
    }
    if !SIDES.iter().any(|side| {
        coverage
            .sides
            .get(*side)
            .is_some_and(|s| !s.missing.is_empty())
    }) {
        return false;
    }
    if gaps.iter().any(|gap| {
        !SIDES.contains(&gap.side.as_str())
            || !MINOR_GAP_REASONS.contains(&gap.reason.as_str())
            || gap.start_ms < 0.0
            || gap.start_ms >= gap.end_ms
            || gap.end_ms > duration
    }) {
        return false;
    }

    let budget = MAX_MINOR_GAPS_PER_SIDE_MS.min(duration * MAX_MINOR_GAP_FRACTION);
    let end_tolerance = capture_end_tolerance(duration);

    for side in SIDES {
        let Some(value) = coverage.sides.get(side) else {
            return false;
        };
        let start = value.capture_start_ms;
        let end = value.capture_end_ms;
        if is_unset_ms(start)
            || is_unset_ms(end)
            || start < 0.0
            || start > EDGE_TOLERANCE_MS
            || (end - duration).abs() > end_tolerance
            || (value.captured_ms - value.transcribed_ms).abs() > f64::EPSILON
            || !uncovered(captured.get(side).map(|v| v.as_slice()).unwrap_or(&[]), transcribed.get(side).map(|v| v.as_slice()).unwrap_or(&[])).is_empty()
            || value.sample_clock_shortfall_ms.is_some()
        {
            return false;
        }
        let capture_gap_ms: f64 = value
            .missing
            .iter()
            .filter(|gap| gap.reason == "capture_gap")
            .map(|gap| gap.end_ms - gap.start_ms)
            .sum();
        let missing_total: f64 = value
            .missing
            .iter()
            .map(|gap| gap.end_ms - gap.start_ms)
            .sum();
        if (end - start - value.captured_ms - capture_gap_ms).abs() > 1.0 || missing_total > budget {
            return false;
        }

        let mut continuous_start = 0.0;
        let mut previous_end = None::<f64>;
        for gap in &value.missing {
            if !MINOR_GAP_REASONS.contains(&gap.reason.as_str()) {
                return false;
            }
            if previous_end != Some(gap.start_ms) {
                continuous_start = gap.start_ms;
            }
            if gap.end_ms - continuous_start > MAX_MINOR_GAP_MS {
                return false;
            }
            previous_end = Some(gap.end_ms);
        }
    }
    true
}

pub const MAX_CONTINUOUS_DRIFT_PPM: f64 = 2_000.0;
pub const MAX_CONTINUOUS_DRIFT_MS: f64 = 15_000.0;
pub const MIN_DRIFT_QUALIFYING_DURATION_MS: f64 = 60_000.0;

pub fn calculate_coverage(
    captured: &std::collections::BTreeMap<String, Vec<Span>>,
    transcribed: &std::collections::BTreeMap<String, Vec<Span>>,
    duration_ms: f64,
    gaps: &[GapRecord],
) -> Coverage {
    calculate_coverage_with_wall_anchors(captured, transcribed, duration_ms, gaps, None)
}

pub fn calculate_coverage_with_wall_anchors(
    captured: &std::collections::BTreeMap<String, Vec<Span>>,
    transcribed: &std::collections::BTreeMap<String, Vec<Span>>,
    duration_ms: f64,
    gaps: &[GapRecord],
    last_wall_ms: Option<&std::collections::BTreeMap<String, f64>>,
) -> Coverage {
    let end_tolerance = capture_end_tolerance(duration_ms);
    let mut sides = std::collections::BTreeMap::new();
    let mut complete = true;

    for side in SIDES {
        let cap_spans = captured.get(side).cloned().unwrap_or_default();
        let spans = intervals(&cap_spans);
        let done = intervals(transcribed.get(side).cloned().unwrap_or_default().as_slice());

        let start = spans.first().map(|s| s.start_ms).unwrap_or(unset_ms());
        let end = spans.last().map(|s| s.end_ms).unwrap_or(unset_ms());

        let mut missing = uncovered(&spans, &done);
        let side_gaps: Vec<&GapRecord> = gaps.iter().filter(|g| g.side == *side).collect();
        for gap in &side_gaps {
            missing.push(MissingGap {
                start_ms: gap.start_ms,
                end_ms: gap.end_ms,
                reason: gap.reason.clone(),
            });
        }

        if spans.is_empty() {
            if duration_ms > 0.0 {
                missing.push(MissingGap {
                    start_ms: 0.0,
                    end_ms: duration_ms,
                    reason: "no_audio".into(),
                });
            }
        } else {
            for window in spans.windows(2) {
                missing.push(MissingGap {
                    start_ms: window[0].end_ms,
                    end_ms: window[1].start_ms,
                    reason: "capture_gap".into(),
                });
            }
            if start > EDGE_TOLERANCE_MS {
                missing.push(MissingGap {
                    start_ms: 0.0,
                    end_ms: start,
                    reason: "capture_started_late".into(),
                });
            }
            if end > duration_ms + end_tolerance {
                missing.push(MissingGap {
                    start_ms: duration_ms,
                    end_ms: end,
                    reason: "capture_clock_mismatch".into(),
                });
            }
        }

        let raw_shortfall = if !is_unset_ms(end) && end < duration_ms - end_tolerance {
            Some(((duration_ms - end) * 10_000.0).round() / 10_000.0)
        } else {
            None
        };

        // When monotonic wall telemetry proves the stream delivered samples continuously
        // through stop with zero gaps and crystal skew <= 2,000 ppm (<= 15s cap), classify
        // the delta as benign sampleClockDriftPpm instead of an incomplete shortfall.
        let continuous_drift_ppm = match (raw_shortfall, last_wall_ms.and_then(|m| m.get(side))) {
            (Some(delta_ms), Some(&wall_end))
                if missing.is_empty()
                    && side_gaps.is_empty()
                    && duration_ms >= MIN_DRIFT_QUALIFYING_DURATION_MS
                    && wall_end >= duration_ms - EDGE_TOLERANCE_MS
                    && delta_ms <= MAX_CONTINUOUS_DRIFT_MS =>
            {
                let ppm = (delta_ms / duration_ms) * 1_000_000.0;
                if ppm <= MAX_CONTINUOUS_DRIFT_PPM {
                    Some((ppm * 10.0).round() / 10.0)
                } else {
                    None
                }
            }
            _ => None,
        };

        let shortfall = raw_shortfall.is_some() && continuous_drift_ppm.is_none();
        let has_missing = !missing.is_empty() || shortfall;
        missing = bounded_missing(&missing, duration_ms);

        let mut side_result = SideCoverage {
            capture_start_ms: start,
            capture_end_ms: end,
            captured_ms: interval_size(&spans),
            transcribed_ms: interval_size(&done),
            missing,
            sample_clock_shortfall_ms: None,
            sample_clock_drift_ppm: continuous_drift_ppm,
            capture_end_unknown: None,
        };
        if shortfall {
            side_result.sample_clock_shortfall_ms = raw_shortfall;
        }

        complete &= !spans.is_empty()
            && !has_missing
            && side_gaps.is_empty()
            && (side_result.captured_ms - side_result.transcribed_ms).abs() < f64::EPSILON;
        sides.insert(side.to_string(), side_result);
    }

    let mut coverage = Coverage {
        complete,
        duration_ms,
        sides,
        accepted_minor_gaps: None,
        capture_end_unknown: None,
    };
    coverage.accepted_minor_gaps = Some(accepts_minor_gaps(
        &coverage,
        gaps,
        captured,
        transcribed,
    ));
    coverage
}

pub fn new_manifest(recording_id: &str, started_at: &str, time_zone: &str) -> RecordingManifest {
    let empty: std::collections::BTreeMap<String, Vec<Span>> = SIDES
        .iter()
        .map(|s| (s.to_string(), Vec::new()))
        .collect();
    RecordingManifest {
        schema_version: 1,
        recording_id: recording_id.to_string(),
        revision: 0,
        status: "starting".into(),
        started_at: started_at.to_string(),
        ended_at: None,
        finalized_at: None,
        time_zone: time_zone.to_string(),
        source: SourceDescriptor {
            kind: "record-call".into(),
            transcript: None,
        },
        coverage: calculate_coverage(&empty, &empty, 0.0, &[]),
        failure: None,
        extra: serde_json::Map::new(),
    }
}

fn split_shell_words(input: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut in_single = false;
    let mut in_double = false;
    let mut escape = false;
    for ch in input.chars() {
        if escape {
            current.push(ch);
            escape = false;
            continue;
        }
        if in_single {
            if ch == '\'' {
                in_single = false;
            } else {
                current.push(ch);
            }
            continue;
        }
        if in_double {
            if ch == '\\' {
                escape = true;
            } else if ch == '"' {
                in_double = false;
            } else {
                current.push(ch);
            }
            continue;
        }
        match ch {
            '\\' => escape = true,
            '\'' => in_single = true,
            '"' => in_double = true,
            ' ' | '\t' | '\n' => {
                if !current.is_empty() {
                    out.push(std::mem::take(&mut current));
                }
            }
            _ => current.push(ch),
        }
    }
    if !current.is_empty() {
        out.push(current);
    }
    out
}

pub fn module_owned(module: &PactlModule, expected_index: u32, kind: &str, sink: &str) -> bool {
    if module.index != expected_index || module.name != kind {
        return false;
    }
    let parts = split_shell_words(&module.argument);
    let arguments: std::collections::HashMap<String, String> = parts
        .iter()
        .filter_map(|part| part.split_once('=').map(|(k, v)| (k.to_string(), v.to_string())))
        .collect();
    let monitor_source = format!("{sink}.monitor");
    let (key, expected) = if kind == "module-null-sink" {
        ("sink_name", sink)
    } else {
        ("source", monitor_source.as_str())
    };
    arguments.get(key).is_some_and(|v| v == expected)
}

pub fn owner_matches(
    invocation_id: Option<&str>,
    state_boot_id: &str,
    current_boot_id: &str,
    active_state: Option<&str>,
    unit_invocation_id: Option<&str>,
) -> bool {
    let Some(invocation_id) = invocation_id.filter(|id| !id.is_empty()) else {
        return false;
    };
    state_boot_id == current_boot_id
        && unit_invocation_id == Some(invocation_id)
        && matches!(
            active_state,
            Some("activating") | Some("active") | Some("deactivating")
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeMap;

    fn span(start: f64, end: f64) -> Span {
        Span { start_ms: start, end_ms: end }
    }

    #[test]
    fn intervals_merge_nearby_spans() {
        let merged = intervals(&[
            span(0.0, 10.0),
            span(10.05, 20.0),
            span(50.0, 60.0),
        ]);
        assert_eq!(merged.len(), 2);
        assert!((merged[0].end_ms - 20.0).abs() < f64::EPSILON);
    }

    #[test]
    fn bounded_missing_prefers_not_transcribed_over_capture_gap() {
        let gaps = vec![
            MissingGap {
                start_ms: 0.0,
                end_ms: 1000.0,
                reason: "capture_gap".into(),
            },
            MissingGap {
                start_ms: 200.0,
                end_ms: 800.0,
                reason: "not_transcribed".into(),
            },
        ];
        let out = bounded_missing(&gaps, 1000.0);
        assert_eq!(out.len(), 3);
        assert_eq!(out[1].reason, "not_transcribed");
        assert_eq!(out[0].reason, "capture_gap");
        assert_eq!(out[2].reason, "capture_gap");
    }

    #[test]
    fn bounded_missing_merges_capture_restarted_over_capture_gap() {
        let gaps = vec![
            MissingGap {
                start_ms: 100.0,
                end_ms: 200.0,
                reason: "capture_gap".into(),
            },
            MissingGap {
                start_ms: 100.0,
                end_ms: 200.0,
                reason: "capture_restarted".into(),
            },
        ];
        let out = bounded_missing(&gaps, 1000.0);
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].reason, "capture_gap");
    }

    #[test]
    fn calculate_coverage_flags_sample_clock_shortfall() {
        let mut captured = BTreeMap::new();
        captured.insert("call".into(), vec![span(0.0, 90_000.0)]);
        captured.insert("mic".into(), vec![span(0.0, 90_000.0)]);
        let transcribed = captured.clone();
        let cov = calculate_coverage(&captured, &transcribed, 100_000.0, &[]);
        let call = &cov.sides["call"];
        assert_eq!(call.sample_clock_shortfall_ms, Some(10_000.0));
        assert!(!cov.complete);
    }

    #[test]
    fn accepts_minor_gaps_happy_path_and_rejections() {
        let mut captured = BTreeMap::new();
        let mut transcribed = BTreeMap::new();
        for side in SIDES {
            captured.insert(
                side.into(),
                vec![span(0.0, 1000.0), span(2000.0, 310_000.0)],
            );
            transcribed.insert(
                side.into(),
                vec![span(0.0, 1000.0), span(2000.0, 310_000.0)],
            );
        }
        let gaps = vec![
            GapRecord {
                side: "call".into(),
                start_ms: 1000.0,
                end_ms: 2000.0,
                reason: "capture_gap".into(),
            },
            GapRecord {
                side: "mic".into(),
                start_ms: 1000.0,
                end_ms: 2000.0,
                reason: "capture_gap".into(),
            },
        ];
        let mut cov = calculate_coverage(&captured, &transcribed, 310_000.0, &gaps);
        cov.complete = false;
        assert!(accepts_minor_gaps(&cov, &gaps, &captured, &transcribed));
        cov.sides.get_mut("call").unwrap().sample_clock_shortfall_ms = Some(1.0);
        assert!(!accepts_minor_gaps(&cov, &gaps, &captured, &transcribed));
    }

    #[test]
    fn module_owned_parses_quoted_sink_arguments() {
        let sink = "call-rec-test";
        let module = PactlModule {
            index: 4,
            name: "module-null-sink".into(),
            argument: format!("sink_name=\"{sink}\" sink_properties=device.description=Call"),
        };
        assert!(module_owned(&module, 4, "module-null-sink", sink));
        assert!(!module_owned(&module, 5, "module-null-sink", sink));

        let monitor = PactlModule {
            index: 7,
            name: "module-loopback".into(),
            argument: format!("source=\"{sink}.monitor\" latency_msec=20"),
        };
        assert!(module_owned(&monitor, 7, "module-loopback", sink));
    }

    #[test]
    fn owner_matches_requires_boot_and_invocation() {
        assert!(owner_matches(
            Some("abc"),
            "boot-a",
            "boot-a",
            Some("active"),
            Some("abc"),
        ));
        assert!(!owner_matches(
            Some("abc"),
            "boot-a",
            "boot-b",
            Some("active"),
            Some("abc"),
        ));
        assert!(!owner_matches(None, "boot-a", "boot-a", Some("active"), Some("abc")));
    }

    #[test]
    fn uncovered_reports_holes_inside_capture() {
        let captured = vec![span(0.0, 10_000.0)];
        let covered = vec![span(0.0, 4000.0), span(6000.0, 10_000.0)];
        let gaps = uncovered(&captured, &covered);
        assert_eq!(gaps.len(), 1);
        assert_eq!(gaps[0].reason, "not_transcribed");
        assert!((gaps[0].start_ms - 4000.0).abs() < f64::EPSILON);
    }

    #[test]
    fn new_manifest_initializes_starting_state() {
        let manifest = new_manifest("rec-1", "2026-01-01T00:00:00Z", "UTC");
        assert_eq!(manifest.status, "starting");
        assert!(!manifest.coverage.complete);
    }

    #[test]
    fn continuous_clock_drift_accepted_with_wall_anchor_but_real_truncation_rejected() {
        let duration = 1_800_000.0;
        let mut captured = BTreeMap::new();
        let mut transcribed = BTreeMap::new();
        let mut wall = BTreeMap::new();
        for side in SIDES {
            captured.insert(side.into(), vec![span(0.0, duration - 2_700.0)]);
            transcribed.insert(side.into(), vec![span(0.0, duration - 2_700.0)]);
            wall.insert(side.into(), duration - 100.0);
        }
        let cov = calculate_coverage_with_wall_anchors(
            &captured,
            &transcribed,
            duration,
            &[],
            Some(&wall),
        );
        assert!(cov.complete);
        assert_eq!(cov.sides["call"].sample_clock_shortfall_ms, None);
        assert_eq!(cov.sides["call"].sample_clock_drift_ppm, Some(1500.0));

        wall.insert("call".into(), duration - 2_700.0);
        let cov_trunc = calculate_coverage_with_wall_anchors(
            &captured,
            &transcribed,
            duration,
            &[],
            Some(&wall),
        );
        assert!(!cov_trunc.complete);
        assert_eq!(
            cov_trunc.sides["call"].sample_clock_shortfall_ms,
            Some(2_700.0)
        );
    }
}