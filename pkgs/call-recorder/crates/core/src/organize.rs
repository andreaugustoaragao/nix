//! V1-compatible directory lifecycle labeling (`organize`, `mark-processed`,
//! `clear-processed`) with locks, transcript verification, fragment/run path
//! rebasing, `current.json` pointer updates, and CAS checks.

use crate::error::{CoreError, Result};
use crate::manifest::{SIDES, SessionState, read_manifest, read_state};
use crate::wav::{atomic_write, sha256_file};
use fs2::FileExt;
use regex::Regex;
use serde_json::Value;
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

fn base_name_re() -> &'static Regex {
    static RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"-transcribed(?:-diarized)?(?:-processed)?$").unwrap());
    &RE
}

fn diarized_source_re() -> &'static Regex {
    static RE: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(r"^transcript\.diarized\.(?:[0-9a-f]{32}\.)?turns\.txt$").unwrap()
    });
    &RE
}

/// Resolve V1's state root (`$XDG_STATE_HOME/record-call` or `~/.local/state/record-call`).
pub fn default_state_root() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_STATE_HOME")
        && !xdg.is_empty()
    {
        return PathBuf::from(xdg).join("record-call");
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    PathBuf::from(home).join(".local/state/record-call")
}

pub fn recording_base_name(dir: &Path, state: &SessionState) -> Result<String> {
    let base = if let Some(b) = state.directory_base_name.as_deref()
        && !b.is_empty()
    {
        b.to_string()
    } else {
        let name = dir.file_name().and_then(|s| s.to_str()).ok_or_else(|| {
            CoreError::contract(
                "organization",
                "invalid_directory_name",
                false,
                "invalid dir",
            )
        })?;
        base_name_re().replace(name, "").into_owned()
    };
    if base.is_empty()
        || base == "."
        || base == ".."
        || Path::new(&base).file_name().and_then(|s| s.to_str()) != Some(base.as_str())
    {
        return Err(CoreError::contract(
            "organization",
            "invalid_directory_name",
            false,
            "invalid recording base name",
        ));
    }
    Ok(base)
}

/// Rebase all `fragments[side][*].path`, `runs[side][*].list`, and `directoryPath`
/// from `old` to `new` — exact parity with V1 `rebase_state_paths`.
pub fn rebase_state_paths(state: &mut SessionState, old: &Path, new: &Path) {
    for side in SIDES {
        if let Some(fragments) = state.fragments.get_mut(side) {
            for fragment in fragments {
                let p = Path::new(&fragment.path);
                if let Ok(rel) = p.strip_prefix(old) {
                    fragment.path = new.join(rel).display().to_string();
                }
            }
        }
        if let Some(runs) = state.runs.get_mut(side) {
            for run in runs {
                if let Some(list_str) = run.get("list").and_then(|v| v.as_str()) {
                    let p = Path::new(list_str);
                    if let Ok(rel) = p.strip_prefix(old) {
                        run.insert(
                            "list".into(),
                            Value::String(new.join(rel).display().to_string()),
                        );
                    }
                }
            }
        }
    }
    state.directory_path = Some(new.display().to_string());
}

#[derive(Debug, Default)]
pub struct OrganizeRequest<'a> {
    pub expected_id: Option<&'a str>,
    pub expected_revision: Option<u64>,
    pub expected_sha: Option<&'a str>,
    pub expected_path: Option<&'a str>,
    pub mark_processed: bool,
    pub clear_processed: bool,
    pub state_root: Option<&'a Path>,
}

fn lock_nonblocking(path: &Path, stage: &str, busy_code: &str) -> Result<fs::File> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let file = OpenOptions::new()
        .create(true)
        .read(true)
        .write(true)
        .truncate(false)
        .open(path)?;
    file.try_lock_exclusive()
        .map_err(|_| CoreError::contract(stage, busy_code, true, "lock held"))?;
    Ok(file)
}

