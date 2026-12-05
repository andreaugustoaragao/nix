use anyhow::{Context, Result, bail};
use call_recorder_backends::http_asr::HttpAsrBackend;
use call_recorder_backends::http_diarizer::HttpDiarizerBackend;
use call_recorder_backends::local_asr::{ProxyAsrBackend, SubprocessWhisperCli};
use call_recorder_backends::local_diarizer::{
    SubprocessFluidAudioDiarizer, SubprocessSherpaOnnxDiarizer,
};
use call_recorder_backends::{AsrBackend, DiarizerBackend, TranscribeOptions};
use call_recorder_capture::{
    CaptureConfig, PactlAudioControl, SystemdUnitManager, WorkerMode, cleanup_after_owner,
    current_directory, retry, retry_diarization, route, run_worker, salvage, start, stop,
};
use call_recorder_core::align::{
    AlignmentReport, SpeakerSegment, align_transcript, write_align_outputs,
};
use call_recorder_core::inbox::publish_inbox_transcript;
use call_recorder_core::manifest::{build_status_json, read_manifest, read_state};
use call_recorder_core::organize::{OrganizeRequest, default_state_root, organize_recording};
use call_recorder_core::refine::WordsFile;
use call_recorder_core::turns::group_turns;
use call_recorder_core::wav::{atomic_write, concat_fragments};
use call_recorder_server::ServerConfig;
use chrono_tz::Tz;
use clap::{Parser, Subcommand};
use std::fs;
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Debug, Parser)]
#[command(
    name = "call-recorder",
    version,
    about = "Rust V2 call capture, VAD/ASR, speaker alignment, and inference server"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Debug, Subcommand)]
enum Command {
    /// Begin a new owned PipeWire recording session
    Start {
        directory: Option<PathBuf>,
    },
    /// Stop the active owned recording and finalize in its background user unit
    Stop,
    /// Move matching browser/conference streams to the active recording sink
    Route,
    /// Follow the live transcript of the active recording
    Tail,
    /// Resume failed transcription on retained audio without duplicating text
    Retry {
        directory: PathBuf,
    },
    /// Verify and salvage retained audio after an unclean capture termination
    Salvage {
        directory: PathBuf,
    },
    /// Retry participant speaker diarization on a ready recording
    RetryDiarization {
        directory: PathBuf,
    },
    /// Show recording/finalization/readiness status (V1-compatible JSON contract)
    Status {
        directory: Option<PathBuf>,
        #[arg(long)]
        json: bool,
    },
    /// Align transcript against diarization segments and optional refined words
    Align {
        transcript: PathBuf,
        diarization: PathBuf,
        epoch: i64,
        output: PathBuf,
        #[arg(long)]
        offsets: Option<PathBuf>,
        #[arg(long)]
        words: Option<PathBuf>,
        #[arg(long, env = "TZ", default_value = "UTC")]
        tz: String,
    },
    /// Refine uncertain word timings against audio via an ASR backend
    Refine {
        transcript: PathBuf,
        report: PathBuf,
        audio: PathBuf,
        output: PathBuf,
        #[arg(long, env = "WHISPER_SERVER_URL")]
        server: String,
    },
    /// Group a transcript into speaker turns
    Turns {
        source: PathBuf,
        #[arg(default_value_t = 8)]
        gap: u64,
        #[arg(long)]
        output: Option<PathBuf>,
    },
    /// Publish or retry Fulcrum vault call-transcript inbox drop
    PublishInbox {
        directory: PathBuf,
        #[arg(long)]
        json: bool,
        #[arg(long, env = "FULCRUM_VAULT_DIR")]
        vault_dir: Option<PathBuf>,
        #[arg(long, env = "FULCRUM_WORK_INTAKE_STATE_DIR")]
        state_dir: Option<PathBuf>,
    },
    /// Refresh transcript/diarization folder suffix labels
    Organize {
        directory: PathBuf,
        #[arg(long)]
        expected_id: Option<String>,
        #[arg(long)]
        expected_revision: Option<u64>,
        #[arg(long)]
        expected_sha: Option<String>,
        #[arg(long)]
        expected_path: Option<String>,
    },
    /// Mark a recording folder as processed by Fulcrum
    MarkProcessed {
        directory: PathBuf,
        #[arg(long)]
        expected_id: String,
        #[arg(long)]
        expected_revision: u64,
        #[arg(long)]
        expected_sha: String,
        #[arg(long)]
        expected_path: Option<String>,
    },
    /// Clear processed label from a recording folder
    ClearProcessed {
        directory: PathBuf,
        #[arg(long)]
        expected_id: String,
        #[arg(long)]
        expected_revision: u64,
        #[arg(long)]
        expected_sha: String,
        #[arg(long)]
        expected_path: String,
    },
    /// Offline: transcribe a 16 kHz mono WAV via remote ASR server
    Transcribe {
        audio: PathBuf,
        #[arg(long, env = "WHISPER_SERVER_URL")]
        server: String,
        #[arg(long)]
        vad: bool,
    },
    /// Run diarization + alignment + refinement on a recording directory
    Diarize {
        directory: PathBuf,
        #[arg(long, env = "DIARIZATION_SERVER_URL")]
        diarization_server: Option<String>,
        #[arg(long, env = "WHISPER_SERVER_URL")]
        whisper_server: Option<String>,
        #[arg(long, default_value = "nemotron-speech-streaming-en-0.6b")]
        model: String,
    },
    /// Read-only replay benchmark across retained V1 recording directories
    Replay {
        /// One or more retained recording directories
        directories: Vec<PathBuf>,
        /// Override whisper server URL (defaults to each recording's state.json)
        #[arg(long, env = "WHISPER_SERVER_URL")]
        server: Option<String>,
        /// Skip refinement HTTP calls and verify pure pass-1/pass-2 alignment parity against V1
        #[arg(long)]
        parity_only: bool,
    },
    /// Start the HTTP inference server (`POST /v1/audio/transcriptions`, `POST /v1/audio/diarizations`, `GET /health`)
    Serve {
        #[arg(long, default_value = "127.0.0.1:8081")]
        bind: SocketAddr,
        /// Upstream HTTP whisper-server URL to proxy with local VAD + word-timestamp sanitization
        #[arg(long, env = "CALL_RECORDER_ASR_UPSTREAM")]
        whisper_upstream: Option<String>,
        /// Local `whisper-cli` executable path
        #[arg(long, env = "CALL_RECORDER_WHISPER_CLI")]
        whisper_cli: Option<PathBuf>,
        /// Local Whisper GGML model path (used with --whisper-cli)
        #[arg(long, env = "CALL_RECORDER_WHISPER_MODEL")]
        whisper_model: Option<PathBuf>,
        /// Optional Silero VAD GGML model path for `whisper-cli`
        #[arg(long, env = "CALL_RECORDER_VAD_MODEL")]
        vad_model: Option<PathBuf>,
        /// FluidAudio offline diarizer worker binary (`<worker> <wav> <json>`)
        #[arg(long, env = "CALL_RECORDER_DIARIZER_WORKER")]
        diarizer_worker: Option<PathBuf>,
        /// Upstream HTTP diarization server URL to proxy
        #[arg(long, env = "CALL_RECORDER_DIARIZER_UPSTREAM")]
        diarizer_upstream: Option<String>,
        /// Local `sherpa-onnx-offline-speaker-diarization` binary path
        #[arg(long)]
        sherpa_onnx: Option<PathBuf>,
        #[arg(long)]
        sherpa_segmentation: Option<PathBuf>,
        #[arg(long)]
        sherpa_embedding: Option<PathBuf>,
        /// Disable server-side local VAD silence short-circuit on `vad=true` requests
        #[arg(long)]
        no_local_vad: bool,
    },
    /// Internal systemd worker: live capture + finalization
    #[command(name = "_run", hide = true)]
    InternalRun { directory: PathBuf },
    /// Internal systemd worker: retry transcription
    #[command(name = "_retry", hide = true)]
    InternalRetry { directory: PathBuf },
    /// Internal systemd worker: salvage retained audio
    #[command(name = "_salvage", hide = true)]
    InternalSalvage { directory: PathBuf },
    /// Internal systemd worker: diarization pass
    #[command(name = "_diarize", hide = true)]
    InternalDiarize { directory: PathBuf },
    /// Internal systemd ExecStopPost cleanup
    #[command(name = "_cleanup", hide = true)]
    InternalCleanup {
        directory: PathBuf,
        #[arg(long)]
        expected_id: Option<String>,
    },
}

