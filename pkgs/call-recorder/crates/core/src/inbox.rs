//! Exact V1 Fulcrum inbox Markdown publisher (`~/projects/work/notes/inbox/calls/`).

use crate::error::{CoreError, Result};
use crate::manifest::{
    ACTIVE_STATUSES, RecordingManifest, format_missing_summary, read_manifest, read_state,
    transcript_is_diarized,
};
use crate::wav::{atomic_write, sha256_bytes, sha256_file};
use chrono::DateTime;
use chrono_tz::Tz;
use fs2::FileExt;
use regex::Regex;
use std::collections::HashMap;
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

fn validate_recording_id(recording_id: &str) -> Result<()> {
    static UUID_RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")
            .unwrap()
    });
    static SAFE_RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$").unwrap());
    if recording_id.is_empty()
        || recording_id.contains('/')
        || recording_id.contains('\\')
        || recording_id.contains("..")
        || (!UUID_RE.is_match(recording_id) && !SAFE_RE.is_match(recording_id))
    {
        return Err(CoreError::contract(
            "vault",
            "invalid_recording_id",
            false,
            "recording_id is not a valid UUID or safe token",
        ));
    }
    Ok(())
}

pub fn recording_short_id(recording_id: &str) -> String {
    recording_id
        .replace('-', "")
        .to_lowercase()
        .chars()
        .take(8)
        .collect()
}

pub fn inbox_publish_eligible(manifest: &RecordingManifest) -> bool {
    if ACTIVE_STATUSES.contains(&manifest.status.as_str()) {
        return false;
    }
    let Some(transcript) = manifest.source.transcript.as_ref() else {
        return false;
    };
    matches!(manifest.status.as_str(), "ready" | "incomplete") && transcript.speech_turns > 0
}

pub fn inbox_relative_path(manifest: &RecordingManifest) -> Result<PathBuf> {
    let dt = DateTime::parse_from_rfc3339(&manifest.started_at)
        .map_err(|e| CoreError::InvalidInput(format!("invalid startedAt: {e}")))?;
    let tz: Tz = manifest
        .time_zone
        .parse()
        .map_err(|e| CoreError::InvalidInput(format!("invalid timeZone: {e}")))?;
    let local = dt.with_timezone(&tz);
    let month = local.format("%Y-%m").to_string();
    let name = format!(
        "{}-call-{}.md",
        local.format("%Y-%m-%d-%H%M"),
        recording_short_id(&manifest.recording_id)
    );
    Ok(PathBuf::from("inbox").join("calls").join(month).join(name))
}

