//! Recording session lifecycle: capture loop, sliding-window ASR, finalization, tests.

use crate::pipewire::AudioControl;
use crate::recorder::{
    synthetic_pcm_reader, CaptureRunTracker, ClosedFragment, SideCaptureHandle,
};
use crate::systemd::{recording_owner_matches, OwnerProperties, UnitManager, UnitMode};
use crate::Result as CaptureResult;
use call_recorder_backends::{AsrBackend, DiarizerBackend, TranscribeOptions};
use call_recorder_core::align::{align_transcript, write_align_outputs, AlignmentReport};
use call_recorder_core::coverage::{
    calculate_coverage_with_wall_anchors, intersect_fragments, new_manifest, GapRecord, Span,
};
use call_recorder_core::inbox::{inbox_publish_eligible, publish_inbox_transcript};
use call_recorder_core::manifest::{
    read_manifest, FragmentRecord, RecordingManifest, SessionState, TranscriptDescriptor,
    ACTIVE_STATUSES, SIDES,
};
use call_recorder_core::merge::{
    assemble_window_audio_bytes, merge_window, reconcile_window_seams_with_receipts, validate_asr,
};
use call_recorder_core::organize::{default_state_root, organize_recording, OrganizeRequest};
use call_recorder_core::refine::{execute_refine_pass, WordsFile};
use call_recorder_core::turns::group_turns;
use call_recorder_core::wav::{
    atomic_write, concat_fragments, has_audio_activity_bytes, pcm_to_wav_bytes, read_wav_pcm_bytes,
    sha256_bytes, sha256_file,
};
use call_recorder_core::{CoreError, Failure, Result};
use call_recorder_vad::bleed::suppress_mic_bleed;
use call_recorder_vad::{active_vad_detector, mask_silence_in_place, VadDetector};
use chrono::{SecondsFormat, Utc};
use chrono_tz::Tz;
use fs2::FileExt;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver};
use std::thread;
use std::time::{Duration, Instant};
use tempfile::TempDir;

static STOP_SIGNAL: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone)]
pub struct CaptureConfig {
    pub state_root: PathBuf,
    pub recordings_dir: PathBuf,
    pub vault_dir: PathBuf,
    pub work_intake_state_dir: PathBuf,
    pub whisper_server_url: String,
    pub diarization_server_url: String,
    pub diarization_model: String,
    pub fragment_ms: u64,
    pub window_ms: u64,
    pub advance_ms: u64,
    pub turn_gap: u64,
    /// Deterministic PCM duration for both sides in integration tests (`None` = live `pw-record`).
    pub test_pcm_seconds: Option<f64>,
    #[cfg(test)]
    pub test_chunk_delay_ms: Option<u64>,
    #[cfg(test)]
    pub test_readers_closed: Option<std::sync::Arc<std::sync::atomic::AtomicUsize>>,
}