fn build_capture_config() -> CaptureConfig {
    let mut cfg = CaptureConfig::default();
    if let Ok(v) = std::env::var("FULCRUM_VAULT_DIR").or_else(|_| std::env::var("WORK_INTAKE_VAULT_DIR"))
        && !v.is_empty()
    {
        cfg.vault_dir = PathBuf::from(v);
    }
    if let Ok(v) = std::env::var("FULCRUM_WORK_INTAKE_STATE_DIR")
        .or_else(|_| std::env::var("WORK_INTAKE_STATE_DIR"))
        && !v.is_empty()
    {
        cfg.work_intake_state_dir = PathBuf::from(v);
    }
    if let Ok(v) = std::env::var("RECORD_CALL_FRAGMENT_SEC")
        && let Ok(sec) = v.parse::<u64>()
    {
        cfg.fragment_ms = sec * 1000;
    }
    if let Ok(v) = std::env::var("RECORD_CALL_WINDOW_SEC")
        && let Ok(sec) = v.parse::<u64>()
    {
        cfg.window_ms = sec * 1000;
    }
    if let Ok(v) = std::env::var("RECORD_CALL_ADVANCE_SEC")
        && let Ok(sec) = v.parse::<u64>()
    {
        cfg.advance_ms = sec * 1000;
    }
    if let Ok(v) = std::env::var("RECORD_CALL_TURN_GAP_SEC")
        && let Ok(sec) = v.parse::<u64>()
    {
        cfg.turn_gap = sec;
    }
    cfg
}

type WorkerBackends = (Box<dyn AsrBackend>, Option<Box<dyn DiarizerBackend>>);

