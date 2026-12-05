//! In-process 16 kHz mono PCM segmenter (no `ffmpeg`).

use call_recorder_core::coverage::GapRecord;
use call_recorder_core::wav::{atomic_write, encode_pcm_bytes_wav, sha256_bytes, SAMPLE_RATE, BYTES_PER_SAMPLE};
use call_recorder_core::CoreError;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::Sender;
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Instant;
pub type Result<T, E = CoreError> = std::result::Result<T, E>;

pub const CAPTURE_STALL_SECS: f64 = 15.0;
const CHUNK_MS: f64 = 100.0;
const CHUNK_BYTES: usize = (SAMPLE_RATE as f64 * CHUNK_MS / 1000.0) as usize * BYTES_PER_SAMPLE;
const MAX_CAPTURE_RUNS: usize = 4;

#[derive(Debug, Clone)]
pub struct ClosedFragment {
    pub side: String,
    pub path: PathBuf,
    pub start_ms: f64,
    pub end_ms: f64,
    pub sha256: String,
    pub wall_arrival_ms: f64,
    pub drift_ppm: f64,
}

#[derive(Debug, Default, Clone)]
pub struct ClockTelemetry {
    pub rolling_drift_ppm: f64,
    pub last_sample_end_ms: f64,
    pub last_wall_arrival_ms: f64,
    pub stall_count: u32,
}

impl ClockTelemetry {
    fn observe(&mut self, sample_end_ms: f64, wall_arrival_ms: f64) {
        if self.last_sample_end_ms > 0.0 && wall_arrival_ms > self.last_wall_arrival_ms {
            let sample_delta = sample_end_ms - self.last_sample_end_ms;
            let wall_delta = wall_arrival_ms - self.last_wall_arrival_ms;
            if sample_delta > 0.0 && wall_delta > 0.0 {
                let ratio = wall_delta / sample_delta;
                let ppm = (ratio - 1.0) * 1_000_000.0;
                if self.rolling_drift_ppm.abs() < f64::EPSILON {
                    self.rolling_drift_ppm = ppm;
                } else {
                    self.rolling_drift_ppm = self.rolling_drift_ppm * 0.9 + ppm * 0.1;
                }
            }
        }
        self.last_sample_end_ms = sample_end_ms;
        self.last_wall_arrival_ms = wall_arrival_ms;
    }

    pub fn stalled_since(&self, now_ms: f64) -> bool {
        self.last_wall_arrival_ms > 0.0
            && now_ms - self.last_wall_arrival_ms > CAPTURE_STALL_SECS * 1000.0
    }
}

pub struct SideCaptureHandle {
    side: String,
    child: Option<Child>,
    stop: Arc<AtomicBool>,
    join: Option<thread::JoinHandle<Result<()>>>,
    telemetry: Arc<Mutex<ClockTelemetry>>,
    run_index: u32,
}

enum ReaderSource {
    Process(Child),
    Pipe(Box<dyn Read + Send>),
}

