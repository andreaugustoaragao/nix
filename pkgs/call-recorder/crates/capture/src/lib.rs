//! Linux PipeWire dual-track capture, sliding-window ASR, and systemd lifecycle.

mod lifecycle;
mod pipewire;
#[cfg(all(target_os = "linux", feature = "native-pipewire"))]
mod pw_native;
mod recorder;
mod systemd;
pub use lifecycle::{
    cleanup_after_owner, current_directory, retry, retry_diarization, route, run_worker, salvage,
    start, stop, CaptureConfig, WorkerMode,
};
pub use pipewire::{
    AudioControl, PactlAudioControl, RoutingEvent, RoutingWatcherHandle, SessionAudioSetup,
};
pub use recorder::{
    ClosedFragment, ClockTelemetry, SideCaptureHandle, CAPTURE_STALL_SECS, CaptureRunTracker,
};
pub use systemd::{OwnerProperties, SystemdUnitManager, UnitManager, UnitMode};

use call_recorder_core::CoreError;
use thiserror::Error;

#[derive(Debug, Error)]
pub enum CaptureError {
    #[error(transparent)]
    Core(#[from] CoreError),

    #[error(transparent)]
    Backend(#[from] call_recorder_backends::BackendError),

    #[error(transparent)]
    Io(#[from] std::io::Error),

    #[error(transparent)]
    Json(#[from] serde_json::Error),
}

pub type Result<T, E = CaptureError> = std::result::Result<T, E>;