fn build_worker_backends(directory: &Path, cfg: &CaptureConfig) -> Result<WorkerBackends> {
    let state = read_state(directory)?;
    let asr_url = if !state.whisper_server_url.is_empty() {
        state.whisper_server_url.clone()
    } else {
        cfg.whisper_server_url.clone()
    };
    let asr: Box<dyn AsrBackend> = if !asr_url.is_empty() {
        Box::new(HttpAsrBackend::new(asr_url)?)
    } else {
        let model = if !state.model.is_empty() {
            PathBuf::from(&state.model)
        } else {
            let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".into());
            PathBuf::from(home).join(".cache/whisper-cpp/ggml-large-v3-turbo.bin")
        };
        let vad_model = state
            .extra
            .get("vadModel")
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(PathBuf::from);
        Box::new(SubprocessWhisperCli::new("whisper-cli", model, vad_model))
    };

    let diar_url = if !state.diarization_server_url.is_empty() {
        state.diarization_server_url.clone()
    } else {
        cfg.diarization_server_url.clone()
    };
    let diarizer: Option<Box<dyn DiarizerBackend>> = if diar_url == "local" {
        let bin = std::env::var("RECORD_CALL_SHERPA_BIN")
            .unwrap_or_else(|_| "sherpa-onnx-offline-speaker-diarization".into());
        let seg = std::env::var("RECORD_CALL_SHERPA_SEGMENTATION").ok();
        let emb = std::env::var("RECORD_CALL_SHERPA_EMBEDDING").ok();
        match (seg, emb) {
            (Some(seg), Some(emb)) if !seg.is_empty() && !emb.is_empty() => {
                Some(Box::new(SubprocessSherpaOnnxDiarizer {
                    binary: PathBuf::from(bin),
                    pyannote_model: PathBuf::from(seg),
                    embedding_model: PathBuf::from(emb),
                    segmentation_threads: 4,
                    embedding_threads: 4,
                }))
            }
            _ => {
                tracing::warn!(
                    "DIARIZATION_SERVER_URL=local requires RECORD_CALL_SHERPA_SEGMENTATION and RECORD_CALL_SHERPA_EMBEDDING"
                );
                None
            }
        }
    } else if !diar_url.is_empty() {
        Some(Box::new(HttpDiarizerBackend::new(diar_url)?))
    } else {
        None
    };
    Ok((asr, diarizer))
}