impl SideCaptureHandle {
    #[allow(clippy::too_many_arguments)]
    pub fn spawn_pw_record(
        side: impl Into<String>,
        pw_record: &str,
        target_id: u32,
        chunks_dir: &Path,
        run_offset_ms: f64,
        first_chunk_index: u32,
        fragment_ms: f64,
        tx: Sender<ClosedFragment>,
    ) -> Result<Self> {
        let side = side.into();
        let log_path = chunks_dir.parent().unwrap_or(chunks_dir).join(format!("pw-{side}.log"));
        let log_file = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)?;
        let child = Command::new(pw_record)
            .args([
                "--raw",
                &format!("--target={target_id}"),
                "--format=s16",
                "--rate=16000",
                "--channels=1",
                "-",
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::from(log_file))
            .spawn()
            .map_err(CoreError::from)?;
        Self::spawn_reader(
            side,
            ReaderSource::Process(child),
            chunks_dir,
            run_offset_ms,
            first_chunk_index,
            fragment_ms,
            tx,
            0,
        )
    }
    /// Spawn native `pipewire-rs` capture when compiled with `native-pipewire` and
    /// `RECORD_CALL_CAPTURE_BACKEND != "pw-record"`, falling back cleanly to `pw-record`.
    #[allow(clippy::too_many_arguments)]
    pub fn spawn_preferred(
        side: impl Into<String>,
        pw_record: &str,
        target_id: u32,
        chunks_dir: &Path,
        run_offset_ms: f64,
        first_chunk_index: u32,
        fragment_ms: f64,
        tx: Sender<ClosedFragment>,
    ) -> Result<Self> {
        let side_s = side.into();
        #[cfg(all(target_os = "linux", feature = "native-pipewire"))]
        {
            let mode = std::env::var("RECORD_CALL_CAPTURE_BACKEND")
                .unwrap_or_else(|_| "native".into());
            if !mode.eq_ignore_ascii_case("pw-record") {
                let stop_flag = Arc::new(AtomicBool::new(false));
                match crate::pw_native::NativePipewireReader::spawn(
                    &side_s,
                    target_id,
                    Arc::clone(&stop_flag),
                ) {
                    Ok(reader) => {
                        return Self::spawn_reader_with_stop(
                            side_s,
                            ReaderSource::Pipe(Box::new(reader)),
                            chunks_dir,
                            run_offset_ms,
                            first_chunk_index,
                            fragment_ms,
                            tx,
                            0,
                            stop_flag,
                        );
                    }
                    Err(err) => {
                        tracing::warn!(
                            "native pipewire stream unavailable for {side_s} ({err}); falling back to pw-record"
                        );
                    }
                }
            }
        }
        Self::spawn_pw_record(
            side_s,
            pw_record,
            target_id,
            chunks_dir,
            run_offset_ms,
            first_chunk_index,
            fragment_ms,
            tx,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn spawn_reader_source(
        side: impl Into<String>,
        reader: Box<dyn Read + Send>,
        chunks_dir: &Path,
        run_offset_ms: f64,
        first_chunk_index: u32,
        fragment_ms: f64,
        tx: Sender<ClosedFragment>,
        run_index: u32,
    ) -> Result<Self> {
        Self::spawn_reader(
            side.into(),
            ReaderSource::Pipe(reader),
            chunks_dir,
            run_offset_ms,
            first_chunk_index,
            fragment_ms,
            tx,
            run_index,
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_reader(
        side: String,
        reader: ReaderSource,
        chunks_dir: &Path,
        run_offset_ms: f64,
        first_chunk_index: u32,
        fragment_ms: f64,
        tx: Sender<ClosedFragment>,
        run_index: u32,
    ) -> Result<Self> {
        Self::spawn_reader_with_stop(
            side,
            reader,
            chunks_dir,
            run_offset_ms,
            first_chunk_index,
            fragment_ms,
            tx,
            run_index,
            Arc::new(AtomicBool::new(false)),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn spawn_reader_with_stop(
        side: String,
        reader: ReaderSource,
        chunks_dir: &Path,
        run_offset_ms: f64,
        first_chunk_index: u32,
        fragment_ms: f64,
        tx: Sender<ClosedFragment>,
        run_index: u32,
        stop: Arc<AtomicBool>,
    ) -> Result<Self> {
        fs::create_dir_all(chunks_dir)?;
        let stop_reader = Arc::clone(&stop);
        let telemetry = Arc::new(Mutex::new(ClockTelemetry::default()));
        let telemetry_thread = Arc::clone(&telemetry);
        let side_thread = side.clone();
        let chunks_dir = chunks_dir.to_path_buf();
        let tx_thread = tx.clone();

        let mut child_holder = None;
        let mut stdout: Box<dyn Read + Send> = match reader {
            ReaderSource::Process(mut child) => {
                let out = child.stdout.take().ok_or_else(|| {
                    CoreError::contract("capture", "reader_failed", false, "stdout missing")
                })?;
                child_holder = Some(child);
                Box::new(out)
            }
            ReaderSource::Pipe(r) => r,
        };

        let join = thread::spawn(move || -> Result<()> {

            let fragment_bytes =
                ((fragment_ms / 1000.0) * SAMPLE_RATE as f64) as usize * BYTES_PER_SAMPLE;
            let mut buf = vec![0u8; CHUNK_BYTES];
            let mut accumulator = Vec::with_capacity(fragment_bytes);
            let mut chunk_index = first_chunk_index;
            let mut run_sample_ms = 0.0_f64;
            let session_start = Instant::now();

            while !stop_reader.load(Ordering::Acquire) {
                let read = stdout.read(&mut buf)?;
                if read == 0 {
                    break;
                }
                let wall_ms = session_start.elapsed().as_secs_f64() * 1000.0 + run_offset_ms;
                let sample_ms =
                    run_sample_ms + (read as f64 / BYTES_PER_SAMPLE as f64 / SAMPLE_RATE as f64)
                        * 1000.0;
                telemetry_thread
                    .lock()
                    .unwrap()
                    .observe(sample_ms, wall_ms);

                accumulator.extend_from_slice(&buf[..read]);
                run_sample_ms += (read as f64 / BYTES_PER_SAMPLE as f64 / SAMPLE_RATE as f64)
                    * 1000.0;

                while accumulator.len() >= fragment_bytes {
                    let pcm: Vec<u8> = accumulator.drain(..fragment_bytes).collect();
                    let rel_chunks = chunk_index.saturating_sub(first_chunk_index) as f64;
                    let start_ms = run_offset_ms + rel_chunks * fragment_ms;
                    let end_ms = start_ms + fragment_ms;
                    let wav_bytes = encode_pcm_bytes_wav(&pcm)?;
                    let digest = sha256_bytes(&wav_bytes);
                    let path =
                        chunks_dir.join(format!("{side_thread}_{chunk_index:06}.wav"));
                    atomic_write(&path, &wav_bytes)?;
                    let _ = tx_thread.send(ClosedFragment {
                        side: side_thread.clone(),
                        path,
                        start_ms,
                        end_ms,
                        sha256: digest,
                        wall_arrival_ms: wall_ms,
                        drift_ppm: telemetry_thread.lock().unwrap().rolling_drift_ppm,
                    });
                    chunk_index += 1;
                }
            }

            if !accumulator.is_empty() {
                let wall_ms = session_start.elapsed().as_secs_f64() * 1000.0 + run_offset_ms;
                let pcm = accumulator;
                let wav_bytes = encode_pcm_bytes_wav(&pcm)?;
                let digest = sha256_bytes(&wav_bytes);
                let duration_ms =
                    (pcm.len() as f64 / BYTES_PER_SAMPLE as f64 / SAMPLE_RATE as f64) * 1000.0;
                let rel_chunks = chunk_index.saturating_sub(first_chunk_index) as f64;
                let start_ms = run_offset_ms + rel_chunks * fragment_ms;
                let end_ms = start_ms + duration_ms;
                let path = chunks_dir.join(format!("{side_thread}_{chunk_index:06}.wav"));
                atomic_write(&path, &wav_bytes)?;
                let _ = tx_thread.send(ClosedFragment {
                    side: side_thread.clone(),
                    path,
                    start_ms,
                    end_ms,
                    sha256: digest,
                    wall_arrival_ms: wall_ms,
                    drift_ppm: telemetry_thread.lock().unwrap().rolling_drift_ppm,
                });
            }
            Ok(())
        });

        Ok(Self {
            side,
            child: child_holder,
            stop,
            join: Some(join),
            telemetry,
            run_index,
        })
    }

    pub fn request_stop(&mut self) {
        self.stop.store(true, Ordering::Release);
        if let Some(child) = &mut self.child {
            let _ = child.kill();
        }
    }
    pub fn telemetry(&self) -> ClockTelemetry {
        self.telemetry.lock().unwrap().clone()
    }

    pub fn run_index(&self) -> u32 {
        self.run_index
    }

    pub fn side_name(&self) -> &str {
        &self.side
    }

    pub fn is_finished(&self) -> bool {
        self.join.as_ref().is_none_or(|j| j.is_finished())
    }

    pub fn finish(mut self) -> Result<()> {
        self.request_stop();
        if let Some(join) = self.join.take() {
            join.join()
                .map_err(|_| CoreError::contract("capture", "reader_failed", false, "join failed"))??;
        }
        Ok(())
    }
}

#[derive(Debug, Default)]
pub struct CaptureRunTracker {
    pub runs: std::collections::BTreeMap<String, u32>,
}

impl CaptureRunTracker {
    pub fn can_restart(&self, side: &str) -> bool {
        self.runs.get(side).copied().unwrap_or(0) < MAX_CAPTURE_RUNS as u32
    }

    pub fn record_restart(
        &mut self,
        side: &str,
        gap_start_ms: f64,
        observed_ms: f64,
        reason: &str,
    ) -> GapRecord {
        let count = self.runs.entry(side.to_string()).or_insert(0);
        *count += 1;
        GapRecord {
            side: side.to_string(),
            start_ms: gap_start_ms,
            end_ms: observed_ms.max(gap_start_ms + 1.0),
            reason: reason.to_string(),
        }
    }
}

pub fn synthetic_pcm_reader(duration_secs: f64, tone_hz: f32) -> Box<dyn Read + Send> {
    struct Synth {
        remaining: usize,
        phase: f32,
        tone_hz: f32,
    }
    impl Read for Synth {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.remaining == 0 {
                return Ok(0);
            }
            let take = buf.len().min(self.remaining);
            self.remaining -= take;
            for chunk in buf[..take].as_chunks_mut::<2>().0 {
                let sample =
                    (self.phase.sin() * i16::MAX as f32 * 0.25) as i16;
                chunk.copy_from_slice(&sample.to_le_bytes());
                self.phase += 2.0 * std::f32::consts::PI * self.tone_hz / SAMPLE_RATE as f32;
            }
            Ok(take)
        }
    }
    let samples = (duration_secs * SAMPLE_RATE as f64) as usize;
    Box::new(Synth {
        remaining: samples * BYTES_PER_SAMPLE,
        phase: 0.0,
        tone_hz,
    })
}

#[cfg(test)]
pub fn paced_synthetic_pcm_reader(
    duration_secs: f64,
    tone_hz: f32,
    chunk_delay: std::time::Duration,
    on_drop: Arc<std::sync::atomic::AtomicUsize>,
) -> Box<dyn Read + Send> {
    struct PacedSynth {
        remaining: usize,
        phase: f32,
        tone_hz: f32,
        chunk_delay: std::time::Duration,
        on_drop: Arc<std::sync::atomic::AtomicUsize>,
    }
    impl Drop for PacedSynth {
        fn drop(&mut self) {
            self.on_drop
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        }
    }
    impl Read for PacedSynth {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            if self.remaining == 0 {
                return Ok(0);
            }
            if !self.chunk_delay.is_zero() {
                thread::sleep(self.chunk_delay);
            }
            let take = buf.len().min(self.remaining);
            self.remaining -= take;
            for chunk in buf[..take].as_chunks_mut::<2>().0 {
                let sample = (self.phase.sin() * i16::MAX as f32 * 0.25) as i16;
                chunk.copy_from_slice(&sample.to_le_bytes());
                self.phase += 2.0 * std::f32::consts::PI * self.tone_hz / SAMPLE_RATE as f32;
            }
            Ok(take)
        }
    }
    let samples = (duration_secs * SAMPLE_RATE as f64) as usize;
    Box::new(PacedSynth {
        remaining: samples * BYTES_PER_SAMPLE,
        phase: 0.0,
        tone_hz,
        chunk_delay,
        on_drop,
    })
}