pub fn organize_recording(dir: &Path, req: &OrganizeRequest<'_>) -> Result<PathBuf> {
    if req.mark_processed && req.clear_processed {
        return Err(CoreError::contract(
            "organization",
            "invalid_milestone_request",
            false,
            "cannot mark and clear processed simultaneously",
        ));
    }
    if (req.mark_processed || req.clear_processed)
        && (req.expected_id.is_none()
            || req.expected_revision.is_none()
            || req.expected_sha.is_none()
            || (req.clear_processed && req.expected_path.is_none()))
    {
        return Err(CoreError::contract(
            "organization",
            "expected_recording_required",
            false,
            "expected recording CAS parameters required",
        ));
    }

    let state_root = req
        .state_root
        .map(Path::to_path_buf)
        .unwrap_or_else(default_state_root);
    let _cmd_lock = lock_nonblocking(
        &state_root.join("command.lock"),
        "recovery",
        "recording_busy",
    )?;

    let path = if dir.is_absolute() {
        dir.to_path_buf()
    } else {
        std::env::current_dir()?.join(dir)
    };
    let path_meta = fs::symlink_metadata(&path)?;
    if !path_meta.file_type().is_dir() {
        return Err(CoreError::contract(
            "organization",
            "invalid_directory_name",
            false,
            "recording path is not a regular directory",
        ));
    }

    let private = path.join(".record-call");
    let writer_lock_path = private.join("writer.lock");
    if !writer_lock_path.is_file() {
        return Err(CoreError::contract(
            "organization",
            "recording_state_missing",
            false,
            "writer.lock missing",
        ));
    }
    let _writer_lock = lock_nonblocking(&writer_lock_path, "recovery", "recording_busy")?;

    let manifest = read_manifest(&path)?;
    let mut state = read_state(&path)?;
    if manifest.recording_id != state.recording_id {
        return Err(CoreError::contract(
            "organization",
            "recording_state_mismatch",
            false,
            "manifest and state recordingId differ",
        ));
    }

    let base = recording_base_name(&path, &state)?;
    let current_name = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or_default();
    let allowed = [
        base.clone(),
        format!("{base}-transcribed"),
        format!("{base}-transcribed-diarized"),
        format!("{base}-transcribed-processed"),
        format!("{base}-transcribed-diarized-processed"),
    ];
    if !allowed.iter().any(|n| n == current_name) {
        return Err(CoreError::contract(
            "organization",
            "invalid_directory_name",
            false,
            "unexpected recording directory name",
        ));
    }

    if let Some(prior) = state.directory_path.clone()
        && Path::new(&prior) != path.as_path()
    {
        rebase_state_paths(&mut state, Path::new(&prior), &path);
    }

    if let Some(exp_id) = req.expected_id
        && (manifest.recording_id != exp_id || Some(manifest.revision) != req.expected_revision)
    {
        return Err(CoreError::contract(
            "organization",
            "recording_changed",
            false,
            "recording id or revision changed",
        ));
    }

    let revocation_pending = state.processed_revocation_pending == Some(true);
    let revoking = req.clear_processed || revocation_pending;
    let transcript = manifest.source.transcript.as_ref();

    let receipt_matches = state.processed_transcript_sha.as_deref() == req.expected_sha
        && state.processed_transcript_path.as_deref() == req.expected_path;
    let source_matches = transcript.is_some_and(|t| {
        Some(t.sha256.as_str()) == req.expected_sha
            && (req.expected_path.is_none() || Some(t.path.as_str()) == req.expected_path)
    });
    let missing_published_source = revoking
        && transcript.is_none()
        && if req.clear_processed {
            receipt_matches
        } else {
            revocation_pending
                && state.processed_transcript_sha.is_some()
                && state.processed_transcript_path.is_some()
        };

    if (req.mark_processed || req.clear_processed)
        && !source_matches
        && !(req.clear_processed && receipt_matches)
    {
        return Err(CoreError::contract(
            "organization",
            "recording_changed",
            false,
            "transcript sha or path mismatch",
        ));
    }

    let retained_transcribed = SIDES.iter().all(|side| {
        manifest.coverage.sides.get(*side).is_some_and(|s| {
            s.captured_ms.is_finite()
                && s.captured_ms >= 0.0
                && (s.captured_ms - s.transcribed_ms).abs() <= 1e-9
        })
    });
    let capture_incomplete = manifest.failure.as_ref().is_some_and(|f| {
        f.stage == "capture" && f.code == "incomplete_audio_coverage"
    });
    let legacy_transcribed = manifest.status == "incomplete"
        && state.finalization_stage.as_deref() == Some("transcribing")
        && manifest.finalized_at.is_some()
        && capture_incomplete
        && retained_transcribed;
    let transcribed_stage = matches!(manifest.status.as_str(), "finalizing" | "incomplete")
        && (state.finalization_stage.as_deref() == Some("transcribed") || legacy_transcribed)
        && manifest.ended_at.is_some()
        && transcript.is_some_and(|t| t.path == "transcript.turns.txt");

    if (manifest.status != "ready" && !transcribed_stage && !revoking)
        || (transcript.is_none() && !missing_published_source)
    {
        if req.mark_processed {
            return Err(CoreError::contract(
                "organization",
                "transcript_not_ready",
                false,
                "transcript not ready",
            ));
        }
        return Ok(path);
    }

    let source_name: String = transcript
        .map(|t| t.path.as_str())
        .or(req.expected_path)
        .or(state.processed_transcript_path.as_deref())
        .unwrap_or("")
        .to_string();
    if source_name.is_empty()
        || source_name == "."
        || source_name == ".."
        || Path::new(&source_name).file_name().and_then(|s| s.to_str()) != Some(source_name.as_str())
    {
        return Err(CoreError::contract(
            "organization",
            "invalid_transcript",
            false,
            "invalid transcript filename",
        ));
    }

    let source_verified = if let Some(t) = transcript {
        let tpath = path.join(&source_name);
        match fs::symlink_metadata(&tpath) {
            Ok(meta) if meta.file_type().is_file() && meta.len() == t.bytes => {
                sha256_file(&tpath).is_ok_and(|h| h == t.sha256)
            }
            _ => false,
        }
    } else {
        false
    };

    if !source_verified && !revoking {
        return Err(CoreError::contract(
            "organization",
            "transcript_changed",
            false,
            "transcript file missing or changed",
        ));
    }

    // Never rename a recording whose systemd owner has not finished cleanup.
    let invocation = state.invocation_id.as_deref();
    if invocation.is_none() || state.cleanup_completed_invocation_id.as_deref() != invocation {
        return Err(CoreError::contract(
            "organization",
            "recording_busy",
            true,
            "recording owner cleanup not completed",
        ));
    }

    let publishable_incomplete = manifest.status == "incomplete"
        && transcribed_stage
        && manifest.finalized_at.is_some()
        && capture_incomplete
        && transcript.is_some_and(|t| t.speech_turns > 0);
    if req.mark_processed && manifest.status != "ready" && !publishable_incomplete {
        return Err(CoreError::contract(
            "organization",
            "transcript_not_ready",
            false,
            "recording is not ready or publishable incomplete",
        ));
    }
    if req.mark_processed && state.processed_revocation_pending == Some(true) {
        return Err(CoreError::contract(
            "organization",
            "revocation_pending",
            false,
            "processed revocation pending",
        ));
    }

    if req.clear_processed {
        state.processed_revocation_pending = Some(true);
    } else if req.mark_processed {
        state.processed_transcript_sha = req.expected_sha.map(str::to_string);
        state.processed_transcript_path = Some(source_name.clone());
    }

    let diarized = source_verified && diarized_source_re().is_match(&source_name);
    let marked_processed = state.processed_revocation_pending != Some(true)
        && source_verified
        && transcript.is_some_and(|t| {
            state.processed_transcript_sha.as_deref() == Some(t.sha256.as_str())
                && state.processed_transcript_path.as_deref() == Some(source_name.as_str())
        });

    if !marked_processed
        && state.processed_revocation_pending != Some(true)
        && (state.processed_transcript_sha.is_some() || state.processed_transcript_path.is_some())
    {
        state.processed_revocation_pending = Some(true);
    }

    state.directory_base_name = Some(base.clone());
    if state.directory_path.is_none() {
        state.directory_path = Some(path.display().to_string());
    }
    atomic_write(&private.join("state.json"), &serde_json::to_vec_pretty(&state)?)?;

    let suffix = if source_verified {
        format!(
            "-transcribed{}{}",
            if diarized { "-diarized" } else { "" },
            if marked_processed { "-processed" } else { "" }
        )
    } else {
        String::new()
    };
    let parent = path
        .parent()
        .ok_or_else(|| CoreError::InvalidInput("recording directory has no parent".into()))?;
    let target = parent.join(format!("{base}{suffix}"));

    if target != path {
        if target.exists() {
            return Err(CoreError::contract(
                "organization",
                "milestone_name_exists",
                false,
                format!("target directory already exists: {}", target.display()),
            ));
        }
        fs::rename(&path, &target)?;
    }

    let old_dir = PathBuf::from(
        state
            .directory_path
            .clone()
            .unwrap_or_else(|| path.display().to_string()),
    );
    rebase_state_paths(&mut state, &old_dir, &target);
    if state.processed_revocation_pending == Some(true) {
        state.processed_transcript_sha = None;
        state.processed_transcript_path = None;
        state.processed_revocation_pending = None;
    }
    atomic_write(
        &target.join(".record-call/state.json"),
        &serde_json::to_vec_pretty(&state)?,
    )?;

    // Update current.json pointer when it targets this recording.
    let pointer = state_root.join("current.json");
    if pointer.is_file()
        && let Ok(raw) = fs::read_to_string(&pointer)
        && let Ok(mut current) = serde_json::from_str::<Value>(&raw)
        && current.get("recordingId").and_then(|v| v.as_str())
            == Some(manifest.recording_id.as_str())
        && let Some(prior_str) = current.get("directory").and_then(|v| v.as_str())
    {
        let prior = Path::new(prior_str);
        if prior.parent() == path.parent()
            && recording_base_name(prior, &state).is_ok_and(|b| b == base)
            && let Some(obj) = current.as_object_mut()
        {
            obj.insert(
                "directory".into(),
                Value::String(target.display().to_string()),
            );
            let _ = atomic_write(&pointer, &serde_json::to_vec_pretty(&current)?);
        }
    }

    Ok(target)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::manifest::{
        Coverage, FragmentRecord, RecordingManifest, SideCoverage, SourceDescriptor,
        TranscriptDescriptor,
    };
    use crate::wav::sha256_bytes;
    use serde_json::{Map, json};
    use std::collections::BTreeMap;
    use tempfile::tempdir;

    fn make_session(root: &Path, name: &str) -> (PathBuf, PathBuf, String, String) {
        let state_root = root.join("state");
        let rec_dir = root.join(name);
        fs::create_dir_all(rec_dir.join("chunks")).unwrap();
        fs::create_dir_all(rec_dir.join(".record-call")).unwrap();
        fs::write(rec_dir.join(".record-call/writer.lock"), b"").unwrap();
        let tname = "transcript.diarized.0123456789abcdef0123456789abcdef.turns.txt";
        let body = b"[10:00:00] Speaker 1:\n  Hello\n\n";
        fs::write(rec_dir.join(tname), body).unwrap();
        let sha = sha256_bytes(body);

        let mut sides = BTreeMap::new();
        for s in SIDES {
            sides.insert(
                s.to_string(),
                SideCoverage {
                    capture_start_ms: 0.0,
                    capture_end_ms: 5000.0,
                    captured_ms: 5000.0,
                    transcribed_ms: 5000.0,
                    missing: vec![],
                    sample_clock_shortfall_ms: None,
                    sample_clock_drift_ppm: None,
                    capture_end_unknown: None,
                },
            );
        }
        let manifest = RecordingManifest {
            schema_version: 1,
            recording_id: "11111111-2222-3333-4444-555555555555".into(),
            revision: 2,
            status: "ready".into(),
            started_at: "2026-12-04T15:00:00Z".into(),
            ended_at: Some("2026-12-04T15:00:05Z".into()),
            finalized_at: Some("2026-12-04T15:00:06Z".into()),
            time_zone: "UTC".into(),
            source: SourceDescriptor {
                kind: "record-call".into(),
                transcript: Some(TranscriptDescriptor {
                    path: tname.into(),
                    sha256: sha.clone(),
                    bytes: body.len() as u64,
                    speech_turns: 1,
                }),
            },
            coverage: Coverage {
                complete: true,
                duration_ms: 5000.0,
                sides,
                accepted_minor_gaps: Some(false),
                capture_end_unknown: None,
            },
            failure: None,
            extra: Map::new(),
        };
        fs::write(
            rec_dir.join("recording.json"),
            serde_json::to_vec_pretty(&manifest).unwrap(),
        )
        .unwrap();

        let mut frags = BTreeMap::new();
        frags.insert(
            "call".into(),
            vec![FragmentRecord {
                path: rec_dir.join("chunks/call_000000.wav").display().to_string(),
                start_ms: 0.0,
                end_ms: 5000.0,
                sha256: "0".repeat(64),
            }],
        );
        frags.insert("mic".into(), vec![]);
        let mut runs = BTreeMap::new();
        let mut run_entry = Map::new();
        run_entry.insert(
            "list".into(),
            Value::String(
                rec_dir
                    .join(".record-call/call_0.csv")
                    .display()
                    .to_string(),
            ),
        );
        runs.insert("call".into(), vec![run_entry]);
        runs.insert("mic".into(), vec![]);

        let state = SessionState {
            recording_id: manifest.recording_id.clone(),
            directory_base_name: Some("20261204-150000".into()),
            directory_path: Some(rec_dir.display().to_string()),
            sink: "record-call-test".into(),
            unit: "test.service".into(),
            invocation_id: Some("inv-1".into()),
            boot_id: "boot-1".into(),
            runs,
            fragments: frags,
            cleanup_completed_invocation_id: Some("inv-1".into()),
            processed_transcript_sha: None,
            processed_transcript_path: None,
            processed_revocation_pending: None,
            whisper_server_url: String::new(),
            diarization_server_url: String::new(),
            diarization_model: String::new(),
            turn_gap: 8,
            model: String::new(),
            finalization_stage: Some("ready".into()),
            diarization: None,
            capture_issues: vec![],
            routing_warning: None,
            mic_source_warning: None,
            last_published_transcript_sha: None,
            last_published_status: None,
            last_published_revision: None,
            last_published_inbox_path: None,
            inbox_publish_error: None,
            extra: Map::new(),
        };
        fs::write(
            rec_dir.join(".record-call/state.json"),
            serde_json::to_vec_pretty(&state).unwrap(),
        )
        .unwrap();
        fs::create_dir_all(&state_root).unwrap();
        fs::write(
            state_root.join("current.json"),
            serde_json::to_vec(&json!({
                "recordingId": manifest.recording_id,
                "directory": rec_dir.display().to_string(),
            }))
            .unwrap(),
        )
        .unwrap();

        (rec_dir, state_root, sha, tname.to_string())
    }

    #[test]
    fn organize_rebases_fragments_runs_and_current_pointer_and_rejects_missing_transcript() {
        let tmp = tempdir().unwrap();
        let (rec_dir, state_root, sha, tname) = make_session(tmp.path(), "20261204-150000");

        // Missing transcript must fail (never silently pass).
        fs::remove_file(rec_dir.join(&tname)).unwrap();
        let err = organize_recording(
            &rec_dir,
            &OrganizeRequest {
                state_root: Some(&state_root),
                ..Default::default()
            },
        )
        .unwrap_err();
        assert_eq!(err.to_failure().code, "transcript_changed");

        // Restore transcript and organize -> should rename to -transcribed-diarized and rebase all paths.
        fs::write(rec_dir.join(&tname), b"[10:00:00] Speaker 1:\n  Hello\n\n").unwrap();
        let diarized_dir = organize_recording(
            &rec_dir,
            &OrganizeRequest {
                state_root: Some(&state_root),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            diarized_dir.file_name().unwrap(),
            "20261204-150000-transcribed-diarized"
        );
        let st = read_state(&diarized_dir).unwrap();
        assert_eq!(
            st.fragments["call"][0].path,
            diarized_dir.join("chunks/call_000000.wav").display().to_string()
        );
        assert_eq!(
            st.runs["call"][0]["list"].as_str().unwrap(),
            diarized_dir.join(".record-call/call_0.csv").display().to_string()
        );
        let cur: Value =
            serde_json::from_str(&fs::read_to_string(state_root.join("current.json")).unwrap())
                .unwrap();
        assert_eq!(
            cur["directory"].as_str().unwrap(),
            diarized_dir.display().to_string()
        );

        // mark-processed -> -transcribed-diarized-processed, then clear-processed -> back to -transcribed-diarized
        let proc_dir = organize_recording(
            &diarized_dir,
            &OrganizeRequest {
                expected_id: Some("11111111-2222-3333-4444-555555555555"),
                expected_revision: Some(2),
                expected_sha: Some(&sha),
                expected_path: Some(&tname),
                mark_processed: true,
                state_root: Some(&state_root),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            proc_dir.file_name().unwrap(),
            "20261204-150000-transcribed-diarized-processed"
        );
        let cleared_dir = organize_recording(
            &proc_dir,
            &OrganizeRequest {
                expected_id: Some("11111111-2222-3333-4444-555555555555"),
                expected_revision: Some(2),
                expected_sha: Some(&sha),
                expected_path: Some(&tname),
                clear_processed: true,
                state_root: Some(&state_root),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            cleared_dir.file_name().unwrap(),
            "20261204-150000-transcribed-diarized"
        );
        let st2 = read_state(&cleared_dir).unwrap();
        assert!(st2.processed_transcript_sha.is_none());
        assert!(st2.processed_revocation_pending.is_none());
    }
}