fn main() -> Result<()> {
    tracing_subscriber::fmt()
        .with_env_filter(tracing_subscriber::EnvFilter::from_default_env())
        .with_writer(std::io::stderr)
        .init();

    let cli = Cli::parse();
    match cli.command {
        Command::Start { directory } => {
            let cfg = build_capture_config();
            let exe = std::env::current_exe()?;
            let units = SystemdUnitManager::new();
            let dir = start(directory.as_deref(), &cfg, &exe, &units)?;
            println!("Starting recording: {}", dir.display());
        }
        Command::Stop => {
            let cfg = build_capture_config();
            let units = SystemdUnitManager::new();
            match stop(&cfg, &units)? {
                Some(dir) => println!("Finalizing recording: {}", dir.display()),
                None => println!("No owned recording is active."),
            }
        }
        Command::Route => {
            let cfg = build_capture_config();
            let units = SystemdUnitManager::new();
            let audio = PactlAudioControl::new();
            let count = route(&cfg, &units, &audio)?;
            println!("Routed {count} matching browser/conference audio stream(s).");
        }
        Command::Tail => {
            let cfg = build_capture_config();
            let Some(dir) = current_directory(&cfg.state_root) else {
                bail!("no owned recording is active");
            };
            let transcript = dir.join("transcript.txt");
            let status = std::process::Command::new("tail")
                .args(["-F", &transcript.display().to_string()])
                .status()?;
            if !status.success() {
                std::process::exit(status.code().unwrap_or(1));
            }
        }
        Command::Retry { directory } => {
            let cfg = build_capture_config();
            let exe = std::env::current_exe()?;
            let units = SystemdUnitManager::new();
            retry(&directory, &cfg, &exe, &units)?;
            println!("Retrying retained transcription: {}", directory.display());
        }
        Command::Salvage { directory } => {
            let cfg = build_capture_config();
            let exe = std::env::current_exe()?;
            let units = SystemdUnitManager::new();
            salvage(&directory, &cfg, &exe, &units)?;
            println!(
                "Verifying and salvaging retained audio: {}",
                directory.display()
            );
        }
        Command::RetryDiarization { directory } => {
            let cfg = build_capture_config();
            let exe = std::env::current_exe()?;
            let units = SystemdUnitManager::new();
            retry_diarization(&directory, &cfg, &exe, &units, false)?;
            println!("Retrying participant diarization: {}", directory.display());
        }
        Command::InternalRun { directory } => {
            let cfg = build_capture_config();
            let audio = PactlAudioControl::new();
            let (asr, diarizer) = build_worker_backends(&directory, &cfg)?;
            run_worker(
                &directory,
                WorkerMode::Capture,
                &cfg,
                &audio,
                asr.as_ref(),
                diarizer.as_deref(),
            )?;
        }
        Command::InternalRetry { directory } => {
            let cfg = build_capture_config();
            let audio = PactlAudioControl::new();
            let (asr, diarizer) = build_worker_backends(&directory, &cfg)?;
            run_worker(
                &directory,
                WorkerMode::Retry,
                &cfg,
                &audio,
                asr.as_ref(),
                diarizer.as_deref(),
            )?;
        }
        Command::InternalSalvage { directory } => {
            let cfg = build_capture_config();
            let audio = PactlAudioControl::new();
            let (asr, diarizer) = build_worker_backends(&directory, &cfg)?;
            run_worker(
                &directory,
                WorkerMode::Salvage,
                &cfg,
                &audio,
                asr.as_ref(),
                diarizer.as_deref(),
            )?;
        }
        Command::InternalDiarize { directory } => {
            let cfg = build_capture_config();
            let audio = PactlAudioControl::new();
            let (asr, diarizer) = build_worker_backends(&directory, &cfg)?;
            run_worker(
                &directory,
                WorkerMode::Diarize,
                &cfg,
                &audio,
                asr.as_ref(),
                diarizer.as_deref(),
            )?;
        }
        Command::InternalCleanup {
            directory,
            expected_id,
        } => {
            let cfg = build_capture_config();
            let audio = PactlAudioControl::new();
            cleanup_after_owner(&directory, expected_id.as_deref(), &cfg, &audio)?;
        }
        Command::Status { directory, json } => {
            let target = directory.or_else(|| current_directory(&default_state_root()));
            let val = build_status_json(target.as_deref())?;
            if json {
                println!("{}", serde_json::to_string(&val)?);
            } else {
                let status = val["status"].as_str().unwrap_or("unknown");
                if let Some(code) = val["failure"]["code"].as_str() {
                    println!("Recording {status} — {code}");
                } else {
                    println!("Recording {status}");
                }
            }
        }
        Command::Align {
            transcript,
            diarization,
            epoch,
            output,
            offsets,
            words,
            tz,
        } => {
            let zone: Tz = tz.parse().map_err(|e| anyhow::anyhow!("invalid TZ: {e}"))?;
            let segs: Vec<SpeakerSegment> =
                serde_json::from_str(&fs::read_to_string(&diarization)?)?;
            let offsets_vec: Option<Vec<f64>> = match offsets {
                Some(p) if p.is_file() => Some(serde_json::from_str(&fs::read_to_string(p)?)?),
                _ => None,
            };
            let words_file: Option<WordsFile> = match words {
                Some(p) if p.is_file() => Some(serde_json::from_str(&fs::read_to_string(p)?)?),
                _ => None,
            };
            let aligned = align_transcript(
                &transcript,
                &segs,
                epoch,
                zone,
                offsets_vec.as_deref(),
                words_file.as_ref(),
            )?;
            write_align_outputs(&output, &aligned)?;
        }
        Command::Refine {
            transcript,
            report,
            audio,
            output,
            server,
        } => {
            let report_obj: AlignmentReport = serde_json::from_str(&fs::read_to_string(&report)?)?;
            let backend = HttpAsrBackend::new(server)?;
            let words_file = run_refine(&transcript, &report_obj, &audio, &backend)?;
            let mut json = serde_json::to_string(&words_file)?;
            json.push('\n');
            atomic_write(&output, json.as_bytes())?;
        }
        Command::Turns {
            source,
            gap,
            output,
        } => {
            let (in_path, out_path) = if source.is_dir() {
                if source.join("transcript.diarized.txt").is_file() {
                    (
                        source.join("transcript.diarized.txt"),
                        output.unwrap_or_else(|| source.join("transcript.diarized.turns.txt")),
                    )
                } else {
                    (
                        source.join("transcript.txt"),
                        output.unwrap_or_else(|| source.join("transcript.turns.txt")),
                    )
                }
            } else {
                let default_out = source.with_extension("turns.txt");
                (source, output.unwrap_or(default_out))
            };
            let mut offsets_path = in_path.with_extension("offsets.json");
            if !offsets_path.is_file()
                && in_path.file_name().and_then(|s| s.to_str()) == Some("transcript.diarized.txt")
                && let Some(parent) = in_path.parent()
            {
                offsets_path = parent.join("transcript.offsets.json");
            }
            let offsets: Option<Vec<f64>> = if offsets_path.is_file() {
                Some(serde_json::from_str(&fs::read_to_string(&offsets_path)?)?)
            } else {
                None
            };
            let text = fs::read_to_string(&in_path)?;
            let res = group_turns(&text, gap, offsets.as_deref())?;
            atomic_write(&out_path, res.rendered.as_bytes())?;
            println!(
                "turns: {} turns from {} lines",
                res.turn_count, res.line_count
            );
            println!("Wrote: {}", out_path.display());
        }
        Command::PublishInbox {
            directory,
            json,
            vault_dir,
            state_dir,
        } => {
            let home = std::env::var("HOME").context("HOME not set")?;
            let vault =
                vault_dir.unwrap_or_else(|| PathBuf::from(&home).join("projects/work/notes"));
            let state = state_dir.unwrap_or_else(|| {
                PathBuf::from(&home).join(".local/share/fulcrum-v2/work-intake")
            });
            let res = publish_inbox_transcript(&directory, &vault, &state, true)?;
            if json {
                println!(
                    "{}",
                    serde_json::to_string(&serde_json::json!({
                        "path": res.destination.display().to_string(),
                        "relPath": res.rel_path.to_string_lossy().replace('\\', "/"),
                        "revision": res.revision,
                    }))?
                );
            } else {
                println!("{}", res.destination.display());
            }
        }
        Command::Organize {
            directory,
            expected_id,
            expected_revision,
            expected_sha,
            expected_path,
        } => {
            let target = organize_recording(
                &directory,
                &OrganizeRequest {
                    expected_id: expected_id.as_deref(),
                    expected_revision,
                    expected_sha: expected_sha.as_deref(),
                    expected_path: expected_path.as_deref(),
                    mark_processed: false,
                    clear_processed: false,
                    state_root: None,
                },
            )?;
            println!(
                "{}",
                serde_json::to_string(
                    &serde_json::json!({"outputDir": target.display().to_string()})
                )?
            );
        }
        Command::MarkProcessed {
            directory,
            expected_id,
            expected_revision,
            expected_sha,
            expected_path,
        } => {
            let target = organize_recording(
                &directory,
                &OrganizeRequest {
                    expected_id: Some(&expected_id),
                    expected_revision: Some(expected_revision),
                    expected_sha: Some(&expected_sha),
                    expected_path: expected_path.as_deref(),
                    mark_processed: true,
                    clear_processed: false,
                    state_root: None,
                },
            )?;
            println!(
                "{}",
                serde_json::to_string(
                    &serde_json::json!({"outputDir": target.display().to_string()})
                )?
            );
        }
        Command::ClearProcessed {
            directory,
            expected_id,
            expected_revision,
            expected_sha,
            expected_path,
        } => {
            let target = organize_recording(
                &directory,
                &OrganizeRequest {
                    expected_id: Some(&expected_id),
                    expected_revision: Some(expected_revision),
                    expected_sha: Some(&expected_sha),
                    expected_path: Some(&expected_path),
                    mark_processed: false,
                    clear_processed: true,
                    state_root: None,
                },
            )?;
            println!(
                "{}",
                serde_json::to_string(
                    &serde_json::json!({"outputDir": target.display().to_string()})
                )?
            );
        }
        Command::Transcribe { audio, server, vad } => {
            let wav_bytes = fs::read(&audio)?;
            let backend = HttpAsrBackend::new(server)?;
            let opts = TranscribeOptions {
                vad,
                timeout: Duration::from_secs(120),
                ..Default::default()
            };
            let resp = backend.transcribe_wav(&wav_bytes, &opts)?;
            if let Some(segs) = resp.parsed.get("segments").and_then(|v| v.as_array()) {
                for s in segs {
                    let start = s["start"].as_f64().unwrap_or(0.0).round() as u64;
                    let text = s["text"].as_str().unwrap_or("").trim();
                    if !text.is_empty() {
                        println!(
                            "[{:02}:{:02}:{:02}] {text}",
                            start / 3600,
                            (start % 3600) / 60,
                            start % 60
                        );
                    }
                }
            }
        }
        Command::Diarize {
            directory,
            diarization_server,
            whisper_server,
            model,
        } => {
            let state = read_state(&directory)?;
            let manifest = read_manifest(&directory)?;
            let diar_url = diarization_server.unwrap_or(state.diarization_server_url.clone());
            let asr_url = whisper_server.unwrap_or(state.whisper_server_url.clone());
            if diar_url.is_empty() {
                bail!("diarization server URL is empty");
            }
            let epoch: i64 = fs::read_to_string(directory.join(".started-at"))?
                .trim()
                .parse()?;
            let zone: Tz = manifest
                .time_zone
                .parse()
                .map_err(|e| anyhow::anyhow!("invalid TZ: {e}"))?;
            let work = tempfile::tempdir()?;
            let session_wav = work.path().join("session.wav");
            let frags = state
                .fragments
                .get("call")
                .context("no call fragments in state.json")?;
            concat_fragments(&directory.join("chunks"), frags, &session_wav, true)?;
            let diar_backend = HttpDiarizerBackend::new(diar_url)?;
            let diar = diar_backend.diarize_wav(&session_wav, &model, Duration::from_secs(7200))?;
            let offsets: Option<Vec<f64>> = {
                let p = directory.join("transcript.offsets.json");
                if p.is_file() {
                    Some(serde_json::from_str(&fs::read_to_string(p)?)?)
                } else {
                    None
                }
            };
            let pass1 = align_transcript(
                &directory.join("transcript.txt"),
                &diar.segments,
                epoch,
                zone,
                offsets.as_deref(),
                None,
            )?;
            let words_file = if !asr_url.is_empty() {
                let asr_backend = HttpAsrBackend::new(asr_url)?;
                Some(run_refine(
                    &directory.join("transcript.txt"),
                    &pass1.report,
                    &session_wav,
                    &asr_backend,
                )?)
            } else {
                None
            };
            let pass2 = align_transcript(
                &directory.join("transcript.txt"),
                &diar.segments,
                epoch,
                zone,
                offsets.as_deref(),
                words_file.as_ref(),
            )?;
            let turns = group_turns(
                &pass2.rendered,
                state.turn_gap,
                Some(
                    &pass2
                        .offsets_ms
                        .iter()
                        .map(|&v| v as f64)
                        .collect::<Vec<_>>(),
                ),
            )?;
            atomic_write(
                &directory.join("diarization.response.json"),
                diar.raw_json.as_bytes(),
            )?;
            atomic_write(
                &directory.join("diarization.json"),
                serde_json::to_vec(&diar.segments)?.as_slice(),
            )?;
            if let Some(wf) = words_file {
                let mut s = serde_json::to_string(&wf)?;
                s.push('\n');
                atomic_write(&directory.join("diarization.words.json"), s.as_bytes())?;
            }
            write_align_outputs(&directory.join("transcript.diarized.txt"), &pass2)?;
            atomic_write(
                &directory.join("transcript.diarized.turns.txt"),
                turns.rendered.as_bytes(),
            )?;
            println!(
                "Diarized {}: labeled={} unresolved={} turns={}",
                directory.display(),
                pass2.report.coverage.labeled_remote_words,
                pass2.report.coverage.unresolved_remote_words,
                turns.turn_count
            );
        }
        Command::Replay {
            directories,
            server,
            parity_only,
        } => {
            run_replay(&directories, server.as_deref(), parity_only)?;
        }
        Command::Serve {
            bind,
            whisper_upstream,
            whisper_cli,
            whisper_model,
            vad_model,
            diarizer_worker,
            diarizer_upstream,
            sherpa_onnx,
            sherpa_segmentation,
            sherpa_embedding,
            no_local_vad,
        } => {
            let (asr, asr_backend_name): (Option<Arc<dyn AsrBackend>>, String) =
                if let Some(url) = whisper_upstream {
                    (
                        Some(Arc::new(ProxyAsrBackend::new(
                            HttpAsrBackend::new(url)?,
                            !no_local_vad,
                        ))),
                        "http-proxy".into(),
                    )
                } else if let Some(model) = whisper_model {
                    let bin = whisper_cli.unwrap_or_else(|| PathBuf::from("whisper-cli"));
                    (
                        Some(Arc::new(SubprocessWhisperCli::new(bin, model, vad_model))),
                        "whisper-cli".into(),
                    )
                } else {
                    (None, "none".into())
                };

            let (diarizer, diarizer_backend_name): (Option<Arc<dyn DiarizerBackend>>, String) =
                if let Some(worker) = diarizer_worker {
                    (
                        Some(Arc::new(SubprocessFluidAudioDiarizer::new(worker))),
                        "fluidaudio-worker".into(),
                    )
                } else if let (Some(bin), Some(seg), Some(emb)) =
                    (sherpa_onnx, sherpa_segmentation, sherpa_embedding)
                {
                    (
                        Some(Arc::new(SubprocessSherpaOnnxDiarizer {
                            binary: bin,
                            pyannote_model: seg,
                            embedding_model: emb,
                            segmentation_threads: 4,
                            embedding_threads: 4,
                        })),
                        "sherpa-onnx".into(),
                    )
                } else if let Some(url) = diarizer_upstream {
                    (
                        Some(Arc::new(HttpDiarizerBackend::new(url)?)),
                        "http-proxy".into(),
                    )
                } else {
                    (None, "none".into())
                };

            call_recorder_server::run_blocking(ServerConfig {
                bind,
                asr,
                diarizer,
                asr_backend_name,
                diarizer_backend_name,
                enable_local_vad: !no_local_vad,
                ..ServerConfig::default()
            })?;
        }
    }
    Ok(())
}