impl Default for CaptureConfig {
    fn default() -> Self {
        Self {
            state_root: default_state_root(),
            recordings_dir: PathBuf::from(
                std::env::var("HOME").unwrap_or_else(|_| "/tmp".into()),
            )
            .join("recordings/calls"),
            vault_dir: PathBuf::from(
                std::env::var("HOME").unwrap_or_else(|_| "/tmp".into()),
            )
            .join("projects/work/notes"),
            work_intake_state_dir: PathBuf::from(
                std::env::var("HOME").unwrap_or_else(|_| "/tmp".into()),
            )
            .join(".local/share/fulcrum-v2/work-intake"),
            whisper_server_url: std::env::var("WHISPER_SERVER_URL").unwrap_or_default(),
            diarization_server_url: std::env::var("DIARIZATION_SERVER_URL").unwrap_or_default(),
            diarization_model: std::env::var("DIARIZATION_MODEL")
                .unwrap_or_else(|_| "nemotron-speech-streaming-en-0.6b".into()),
            fragment_ms: 5_000,
            window_ms: 45_000,
            advance_ms: 30_000,
            turn_gap: 8,
            test_pcm_seconds: None,
            #[cfg(test)]
            test_chunk_delay_ms: None,
            #[cfg(test)]
            test_readers_closed: None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkerMode {
    Capture,
    Retry,
    Salvage,
    Diarize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkerState {
    recording_id: String,
    #[serde(default)]
    directory_base_name: Option<String>,
    #[serde(default)]
    directory_path: Option<String>,
    #[serde(default)]
    unit: String,
    #[serde(default)]
    invocation_id: Option<String>,
    #[serde(default)]
    boot_id: String,
    #[serde(default)]
    sink: String,
    #[serde(default)]
    modules: BTreeMap<String, u32>,
    #[serde(default)]
    runs: BTreeMap<String, Vec<Map<String, Value>>>,
    #[serde(default)]
    fragments: BTreeMap<String, Vec<FragmentRecord>>,
    #[serde(default)]
    gaps: Vec<GapRecord>,
    fragment_ms: f64,
    window_ms: f64,
    advance_ms: f64,
    #[serde(default = "default_turn_gap")]
    turn_gap: u64,
    whisper_server_url: String,
    diarization_server_url: String,
    diarization_model: String,
    #[serde(default)]
    sources: BTreeMap<String, u32>,
    #[serde(default)]
    finalization_stage: Option<String>,
    #[serde(default)]
    diarization: Option<call_recorder_core::manifest::DiarizationState>,
    #[serde(default)]
    capture_issues: Vec<Value>,
    #[serde(default)]
    last_wall_ms: BTreeMap<String, f64>,
    #[serde(default)]
    routing_warning: Option<String>,
    #[serde(default)]
    mic_source_warning: Option<String>,
    #[serde(default)]
    cleanup_completed_invocation_id: Option<String>,
    #[serde(default)]
    cleanup_warning: Option<String>,
}

fn default_turn_gap() -> u64 {
    8
}

fn utc_now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

fn capture_zone() -> String {
    if let Ok(tz) = std::env::var("TZ")
        && !tz.is_empty()
        && tz.parse::<Tz>().is_ok()
    {
        return tz;
    }
    if let Ok(link) = fs::canonicalize("/etc/localtime") {
        let s = link.to_string_lossy();
        if let Some((_, zone)) = s.rsplit_once("zoneinfo/")
            && zone.parse::<Tz>().is_ok()
        {
            return zone.to_string();
        }
    }
    "UTC".into()
}

fn lock_exclusive(path: &Path, stage: &str, busy: &str) -> Result<fs::File> {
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
        .map_err(|_| CoreError::contract(stage, busy, true, "lock held"))?;
    Ok(file)
}

fn atomic_json(path: &Path, value: &impl Serialize) -> Result<()> {
    let mut bytes = serde_json::to_vec(value)?;
    bytes.push(b'\n');
    atomic_write(path, &bytes)
}

fn read_worker_state(dir: &Path) -> Result<WorkerState> {
    let raw = fs::read_to_string(dir.join(".record-call/state.json"))?;
    Ok(serde_json::from_str(&raw)?)
}

fn persist_worker_state(dir: &Path, state: &WorkerState) -> Result<()> {
    atomic_json(&dir.join(".record-call/state.json"), state)
}

fn session_state_from_worker(state: &WorkerState) -> SessionState {
    let mut extra = Map::new();
    extra.insert("modules".into(), json!(state.modules));
    extra.insert("gaps".into(), json!(state.gaps));
    extra.insert("fragmentMs".into(), json!(state.fragment_ms));
    extra.insert("windowMs".into(), json!(state.window_ms));
    extra.insert("advanceMs".into(), json!(state.advance_ms));
    extra.insert("sources".into(), json!(state.sources));
    if let Some(w) = &state.cleanup_warning {
        extra.insert("cleanupWarning".into(), json!(w));
    }
    SessionState {
        recording_id: state.recording_id.clone(),
        directory_base_name: state.directory_base_name.clone(),
        directory_path: state.directory_path.clone(),
        sink: state.sink.clone(),
        unit: state.unit.clone(),
        invocation_id: state.invocation_id.clone(),
        boot_id: state.boot_id.clone(),
        runs: state.runs.clone(),
        fragments: state.fragments.clone(),
        cleanup_completed_invocation_id: state.cleanup_completed_invocation_id.clone(),
        processed_transcript_sha: None,
        processed_transcript_path: None,
        processed_revocation_pending: None,
        whisper_server_url: state.whisper_server_url.clone(),
        diarization_server_url: state.diarization_server_url.clone(),
        diarization_model: state.diarization_model.clone(),
        turn_gap: state.turn_gap,
        model: String::new(),
        finalization_stage: state.finalization_stage.clone(),
        diarization: state.diarization.clone(),
        capture_issues: state.capture_issues.clone(),
        routing_warning: state.routing_warning.clone().map(Value::String),
        mic_source_warning: state.mic_source_warning.clone().map(Value::String),
        last_published_transcript_sha: None,
        last_published_status: None,
        last_published_revision: None,
        last_published_inbox_path: None,
        inbox_publish_error: None,
        extra,
    }
}

pub fn current_directory(state_root: &Path) -> Option<PathBuf> {
    let pointer = state_root.join("current.json");
    if !pointer.is_file() {
        return None;
    }
    let value: Value = serde_json::from_str(&fs::read_to_string(&pointer).ok()?).ok()?;
    let directory = PathBuf::from(value.get("directory")?.as_str()?);
    if directory.exists() {
        return Some(directory);
    }
    let parent = directory.parent()?;
    let name = directory.file_name()?.to_str()?;
    let base = name
        .strip_suffix("-transcribed-diarized-processed")
        .or_else(|| name.strip_suffix("-transcribed-processed"))
        .or_else(|| name.strip_suffix("-transcribed-diarized"))
        .or_else(|| name.strip_suffix("-transcribed"))
        .unwrap_or(name);
    for suffix in [
        "-transcribed-diarized-processed",
        "-transcribed-processed",
        "-transcribed-diarized",
        "-transcribed",
        "",
    ] {
        let candidate = parent.join(format!("{base}{suffix}"));
        if candidate.is_dir() {
            return Some(candidate);
        }
    }
    None
}

fn passthrough_env() -> Vec<(String, String)> {
    [
        "PATH",
        "XDG_STATE_HOME",
        "XDG_RUNTIME_DIR",
        "FULCRUM_VAULT_DIR",
        "WORK_INTAKE_VAULT_DIR",
        "FULCRUM_WORK_INTAKE_STATE_DIR",
        "WORK_INTAKE_STATE_DIR",
        "RECORD_CALL_FRAGMENT_SEC",
        "RECORD_CALL_WINDOW_SEC",
        "RECORD_CALL_ADVANCE_SEC",
        "RECORD_CALL_TURN_GAP_SEC",
        "RECORD_CALL_CAPTURE_BACKEND",
        "RECORD_CALL_SILERO_VAD_MODEL",
        "RECORD_CALL_BLEED_SUPPRESSION",
        "RECORD_CALL_SHERPA_BIN",
        "RECORD_CALL_SHERPA_SEGMENTATION",
        "RECORD_CALL_SHERPA_EMBEDDING",
        "ORT_DYLIB_PATH",
        "WHISPER_SERVER_URL",
        "DIARIZATION_SERVER_URL",
        "DIARIZATION_MODEL",
    ]
    .into_iter()
    .filter_map(|key| {
        std::env::var(key)
            .ok()
            .filter(|v| !v.is_empty())
            .map(|v| (key.into(), v))
    })
    .collect()
}

fn next_unit_name(recording_id: &str) -> String {
    let suffix = &uuid::Uuid::new_v4().simple().to_string()[..8];
    format!("record-call-{recording_id}-{suffix}.service")
}

pub fn start(
    directory: Option<&Path>,
    cfg: &CaptureConfig,
    exe: &Path,
    units: &dyn UnitManager,
) -> CaptureResult<PathBuf> {
    let _guard = lock_exclusive(&cfg.state_root.join("command.lock"), "startup", "recording_busy")?;
    if let Some(dir) = current_directory(&cfg.state_root)
        && build_active(&dir)?.is_some()
    {
        return Err(CoreError::contract(
            "startup",
            "recording_already_active",
            false,
            "recording already active",
        )
        .into());
    }
    let recording_dir = match directory {
        Some(d) => d.to_path_buf(),
        None => cfg.recordings_dir.join(Utc::now().format("%Y%m%d-%H%M%S").to_string()),
    };
    if recording_dir.exists() && fs::read_dir(&recording_dir)?.next().is_some() {
        return Err(CoreError::contract(
            "startup",
            "output_directory_not_empty",
            false,
            "directory not empty",
        )
        .into());
    }
    fs::create_dir_all(&recording_dir)?;
    fs::create_dir_all(recording_dir.join("chunks"))?;
    fs::create_dir_all(recording_dir.join(".record-call/windows"))?;
    let recording_dir = recording_dir.canonicalize().unwrap_or(recording_dir);
    let recording_id = uuid::Uuid::new_v4().to_string();
    let sink = format!("record-call-{recording_id}");
    let worker = WorkerState {
        recording_id: recording_id.clone(),
        directory_base_name: recording_dir.file_name().and_then(|s| s.to_str()).map(str::to_string),
        directory_path: Some(recording_dir.display().to_string()),
        unit: String::new(),
        invocation_id: None,
        boot_id: units.boot_id(),
        sink,
        modules: BTreeMap::new(),
        runs: SIDES.iter().map(|s| ((*s).into(), Vec::new())).collect(),
        fragments: SIDES.iter().map(|s| ((*s).into(), Vec::new())).collect(),
        gaps: Vec::new(),
        fragment_ms: cfg.fragment_ms as f64,
        window_ms: cfg.window_ms as f64,
        advance_ms: cfg.advance_ms as f64,
        turn_gap: cfg.turn_gap,
        whisper_server_url: if cfg.whisper_server_url.is_empty() {
            std::env::var("WHISPER_SERVER_URL").unwrap_or_default()
        } else {
            cfg.whisper_server_url.clone()
        },
        diarization_server_url: cfg.diarization_server_url.clone(),
        diarization_model: cfg.diarization_model.clone(),
        sources: BTreeMap::new(),
        finalization_stage: Some("capturing".into()),
        diarization: Some(call_recorder_core::manifest::DiarizationState {
            status: "pending".into(),
            attempts: 0,
            failure: None,
            coverage: None,
            started_at: None,
            finished_at: None,
            speakers: None,
            transcript: None,
            reason: None,
        }),
        capture_issues: Vec::new(),
        last_wall_ms: BTreeMap::new(),
        routing_warning: None,
        mic_source_warning: None,
        cleanup_completed_invocation_id: None,
        cleanup_warning: None,
    };
    let unit_name = next_unit_name(&recording_id);
    let mut worker = worker;
    worker.unit = unit_name.clone();
    persist_worker_state(&recording_dir, &worker)?;
    let manifest = new_manifest(&recording_id, &utc_now(), &capture_zone());
    atomic_json(&recording_dir.join("recording.json"), &manifest)?;
    atomic_write(&recording_dir.join("transcript.txt"), b"")?;
    atomic_json(
        &cfg.state_root.join("current.json"),
        &json!({"recordingId": recording_id, "directory": recording_dir.display().to_string()}),
    )?;
    units.launch_unit(
        exe,
        &recording_dir,
        &recording_id,
        &unit_name,
        UnitMode::Capture,
        &passthrough_env(),
    )?;
    Ok(recording_dir)
}

fn build_active(dir: &Path) -> Result<Option<String>> {
    let manifest = read_manifest(dir)?;
    if ACTIVE_STATUSES.contains(&manifest.status.as_str()) {
        return Ok(Some(manifest.status));
    }
    Ok(None)
}

pub fn stop(cfg: &CaptureConfig, units: &dyn UnitManager) -> CaptureResult<Option<PathBuf>> {
    let _guard = lock_exclusive(&cfg.state_root.join("command.lock"), "recovery", "recording_busy")?;
    let Some(dir) = current_directory(&cfg.state_root) else {
        return Ok(None);
    };
    let manifest = read_manifest(&dir)?;
    if !ACTIVE_STATUSES.contains(&manifest.status.as_str()) {
        return Ok(Some(dir));
    }
    let state = read_worker_state(&dir)?;
    let props = units.owner_properties(&state.unit)?;
    if !recording_owner_matches(
        state.invocation_id.as_deref(),
        &state.boot_id,
        &units.boot_id(),
        &props,
    ) {
        return Err(CoreError::contract(
            "recovery",
            "recording_owner_lost",
            false,
            "owner mismatch",
        )
        .into());
    }
    if manifest.status == "recording" {
        atomic_json(
            &dir.join(".record-call/stop.json"),
            &json!({"invocationId": state.invocation_id}),
        )?;
    }
    Ok(Some(dir))
}

pub fn route(
    cfg: &CaptureConfig,
    units: &dyn UnitManager,
    audio: &dyn AudioControl,
) -> CaptureResult<usize> {
    let _guard = lock_exclusive(&cfg.state_root.join("command.lock"), "capture", "recording_busy")?;
    let dir = current_directory(&cfg.state_root).ok_or_else(|| {
        CoreError::contract("capture", "recording_sink_missing", false, "no active recording")
    })?;
    let state = read_worker_state(&dir)?;
    let _props = units.owner_properties(&state.unit)?;
    Ok(audio.route_browser_streams(&state.sink)?)
}

pub fn retry(
    directory: &Path,
    cfg: &CaptureConfig,
    exe: &Path,
    units: &dyn UnitManager,
) -> CaptureResult<()> {
    let _guard = lock_exclusive(&cfg.state_root.join("command.lock"), "recovery", "recording_busy")?;
    let manifest = read_manifest(directory)?;
    if manifest.status == "ready" {
        return Ok(());
    }
    if manifest.ended_at.is_none() {
        return Err(CoreError::contract(
            "recovery",
            "capture_end_unknown",
            false,
            "endedAt required for retry",
        )
        .into());
    }
    if let Some(dir) = current_directory(&cfg.state_root)
        && build_active(&dir)?.is_some()
    {
        return Err(CoreError::contract("recovery", "recording_busy", true, "busy").into());
    }
    let mut state = read_worker_state(directory)?;
    let props = units.owner_properties(&state.unit)?;
    if matches!(
        props.active_state.as_deref(),
        Some("active") | Some("activating") | Some("deactivating")
    ) {
        return Err(CoreError::contract("recovery", "recording_busy", true, "busy").into());
    }
    let unit_name = next_unit_name(&state.recording_id);
    {
        let _writer = lock_exclusive(
            &directory.join(".record-call/writer.lock"),
            "recovery",
            "recording_busy",
        )?;
        state.unit = unit_name.clone();
        state.invocation_id = None;
        persist_worker_state(directory, &state)?;
    }
    units.launch_unit(
        exe,
        directory,
        &state.recording_id,
        &unit_name,
        UnitMode::Retry,
        &passthrough_env(),
    )?;
    Ok(())
}

pub fn salvage(
    directory: &Path,
    cfg: &CaptureConfig,
    exe: &Path,
    units: &dyn UnitManager,
) -> CaptureResult<()> {
    let _guard = lock_exclusive(&cfg.state_root.join("command.lock"), "recovery", "recording_busy")?;
    let manifest = read_manifest(directory)?;
    if manifest.ended_at.is_some() {
        return Err(CoreError::contract(
            "recovery",
            "capture_end_known",
            false,
            "endedAt already set",
        )
        .into());
    }
    let mut state = read_worker_state(directory)?;
    if !state.fragments.values().any(|v| !v.is_empty()) {
        return Err(CoreError::contract(
            "recovery",
            "no_retained_audio",
            false,
            "no fragments",
        )
        .into());
    }
    let unit_name = next_unit_name(&state.recording_id);
    {
        let _writer = lock_exclusive(
            &directory.join(".record-call/writer.lock"),
            "recovery",
            "recording_busy",
        )?;
        state.unit = unit_name.clone();
        state.invocation_id = None;
        persist_worker_state(directory, &state)?;
    }
    units.launch_unit(
        exe,
        directory,
        &state.recording_id,
        &unit_name,
        UnitMode::Salvage,
        &passthrough_env(),
    )?;
    Ok(())
}

pub fn retry_diarization(
    directory: &Path,
    cfg: &CaptureConfig,
    exe: &Path,
    units: &dyn UnitManager,
    force: bool,
) -> CaptureResult<()> {
    let _guard = lock_exclusive(&cfg.state_root.join("command.lock"), "diarization", "recording_busy")?;
    let manifest = read_manifest(directory)?;
    if manifest.status != "ready" {
        return Err(CoreError::contract(
            "diarization",
            "base_transcript_not_ready",
            false,
            "not ready",
        )
        .into());
    }
    let mut state = read_worker_state(directory)?;
    if !force
        && state.diarization.as_ref().is_some_and(|d| d.status == "ready")
    {
        return Ok(());
    }
    let props = units.owner_properties(&state.unit)?;
    if matches!(
        props.active_state.as_deref(),
        Some("active") | Some("activating") | Some("deactivating")
    ) {
        return Err(CoreError::contract("diarization", "recording_busy", true, "busy").into());
    }
    let unit_name = next_unit_name(&state.recording_id);
    {
        let _writer = lock_exclusive(
            &directory.join(".record-call/writer.lock"),
            "recovery",
            "recording_busy",
        )?;
        state.unit = unit_name.clone();
        state.invocation_id = None;
        state.diarization_server_url = std::env::var("DIARIZATION_SERVER_URL")
            .unwrap_or_else(|_| cfg.diarization_server_url.clone());
        state.diarization_model = std::env::var("DIARIZATION_MODEL")
            .unwrap_or_else(|_| cfg.diarization_model.clone());
        persist_worker_state(directory, &state)?;
    }
    units.launch_unit(
        exe,
        directory,
        &state.recording_id,
        &unit_name,
        UnitMode::Diarize,
        &passthrough_env(),
    )?;
    Ok(())
}

pub fn cleanup_after_owner(
    directory: &Path,
    expected_id: Option<&str>,
    cfg: &CaptureConfig,
    audio: &dyn AudioControl,
) -> CaptureResult<()> {
    let dir = directory.canonicalize().unwrap_or(directory.to_path_buf());
    if !dir.is_dir() {
        return Err(CoreError::contract(
            "recovery",
            "cleanup_directory_missing",
            false,
            "directory missing",
        )
        .into());
    }
    let mut manifest = read_manifest(&dir)?;
    let mut state = read_worker_state(&dir)?;
    if let Some(id) = expected_id
        && id != manifest.recording_id
    {
        return Err(CoreError::contract(
            "recovery",
            "cleanup_owner_mismatch",
            false,
            "recording id mismatch",
        )
        .into());
    }
    let invocation = std::env::var("INVOCATION_ID").ok();
    let boot = units_boot_id();
    let props = read_owner_properties_stub(&state.unit);
    if invocation.as_deref() != state.invocation_id.as_deref()
        || state.boot_id != boot
        || props.invocation_id.as_deref() != invocation.as_deref()
    {
        return Err(CoreError::contract(
            "recovery",
            "cleanup_owner_mismatch",
            false,
            "invocation mismatch",
        )
        .into());
    }
    let _writer = lock_exclusive(
        &dir.join(".record-call/writer.lock"),
        "recovery",
        "recording_busy",
    )?;
    let _ = audio.cleanup_owned_modules(&state.sink, &state.modules);
    state.cleanup_completed_invocation_id = invocation.clone();
    if ACTIVE_STATUSES.contains(&manifest.status.as_str()) {
        manifest.status = "incomplete".into();
        manifest.failure = Some(Failure::new("recovery", "recording_owner_lost", manifest.ended_at.is_some()));
        manifest.finalized_at = None;
        atomic_json(&dir.join("recording.json"), &manifest)?;
    }
    persist_worker_state(&dir, &state)?;
    let _ = cfg;
    Ok(())
}

fn units_boot_id() -> String {
    fs::read_to_string("/proc/sys/kernel/random/boot_id")
        .map(|s| s.trim().to_string())
        .unwrap_or_else(|_| "unknown".into())
}

fn read_owner_properties_stub(unit: &str) -> OwnerProperties {
    let _ = unit;
    OwnerProperties {
        active_state: Some("inactive".into()),
        invocation_id: std::env::var("INVOCATION_ID").ok(),
    }
}

struct SessionContext {
    directory: PathBuf,
    private: PathBuf,
    state: WorkerState,
    manifest: RecordingManifest,
    started_epoch: i64,
    zone: Tz,
    cfg: CaptureConfig,
}

impl SessionContext {
    fn load(directory: &Path, cfg: &CaptureConfig) -> Result<Self> {
        let manifest = read_manifest(directory)?;
        let state = read_worker_state(directory)?;
        let started_epoch = fs::read_to_string(directory.join(".started-at"))
            .ok()
            .and_then(|s| s.trim().parse().ok())
            .unwrap_or(0);
        let zone: Tz = manifest
            .time_zone
            .parse()
            .unwrap_or(chrono_tz::UTC);
        Ok(Self {
            directory: directory.to_path_buf(),
            private: directory.join(".record-call"),
            state,
            manifest,
            started_epoch,
            zone,
            cfg: cfg.clone(),
        })
    }

    fn persist_all(&mut self) -> Result<()> {
        self.manifest.revision = self.manifest.revision.saturating_add(1);
        persist_worker_state(&self.directory, &self.state)?;
        atomic_json(&self.directory.join("recording.json"), &self.manifest)
    }

    fn refresh_coverage(&mut self, duration_override: Option<f64>) -> Result<()> {
        let mut completed: BTreeMap<String, Vec<Span>> = SIDES.iter().map(|s| ((*s).into(), Vec::new())).collect();
        let windows = self.private.join("windows");
        if windows.is_dir() {
            let mut indices: Vec<_> = fs::read_dir(&windows)?
                .filter_map(|e| e.ok())
                .filter_map(|e| e.file_name().into_string().ok())
                .collect();
            indices.sort();
            for name in indices {
                let done = windows.join(&name).join("done.json");
                if !done.is_file() {
                    continue;
                }
                let receipt: Value = serde_json::from_str(&fs::read_to_string(&done)?)?;
                if let Some(cov) = receipt.get("coverage").and_then(|v| v.as_object()) {
                    for side in SIDES {
                        if let Some(arr) = cov.get(side).and_then(|v| v.as_array()) {
                            for item in arr {
                                if let (Some(s), Some(e)) = (
                                    item.get("startMs").and_then(|v| v.as_f64()),
                                    item.get("endMs").and_then(|v| v.as_f64()),
                                ) {
                                    completed.get_mut(side).unwrap().push(Span {
                                        start_ms: s,
                                        end_ms: e,
                                    });
                                }
                            }
                        }
                    }
                }
            }
        }
        let duration = if let Some(end) = &self.manifest.ended_at {
            parse_duration_ms(&self.manifest.started_at, end)?
        } else {
            duration_override.unwrap_or_else(|| audio_end_ms(&self.state))
        };
        let captured_spans: BTreeMap<String, Vec<Span>> = SIDES
            .iter()
            .map(|side| {
                let spans = self
                    .state
                    .fragments
                    .get(*side)
                    .map(|frags| {
                        frags
                            .iter()
                            .map(|f| Span {
                                start_ms: f.start_ms,
                                end_ms: f.end_ms,
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                ((*side).to_string(), spans)
            })
            .collect();
        let wall_ref = (!self.state.last_wall_ms.is_empty()).then_some(&self.state.last_wall_ms);
        self.manifest.coverage = calculate_coverage_with_wall_anchors(
            &captured_spans,
            &completed,
            duration,
            &self.state.gaps,
            wall_ref,
        );
        Ok(())
    }
}

fn parse_duration_ms(started: &str, ended: &str) -> Result<f64> {
    let s = chrono::DateTime::parse_from_rfc3339(started)
        .map_err(|e| CoreError::InvalidInput(e.to_string()))?;
    let e = chrono::DateTime::parse_from_rfc3339(ended)
        .map_err(|e| CoreError::InvalidInput(e.to_string()))?;
    Ok((e - s).num_milliseconds() as f64)
}

fn audio_end_ms(state: &WorkerState) -> f64 {
    state
        .fragments
        .values()
        .flatten()
        .map(|f| f.end_ms)
        .fold(0.0_f64, f64::max)
}

pub fn run_worker(
    directory: &Path,
    mode: WorkerMode,
    cfg: &CaptureConfig,
    audio: &dyn AudioControl,
    asr: &dyn AsrBackend,
    diarizer: Option<&dyn DiarizerBackend>,
) -> CaptureResult<()> {
    let invocation = std::env::var("INVOCATION_ID").map_err(|_| {
        CoreError::contract("startup", "owned_unit_required", false, "INVOCATION_ID missing")
    })?;
    let _writer = lock_exclusive(
        &directory.join(".record-call/writer.lock"),
        "recovery",
        "recording_busy",
    )?;
    STOP_SIGNAL.store(false, Ordering::SeqCst);
    let mut ctx = SessionContext::load(directory, cfg)?;
    ctx.state.invocation_id = Some(invocation);
    ctx.state.boot_id = units_boot_id();
    ctx.persist_all()?;
    let result = match mode {
        WorkerMode::Capture => run_capture_worker(&mut ctx, cfg, audio, asr, diarizer),
        WorkerMode::Retry => run_retry_worker(&mut ctx, cfg, asr, diarizer),
        WorkerMode::Salvage => run_salvage_worker(&mut ctx, cfg, asr),
        WorkerMode::Diarize => run_diarize_worker(&mut ctx, cfg, asr, diarizer),
    };
    if let Err(ref err) = result {
        if mode == WorkerMode::Diarize && ctx.manifest.status == "ready" {
            // A failed enhancement/retry-diarization pass must never revoke an
            // already-published READY base transcript.
            let prior_attempts = ctx
                .state
                .diarization
                .as_ref()
                .map(|d| d.attempts)
                .unwrap_or(0);
            ctx.state.diarization = Some(call_recorder_core::manifest::DiarizationState {
                status: "failed".into(),
                attempts: prior_attempts + 1,
                failure: Some(json!({
                    "code": "diarization_failed",
                    "detail": err.to_string(),
                    "retryable": false,
                })),
                coverage: None,
                started_at: None,
                finished_at: Some(utc_now()),
                speakers: None,
                transcript: None,
                reason: None,
            });
            let _ = persist_worker_state(&ctx.directory, &ctx.state);
        } else {
            ctx.manifest.status = "incomplete".into();
            ctx.manifest.failure = Some(Failure::new("processing", "recorder_command_failed", true));
            let _ = ctx.persist_all();
        }
    }
    result.map_err(Into::into)
}

fn run_capture_worker(
    ctx: &mut SessionContext,
    cfg: &CaptureConfig,
    audio: &dyn AudioControl,
    asr: &dyn AsrBackend,
    diarizer: Option<&dyn DiarizerBackend>,
) -> Result<()> {
    ctx.state.fragment_ms = cfg.fragment_ms as f64;
    ctx.state.window_ms = cfg.window_ms as f64;
    ctx.state.advance_ms = cfg.advance_ms as f64;
    let setup = audio.create_session_audio(&ctx.state.sink)?;
    ctx.state.modules = setup.module_ids;
    ctx.state.sources = setup.sources;
    ctx.manifest.started_at = utc_now();
    ctx.started_epoch = chrono::DateTime::parse_from_rfc3339(&ctx.manifest.started_at)
        .map(|d| d.timestamp())
        .unwrap_or(0);
    atomic_write(
        &ctx.directory.join(".started-at"),
        format!("{}", ctx.started_epoch).as_bytes(),
    )?;
    ctx.manifest.status = "recording".into();
    ctx.persist_all()?;

    let (frag_tx, frag_rx) = mpsc::channel();
    let mut handles = spawn_captures(ctx, cfg, audio, &frag_tx)?;
    let (route_tx, route_rx) = mpsc::channel();
    let routing_watcher = audio
        .spawn_routing_event_watcher(&ctx.state.sink, route_tx)
        .ok()
        .flatten();
    let mut last_route = Instant::now() - Duration::from_secs(60);
    let started_mono = Instant::now();
    let mut run_tracker = CaptureRunTracker::default();
    let chunks_dir = ctx.directory.join("chunks");

    // Run live sliding-window ASR on a background worker thread so a slow or
    // stalled backend never blocks stop.json handling, capture teardown, or
    // PipeWire module cleanup.
    thread::scope(|scope| -> Result<()> {
        let mut in_flight: Option<(mpsc::Receiver<Result<()>>, thread::ScopedJoinHandle<'_, ()>)> =
            None;
        let mut live_asr_failed = false;
        let mut browser_absent_since: Option<Instant> = None;

        while !STOP_SIGNAL.load(Ordering::SeqCst) {
            if stop_requested(&ctx.private, ctx.state.invocation_id.as_deref()) {
                break;
            }
            drain_fragments(ctx, &frag_rx)?;
            let elapsed_ms = started_mono.elapsed().as_secs_f64() * 1000.0;
            health_check_captures(
                ctx,
                cfg,
                &chunks_dir,
                &frag_tx,
                &frag_rx,
                &mut handles,
                &mut run_tracker,
                elapsed_ms,
            )?;
            let route_event = {
                let mut fired = false;
                while route_rx.try_recv().is_ok() {
                    fired = true;
                }
                fired
            };
            if route_event || last_route.elapsed() >= Duration::from_secs(30) {
                let mut warn_changed = false;
                match audio.route_browser_streams(&ctx.state.sink) {
                    Ok(0) => {
                        let absent = browser_absent_since.get_or_insert_with(Instant::now);
                        if absent.elapsed() >= Duration::from_secs(10)
                            && ctx.state.routing_warning.as_deref()
                                != Some("browser_stream_missing")
                        {
                            ctx.state.routing_warning = Some("browser_stream_missing".into());
                            warn_changed = true;
                        }
                    }
                    Ok(_) => {
                        browser_absent_since = None;
                        if ctx.state.routing_warning.take().is_some() {
                            warn_changed = true;
                        }
                    }
                    Err(_) => {
                        if ctx.state.routing_warning.as_deref() != Some("routing_unavailable") {
                            ctx.state.routing_warning = Some("routing_unavailable".into());
                            warn_changed = true;
                        }
                    }
                }
                if cfg.test_pcm_seconds.is_none() {
                    match audio.default_mic_source() {
                        Ok(mic_id) => {
                            if ctx.state.mic_source_warning.take().is_some() {
                                warn_changed = true;
                            }
                            if ctx.state.sources.get("mic").copied() != Some(mic_id) {
                                ctx.state.sources.insert("mic".into(), mic_id);
                                respawn_side(
                                    ctx,
                                    &chunks_dir,
                                    &frag_tx,
                                    &frag_rx,
                                    &mut handles,
                                    &mut run_tracker,
                                    "mic",
                                    elapsed_ms,
                                    "capture_restarted",
                                )?;
                            }
                        }
                        Err(_) => {
                            if ctx.state.mic_source_warning.as_deref()
                                != Some("microphone_source_unavailable")
                            {
                                ctx.state.mic_source_warning =
                                    Some("microphone_source_unavailable".into());
                                warn_changed = true;
                            }
                        }
                    }
                }
                if warn_changed {
                    ctx.persist_all()?;
                }
                last_route = Instant::now();
            }
            if let Some((rx, _)) = &in_flight {
                match rx.try_recv() {
                    Ok(outcome) => {
                        if let Some((_, handle)) = in_flight.take() {
                            let _ = handle.join();
                        }
                        if outcome.is_ok() {
                            progress_transcript(ctx)?;
                            ctx.refresh_coverage(None)?;
                            ctx.persist_all()?;
                        } else {
                            live_asr_failed = true;
                        }
                    }
                    Err(mpsc::TryRecvError::Disconnected) => {
                        if let Some((_, handle)) = in_flight.take() {
                            let _ = handle.join();
                        }
                        live_asr_failed = true;
                    }
                    Err(mpsc::TryRecvError::Empty) => {}
                }
            }
            if in_flight.is_none()
                && !live_asr_failed
                && let Some((index, end, emit_end)) = next_window_job(ctx)?
            {
                let snap = WindowSnapshot::from_ctx(ctx, cfg.test_pcm_seconds.is_some());
                let (done_tx, done_rx) = mpsc::channel();
                let handle = scope.spawn(move || {
                    let res = process_window_snapshot(&snap, index, end, emit_end, asr);
                    let _ = done_tx.send(res);
                });
                in_flight = Some((done_rx, handle));
            }
            if STOP_SIGNAL.load(Ordering::SeqCst) {
                break;
            }
            if let Some(sec) = cfg.test_pcm_seconds
                && started_mono.elapsed() >= Duration::from_secs_f64(sec + 0.1)
            {
                break;
            }
            thread::sleep(Duration::from_millis(50));
        }
        drop(routing_watcher);

        // Stop and join BOTH capture readers immediately — before waiting for
        // any slow in-flight ASR request — so the mic stops recording right away.
        for h in &mut handles {
            h.request_stop();
        }
        for h in handles {
            let _ = h.finish();
        }
        drain_fragments(ctx, &frag_rx)?;
        ctx.manifest.ended_at = Some(utc_now());
        ctx.manifest.status = "finalizing".into();
        ctx.persist_all()?;
        let _ = audio.cleanup_owned_modules(&ctx.state.sink, &ctx.state.modules);

        if let Some((rx, handle)) = in_flight.take() {
            let _ = handle.join();
            if let Ok(Ok(())) = rx.recv() {
                progress_transcript(ctx)?;
            }
        }
        Ok(())
    })?;

    finalize_session(ctx, asr, diarizer, false)?;
    Ok(())
}

fn stop_requested(private: &Path, invocation: Option<&str>) -> bool {
    let path = private.join("stop.json");
    if !path.is_file() {
        return STOP_SIGNAL.load(Ordering::SeqCst);
    }
    let Ok(raw) = fs::read_to_string(&path) else {
        return false;
    };
    let Ok(val) = serde_json::from_str::<Value>(&raw) else {
        return false;
    };
    val.get("invocationId")
        .and_then(|v| v.as_str())
        .is_some_and(|id| Some(id) == invocation)
        || STOP_SIGNAL.load(Ordering::SeqCst)
}

fn spawn_captures(
    ctx: &SessionContext,
    cfg: &CaptureConfig,
    audio: &dyn AudioControl,
    frag_tx: &mpsc::Sender<ClosedFragment>,
) -> Result<Vec<SideCaptureHandle>> {
    let chunks = ctx.directory.join("chunks");
    let mut handles = Vec::new();
    for side in SIDES {
        let next_index = next_chunk_index(&chunks, side);
        let offset = 0.0_f64;
        let handle = if let Some(seconds) = cfg.test_pcm_seconds {
            let tone = if side == "call" { 440.0 } else { 880.0 };
            #[cfg(test)]
            let reader = if let Some(counter) = &cfg.test_readers_closed {
                crate::recorder::paced_synthetic_pcm_reader(
                    seconds,
                    tone,
                    Duration::from_millis(cfg.test_chunk_delay_ms.unwrap_or(5)),
                    std::sync::Arc::clone(counter),
                )
            } else {
                synthetic_pcm_reader(seconds, tone)
            };
            #[cfg(not(test))]
            let reader = synthetic_pcm_reader(seconds, tone);
            SideCaptureHandle::spawn_reader_source(
                side,
                reader,
                &chunks,
                offset,
                next_index,
                ctx.state.fragment_ms,
                frag_tx.clone(),
                0,
            )?
        } else {
            let pw_record = std::env::var("PW_RECORD").unwrap_or_else(|_| "pw-record".into());
            let target = *ctx
                .state
                .sources
                .get(side)
                .ok_or_else(|| CoreError::contract("startup", "audio_source_unavailable", false, side))?;
            SideCaptureHandle::spawn_preferred(
                side,
                &pw_record,
                target,
                &chunks,
                offset,
                next_index,
                ctx.state.fragment_ms,
                frag_tx.clone(),
            )?
        };
        handles.push(handle);
    }
    let _ = audio;
    Ok(handles)
}

fn next_chunk_index(chunks: &Path, side: &str) -> u32 {
    let re = Regex::new(&format!(r"^{side}_(\d{{6}})\.wav$")).unwrap();
    let mut max_idx = -1i32;
    if let Ok(read) = fs::read_dir(chunks) {
        for entry in read.flatten() {
            let name = entry.file_name();
            if let Some(name) = name.to_str()
                && let Some(caps) = re.captures(name)
                && let Ok(idx) = caps[1].parse::<i32>()
            {
                max_idx = max_idx.max(idx);
            }
        }
    }
    (max_idx + 1).max(0) as u32
}

fn drain_fragments(ctx: &mut SessionContext, frag_rx: &Receiver<ClosedFragment>) -> Result<bool> {
    let mut changed = false;
    while let Ok(frag) = frag_rx.try_recv() {
        ctx.state
            .last_wall_ms
            .entry(frag.side.clone())
            .and_modify(|v| *v = v.max(frag.wall_arrival_ms))
            .or_insert(frag.wall_arrival_ms);
        ctx.state
            .fragments
            .entry(frag.side.clone())
            .or_default()
            .push(FragmentRecord {
                path: frag.path.display().to_string(),
                start_ms: frag.start_ms,
                end_ms: frag.end_ms,
                sha256: frag.sha256,
            });
        changed = true;
    }
    if changed {
        ctx.refresh_coverage(None)?;
        ctx.persist_all()?;
    }
    Ok(changed)
}

#[allow(clippy::too_many_arguments)]
fn respawn_side_with<F>(
    ctx: &mut SessionContext,
    chunks_dir: &Path,
    frag_rx: &Receiver<ClosedFragment>,
    handles: &mut Vec<SideCaptureHandle>,
    run_tracker: &mut CaptureRunTracker,
    side: &str,
    elapsed_ms: f64,
    reason: &str,
    spawn_replacement: F,
) -> Result<()>
where
    F: FnOnce(u32) -> Result<SideCaptureHandle>,
{
    if !run_tracker.can_restart(side) {
        return Err(CoreError::contract(
            "capture",
            "capture_restart_limit",
            false,
            format!("restart limit reached for {side}"),
        ));
    }
    let Some(pos) = handles.iter().position(|h| h.side_name() == side) else {
        return Ok(());
    };
    let tele = handles[pos].telemetry();
    let gap_start = if tele.last_sample_end_ms > 0.0 {
        tele.last_sample_end_ms
    } else {
        elapsed_ms
    };
    let gap = run_tracker.record_restart(side, gap_start, elapsed_ms, reason);
    ctx.state.gaps.push(gap);

    // Stop, join/reap, and drain the old reader BEFORE allocating next_chunk_index
    // so its flushed partial fragment can never be overwritten by the replacement.
    let old_handle = handles.remove(pos);
    let _ = old_handle.finish();
    drain_fragments(ctx, frag_rx)?;

    let next_index = next_chunk_index(chunks_dir, side);
    let new_handle = spawn_replacement(next_index)?;
    handles.insert(pos, new_handle);
    ctx.refresh_coverage(None)?;
    ctx.persist_all()?;
    Ok(())
}

#[allow(clippy::too_many_arguments)]
fn respawn_side(
    ctx: &mut SessionContext,
    chunks_dir: &Path,
    frag_tx: &mpsc::Sender<ClosedFragment>,
    frag_rx: &Receiver<ClosedFragment>,
    handles: &mut Vec<SideCaptureHandle>,
    run_tracker: &mut CaptureRunTracker,
    side: &str,
    elapsed_ms: f64,
    reason: &str,
) -> Result<()> {
    let pw_record = std::env::var("PW_RECORD").unwrap_or_else(|_| "pw-record".into());
    let target = *ctx.state.sources.get(side).ok_or_else(|| {
        CoreError::contract("capture", "audio_source_unavailable", false, side)
    })?;
    let fragment_ms = ctx.state.fragment_ms;
    respawn_side_with(
        ctx,
        chunks_dir,
        frag_rx,
        handles,
        run_tracker,
        side,
        elapsed_ms,
        reason,
        |next_index| {
            SideCaptureHandle::spawn_preferred(
                side,
                &pw_record,
                target,
                chunks_dir,
                elapsed_ms,
                next_index,
                fragment_ms,
                frag_tx.clone(),
            )
        },
    )
}

#[allow(clippy::too_many_arguments)]
fn health_check_captures(
    ctx: &mut SessionContext,
    cfg: &CaptureConfig,
    chunks_dir: &Path,
    frag_tx: &mpsc::Sender<ClosedFragment>,
    frag_rx: &Receiver<ClosedFragment>,
    handles: &mut Vec<SideCaptureHandle>,
    run_tracker: &mut CaptureRunTracker,
    elapsed_ms: f64,
) -> Result<()> {
    // In deterministic test mode synthetic readers intentionally hit EOF after N seconds.
    if cfg.test_pcm_seconds.is_some() {
        return Ok(());
    }
    let mut faults: Vec<(String, &'static str)> = Vec::new();
    for handle in handles.iter() {
        if handle.is_finished() {
            faults.push((handle.side_name().to_string(), "capture_process_exited"));
        } else if handle.telemetry().stalled_since(elapsed_ms) {
            faults.push((handle.side_name().to_string(), "capture_stalled"));
        }
    }
    for (side, reason) in faults {
        respawn_side(
            ctx,
            chunks_dir,
            frag_tx,
            frag_rx,
            handles,
            run_tracker,
            &side,
            elapsed_ms,
            reason,
        )?;
    }
    Ok(())
}

fn next_window_job(ctx: &SessionContext) -> Result<Option<(u64, f64, f64)>> {
    let index = next_window_index(&ctx.private);
    let start = index as f64 * ctx.state.advance_ms;
    let end = start + ctx.state.window_ms;
    let frontiers: Vec<f64> = SIDES
        .iter()
        .map(|side| {
            ctx.state
                .fragments
                .get(*side)
                .map(|frags| frags.iter().map(|f| f.end_ms).fold(0.0_f64, f64::max))
                .unwrap_or(0.0)
        })
        .collect();
    if frontiers.iter().copied().fold(f64::INFINITY, f64::min) >= end {
        let emit_end = start + ctx.state.advance_ms;
        return Ok(Some((index, end, emit_end)));
    }
    Ok(None)
}

fn next_window_index(private: &Path) -> u64 {
    let windows = private.join("windows");
    let mut index = 0u64;
    loop {
        if !windows.join(format!("{index:06}")).join("done.json").is_file() {
            return index;
        }
        index += 1;
    }
}

#[derive(Clone)]
struct WindowSnapshot {
    private: PathBuf,
    advance_ms: f64,
    fragments: BTreeMap<String, Vec<FragmentRecord>>,
    started_epoch: i64,
    zone: Tz,
    synthetic_test: bool,
}

impl WindowSnapshot {
    fn from_ctx(ctx: &SessionContext, synthetic_test: bool) -> Self {
        Self {
            private: ctx.private.clone(),
            advance_ms: ctx.state.advance_ms,
            fragments: ctx.state.fragments.clone(),
            started_epoch: ctx.started_epoch,
            zone: ctx.zone,
            synthetic_test,
        }
    }
}

fn process_window(
    ctx: &mut SessionContext,
    index: u64,
    end: f64,
    emit_end: f64,
    asr: &dyn AsrBackend,
) -> Result<()> {
    let snap = WindowSnapshot::from_ctx(ctx, false);
    process_window_snapshot(&snap, index, end, emit_end, asr)
}

fn process_window_snapshot(
    snap: &WindowSnapshot,
    index: u64,
    end: f64,
    emit_end: f64,
    asr: &dyn AsrBackend,
) -> Result<()> {
    let (vad_detector, _) = active_vad_detector();
    process_window_snapshot_with_vad(snap, index, end, emit_end, asr, vad_detector.as_ref())
}

fn process_window_snapshot_with_vad(
    snap: &WindowSnapshot,
    index: u64,
    end: f64,
    emit_end: f64,
    asr: &dyn AsrBackend,
    vad_detector: &dyn VadDetector,
) -> Result<()> {
    let start = index as f64 * snap.advance_ms;
    let destination = snap.private.join("windows").join(format!("{index:06}"));
    fs::create_dir_all(&destination)?;
    let parameters = json!({"startMs": start, "endMs": end, "emitEndMs": emit_end});
    let receipt = destination.join("done.json");
    if receipt.is_file() {
        return Ok(());
    }
    // Verify existing per-side receipts before re-transcribing; run missing sides
    // concurrently in memory with zero temp WAV files.
    let side_verified = |side: &str, expected_input_hash: &str| -> bool {
        let ok_path = destination.join(format!("{side}.ok.json"));
        let json_path = destination.join(format!("{side}.json"));
        if !ok_path.is_file() || !json_path.is_file() {
            return false;
        }
        let Ok(raw_ok) = fs::read_to_string(&ok_path) else {
            return false;
        };
        let Ok(ok_val) = serde_json::from_str::<Value>(&raw_ok) else {
            return false;
        };
        ok_val.get("parameters") == Some(&parameters)
            && ok_val.get("inputHash").and_then(|v| v.as_str()) == Some(expected_input_hash)
            && sha256_file(&json_path).ok().as_deref()
                == ok_val.get("outputHash").and_then(|v| v.as_str())
    };

    let mut side_results: Vec<Result<()>> = Vec::with_capacity(SIDES.len());
    let bleed_enabled = std::env::var("RECORD_CALL_BLEED_SUPPRESSION")
        .ok()
        .is_some_and(|v| v == "1" || v.eq_ignore_ascii_case("true"));
    let call_pcm_for_bleed = if bleed_enabled {
        snap.fragments
            .get("call")
            .and_then(|f| assemble_window_audio_bytes(f, start, end).ok())
            .and_then(|b| read_wav_pcm_bytes(&b).ok())
    } else {
        None
    };
    thread::scope(|s| {
        let mut jobs = Vec::with_capacity(SIDES.len());
        for side in SIDES {
            let fragments = snap.fragments.get(side).cloned().unwrap_or_default();
            let dest = destination.clone();
            let params = parameters.clone();
            let call_ref = call_pcm_for_bleed.as_deref();
            jobs.push(s.spawn(move || -> Result<()> {
                let wav_bytes = assemble_window_audio_bytes(&fragments, start, end)?;
                let input_hash = sha256_bytes(&wav_bytes);
                if side_verified(side, &input_hash) {
                    return Ok(());
                }
                let (send_bytes, use_remote_vad, timeline) = if !snap.synthetic_test {
                    let mut pcm = read_wav_pcm_bytes(&wav_bytes)?;
                    if side == "mic"
                        && let Some(call_pcm) = call_ref
                    {
                        let _ = suppress_mic_bleed(&mut pcm, call_pcm);
                    }
                    let spans = vad_detector
                        .detect(&pcm)
                        .map_err(|e| CoreError::InvalidInput(e.to_string()))?;
                    if spans.is_empty() {
                        let empty_raw = r#"{"segments":[]}"#;
                        atomic_write(&dest.join(format!("{side}.json")), empty_raw.as_bytes())?;
                        atomic_json(
                            &dest.join(format!("{side}.ok.json")),
                            &json!({
                                "inputHash": input_hash,
                                "outputHash": sha256_bytes(empty_raw.as_bytes()),
                                "parameters": params,
                                "wordTimestampsTimeline": "original",
                            }),
                        )?;
                        return Ok(());
                    }
                    mask_silence_in_place(&mut pcm, &spans);
                    (pcm_to_wav_bytes(&pcm), false, Some("original"))
                } else {
                    if !has_audio_activity_bytes(&wav_bytes)? {
                        let empty_raw = r#"{"segments":[]}"#;
                        atomic_write(&dest.join(format!("{side}.json")), empty_raw.as_bytes())?;
                        atomic_json(
                            &dest.join(format!("{side}.ok.json")),
                            &json!({
                                "inputHash": input_hash,
                                "outputHash": sha256_bytes(empty_raw.as_bytes()),
                                "parameters": params,
                            }),
                        )?;
                        return Ok(());
                    }
                    (wav_bytes, true, None)
                };
                let resp = asr
                    .transcribe_wav(
                        &send_bytes,
                        &TranscribeOptions {
                            vad: use_remote_vad,
                            timeout: Duration::from_secs(120),
                            ..Default::default()
                        },
                    )
                    .map_err(|e| CoreError::InvalidInput(e.to_string()))?;
                validate_asr(&resp.parsed, Some(end - start))?;
                let out_hash = sha256_bytes(resp.raw_json.as_bytes());
                atomic_write(&dest.join(format!("{side}.json")), resp.raw_json.as_bytes())?;
                let mut ok_obj = json!({
                    "inputHash": input_hash,
                    "outputHash": out_hash,
                    "parameters": params,
                });
                if let Some(tl) = timeline {
                    ok_obj["wordTimestampsTimeline"] = json!(tl);
                }
                atomic_json(&dest.join(format!("{side}.ok.json")), &ok_obj)?;
                Ok(())
            }));
        }
        for job in jobs {
            match job.join() {
                Ok(res) => side_results.push(res),
                Err(_) => side_results.push(Err(CoreError::InvalidInput("asr worker panicked".into()))),
            }
        }
    });
    for res in side_results {
        res?;
    }
    let call_json = read_optional_json(&destination.join("call.json"));
    let mic_json = read_optional_json(&destination.join("mic.json"));
    let call_emit = emit_end.min(
        snap.fragments
            .get("call")
            .map(|f| f.iter().map(|x| x.end_ms).fold(start, f64::max))
            .unwrap_or(start),
    );
    let mic_emit = emit_end.min(
        snap.fragments
            .get("mic")
            .map(|f| f.iter().map(|x| x.end_ms).fold(start, f64::max))
            .unwrap_or(start),
    );
    let merged = merge_window(
        call_json.as_ref(),
        mic_json.as_ref(),
        start / 1000.0,
        start / 1000.0,
        call_emit / 1000.0,
        mic_emit / 1000.0,
        snap.started_epoch as f64,
        snap.zone,
    )?;
    atomic_write(
        destination.join("text.txt").as_path(),
        merged.rendered.as_bytes(),
    )?;
    atomic_json(&destination.join("offsets.json"), &merged.offsets_ms)?;
    let coverage = SIDES
        .iter()
        .map(|side| {
            let spans = intersect_fragments(
                snap.fragments.get(*side).map(|v| v.as_slice()).unwrap_or(&[]),
                start,
                emit_end,
            );
            ((*side).to_string(), spans)
        })
        .collect::<BTreeMap<_, _>>();
    atomic_json(
        &receipt,
        &json!({
            "parameters": parameters,
            "sha256": sha256_file(&destination.join("text.txt"))?,
            "offsetsSha256": sha256_file(&destination.join("offsets.json"))?,
            "coverage": coverage,
        }),
    )?;
    Ok(())
}

fn read_optional_json(path: &Path) -> Option<Value> {
    fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
}

fn progress_transcript(ctx: &SessionContext) -> Result<()> {
    let windows = ctx.private.join("windows");
    let mut parts = Vec::new();
    let mut index = 0u64;
    loop {
        let dir = windows.join(format!("{index:06}"));
        let done = dir.join("done.json");
        if !done.is_file() {
            break;
        }
        parts.push(fs::read(dir.join("text.txt"))?);
        index += 1;
    }
    let joined: Vec<u8> = parts.into_iter().flatten().collect();
    atomic_write(&ctx.directory.join("transcript.txt"), &joined)?;
    Ok(())
}

fn run_retry_worker(
    ctx: &mut SessionContext,
    cfg: &CaptureConfig,
    asr: &dyn AsrBackend,
    diarizer: Option<&dyn DiarizerBackend>,
) -> Result<()> {
    let _ = cfg;
    if ctx.manifest.ended_at.is_none() {
        return Err(CoreError::contract(
            "recovery",
            "capture_end_unknown",
            false,
            "endedAt missing",
        ));
    }
    let end = audio_end_ms(&ctx.state);
    let (mut index, mut frontier) = committed_emission_frontier(ctx, end)?;
    while frontier < end {
        let start = index as f64 * ctx.state.advance_ms;
        if (start - frontier).abs() > 0.5 {
            return Err(CoreError::contract(
                "recovery",
                "window_emission_conflict",
                false,
                "frontier mismatch",
            ));
        }
        let window_end = (start + ctx.state.window_ms).min(end);
        let emit_end = if start + ctx.state.window_ms < end {
            start + ctx.state.advance_ms
        } else {
            end
        };
        process_window(ctx, index, window_end, emit_end, asr)?;
        index += 1;
        frontier = emit_end;
    }
    assemble_transcript(ctx)?;
    finalize_session(ctx, asr, diarizer, false)?;
    Ok(())
}

fn run_salvage_worker(
    ctx: &mut SessionContext,
    cfg: &CaptureConfig,
    asr: &dyn AsrBackend,
) -> Result<()> {
    let _ = cfg;
    if ctx.manifest.ended_at.is_some() {
        return Err(CoreError::contract(
            "recovery",
            "capture_end_known",
            false,
            "endedAt set",
        ));
    }
    if !ctx.state.fragments.values().any(|v| !v.is_empty()) {
        return Err(CoreError::contract(
            "recovery",
            "no_retained_audio",
            false,
            "no fragments",
        ));
    }
    verify_retained_audio(ctx, false)?;
    let end = audio_end_ms(&ctx.state);
    transcribe_retained(ctx, asr)?;
    ctx.refresh_coverage(Some(end.ceil()))?;
    // Never fabricate endedAt on salvage: partial audio without a known capture
    // end remains explicitly incomplete so a later retry cannot promote it READY.
    ctx.manifest.ended_at = None;
    ctx.manifest.finalized_at = None;
    ctx.manifest.coverage.complete = false;
    ctx.manifest.coverage.accepted_minor_gaps = Some(false);
    ctx.manifest.coverage.capture_end_unknown = Some(true);
    ctx.manifest.status = "incomplete".into();
    ctx.manifest.failure = Some(Failure::new("recovery", "capture_end_unknown", false));
    ctx.state.finalization_stage = Some("partial".into());
    ctx.persist_all()?;
    try_publish(ctx)?;
    Ok(())
}

fn run_diarize_worker(
    ctx: &mut SessionContext,
    cfg: &CaptureConfig,
    asr: &dyn AsrBackend,
    diarizer: Option<&dyn DiarizerBackend>,
) -> Result<()> {
    let _lock = lock_exclusive(
        &cfg.state_root.join("diarization.lock"),
        "diarization",
        "recording_busy",
    );
    let Some(diarizer) = diarizer else {
        return Ok(());
    };
    run_diarization_pipeline(ctx, diarizer, asr)?;
    try_publish(ctx)?;
    Ok(())
}

fn transcribe_retained(ctx: &mut SessionContext, asr: &dyn AsrBackend) -> Result<()> {
    ctx.manifest.status = "finalizing".into();
    ctx.state.finalization_stage = Some("transcribing".into());
    ctx.persist_all()?;
    let end = audio_end_ms(&ctx.state);
    let (mut index, mut frontier) = committed_emission_frontier(ctx, end)?;
    while frontier < end {
        let start = index as f64 * ctx.state.advance_ms;
        let window_end = (start + ctx.state.window_ms).min(end);
        let emit_end = if start + ctx.state.window_ms < end {
            start + ctx.state.advance_ms
        } else {
            end
        };
        process_window(ctx, index, window_end, emit_end, asr)?;
        index += 1;
        frontier = emit_end;
    }
    assemble_transcript(ctx)?;
    Ok(())
}

fn finalize_session(
    ctx: &mut SessionContext,
    asr: &dyn AsrBackend,
    diarizer: Option<&dyn DiarizerBackend>,
    salvage: bool,
) -> Result<()> {
    let _ = salvage;
    if ctx.manifest.ended_at.is_none() {
        return Err(CoreError::contract(
            "recovery",
            "capture_end_unknown",
            false,
            "endedAt missing",
        ));
    }
    verify_retained_audio(ctx, true)?;
    transcribe_retained(ctx, asr)?;
    ctx.refresh_coverage(None)?;
    if ctx.manifest.coverage.complete || ctx.manifest.coverage.accepted_minor_gaps == Some(true) {
        ctx.manifest.status = "ready".into();
        ctx.manifest.failure = None;
        ctx.manifest.finalized_at = Some(utc_now());
        if let Some(d) = diarizer
            && let Err(err) = run_diarization_pipeline(ctx, d, asr)
        {
            tracing::warn!("diarization failed: {err}");
            let prior_attempts = ctx
                .state
                .diarization
                .as_ref()
                .map(|d| d.attempts)
                .unwrap_or(0);
            ctx.state.diarization = Some(call_recorder_core::manifest::DiarizationState {
                status: "failed".into(),
                attempts: prior_attempts + 1,
                failure: Some(json!({
                    "code": "diarization_failed",
                    "detail": err.to_string(),
                    "retryable": true,
                })),
                coverage: None,
                started_at: None,
                finished_at: Some(utc_now()),
                speakers: None,
                transcript: None,
                reason: None,
            });
        }
    } else {
        ctx.manifest.status = "incomplete".into();
        ctx.manifest.failure = Some(Failure::new("capture", "incomplete_audio_coverage", false));
    }
    ctx.state.finalization_stage = Some("complete".into());
    ctx.persist_all()?;
    try_publish(ctx)?;
    let _ = organize_recording(
        &ctx.directory,
        &OrganizeRequest {
            expected_id: Some(&ctx.state.recording_id),
            expected_revision: None,
            expected_sha: None,
            expected_path: None,
            mark_processed: false,
            clear_processed: false,
            state_root: Some(&ctx.cfg.state_root),
        },
    );
    Ok(())
}

fn verify_retained_audio(ctx: &SessionContext, require_all_chunks: bool) -> Result<()> {
    let chunks = ctx.directory.join("chunks");
    let known: std::collections::HashSet<_> = ctx
        .state
        .fragments
        .values()
        .flatten()
        .map(|f| PathBuf::from(&f.path))
        .collect();
    if require_all_chunks {
        for entry in fs::read_dir(&chunks)? {
            let entry = entry?;
            if entry.path().extension().and_then(|s| s.to_str()) == Some("wav")
                && !known.contains(&entry.path())
            {
                return Err(CoreError::contract(
                    "capture",
                    "unfinalized_audio",
                    false,
                    "unknown chunk",
                ));
            }
        }
    }
    for frag in ctx.state.fragments.values().flatten() {
        let path = PathBuf::from(&frag.path);
        if sha256_file(&path)? != frag.sha256 {
            return Err(CoreError::contract(
                "recovery",
                "audio_changed",
                false,
                "hash mismatch",
            ));
        }
    }
    Ok(())
}

fn committed_emission_frontier(ctx: &SessionContext, audio_end: f64) -> Result<(u64, f64)> {
    let windows = ctx.private.join("windows");
    let mut frontier = 0.0_f64;
    let mut count = 0u64;
    let mut index = 0u64;
    loop {
        let dir = windows.join(format!("{index:06}"));
        let done = dir.join("done.json");
        if !done.is_file() {
            break;
        }
        let receipt: Value = serde_json::from_str(&fs::read_to_string(&done)?)?;
        let params = receipt.get("parameters").cloned().unwrap_or(Value::Null);
        let start = params.get("startMs").and_then(|v| v.as_f64()).unwrap_or(-1.0);
        let emit = params.get("emitEndMs").and_then(|v| v.as_f64()).unwrap_or(-1.0);
        let text_ok = receipt
            .get("sha256")
            .and_then(|v| v.as_str())
            .is_some_and(|h| sha256_file(&dir.join("text.txt")).ok().as_deref() == Some(h));
        let offsets_ok = match receipt.get("offsetsSha256").and_then(|v| v.as_str()) {
            Some(h) => sha256_file(&dir.join("offsets.json")).ok().as_deref() == Some(h),
            None => true,
        };
        let sides_ok = SIDES.iter().all(|side| {
            let Ok(raw_ok) = fs::read_to_string(dir.join(format!("{side}.ok.json"))) else {
                return false;
            };
            let Ok(ok_val) = serde_json::from_str::<Value>(&raw_ok) else {
                return false;
            };
            ok_val.get("parameters") == Some(&params)
                && ok_val
                    .get("outputHash")
                    .and_then(|v| v.as_str())
                    .is_some_and(|h| {
                        sha256_file(&dir.join(format!("{side}.json")))
                            .ok()
                            .as_deref()
                            == Some(h)
                    })
        });
        if start != frontier || emit > audio_end || !text_ok || !offsets_ok || !sides_ok {
            return Err(CoreError::contract(
                "recovery",
                "window_receipt_invalid",
                false,
                "invalid receipt",
            ));
        }
        frontier = emit;
        count = index + 1;
        index += 1;
    }
    Ok((count, frontier))
}

fn assemble_transcript(ctx: &mut SessionContext) -> Result<()> {
    let windows = ctx.private.join("windows");
    let mut raw_parts: Vec<u8> = Vec::new();
    let mut window_slices: Vec<(String, Vec<i64>)> = Vec::new();
    let mut index = 0u64;
    loop {
        let dir = windows.join(format!("{index:06}"));
        if !dir.join("done.json").is_file() {
            break;
        }
        let text_bytes = fs::read(dir.join("text.txt"))?;
        raw_parts.extend_from_slice(&text_bytes);
        let text = String::from_utf8_lossy(&text_bytes).into_owned();
        let offsets: Vec<i64> = fs::read_to_string(dir.join("offsets.json"))
            .ok()
            .and_then(|s| serde_json::from_str(&s).ok())
            .unwrap_or_default();
        window_slices.push((text, offsets));
        index += 1;
    }
    atomic_write(&ctx.directory.join("transcript.raw.txt"), &raw_parts)?;
    let (reconciled, reconciled_offsets) =
        reconcile_window_seams_with_receipts(&window_slices, Some(&windows));
    atomic_write(&ctx.directory.join("transcript.txt"), reconciled.as_bytes())?;
    let offsets_path = ctx.directory.join("transcript.offsets.json");
    let offsets_f64: Vec<f64> = reconciled_offsets.iter().map(|&v| v as f64).collect();
    let offsets_opt = if !offsets_f64.is_empty()
        && offsets_f64.len() == reconciled.lines().filter(|l| l.starts_with('[')).count()
    {
        atomic_json(&offsets_path, &reconciled_offsets)?;
        Some(offsets_f64)
    } else {
        None
    };
    let turns = group_turns(&reconciled, ctx.state.turn_gap, offsets_opt.as_deref())?;
    atomic_write(
        &ctx.directory.join("transcript.turns.txt"),
        turns.rendered.as_bytes(),
    )?;
    ctx.manifest.source.transcript = Some(transcript_descriptor(
        &ctx.directory.join("transcript.turns.txt"),
    ));
    Ok(())
}

fn transcript_descriptor(path: &Path) -> TranscriptDescriptor {
    let data = fs::read(path).unwrap_or_default();
    let speech_turns = data
        .split(|&b| b == b'\n')
        .filter(|line| line.starts_with(b"["))
        .count() as u64;
    TranscriptDescriptor {
        path: path.file_name().unwrap().to_string_lossy().into(),
        sha256: sha256_bytes(&data),
        bytes: data.len() as u64,
        speech_turns,
    }
}

fn try_publish(ctx: &mut SessionContext) -> Result<()> {
    if inbox_publish_eligible(&ctx.manifest) {
        let session = session_state_from_worker(&ctx.state);
        let _ = publish_inbox_transcript(
            &ctx.directory,
            &ctx.cfg.vault_dir,
            &ctx.cfg.work_intake_state_dir,
            false,
        );
        let _ = session;
    }
    Ok(())
}

fn count_transcript_lines(path: &Path) -> Result<(usize, usize)> {
    let text = fs::read_to_string(path)?;
    let mut total = 0usize;
    let mut remote = 0usize;
    for line in text.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Some((_, body)) = trimmed
            .strip_prefix('[')
            .and_then(|rest| rest.split_once("] "))
        else {
            return Err(CoreError::InvalidInput(format!(
                "malformed transcript line: {trimmed}"
            )));
        };
        if body.trim().is_empty() {
            continue;
        }
        total += 1;
        if !body.starts_with("Me: ") {
            remote += 1;
        }
    }
    Ok((total, remote))
}

fn run_diarization_pipeline(
    ctx: &mut SessionContext,
    diarizer: &dyn DiarizerBackend,
    asr: &dyn AsrBackend,
) -> Result<()> {
    let prior_attempts = ctx
        .state
        .diarization
        .as_ref()
        .map(|d| d.attempts)
        .unwrap_or(0);
    let skip_reason = if ctx.state.diarization_server_url.is_empty() {
        Some("disabled")
    } else {
        let (total_lines, remote_lines) =
            count_transcript_lines(&ctx.directory.join("transcript.txt"))?;
        if total_lines == 0 {
            Some("no_speech")
        } else if remote_lines == 0 {
            Some("no_remote_speech")
        } else {
            None
        }
    };
    if let Some(reason) = skip_reason {
        ctx.state.diarization = Some(call_recorder_core::manifest::DiarizationState {
            status: "skipped".into(),
            attempts: prior_attempts,
            failure: None,
            coverage: None,
            started_at: None,
            finished_at: Some(utc_now()),
            speakers: None,
            transcript: None,
            reason: Some(reason.into()),
        });
        ctx.persist_all()?;
        return Ok(());
    }
    let chunks = ctx.directory.join("chunks");
    let frags = ctx
        .state
        .fragments
        .get("call")
        .cloned()
        .unwrap_or_default();
    let diar_work = TempDir::new_in(&ctx.private)?;
    let session_wav = diar_work.path().join("diarization.input.wav");
    concat_fragments(&chunks, &frags, &session_wav, true)?;
    let diar = diarizer
        .diarize_wav(
            &session_wav,
            &ctx.state.diarization_model,
            Duration::from_secs(7200),
        )
        .map_err(|e| CoreError::InvalidInput(e.to_string()))?;
    let offsets: Option<Vec<f64>> = if ctx.directory.join("transcript.offsets.json").is_file() {
        Some(serde_json::from_str(&fs::read_to_string(
            ctx.directory.join("transcript.offsets.json"),
        )?)?)
    } else {
        None
    };
    let pass1 = align_transcript(
        &ctx.directory.join("transcript.txt"),
        &diar.segments,
        ctx.started_epoch,
        ctx.zone,
        offsets.as_deref(),
        None,
    )?;
    let words = if !ctx.state.whisper_server_url.is_empty() {
        Some(run_refine_pass(
            &ctx.directory.join("transcript.txt"),
            &pass1.report,
            &session_wav,
            asr,
        )?)
    } else {
        None
    };
    let pass2 = align_transcript(
        &ctx.directory.join("transcript.txt"),
        &diar.segments,
        ctx.started_epoch,
        ctx.zone,
        offsets.as_deref(),
        words.as_ref(),
    )?;
    write_align_outputs(&ctx.directory.join("transcript.diarized.txt"), &pass2)?;
    if let Some(wf) = &words {
        atomic_json(&ctx.directory.join("diarization.words.json"), wf)?;
    }
    let turns = group_turns(
        &pass2.rendered,
        ctx.state.turn_gap,
        Some(&pass2.offsets_ms.iter().map(|v| *v as f64).collect::<Vec<_>>()),
    )?;
    let partial = pass2.report.coverage.unresolved_remote_words > 0;
    let kind = if partial { "attributed" } else { "diarized" };
    let immutable_name = format!(
        "transcript.{kind}.{}.turns.txt",
        uuid::Uuid::new_v4().simple()
    );
    let turns_path = ctx.directory.join(&immutable_name);
    atomic_write(turns_path.as_path(), turns.rendered.as_bytes())?;
    atomic_write(
        &ctx.directory.join("transcript.diarized.turns.txt"),
        turns.rendered.as_bytes(),
    )?;
    ctx.manifest.source.transcript = Some(transcript_descriptor(&turns_path));
    let unique_speakers: std::collections::BTreeSet<&str> = diar
        .segments
        .iter()
        .map(|s| s.speaker.as_str())
        .collect();
    ctx.state.diarization = Some(call_recorder_core::manifest::DiarizationState {
        status: if partial { "partial" } else { "ready" }.into(),
        attempts: ctx.state.diarization.as_ref().map(|d| d.attempts + 1).unwrap_or(1),
        failure: None,
        coverage: Some(pass2.report.coverage),
        started_at: Some(utc_now()),
        finished_at: Some(utc_now()),
        speakers: Some(json!(unique_speakers.len())),
        transcript: ctx.manifest.source.transcript.clone(),
        reason: None,
    });
    atomic_write(
        &ctx.directory.join("diarization.json"),
        serde_json::to_string(&diar.segments)?.as_bytes(),
    )?;
    ctx.persist_all()?;
    Ok(())
}

fn run_refine_pass(
    transcript_path: &Path,
    report: &AlignmentReport,
    audio_path: &Path,
    backend: &dyn AsrBackend,
) -> Result<WordsFile> {
    execute_refine_pass(transcript_path, report, audio_path, |clip, prompt, timeout| {
        let opts = TranscribeOptions {
            timeout,
            prompt: prompt.map(str::to_string),
            ..Default::default()
        };
        backend
            .transcribe_wav(clip, &opts)
            .map(|r| (r.raw_json, r.parsed))
            .map_err(|e| e.to_string())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::pipewire::{RoutingEvent, RoutingWatcherHandle};
    use call_recorder_backends::{AsrResponse, BackendError};
    struct MockAudio;

    impl AudioControl for MockAudio {
        fn create_session_audio(&self, _: &str) -> Result<SessionAudioSetup> {
            let mut sources = BTreeMap::new();
            sources.insert("call".into(), 1);
            sources.insert("mic".into(), 2);
            Ok(SessionAudioSetup {
                module_ids: BTreeMap::new(),
                sources,
            })
        }
        fn cleanup_owned_modules(&self, _: &str, _: &BTreeMap<String, u32>) -> Result<()> {
            Ok(())
        }
        fn route_browser_streams(&self, _: &str) -> Result<usize> {
            Ok(1)
        }
        fn default_mic_source(&self) -> Result<u32> {
            Ok(2)
        }
        fn spawn_routing_event_watcher(
            &self,
            _: &str,
            _: mpsc::Sender<RoutingEvent>,
        ) -> Result<Option<RoutingWatcherHandle>> {
            Ok(None)
        }
    }

    struct MockAsr;

    impl AsrBackend for MockAsr {
        fn transcribe_wav(
            &self,
            wav_bytes: &[u8],
            _: &TranscribeOptions,
        ) -> std::result::Result<AsrResponse, BackendError> {
            let has_audio = wav_bytes.len() > 1000;
            let json = if has_audio {
                json!({
                    "segments": [{
                        "start": 0.0,
                        "end": 1.0,
                        "text": "Hello from test"
                    }]
                })
            } else {
                json!({"segments": []})
            };
            Ok(AsrResponse {
                raw_json: json.to_string(),
                parsed: json,
            })
        }
    }

    struct MockUnits;

    impl UnitManager for MockUnits {
        fn boot_id(&self) -> String {
            "test-boot".into()
        }
        fn owner_properties(&self, _: &str) -> Result<OwnerProperties> {
            Ok(OwnerProperties {
                active_state: Some("inactive".into()),
                invocation_id: None,
            })
        }
        fn launch_unit(
            &self,
            _: &Path,
            _: &Path,
            _: &str,
            unit_name: &str,
            _: UnitMode,
            _: &[(String, String)],
        ) -> Result<String> {
            Ok(unit_name.to_string())
        }
        fn notify(&self, _: &str, _: &str) {}
    }

    fn test_config(dir: &Path, seconds: f64) -> CaptureConfig {
        CaptureConfig {
            state_root: dir.join("state-root"),
            recordings_dir: dir.join("recordings"),
            vault_dir: dir.join("vault"),
            work_intake_state_dir: dir.join("intake-state"),
            fragment_ms: 1_000,
            window_ms: 2_000,
            advance_ms: 1_000,
            test_pcm_seconds: Some(seconds),
            ..CaptureConfig::default()
        }
    }

    use crate::pipewire::SessionAudioSetup;

    fn prepare_recording(base: &Path, _seconds: f64) -> PathBuf {
        let rec = base.join("rec");
        fs::create_dir_all(rec.join("chunks")).unwrap();
        fs::create_dir_all(rec.join(".record-call/windows")).unwrap();
        let id = uuid::Uuid::new_v4().to_string();
        let worker = WorkerState {
            recording_id: id.clone(),
            directory_base_name: Some("rec".into()),
            directory_path: Some(rec.display().to_string()),
            unit: "mock.service".into(),
            invocation_id: Some("test-invocation".into()),
            boot_id: "test-boot".into(),
            sink: format!("record-call-{id}"),
            modules: BTreeMap::new(),
            runs: SIDES.iter().map(|s| ((*s).into(), Vec::new())).collect(),
            fragments: SIDES.iter().map(|s| ((*s).into(), Vec::new())).collect(),
            gaps: Vec::new(),
            fragment_ms: 1_000.0,
            window_ms: 2_000.0,
            advance_ms: 1_000.0,
            turn_gap: 8,
            whisper_server_url: "http://mock".into(),
            diarization_server_url: String::new(),
            diarization_model: "test".into(),
            sources: BTreeMap::from([("call".into(), 1), ("mic".into(), 2)]),
            finalization_stage: Some("capturing".into()),
            diarization: None,
            capture_issues: Vec::new(),
            last_wall_ms: BTreeMap::new(),
            routing_warning: None,
            mic_source_warning: None,
            cleanup_completed_invocation_id: None,
            cleanup_warning: None,
        };
        persist_worker_state(&rec, &worker).unwrap();
        let manifest = new_manifest(&id, &utc_now(), "UTC");
        atomic_json(&rec.join("recording.json"), &manifest).unwrap();
        atomic_write(&rec.join("transcript.txt"), b"").unwrap();
        atomic_write(&rec.join(".started-at"), b"1700000000").unwrap();
        rec
    }

    #[test]
    fn capture_e2e_fragments_transcript_and_ready() {
        let base = tempfile::tempdir().unwrap();
        let rec = prepare_recording(base.path(), 2.5);
        let cfg = test_config(base.path(), 2.5);
        unsafe { std::env::set_var("INVOCATION_ID", "test-invocation") };
        run_worker(&rec, WorkerMode::Capture, &cfg, &MockAudio, &MockAsr, None).unwrap();
        let manifest = read_manifest(&rec).unwrap();
        assert_eq!(
            manifest.status, "ready",
            "expected ready, got failure={:?} coverage={:?}",
            manifest.failure, manifest.coverage
        );
        assert!(manifest.coverage.complete);
        assert!(rec.join("transcript.turns.txt").is_file());
        let chunks: Vec<_> = fs::read_dir(rec.join("chunks"))
            .unwrap()
            .map(|e| e.unwrap().path())
            .collect();
        assert!(chunks.len() >= 4, "expected >=4 fragments, got {}", chunks.len());
    }

    #[test]
    fn retry_does_not_duplicate_transcript() {
        let base = tempfile::tempdir().unwrap();
        let rec = prepare_recording(base.path(), 2.5);
        let cfg = test_config(base.path(), 2.5);
        unsafe { std::env::set_var("INVOCATION_ID", "test-invocation") };
        run_worker(&rec, WorkerMode::Capture, &cfg, &MockAudio, &MockAsr, None).unwrap();
        let before = fs::read_to_string(rec.join("transcript.txt")).unwrap();
        run_worker(&rec, WorkerMode::Retry, &cfg, &MockAudio, &MockAsr, None).unwrap();
        let after = fs::read_to_string(rec.join("transcript.txt")).unwrap();
        assert_eq!(before, after);
    }

    #[test]
    fn salvage_preserves_unknown_end_contract_and_blocks_retry_ready() {
        let base = tempfile::tempdir().unwrap();
        let rec = prepare_recording(base.path(), 2.5);
        let cfg = test_config(base.path(), 2.5);
        unsafe { std::env::set_var("INVOCATION_ID", "test-invocation") };
        run_worker(
            &rec,
            WorkerMode::Capture,
            &cfg,
            &MockAudio,
            &MockAsr,
            None,
        )
        .unwrap();
        // Simulate an unclean owner crash before capture end was recorded.
        let mut manifest = read_manifest(&rec).unwrap();
        manifest.status = "incomplete".into();
        manifest.ended_at = None;
        manifest.finalized_at = None;
        manifest.source.transcript = None;
        atomic_json(&rec.join("recording.json"), &manifest).unwrap();
        // Remove prior windows so salvage actually transcribes retained fragments.
        fs::remove_dir_all(rec.join(".record-call/windows")).unwrap();
        fs::create_dir_all(rec.join(".record-call/windows")).unwrap();

        run_worker(&rec, WorkerMode::Salvage, &cfg, &MockAudio, &MockAsr, None).unwrap();

        let salvaged = read_manifest(&rec).unwrap();
        assert_eq!(salvaged.status, "incomplete");
        assert!(salvaged.ended_at.is_none(), "salvage must preserve endedAt: null");
        assert!(salvaged.finalized_at.is_none());
        assert_eq!(salvaged.coverage.capture_end_unknown, Some(true));
        assert!(!salvaged.coverage.complete);
        assert_eq!(salvaged.coverage.accepted_minor_gaps, Some(false));
        assert_eq!(
            salvaged.failure.as_ref().map(|f| f.code.as_str()),
            Some("capture_end_unknown")
        );
        assert!(rec.join("transcript.turns.txt").is_file());

        // A subsequent retry (CLI or worker) must be rejected and cannot promote READY.
        let cli_retry_err = retry(&rec, &cfg, Path::new("/bin/call-recorder"), &MockUnits)
            .expect_err("retry after salvage must fail");
        assert!(cli_retry_err.to_string().contains("capture_end_unknown"));

        let worker_retry_err = run_worker(&rec, WorkerMode::Retry, &cfg, &MockAudio, &MockAsr, None)
            .expect_err("worker retry after salvage must fail");
        assert!(worker_retry_err.to_string().contains("capture_end_unknown"));

        let after_retry = read_manifest(&rec).unwrap();
        assert_eq!(after_retry.status, "incomplete");
        assert!(after_retry.ended_at.is_none());

        let id = after_retry.recording_id;
        cleanup_after_owner(&rec, Some(&id), &cfg, &MockAudio).unwrap();
    }

    #[test]
    fn start_initializes_manifest_state_and_current_pointer() {
        let base = tempfile::tempdir().unwrap();
        let cfg = test_config(base.path(), 5.0);
        let created = start(None, &cfg, Path::new("/bin/call-recorder"), &MockUnits).unwrap();
        assert!(created.join("recording.json").is_file());
        assert!(created.join(".record-call/state.json").is_file());
        assert_eq!(current_directory(&cfg.state_root).as_deref(), Some(created.as_path()));
        let manifest = read_manifest(&created).unwrap();
        assert_eq!(manifest.status, "starting");
    }

    #[test]
    fn stop_closes_both_capture_readers_promptly_while_asr_is_blocked() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::{Arc, Condvar, Mutex};

        struct TrackingAudio {
            cleaned: Arc<AtomicBool>,
        }
        impl AudioControl for TrackingAudio {
            fn create_session_audio(&self, _: &str) -> Result<SessionAudioSetup> {
                let mut sources = BTreeMap::new();
                sources.insert("call".into(), 1);
                sources.insert("mic".into(), 2);
                Ok(SessionAudioSetup {
                    module_ids: BTreeMap::new(),
                    sources,
                })
            }
            fn cleanup_owned_modules(&self, _: &str, _: &BTreeMap<String, u32>) -> Result<()> {
                self.cleaned.store(true, Ordering::SeqCst);
                Ok(())
            }
            fn route_browser_streams(&self, _: &str) -> Result<usize> {
                Ok(1)
            }
            fn default_mic_source(&self) -> Result<u32> {
                Ok(2)
            }
            fn spawn_routing_event_watcher(
                &self,
                _: &str,
                _: mpsc::Sender<RoutingEvent>,
            ) -> Result<Option<RoutingWatcherHandle>> {
                Ok(None)
            }
        }

        struct BlockedAsr {
            entered: Arc<(Mutex<bool>, Condvar)>,
            release: Arc<(Mutex<bool>, Condvar)>,
        }
        impl AsrBackend for BlockedAsr {
            fn transcribe_wav(
                &self,
                _: &[u8],
                _: &TranscribeOptions,
            ) -> std::result::Result<AsrResponse, BackendError> {
                {
                    let (lock, cv) = &*self.entered;
                    let mut entered = lock.lock().unwrap();
                    if !*entered {
                        *entered = true;
                        cv.notify_all();
                    }
                }
                {
                    let (lock, cv) = &*self.release;
                    let mut released = lock.lock().unwrap();
                    while !*released {
                        released = cv.wait(released).unwrap();
                    }
                }
                let raw = json!({
                    "segments": [{"start": 0.1, "end": 0.5, "text": "after release"}]
                })
                .to_string();
                let parsed = serde_json::from_str(&raw).unwrap();
                Ok(AsrResponse {
                    raw_json: raw,
                    parsed,
                })
            }
        }

        let base = tempfile::tempdir().unwrap();
        let rec = prepare_recording(base.path(), 30.0);
        let readers_closed = Arc::new(AtomicUsize::new(0));
        let modules_cleaned = Arc::new(AtomicBool::new(false));
        let entered = Arc::new((Mutex::new(false), Condvar::new()));
        let release = Arc::new((Mutex::new(false), Condvar::new()));

        let mut cfg = test_config(base.path(), 30.0);
        cfg.test_chunk_delay_ms = Some(5);
        cfg.test_readers_closed = Some(Arc::clone(&readers_closed));
        unsafe { std::env::set_var("INVOCATION_ID", "test-invocation") };

        let audio = TrackingAudio {
            cleaned: Arc::clone(&modules_cleaned),
        };
        let asr = BlockedAsr {
            entered: Arc::clone(&entered),
            release: Arc::clone(&release),
        };
        let rec_worker = rec.clone();
        let cfg_worker = cfg.clone();

        let worker = thread::spawn(move || {
            run_worker(
                &rec_worker,
                WorkerMode::Capture,
                &cfg_worker,
                &audio,
                &asr,
                None,
            )
        });

        // 1. Wait until live ASR has entered and is blocked inside transcribe_wav().
        {
            let (lock, cv) = &*entered;
            let mut flag = lock.lock().unwrap();
            let deadline = Instant::now() + Duration::from_secs(5);
            while !*flag {
                let rem = deadline.saturating_duration_since(Instant::now());
                assert!(!rem.is_zero(), "ASR backend never entered");
                let (g, _) = cv.wait_timeout(flag, rem).unwrap();
                flag = g;
            }
        }
        assert_eq!(readers_closed.load(Ordering::SeqCst), 0);
        assert!(!modules_cleaned.load(Ordering::SeqCst));

        // 2. Request Stop while ASR is still deliberately blocked.
        let stop_at = Instant::now();
        atomic_json(
            &rec.join(".record-call/stop.json"),
            &json!({"invocationId": "test-invocation"}),
        )
        .unwrap();

        // 3. Verify BOTH capture readers close, PipeWire modules clean up, and
        //    manifest enters finalizing with endedAt BEFORE ASR is released.
        let mut closed_before_release = false;
        while stop_at.elapsed() < Duration::from_secs(2) {
            if readers_closed.load(Ordering::SeqCst) == 2 && modules_cleaned.load(Ordering::SeqCst) {
                closed_before_release = true;
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        assert!(
            closed_before_release,
            "readers_closed={} modules_cleaned={} while ASR still blocked (elapsed={:?})",
            readers_closed.load(Ordering::SeqCst),
            modules_cleaned.load(Ordering::SeqCst),
            stop_at.elapsed()
        );
        let mid_manifest = read_manifest(&rec).unwrap();
        assert_eq!(mid_manifest.status, "finalizing");
        assert!(mid_manifest.ended_at.is_some());
        assert!(!*release.0.lock().unwrap());

        // 4. Now release the blocked ASR backend and verify clean finalization.
        {
            let (lock, cv) = &*release;
            *lock.lock().unwrap() = true;
            cv.notify_all();
        }
        worker.join().unwrap().unwrap();
        assert!(rec.join("transcript.turns.txt").is_file());
    }

    #[test]
    fn respawn_side_flushes_old_reader_before_allocating_next_chunk_index() {
        use std::collections::HashSet;
        use std::sync::atomic::AtomicUsize;
        use std::sync::Arc;

        let base = tempfile::tempdir().unwrap();
        let rec = prepare_recording(base.path(), 5.0);
        let cfg = test_config(base.path(), 5.0);
        let mut ctx = SessionContext::load(&rec, &cfg).unwrap();
        let chunks = rec.join("chunks");
        let (frag_tx, frag_rx) = mpsc::channel();
        let drops = Arc::new(AtomicUsize::new(0));

        // Spawn a paced mic reader producing 10s of PCM (10ms per 100ms chunk).
        // After ~150ms it has closed 1 full 1.0s chunk (mic_000000.wav) and has
        // an open partial buffer in memory that will flush on stop as mic_000001.wav.
        let first_handle = SideCaptureHandle::spawn_reader_source(
            "mic",
            crate::recorder::paced_synthetic_pcm_reader(
                10.0,
                440.0,
                Duration::from_millis(10),
                Arc::clone(&drops),
            ),
            &chunks,
            0.0,
            0,
            ctx.state.fragment_ms,
            frag_tx.clone(),
            0,
        )
        .unwrap();
        let mut handles = vec![first_handle];
        let mut tracker = CaptureRunTracker::default();

        // Wait until at least one full fragment closed AND the reader is mid-way through the next.
        let start_wait = Instant::now();
        while start_wait.elapsed() < Duration::from_secs(3) {
            drain_fragments(&mut ctx, &frag_rx).unwrap();
            if !ctx.state.fragments["mic"].is_empty() {
                break;
            }
            thread::sleep(Duration::from_millis(10));
        }
        assert!(!ctx.state.fragments["mic"].is_empty());
        // Sleep 35ms so the old reader has accumulated a non-empty partial fragment.
        thread::sleep(Duration::from_millis(35));

        // Simulate mid-fragment mic hotplug respawn.
        let frag_ms = ctx.state.fragment_ms;
        let tx_clone = frag_tx.clone();
        let chunks_clone = chunks.clone();
        let drops_clone = Arc::clone(&drops);
        respawn_side_with(
            &mut ctx,
            &chunks,
            &frag_rx,
            &mut handles,
            &mut tracker,
            "mic",
            1500.0,
            "capture_restarted",
            move |next_index| {
                // Must have already flushed the old reader's partial fragment before assigning next_index!
                assert!(next_index >= 2, "expected next_index >= 2 after partial flush, got {next_index}");
                SideCaptureHandle::spawn_reader_source(
                    "mic",
                    crate::recorder::paced_synthetic_pcm_reader(
                        1.2,
                        880.0,
                        Duration::from_millis(2),
                        drops_clone,
                    ),
                    &chunks_clone,
                    1500.0,
                    next_index,
                    frag_ms,
                    tx_clone,
                    1,
                )
            },
        )
        .unwrap();

        // Let replacement finish and drain all fragments.
        for h in handles {
            h.finish().unwrap();
        }
        drain_fragments(&mut ctx, &frag_rx).unwrap();

        let mic_frags = &ctx.state.fragments["mic"];
        assert!(mic_frags.len() >= 3, "expected >=3 mic fragments, got {}", mic_frags.len());
        let paths: HashSet<&str> = mic_frags.iter().map(|f| f.path.as_str()).collect();
        assert_eq!(paths.len(), mic_frags.len(), "duplicate/overwritten fragment filename detected!");
        for frag in mic_frags {
            let actual = sha256_file(Path::new(&frag.path)).unwrap();
            assert_eq!(actual, frag.sha256, "hash mismatch on {}", frag.path);
        }
    }

    #[test]
    fn retry_diarization_rejects_tampered_wav_without_calling_backend_or_revoking_ready() {
        use call_recorder_backends::DiarizeResponse;
        use std::sync::atomic::AtomicUsize;
        use std::sync::Arc;

        struct CountingDiarizer {
            calls: Arc<AtomicUsize>,
        }
        impl DiarizerBackend for CountingDiarizer {
            fn diarize_wav(
                &self,
                _: &Path,
                _: &str,
                _: Duration,
            ) -> std::result::Result<DiarizeResponse, BackendError> {
                self.calls.fetch_add(1, Ordering::SeqCst);
                Ok(DiarizeResponse {
                    raw_json: r#"{"speaker_segments":[]}"#.into(),
                    segments: vec![],
                })
            }
        }

        let base = tempfile::tempdir().unwrap();
        let rec = prepare_recording(base.path(), 2.5);
        let cfg = test_config(base.path(), 2.5);
        unsafe { std::env::set_var("INVOCATION_ID", "test-invocation") };
        run_worker(&rec, WorkerMode::Capture, &cfg, &MockAudio, &MockAsr, None).unwrap();

        let before_manifest = read_manifest(&rec).unwrap();
        assert_eq!(before_manifest.status, "ready");
        let before_transcript = before_manifest.source.transcript.clone().unwrap();

        // Enable diarization URL in state.json and tamper 1 byte of a retained call WAV.
        let mut st = read_worker_state(&rec).unwrap();
        st.diarization_server_url = "http://mock-diarizer".into();
        persist_worker_state(&rec, &st).unwrap();
        let call_wav = PathBuf::from(&st.fragments["call"][0].path);
        let mut bytes = fs::read(&call_wav).unwrap();
        let last = bytes.len() - 1;
        bytes[last] ^= 0xff;
        fs::write(&call_wav, &bytes).unwrap();

        let calls = Arc::new(AtomicUsize::new(0));
        let diarizer = CountingDiarizer {
            calls: Arc::clone(&calls),
        };
        let err = run_worker(
            &rec,
            WorkerMode::Diarize,
            &cfg,
            &MockAudio,
            &MockAsr,
            Some(&diarizer),
        )
        .expect_err("tampered WAV must fail retry-diarization");
        assert!(
            err.to_string().contains("sha256") || err.to_string().contains("audio_changed"),
            "unexpected error: {err}"
        );
        assert_eq!(
            calls.load(Ordering::SeqCst),
            0,
            "diarizer backend must receive zero calls on tampered WAV"
        );

        // Published READY base transcript must remain intact!
        let after_manifest = read_manifest(&rec).unwrap();
        assert_eq!(after_manifest.status, "ready");
        assert_eq!(after_manifest.source.transcript.unwrap().sha256, before_transcript.sha256);
    }

    #[test]
    fn energy_vad_fallback_drops_30ms_burst_without_calling_asr() {
        let tmp = tempfile::tempdir().unwrap();
        let rec = prepare_recording(tmp.path(), 1.0);
        // 1 second of digital silence with a single loud 30 ms burst (480 samples @ 16 kHz).
        let mut pcm = vec![0i16; 16_000];
        for sample in &mut pcm[1_600..2_080] {
            *sample = 10_000;
        }
        let wav_bytes = pcm_to_wav_bytes(&pcm);
        // Prove the legacy RMS activity gate WOULD have forwarded this burst to ASR.
        assert!(
            has_audio_activity_bytes(&wav_bytes).unwrap(),
            "30 ms loud burst must trip legacy has_audio_activity_bytes gate"
        );

        let call_wav = rec.join("chunks/call_000000.wav");
        let mic_wav = rec.join("chunks/mic_000000.wav");
        fs::write(&call_wav, &wav_bytes).unwrap();
        fs::write(&mic_wav, pcm_to_wav_bytes(&vec![0i16; 16_000])).unwrap();
        let mut fragments = BTreeMap::new();
        fragments.insert(
            "call".to_string(),
            vec![FragmentRecord {
                path: call_wav.display().to_string(),
                start_ms: 0.0,
                end_ms: 1_000.0,
                sha256: sha256_bytes(&wav_bytes),
            }],
        );
        fragments.insert(
            "mic".to_string(),
            vec![FragmentRecord {
                path: mic_wav.display().to_string(),
                start_ms: 0.0,
                end_ms: 1_000.0,
                sha256: sha256_file(&mic_wav).unwrap(),
            }],
        );
        let snap = WindowSnapshot {
            private: rec.join(".record-call"),
            advance_ms: 1_000.0,
            fragments,
            started_epoch: 1_700_000_000,
            zone: chrono_tz::UTC,
            synthetic_test: false,
        };

        struct CountingAsr(std::sync::atomic::AtomicUsize);
        impl AsrBackend for CountingAsr {
            fn transcribe_wav(
                &self,
                _: &[u8],
                _: &TranscribeOptions,
            ) -> std::result::Result<
                call_recorder_backends::AsrResponse,
                call_recorder_backends::BackendError,
            > {
                self.0.fetch_add(1, Ordering::SeqCst);
                let v = json!({"segments": []});
                Ok(call_recorder_backends::AsrResponse {
                    raw_json: v.to_string(),
                    parsed: v,
                })
            }
        }

        let asr = CountingAsr(std::sync::atomic::AtomicUsize::new(0));
        let energy_vad = call_recorder_vad::EnergyVad::default();
        process_window_snapshot_with_vad(&snap, 0, 1_000.0, 1_000.0, &asr, &energy_vad).unwrap();

        assert_eq!(
            asr.0.load(Ordering::SeqCst),
            0,
            "EnergyVad fallback must reject 30 ms burst (<180 ms min_speech) with zero ASR calls"
        );
        let ok: Value = serde_json::from_str(
            &fs::read_to_string(rec.join(".record-call/windows/000000/call.ok.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(ok["wordTimestampsTimeline"], "original");
    }

    #[test]
    fn failed_routing_move_surfaces_plain_string_warning_in_status_json() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = test_config(tmp.path(), 0.25);
        let rec = prepare_recording(tmp.path(), 0.25);
        let observed_warning = std::sync::Arc::new(std::sync::Mutex::new(None::<Value>));
        let obs_clone = std::sync::Arc::clone(&observed_warning);

        struct FailingRouteAudio {
            rec: PathBuf,
            observed: std::sync::Arc<std::sync::Mutex<Option<Value>>>,
        }
        impl AudioControl for FailingRouteAudio {
            fn create_session_audio(&self, _: &str) -> Result<SessionAudioSetup> {
                let mut module_ids = BTreeMap::new();
                module_ids.insert("sink".into(), 101);
                let mut sources = BTreeMap::new();
                sources.insert("call".into(), 10);
                sources.insert("mic".into(), 11);
                Ok(SessionAudioSetup {
                    module_ids,
                    sources,
                })
            }
            fn route_browser_streams(&self, _: &str) -> Result<usize> {
                Err(CoreError::contract(
                    "capture",
                    "routing_move_failed",
                    true,
                    "move-sink-input failed",
                ))
            }
            fn default_mic_source(&self) -> Result<u32> {
                Ok(11)
            }
            fn cleanup_owned_modules(&self, _: &str, _: &BTreeMap<String, u32>) -> Result<()> {
                // Snapshot status JSON during capture teardown while state.json holds the warning.
                let status = call_recorder_core::manifest::build_status_json(Some(&self.rec))?;
                *self.observed.lock().unwrap() = Some(status);
                Ok(())
            }
            fn spawn_routing_event_watcher(
                &self,
                _: &str,
                _: mpsc::Sender<crate::pipewire::RoutingEvent>,
            ) -> Result<Option<crate::pipewire::RoutingWatcherHandle>> {
                Ok(None)
            }
        }

        // SAFETY: serialized test binary (`--test-threads=1`).
        unsafe {
            std::env::set_var("INVOCATION_ID", "test-invocation");
        }
        let audio = FailingRouteAudio {
            rec: rec.clone(),
            observed: obs_clone,
        };
        run_worker(&rec, WorkerMode::Capture, &cfg, &audio, &MockAsr, None).unwrap();

        let status = observed_warning
            .lock()
            .unwrap()
            .clone()
            .expect("status snapshot captured");
        assert_eq!(
            status["routingWarning"],
            Value::String("routing_unavailable".into()),
            "status JSON must emit routingWarning as a plain string for recording.luau, got: {status}"
        );
    }

    #[test]
    fn skips_diarization_when_transcript_has_no_remote_speech() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = test_config(tmp.path(), 0.2);
        let rec = prepare_recording(tmp.path(), 0.2);
        // Mic-only transcript: zero remote speaker lines.
        let transcript = "[07:33:21] Me: Testing code recording.\n[07:33:26] Me: Just a test.\n";
        fs::write(rec.join("transcript.txt"), transcript).unwrap();
        fs::write(rec.join("transcript.turns.txt"), transcript).unwrap();
        let mut manifest = read_manifest(&rec).unwrap();
        manifest.status = "ready".into();
        manifest.source.transcript = Some(transcript_descriptor(&rec.join("transcript.turns.txt")));
        atomic_json(&rec.join("recording.json"), &manifest).unwrap();
        let mut state = read_worker_state(&rec).unwrap();
        state.diarization_server_url = "http://mac-work.local:12018".into();
        persist_worker_state(&rec, &state).unwrap();

        struct FailingDiarizer(std::sync::Arc<std::sync::atomic::AtomicUsize>);
        impl DiarizerBackend for FailingDiarizer {
            fn diarize_wav(
                &self,
                _: &Path,
                _: &str,
                _: Duration,
            ) -> std::result::Result<
                call_recorder_backends::DiarizeResponse,
                call_recorder_backends::BackendError,
            > {
                self.0.fetch_add(1, Ordering::SeqCst);
                Err(call_recorder_backends::BackendError::Io(
                    std::io::Error::other("server returned HTTP 502"),
                ))
            }
        }

        let calls = std::sync::Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let diarizer = FailingDiarizer(std::sync::Arc::clone(&calls));
        // SAFETY: serialized test binary (`--test-threads=1`).
        unsafe {
            std::env::set_var("INVOCATION_ID", "test-invocation");
        }
        run_worker(
            &rec,
            WorkerMode::Diarize,
            &cfg,
            &MockAudio,
            &MockAsr,
            Some(&diarizer),
        )
        .unwrap();

        assert_eq!(
            calls.load(Ordering::SeqCst),
            0,
            "mic-only recording must not call diarizer backend"
        );
        let status = call_recorder_core::manifest::build_status_json(Some(&rec)).unwrap();
        assert_eq!(status["diarization"]["status"], "skipped");
        assert_eq!(status["diarization"]["reason"], "no_remote_speech");
        assert!(status["diarization"]["failure"].is_null());

        // Valid empty transcript -> skipped with reason "no_speech".
        fs::write(rec.join("transcript.txt"), "").unwrap();
        run_worker(
            &rec,
            WorkerMode::Diarize,
            &cfg,
            &MockAudio,
            &MockAsr,
            Some(&diarizer),
        )
        .unwrap();
        let empty_status = call_recorder_core::manifest::build_status_json(Some(&rec)).unwrap();
        assert_eq!(empty_status["diarization"]["status"], "skipped");
        assert_eq!(empty_status["diarization"]["reason"], "no_speech");
        assert_eq!(calls.load(Ordering::SeqCst), 0);

        // Malformed nonblank transcript -> real failure, never silently skipped.
        fs::write(rec.join("transcript.txt"), "corrupt line without timestamp\n").unwrap();
        let mal_err = run_worker(
            &rec,
            WorkerMode::Diarize,
            &cfg,
            &MockAudio,
            &MockAsr,
            Some(&diarizer),
        )
        .expect_err("malformed transcript must fail diarization instead of skipping");
        assert!(
            mal_err.to_string().contains("malformed transcript line"),
            "unexpected error: {mal_err}"
        );
        let mal_status = call_recorder_core::manifest::build_status_json(Some(&rec)).unwrap();
        assert_eq!(mal_status["diarization"]["status"], "failed");

        // Missing transcript -> real I/O failure, never silently skipped.
        fs::remove_file(rec.join("transcript.txt")).unwrap();
        let miss_err = run_worker(
            &rec,
            WorkerMode::Diarize,
            &cfg,
            &MockAudio,
            &MockAsr,
            Some(&diarizer),
        )
        .expect_err("missing transcript must fail diarization instead of skipping");
        assert!(
            miss_err.to_string().contains("No such file")
                || miss_err.to_string().contains("not found"),
            "unexpected error: {miss_err}"
        );
        let miss_status = call_recorder_core::manifest::build_status_json(Some(&rec)).unwrap();
        assert_eq!(miss_status["diarization"]["status"], "failed");
        assert_eq!(calls.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn stop_is_idempotent_on_terminal_recording_but_fails_when_active_owner_lost() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = test_config(tmp.path(), 0.2);
        let rec = prepare_recording(tmp.path(), 0.2);
        fs::create_dir_all(&cfg.state_root).unwrap();
        atomic_json(
            &cfg.state_root.join("current.json"),
            &json!({"directory": rec.display().to_string(), "recordingId": "test"}),
        )
        .unwrap();

        // Active recording with inactive systemd unit -> must still report recording_owner_lost.
        let mut manifest = read_manifest(&rec).unwrap();
        manifest.status = "recording".into();
        atomic_json(&rec.join("recording.json"), &manifest).unwrap();
        let err = stop(&cfg, &MockUnits).expect_err("lost active owner must fail");
        assert!(
            err.to_string().contains("recording_owner_lost"),
            "unexpected error: {err}"
        );

        // Already-ready recording whose transient unit exited -> stop is idempotent Ok(Some(dir)).
        manifest.status = "ready".into();
        atomic_json(&rec.join("recording.json"), &manifest).unwrap();
        let stopped =
            stop(&cfg, &MockUnits).expect("stop on already-ready recording must be idempotent");
        assert_eq!(stopped, Some(rec));
    }

    #[test]
    fn assemble_transcript_writes_reconciled_transcript_offsets_turns_and_aligns_from_disk() {
        let tmp = tempfile::tempdir().unwrap();
        let cfg = test_config(tmp.path(), 0.2);
        let rec = prepare_recording(tmp.path(), 0.2);
        let wdir = rec.join(".record-call/windows");
        fs::create_dir_all(wdir.join("000000")).unwrap();
        fs::create_dir_all(wdir.join("000001")).unwrap();

        // Window 0: Speaker 1 ends with "that it works well."
        let w0_text = "[00:00:26] go beyond 45 seconds and that it works well.\n";
        fs::write(wdir.join("000000/text.txt"), w0_text).unwrap();
        fs::write(wdir.join("000000/offsets.json"), "[26680]").unwrap();
        fs::write(wdir.join("000000/done.json"), "{}").unwrap();

        // Window 1: overlaps "that it works well," then switches to Speaker 2 at 32.2s.
        let w1_call = json!({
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
        let w1_call_raw = w1_call.to_string();
        fs::write(wdir.join("000001/call.json"), &w1_call_raw).unwrap();
        fs::write(
            wdir.join("000001/call.ok.json"),
            json!({
                "outputHash": sha256_bytes(w1_call_raw.as_bytes()),
                "parameters": {"startMs": 30_000.0, "endMs": 60_000.0, "emitEndMs": 60_000.0},
                "wordTimestampsTimeline": "original"
            })
            .to_string(),
        )
        .unwrap();
        let w1_text = "[00:00:30] that it works well, now Speaker two replies.\n";
        fs::write(wdir.join("000001/text.txt"), w1_text).unwrap();
        fs::write(wdir.join("000001/offsets.json"), "[30830]").unwrap();
        fs::write(wdir.join("000001/done.json"), "{}").unwrap();

        // Write stale raw lines into transcript.txt first to ensure assemble_transcript overwrites it.
        fs::write(rec.join("transcript.txt"), format!("{w0_text}{w1_text}")).unwrap();

        let mut ctx = SessionContext::load(&rec, &cfg).unwrap();
        assemble_transcript(&mut ctx).unwrap();

        let saved_transcript = fs::read_to_string(rec.join("transcript.txt")).unwrap();
        let saved_offsets: Vec<f64> =
            serde_json::from_str(&fs::read_to_string(rec.join("transcript.offsets.json")).unwrap())
                .unwrap();
        let saved_turns = fs::read_to_string(rec.join("transcript.turns.txt")).unwrap();

        assert_eq!(
            saved_transcript.to_lowercase().matches("that it works well").count(),
            1,
            "transcript.txt on disk must hold reconciled text:\n{saved_transcript}"
        );
        assert_eq!(saved_offsets, vec![26_680.0, 32_200.0]);
        assert_eq!(
            saved_turns.to_lowercase().matches("that it works well").count(),
            1,
            "transcript.turns.txt on disk must hold reconciled text:\n{saved_turns}"
        );

        let segs = vec![
            call_recorder_core::align::SpeakerSegment {
                start: 26.0,
                end: 32.0,
                speaker: "SPEAKER_00".into(),
            },
            call_recorder_core::align::SpeakerSegment {
                start: 32.1,
                end: 36.0,
                speaker: "SPEAKER_01".into(),
            },
        ];
        let aligned = align_transcript(
            &rec.join("transcript.txt"),
            &segs,
            1_700_000_000,
            chrono_tz::UTC,
            Some(&saved_offsets),
            None,
        )
        .unwrap();
        assert!(
            aligned
                .rendered
                .contains("Speaker 1: go beyond 45 seconds and that it works well."),
            "{}",
            aligned.rendered
        );
        assert!(
            aligned
                .rendered
                .contains("Speaker 2: now Speaker two replies."),
            "{}",
            aligned.rendered
        );
    }
}