fn yaml_quoted(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

pub fn build_call_transcript_markdown(
    manifest: &RecordingManifest,
    body: &[u8],
    local_recording_path: &str,
    replaces_sha256: Option<&str>,
) -> Result<(Vec<u8>, String)> {
    let transcript = manifest
        .source
        .transcript
        .as_ref()
        .ok_or_else(|| CoreError::contract("vault", "not_eligible", false, "missing transcript"))?;
    let body_sha = sha256_bytes(body);
    let summary = format_missing_summary(&manifest.coverage);
    let ended = manifest.ended_at.as_deref().unwrap_or("");
    let replaces = match replaces_sha256 {
        Some(sha) if !sha.is_empty() => format!("replaces_sha256: {}", yaml_quoted(sha)),
        _ => "replaces_sha256: null".to_string(),
    };
    let fm = format!(
        "---\n\
kind: call-transcript\n\
source: record-call\n\
recording_id: {}\n\
revision: {}\n\
started_at: {}\n\
ended_at: {}\n\
timezone: {}\n\
duration_ms: {}\n\
status: {}\n\
coverage_complete: {}\n\
accepted_minor_gaps: {}\n\
missing_summary: {}\n\
diarized: {}\n\
transcript_sha256: {}\n\
{}\n\
speech_turns: {}\n\
local_recording_path: {}\n\
---\n",
        yaml_quoted(&manifest.recording_id),
        manifest.revision,
        yaml_quoted(&manifest.started_at),
        yaml_quoted(ended),
        yaml_quoted(&manifest.time_zone),
        manifest.coverage.duration_ms.trunc() as i64,
        manifest.status,
        if manifest.coverage.complete { "true" } else { "false" },
        if manifest.coverage.accepted_minor_gaps == Some(true) {
            "true"
        } else {
            "false"
        },
        yaml_quoted(&summary),
        if transcript_is_diarized(&transcript.path) {
            "true"
        } else {
            "false"
        },
        yaml_quoted(&body_sha),
        replaces,
        transcript.speech_turns,
        yaml_quoted(local_recording_path),
    );
    let mut payload = Vec::with_capacity(fm.len() + body.len());
    payload.extend_from_slice(fm.as_bytes());
    payload.extend_from_slice(body);
    Ok((payload, body_sha))
}

fn split_frontmatter(content: &[u8]) -> Option<(HashMap<String, String>, &[u8])> {
    let rest = content
        .strip_prefix(b"---\n")
        .or_else(|| content.strip_prefix(b"---\r\n"))?;
    let mut offset = 0usize;
    while offset < rest.len() {
        let line_end = rest[offset..]
            .iter()
            .position(|&b| b == b'\n')
            .map(|p| offset + p)
            .unwrap_or(rest.len());
        let line = &rest[offset..line_end];
        let trimmed = line.strip_suffix(b"\r").unwrap_or(line);
        if trimmed == b"---" {
            let fm_str = std::str::from_utf8(&rest[..offset]).ok()?;
            let mut map = HashMap::new();
            for l in fm_str.lines() {
                if let Some((k, v)) = l.split_once(':') {
                    let v = v.trim();
                    let unquoted = serde_json::from_str::<String>(v)
                        .unwrap_or_else(|_| v.to_string());
                    map.insert(k.trim().to_string(), unquoted);
                }
            }
            let body_start = (line_end + 1).min(rest.len());
            return Some((map, &rest[body_start..]));
        }
        offset = (line_end + 1).min(rest.len());
    }
    None
}

#[derive(Debug, Clone)]
pub struct PublishResult {
    pub destination: PathBuf,
    pub rel_path: PathBuf,
    pub revision: u64,
    pub body_sha256: String,
}

/// Publish a recording's transcript into the Fulcrum vault inbox atomically.
pub fn publish_inbox_transcript(
    recording_dir: &Path,
    vault_dir: &Path,
    state_dir: &Path,
    force: bool,
) -> Result<PublishResult> {
    let manifest = read_manifest(recording_dir)?;
    let mut state = read_state(recording_dir)?;
    if !inbox_publish_eligible(&manifest) {
        return Err(CoreError::contract(
            "vault",
            "not_eligible",
            false,
            "recording is not eligible for inbox publication",
        ));
    }
    validate_recording_id(&manifest.recording_id)?;
    let transcript = manifest.source.transcript.as_ref().unwrap();
    let transcript_path = recording_dir.join(&transcript.path);
    if !transcript_path.is_file() {
        return Err(CoreError::contract(
            "vault",
            "transcript_missing",
            false,
            "transcript file is missing",
        ));
    }
    if sha256_file(&transcript_path)? != transcript.sha256 {
        return Err(CoreError::contract(
            "vault",
            "transcript_changed",
            false,
            "transcript sha256 does not match manifest",
        ));
    }
    let body = fs::read(&transcript_path)?;
    let current_sha = sha256_bytes(&body);

    let rel = inbox_relative_path(&manifest)?;
    let destination = vault_dir.join(&rel);

    let lock_dir = state_dir.join("locks");
    fs::create_dir_all(&lock_dir)?;
    let lock_file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(lock_dir.join(format!("call-{}.lock", manifest.recording_id)))?;
    lock_file.lock_exclusive()?;

    let mut replaces: Option<String> = None;
    if destination.is_file() {
        let existing_bytes = fs::read(&destination)?;
        if let Some((fields, existing_body)) = split_frontmatter(&existing_bytes) {
            let existing_rev: u64 = fields
                .get("revision")
                .and_then(|s| s.parse().ok())
                .unwrap_or(0);
            let existing_sha = fields
                .get("transcript_sha256")
                .cloned()
                .unwrap_or_default();
            if existing_rev > manifest.revision {
                let _ = lock_file.unlock();
                return Ok(PublishResult {
                    destination,
                    rel_path: rel,
                    revision: manifest.revision,
                    body_sha256: current_sha,
                });
            }
            let same_meta = fields.get("status").map(String::as_str) == Some(manifest.status.as_str())
                && fields.get("diarized").map(String::as_str)
                    == Some(if transcript_is_diarized(&transcript.path) {
                        "true"
                    } else {
                        "false"
                    });
            if !force && existing_sha == current_sha && existing_body == body.as_slice() && same_meta
            {
                let _ = lock_file.unlock();
                return Ok(PublishResult {
                    destination,
                    rel_path: rel,
                    revision: manifest.revision,
                    body_sha256: current_sha,
                });
            }
            if existing_rev < manifest.revision
                && !existing_sha.is_empty()
                && existing_sha != current_sha
            {
                replaces = Some(existing_sha);
            }
        }
    }
    if replaces.is_none()
        && let Some(prior) = state.last_published_transcript_sha.as_ref()
            && !prior.is_empty() && prior != &current_sha {
                replaces = Some(prior.clone());
            }

    let (payload, body_sha) = build_call_transcript_markdown(
        &manifest,
        &body,
        &recording_dir.display().to_string(),
        replaces.as_deref(),
    )?;
    atomic_write(&destination, &payload)?;

    state.last_published_transcript_sha = Some(body_sha.clone());
    state.last_published_status = Some(manifest.status.clone());
    state.last_published_revision = Some(manifest.revision);
    state.last_published_inbox_path = Some(rel.to_string_lossy().replace('\\', "/"));
    state.inbox_publish_error = None;
    let state_json = serde_json::to_vec_pretty(&state)?;
    atomic_write(&recording_dir.join(".record-call/state.json"), &state_json)?;
    let _ = lock_file.unlock();

    Ok(PublishResult {
        destination,
        rel_path: rel,
        revision: manifest.revision,
        body_sha256: body_sha,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::{Coverage, SideCoverage, SourceDescriptor, TranscriptDescriptor};
    use serde_json::Map;
    use std::collections::BTreeMap;

    #[test]
    fn builds_exact_fulcrum_frontmatter() {
        let mut sides = BTreeMap::new();
        for s in ["call", "mic"] {
            sides.insert(
                s.into(),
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
        }
        let manifest = RecordingManifest {
            schema_version: 1,
            recording_id: "canary-rec-1".into(),
            revision: 1,
            status: "ready".into(),
            started_at: "2026-12-04T15:00:00Z".into(),
            ended_at: Some("2026-12-04T15:01:00Z".into()),
            finalized_at: Some("2026-12-04T15:01:05Z".into()),
            time_zone: "America/Denver".into(),
            source: SourceDescriptor {
                kind: "record-call".into(),
                transcript: Some(TranscriptDescriptor {
                    path: "transcript.diarized.0123456789abcdef0123456789abcdef.turns.txt".into(),
                    sha256: "a".repeat(64),
                    bytes: 12,
                    speech_turns: 1,
                }),
            },
            coverage: Coverage {
                complete: true,
                duration_ms: 60_000.0,
                sides,
                accepted_minor_gaps: Some(false),
                capture_end_unknown: None,
            },
            failure: None,
            extra: Map::new(),
        };
        let (md, _) = build_call_transcript_markdown(
            &manifest,
            b"[08:00:00] Me:\n  Hello\n",
            "/tmp/rec",
            None,
        )
        .unwrap();
        let text = String::from_utf8(md).unwrap();
        assert!(text.contains("kind: call-transcript\n"));
        assert!(text.contains("source: record-call\n"));
        assert!(text.contains("diarized: true\n"));
        assert!(text.contains("replaces_sha256: null\n"));
        assert!(text.contains("speech_turns: 1\n"));
    }
}