fn run_refine<B: AsrBackend>(
    transcript_path: &Path,
    report: &AlignmentReport,
    audio_path: &Path,
    backend: &B,
) -> Result<WordsFile> {
    Ok(call_recorder_core::refine::execute_refine_pass(
        transcript_path,
        report,
        audio_path,
        |clip, prompt, timeout| {
            let opts = TranscribeOptions {
                timeout,
                prompt: prompt.map(str::to_string),
                ..Default::default()
            };
            backend
                .transcribe_wav(clip, &opts)
                .map(|r| (r.raw_json, r.parsed))
                .map_err(|e| e.to_string())
        },
    )?)
}

fn run_replay(
    directories: &[PathBuf],
    server_override: Option<&str>,
    parity_only: bool,
) -> Result<()> {
    let mut tot_before_unres = 0u64;
    let mut tot_after_unres = 0u64;
    let mut tot_words = 0u64;
    let mut tot_before_seg = 0u64;
    let mut tot_after_seg = 0u64;

    for dir in directories {
        let name = dir
            .file_name()
            .and_then(|s| s.to_str())
            .unwrap_or("recording");
        let manifest = read_manifest(dir)?;
        let state = read_state(dir)?;
        let epoch: i64 = fs::read_to_string(dir.join(".started-at"))?
            .trim()
            .parse()?;
        let zone: Tz = manifest
            .time_zone
            .parse()
            .map_err(|e| anyhow::anyhow!("invalid TZ: {e}"))?;
        let segs: Vec<SpeakerSegment> =
            serde_json::from_str(&fs::read_to_string(dir.join("diarization.json"))?)?;
        let offsets: Option<Vec<f64>> = {
            let p = dir.join("transcript.offsets.json");
            if p.is_file() {
                Some(serde_json::from_str(&fs::read_to_string(p)?)?)
            } else {
                None
            }
        };
        let orig_align: AlignmentReport = serde_json::from_str(&fs::read_to_string(
            dir.join("transcript.diarized.alignment.json"),
        )?)?;
        let orig_words_path = dir.join("diarization.words.json");

        if parity_only {
            let t0 = Instant::now();
            let orig_words: Option<WordsFile> = if orig_words_path.is_file() {
                Some(serde_json::from_str(&fs::read_to_string(&orig_words_path)?)?)
            } else {
                None
            };
            let v2_out = align_transcript(
                &dir.join("transcript.txt"),
                &segs,
                epoch,
                zone,
                offsets.as_deref(),
                orig_words.as_ref(),
            )?;
            let dt = t0.elapsed();
            let orig_diarized = fs::read_to_string(dir.join("transcript.diarized.txt"))?;
            let exact_text = v2_out.rendered == orig_diarized;
            let exact_cov = v2_out.report.coverage.labeled_remote_words
                == orig_align.coverage.labeled_remote_words
                && v2_out.report.coverage.unresolved_remote_words
                    == orig_align.coverage.unresolved_remote_words;
            println!(
                "{name}: PARITY text={exact_text} cov={exact_cov} (v1={}/{} v2={}/{}) rows={}/{} wall={:.1}ms",
                orig_align.coverage.labeled_remote_words,
                orig_align.coverage.unresolved_remote_words,
                v2_out.report.coverage.labeled_remote_words,
                v2_out.report.coverage.unresolved_remote_words,
                orig_align.rows.len(),
                v2_out.report.rows.len(),
                dt.as_secs_f64() * 1000.0
            );
            continue;
        }

        let work = tempfile::tempdir()?;
        let session_wav = work.path().join("session.wav");
        let frags = state
            .fragments
            .get("call")
            .context("no call fragments in state.json")?;
        concat_fragments(&dir.join("chunks"), frags, &session_wav, false)?;

        let pass1 = align_transcript(
            &dir.join("transcript.txt"),
            &segs,
            epoch,
            zone,
            offsets.as_deref(),
            None,
        )?;
        let url = server_override
            .map(str::to_string)
            .unwrap_or_else(|| state.whisper_server_url.clone());
        let backend = HttpAsrBackend::new(url)?;
        let t0 = Instant::now();
        let words_file = run_refine(
            &dir.join("transcript.txt"),
            &pass1.report,
            &session_wav,
            &backend,
        )?;
        let dt = t0.elapsed();
        let pass2 = align_transcript(
            &dir.join("transcript.txt"),
            &segs,
            epoch,
            zone,
            offsets.as_deref(),
            Some(&words_file),
        )?;

        let b_lab = orig_align.coverage.labeled_remote_words;
        let b_unres = orig_align.coverage.unresolved_remote_words;
        let a_lab = pass2.report.coverage.labeled_remote_words;
        let a_unres = pass2.report.coverage.unresolved_remote_words;
        let tot = b_lab + b_unres;
        let b_seg = count_unresolved_seg_words(&dir.join("transcript.txt"), &orig_align)?;
        let a_seg = count_unresolved_seg_words(&dir.join("transcript.txt"), &pass2.report)?;
        let ok_reqs = words_file
            .requests
            .iter()
            .filter(|r| r.status == "ready")
            .count();
        let audio_s: f64 = words_file.requests.iter().map(|r| r.end - r.start).sum();
        let xt_labeled = count_crosstalk_labeled(&pass2.report, &segs, Some(&words_file));

        tot_before_unres += b_unres;
        tot_after_unres += a_unres;
        tot_words += tot;
        tot_before_seg += b_seg;
        tot_after_seg += a_seg;

        println!(
            "{name}: unres {b_unres:3}->{a_unres:3} (Δ={:+4}) | unres_seg {b_seg:3}->{a_seg:3} | xt_labeled={xt_labeled} | labeled {b_lab}/{tot} ({:.1}%) -> {a_lab}/{tot} ({:.1}%) | reqs={ok_reqs}/{} audio={audio_s:.0}s wall={:.1}s",
            a_unres as i64 - b_unres as i64,
            b_lab as f64 * 100.0 / tot.max(1) as f64,
            a_lab as f64 * 100.0 / tot.max(1) as f64,
            words_file.requests.len(),
            dt.as_secs_f64()
        );
        if xt_labeled > 0 {
            anyhow::bail!("{name}: zero-guessing invariant violated (xt_labeled={xt_labeled})");
        }
    }

    if !parity_only && tot_words > 0 {
        let pct_red = (tot_before_unres as f64 - tot_after_unres as f64) * 100.0
            / tot_before_unres.max(1) as f64;
        println!(
            "TOTAL: unres {tot_before_unres}->{tot_after_unres} (Δ={:+}, {pct_red:.1}% reduction) | unres_seg {tot_before_seg}->{tot_after_seg} | labeled {:.2}% -> {:.2}%",
            tot_after_unres as i64 - tot_before_unres as i64,
            (tot_words - tot_before_unres) as f64 * 100.0 / tot_words as f64,
            (tot_words - tot_after_unres) as f64 * 100.0 / tot_words as f64
        );
    }
    Ok(())
}

