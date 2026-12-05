//! Systemd user unit lifecycle (`systemd-run`, `systemctl`, `notify-send`).

use call_recorder_core::coverage::owner_matches;
use call_recorder_core::CoreError;
use std::fs;
use std::path::Path;
use std::process::Command;

pub type Result<T, E = CoreError> = std::result::Result<T, E>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnitMode {
    Capture,
    Retry,
    Salvage,
    Diarize,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnerProperties {
    pub active_state: Option<String>,
    pub invocation_id: Option<String>,
}

pub trait UnitManager: Send + Sync {
    fn boot_id(&self) -> String;
    fn owner_properties(&self, unit: &str) -> Result<OwnerProperties>;
    fn launch_unit(
        &self,
        exe: &Path,
        recording_dir: &Path,
        recording_id: &str,
        unit_name: &str,
        mode: UnitMode,
        env_passthrough: &[(String, String)],
    ) -> Result<String>;
    fn notify(&self, title: &str, body: &str);
}

pub struct SystemdUnitManager {
    systemd_run: String,
    systemctl: String,
    notify_send: Option<String>,
}

impl SystemdUnitManager {
    pub fn new() -> Self {
        Self {
            systemd_run: std::env::var("SYSTEMD_RUN").unwrap_or_else(|_| "systemd-run".into()),
            systemctl: std::env::var("SYSTEMCTL").unwrap_or_else(|_| "systemctl".into()),
            notify_send: std::env::var("NOTIFY_SEND")
                .ok()
                .or_else(which_notify_send),
        }
    }

    fn systemd_quote(value: &str) -> String {
        format!(
            "\"{}\"",
            value
                .replace('\\', "\\\\")
                .replace('"', "\\\"")
                .replace('\n', "\\n")
                .replace('\r', "\\r")
        )
    }
}

fn which_notify_send() -> Option<String> {
    which::which("notify-send").ok().map(|p| p.display().to_string())
}

impl Default for SystemdUnitManager {
    fn default() -> Self {
        Self::new()
    }
}

impl UnitManager for SystemdUnitManager {
    fn boot_id(&self) -> String {
        fs::read_to_string("/proc/sys/kernel/random/boot_id")
            .map(|s| s.trim().to_string())
            .unwrap_or_else(|_| uuid::Uuid::new_v4().to_string())
    }

    fn owner_properties(&self, unit: &str) -> Result<OwnerProperties> {
        let output = Command::new(&self.systemctl)
            .args([
                "--user",
                "show",
                unit,
                "--property=ActiveState,InvocationID",
            ])
            .output()
            .map_err(CoreError::from)?;
        let text = String::from_utf8_lossy(&output.stdout);
        let mut props = OwnerProperties {
            active_state: None,
            invocation_id: None,
        };
        for line in text.lines() {
            if let Some((k, v)) = line.split_once('=') {
                match k {
                    "ActiveState" => props.active_state = Some(v.to_string()),
                    "InvocationID" => props.invocation_id = Some(v.to_string()),
                    _ => {}
                }
            }
        }
        Ok(props)
    }

    fn launch_unit(
        &self,
        exe: &Path,
        recording_dir: &Path,
        recording_id: &str,
        unit_name: &str,
        mode: UnitMode,
        env_passthrough: &[(String, String)],
    ) -> Result<String> {
        let unit_full = if unit_name.ends_with(".service") {
            unit_name.to_string()
        } else {
            format!("{unit_name}.service")
        };
        let subcommand = match mode {
            UnitMode::Capture => "_run",
            UnitMode::Retry => "_retry",
            UnitMode::Salvage => "_salvage",
            UnitMode::Diarize => "_diarize",
        };
        let cleanup_args = [
            exe.display().to_string(),
            "_cleanup".into(),
            recording_dir.display().to_string(),
            "--expected-id".into(),
            recording_id.into(),
        ];
        let cleanup_prop = format!(
            "--property=ExecStopPost=:{}",
            cleanup_args
                .iter()
                .map(|a| Self::systemd_quote(a))
                .collect::<Vec<_>>()
                .join(" ")
        );
        let mut cmd = Command::new(&self.systemd_run);
        cmd.args([
            "--user",
            "--collect",
            "--quiet",
            &format!("--unit={unit_full}"),
            "--expand-environment=no",
            "--property=Type=exec",
            "--property=KillMode=control-group",
            "--property=TimeoutStopSec=15s",
            "--property=UMask=0077",
            "--property=Restart=no",
            &cleanup_prop,
        ]);
        for (k, v) in env_passthrough {
            cmd.arg(format!("--setenv={k}={v}"));
        }
        cmd.arg(exe);
        cmd.arg(subcommand);
        cmd.arg(recording_dir);
        let status = cmd.status().map_err(CoreError::from)?;
        if !status.success() {
            return Err(CoreError::contract(
                "startup",
                "unit_launch_failed",
                false,
                "systemd-run failed",
            ));
        }
        Ok(unit_full)
    }

    fn notify(&self, title: &str, body: &str) {
        if let Some(bin) = &self.notify_send {
            let _ = Command::new(bin)
                .args([
                    "--app-name=Record Call",
                    "--urgency=normal",
                    title,
                    body,
                ])
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status();
        }
    }
}

/// Check whether `state` still matches the active systemd invocation.
pub fn recording_owner_matches(
    invocation_id: Option<&str>,
    state_boot_id: &str,
    current_boot_id: &str,
    properties: &OwnerProperties,
) -> bool {
    owner_matches(
        invocation_id,
        state_boot_id,
        current_boot_id,
        properties.active_state.as_deref(),
        properties.invocation_id.as_deref(),
    )
}

// Avoid optional `which` crate — simple PATH probe.
mod which {
    use std::path::PathBuf;
    pub fn which(name: &str) -> std::result::Result<PathBuf, ()> {
        let path = std::env::var_os("PATH").ok_or(())?;
        for dir in std::env::split_paths(&path) {
            let candidate = dir.join(name);
            if candidate.is_file() {
                return Ok(candidate);
            }
        }
        Err(())
    }
}