fn count_unresolved_seg_words(transcript_path: &Path, report: &AlignmentReport) -> Result<u64> {
    let text = fs::read_to_string(transcript_path)?;
    let lines: Vec<&str> = text.lines().collect();
    let mut total = 0u64;
    for r in &report.rows {
        if r.speaker.is_none()
            && r.reasons.iter().any(|s| s == "unresolved_segment")
            && let Some(body) = lines
                .get(r.source_line)
                .and_then(|l| l.split_once("] ").map(|x| x.1))
        {
            let span: String = body
                .chars()
                .skip(r.start)
                .take(r.end.saturating_sub(r.start))
                .collect();
            total += span.split_whitespace().count() as u64;
        }
    }
    Ok(total)
}

/// Compute true simultaneous-crosstalk intervals where 2+ distinct speakers overlap in time.
fn simultaneous_crosstalk_spans(segs: &[SpeakerSegment]) -> Vec<(f64, f64)> {
    let mut xt = Vec::new();
    for (i, a) in segs.iter().enumerate() {
        for b in &segs[i + 1..] {
            if a.speaker != b.speaker {
                let lo = a.start.max(b.start);
                let hi = a.end.min(b.end);
                if hi > lo {
                    xt.push((lo, hi));
                }
            }
        }
    }
    xt
}

/// Count labeled spans whose own audio interval overlaps a true simultaneous-crosstalk region
/// (zero-guessing crosstalk invariant: must always be 0).
fn count_crosstalk_labeled(
    report: &AlignmentReport,
    segs: &[SpeakerSegment],
    words_file: Option<&WordsFile>,
) -> u64 {
    let xt_spans = simultaneous_crosstalk_spans(segs);
    if xt_spans.is_empty() {
        return 0;
    }
    let mut count = 0u64;
    for (idx, r) in report.rows.iter().enumerate() {
        if r.speaker.is_none() {
            continue;
        }
        let a = r.offset_ms as f64 / 1000.0;
        // Bound each row by the next sibling split row on the same source line rather
        // than using the parent segment's end across ordinary turn-taking boundaries.
        let next_same_line = report
            .rows
            .get(idx + 1)
            .filter(|n| n.source_line == r.source_line && n.offset_ms > r.offset_ms)
            .map(|n| n.offset_ms as f64 / 1000.0);
        let seg_end = r.source_end_ms.map(|e| e as f64 / 1000.0);
        let b = match (next_same_line, seg_end) {
            (Some(n), Some(e)) => n.min(e),
            (Some(n), None) => n,
            (None, Some(e)) => e,
            (None, None) => a + 0.05,
        };
        if let Some(wf) = words_file
            && let Some(entry) = wf.entries.iter().find(|e| e.offset_ms == r.source_offset_ms)
        {
            let mut any_timed = false;
            for w in entry.words.iter().flatten() {
                if w.start >= a - 0.005 && w.end <= b + 0.005 {
                    any_timed = true;
                    if xt_spans.iter().any(|&(lo, hi)| w.end.min(hi) > w.start.max(lo)) {
                        count += 1;
                    }
                }
            }
            if any_timed {
                continue;
            }
        }
        if b > a && xt_spans.iter().any(|&(lo, hi)| b.min(hi) > a.max(lo)) {
            count += 1;
        }
    }
    count
}

#[cfg(test)]
mod tests {
    use super::*;
    use call_recorder_core::align::AlignmentRow;
    use call_recorder_core::manifest::DiarizationCoverage;

    fn dummy_report(rows: Vec<AlignmentRow>) -> AlignmentReport {
        AlignmentReport {
            coverage: DiarizationCoverage {
                total_remote_lines: 1,
                unresolved_remote_lines: 0,
                labeled_remote_words: 2,
                unresolved_remote_words: 0,
            },
            rows,
            source_sha256: String::new(),
            version: 1,
        }
    }

    #[test]
    fn crosstalk_counter_allows_sequential_turns_and_flags_true_simultaneous_overlap() {
        let row_a = AlignmentRow {
            start: 0,
            end: 5,
            offset_ms: 0,
            source_offset_ms: 0,
            source_end_ms: Some(2000),
            source_line: 0,
            speaker: Some("Speaker 1".into()),
            reasons: vec![],
        };
        let row_b = AlignmentRow {
            start: 6,
            end: 11,
            offset_ms: 1000,
            source_offset_ms: 0,
            source_end_ms: Some(2000),
            source_line: 0,
            speaker: Some("Speaker 2".into()),
            reasons: vec![],
        };
        let report = dummy_report(vec![row_a, row_b]);

        // Ordinary sequential turn-taking: A [0, 1), B [1, 2) -> zero crosstalk.
        let sequential = vec![
            SpeakerSegment { start: 0.0, end: 1.0, speaker: "SPEAKER_00".into() },
            SpeakerSegment { start: 1.0, end: 2.0, speaker: "SPEAKER_01".into() },
        ];
        assert_eq!(count_crosstalk_labeled(&report, &sequential, None), 0);

        // True simultaneous overlap: A [0, 1.5), B [0.5, 2.0) -> both rows overlap [0.5, 1.5).
        let simultaneous = vec![
            SpeakerSegment { start: 0.0, end: 1.5, speaker: "SPEAKER_00".into() },
            SpeakerSegment { start: 0.5, end: 2.0, speaker: "SPEAKER_01".into() },
        ];
        assert_eq!(count_crosstalk_labeled(&report, &simultaneous, None), 2);
    }
}
