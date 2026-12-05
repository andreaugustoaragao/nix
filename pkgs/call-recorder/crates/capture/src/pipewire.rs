//! PipeWire / PulseAudio control via `pactl` with mockable `AudioControl`.

use call_recorder_core::coverage::{PactlModule, module_owned};
use call_recorder_core::CoreError;
use regex::Regex;
use serde_json::Value;
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader};
use std::process::{Child, Command, Stdio};
use std::sync::LazyLock;
use std::sync::mpsc::Sender;
use std::thread;
use std::time::Duration;

pub type Result<T> = std::result::Result<T, CoreError>;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SessionAudioSetup {
    pub module_ids: BTreeMap<String, u32>,
    pub sources: BTreeMap<String, u32>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RoutingEvent {
    SinkInputNew,
    SinkInputChange,
    ServerChange,
}

static BROWSER_STREAM_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)chrome|chromium|brave|google|firefox|zoom|slack|teams|discord|webrtc")
        .expect("browser stream regex")
});

/// OS/hardware audio routing boundary (mockable in tests).
pub trait AudioControl: Send + Sync {
    fn create_session_audio(&self, sink_name: &str) -> Result<SessionAudioSetup>;
    fn cleanup_owned_modules(
        &self,
        sink_name: &str,
        module_ids: &BTreeMap<String, u32>,
    ) -> Result<()>;
    fn route_browser_streams(&self, sink_name: &str) -> Result<usize>;
    fn default_mic_source(&self) -> Result<u32>;
    fn spawn_routing_event_watcher(
        &self,
        sink_name: &str,
        tx: Sender<RoutingEvent>,
    ) -> Result<Option<RoutingWatcherHandle>>;
}

pub struct RoutingWatcherHandle {
    child: Child,
}

impl RoutingWatcherHandle {
    pub fn stop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for RoutingWatcherHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

pub struct PactlAudioControl {
    pactl: String,
    pw_record: String,
}

impl PactlAudioControl {
    pub fn new() -> Self {
        Self {
            pactl: std::env::var("PACTL").unwrap_or_else(|_| "pactl".into()),
            pw_record: std::env::var("PW_RECORD").unwrap_or_else(|_| "pw-record".into()),
        }
    }

    pub fn pw_record_bin(&self) -> &str {
        &self.pw_record
    }

    fn run_pactl<I, S>(&self, args: I) -> Result<std::process::Output>
    where
        I: IntoIterator<Item = S>,
        S: AsRef<std::ffi::OsStr>,
    {
        let output = Command::new(&self.pactl)
            .args(args)
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .output()
            .map_err(CoreError::from)?;
        if !output.status.success() {
            let stderr = String::from_utf8_lossy(&output.stderr);
            return Err(CoreError::contract(
                "startup",
                "pactl_failed",
                false,
                stderr.to_string(),
            ));
        }
        Ok(output)
    }

    fn list_short_modules(&self) -> Result<Vec<PactlModule>> {
        let output = self.run_pactl(["list", "short", "modules"])?;
        let text = String::from_utf8_lossy(&output.stdout);
        let mut modules = Vec::new();
        for line in text.lines() {
            let fields: Vec<&str> = line.split('\t').collect();
            if fields.len() >= 3
                && fields[0].chars().all(|c| c.is_ascii_digit())
                && let Ok(index) = fields[0].parse::<u32>()
            {
                modules.push(PactlModule {
                    index,
                    name: fields[1].to_string(),
                    argument: fields[2].to_string(),
                });
            }
        }
        Ok(modules)
    }

    fn wait_for_sources(&self, sink_name: &str) -> Result<BTreeMap<String, u32>> {
        let monitor = format!("{sink_name}.monitor");
        for _ in 0..30 {
            let output = self.run_pactl(["-f", "json", "list", "sources"])?;
            let sources: Vec<Value> = serde_json::from_slice(&output.stdout)?;
            let default_output = self.run_pactl(["get-default-source"])?;
            let default_name = String::from_utf8_lossy(&default_output.stdout)
                .trim()
                .to_string();
            let call = sources
                .iter()
                .find(|item| item.get("name").and_then(|v| v.as_str()) == Some(monitor.as_str()))
                .and_then(|item| item.get("index").and_then(|v| v.as_u64()));
            let mic = sources
                .iter()
                .find(|item| item.get("name").and_then(|v| v.as_str()) == Some(default_name.as_str()))
                .and_then(|item| item.get("index").and_then(|v| v.as_u64()));
            if let (Some(call), Some(mic)) = (call, mic) {
                let mut map = BTreeMap::new();
                map.insert("call".into(), call as u32);
                map.insert("mic".into(), mic as u32);
                return Ok(map);
            }
            thread::sleep(Duration::from_millis(100));
        }
        Err(CoreError::contract(
            "startup",
            "audio_source_unavailable",
            false,
            "monitor or default mic source not ready",
        ))
    }
}

impl Default for PactlAudioControl {
    fn default() -> Self {
        Self::new()
    }
}

impl AudioControl for PactlAudioControl {
    fn create_session_audio(&self, sink_name: &str) -> Result<SessionAudioSetup> {
        let mut module_ids = BTreeMap::new();
        let sink_args = [
            "load-module",
            "module-null-sink",
            &format!("sink_name={sink_name}"),
            r#"sink_properties=device.description="Record-Call""#,
        ];
        let sink_out = self.run_pactl(sink_args)?;
        module_ids.insert(
            "sink".into(),
            String::from_utf8_lossy(&sink_out.stdout)
                .trim()
                .parse()
                .map_err(|_| CoreError::contract("startup", "pactl_failed", false, "bad module id"))?,
        );
        let loop_args = [
            "load-module",
            "module-loopback",
            &format!("source={sink_name}.monitor"),
            "sink=@DEFAULT_SINK@",
            "latency_msec=50",
        ];
        let loop_out = self.run_pactl(loop_args)?;
        module_ids.insert(
            "loopback".into(),
            String::from_utf8_lossy(&loop_out.stdout)
                .trim()
                .parse()
                .map_err(|_| CoreError::contract("startup", "pactl_failed", false, "bad module id"))?,
        );
        let sources = self.wait_for_sources(sink_name)?;
        Ok(SessionAudioSetup {
            module_ids,
            sources,
        })
    }

    fn cleanup_owned_modules(
        &self,
        sink_name: &str,
        module_ids: &BTreeMap<String, u32>,
    ) -> Result<()> {
        let listing = self.list_short_modules()?;
        for (role, kind) in [("loopback", "module-loopback"), ("sink", "module-null-sink")] {
            let index = module_ids.get(role).copied();
            for module in &listing {
                let candidate = index.unwrap_or(module.index);
                if module_owned(module, candidate, kind, sink_name) {
                    let _ = Command::new(&self.pactl)
                        .args(["unload-module", &candidate.to_string()])
                        .stdout(Stdio::null())
                        .stderr(Stdio::piped())
                        .status();
                }
            }
        }
        Ok(())
    }

    fn route_browser_streams(&self, sink_name: &str) -> Result<usize> {
        let sinks_out = self.run_pactl(["-f", "json", "list", "sinks"])?;
        let sinks: Vec<Value> = serde_json::from_slice(&sinks_out.stdout)?;
        let target = sinks
            .iter()
            .find(|item| item.get("name").and_then(|v| v.as_str()) == Some(sink_name))
            .and_then(|item| item.get("index").and_then(|v| v.as_u64()))
            .ok_or_else(|| {
                CoreError::contract(
                    "capture",
                    "recording_sink_missing",
                    false,
                    "recording sink not found",
                )
            })? as u32;
        let inputs_out = self.run_pactl(["-f", "json", "list", "sink-inputs"])?;
        let inputs: Vec<Value> = serde_json::from_slice(&inputs_out.stdout)?;
        let mut matched = 0usize;
        let mut failed_moves = 0usize;
        let mut last_move_err = String::new();
        for item in inputs {
            let props = item.get("properties").and_then(|v| v.as_object());
            let binary = props
                .and_then(|p| p.get("application.process.binary"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let name = props
                .and_then(|p| p.get("application.name"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let role = props
                .and_then(|p| p.get("media.role"))
                .and_then(|v| v.as_str())
                .unwrap_or("");
            let application = format!("{binary} {name}");
            if !BROWSER_STREAM_RE.is_match(&application)
                && !role.eq_ignore_ascii_case("communication")
            {
                continue;
            }
            let idx = item
                .get("index")
                .and_then(|v| v.as_u64())
                .ok_or_else(|| CoreError::InvalidInput("sink-input missing index".into()))?
                as u32;
            let current = item.get("sink").and_then(|v| v.as_u64()).unwrap_or(0) as u32;
            if current == target {
                matched += 1;
                continue;
            }
            let out = Command::new(&self.pactl)
                .args(["move-sink-input", &idx.to_string(), &target.to_string()])
                .output();
            match out {
                Ok(o) if o.status.success() => {
                    matched += 1;
                }
                Ok(o) => {
                    failed_moves += 1;
                    last_move_err = String::from_utf8_lossy(&o.stderr).trim().to_string();
                }
                Err(err) => {
                    failed_moves += 1;
                    last_move_err = err.to_string();
                }
            }
        }
        if failed_moves > 0 {
            return Err(CoreError::contract(
                "capture",
                "routing_move_failed",
                true,
                if last_move_err.is_empty() {
                    format!("failed to move {failed_moves} audio stream(s) to {sink_name}")
                } else {
                    format!("failed to move {failed_moves} audio stream(s): {last_move_err}")
                },
            ));
        }
        Ok(matched)
    }

    fn default_mic_source(&self) -> Result<u32> {
        let name_out = self.run_pactl(["get-default-source"])?;
        let name = String::from_utf8_lossy(&name_out.stdout).trim().to_string();
        let sources_out = self.run_pactl(["-f", "json", "list", "sources"])?;
        let sources: Vec<Value> = serde_json::from_slice(&sources_out.stdout)?;
        let index = sources
            .iter()
            .find(|item| item.get("name").and_then(|v| v.as_str()) == Some(name.as_str()))
            .and_then(|item| item.get("index").and_then(|v| v.as_u64()));
        index.map(|v| v as u32).ok_or_else(|| {
            CoreError::contract(
                "capture",
                "microphone_source_missing",
                false,
                "default mic source missing",
            )
        })
    }

    fn spawn_routing_event_watcher(
        &self,
        _sink_name: &str,
        tx: Sender<RoutingEvent>,
    ) -> Result<Option<RoutingWatcherHandle>> {
        let pactl = self.pactl.clone();
        let mut child = Command::new(&pactl)
            .args(["subscribe"])
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .stdin(Stdio::null())
            .spawn()
            .map_err(CoreError::from)?;
        let stdout = child.stdout.take().ok_or_else(|| {
            CoreError::contract(
                "capture",
                "routing_watcher_failed",
                false,
                "pactl subscribe stdout missing",
            )
        })?;
        thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines().map_while(std::result::Result::ok) {
                let evt = if line.contains("Event 'new' on sink-input") {
                    Some(RoutingEvent::SinkInputNew)
                } else if line.contains("Event 'change' on sink-input") {
                    Some(RoutingEvent::SinkInputChange)
                } else if line.contains("Event 'change' on server") {
                    Some(RoutingEvent::ServerChange)
                } else {
                    None
                };
                if let Some(evt) = evt {
                    let _ = tx.send(evt);
                }
            }
        });
        Ok(Some(RoutingWatcherHandle { child }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;

    fn write_fake_pactl(dir: &std::path::Path, move_exit: i32) -> std::path::PathBuf {
        let path = dir.join("fake-pactl");
        let script = format!(
            r#"#!/bin/sh
if [ "$1" = "-f" ] && [ "$2" = "json" ] && [ "$3" = "list" ] && [ "$4" = "sinks" ]; then
  echo '[{{"index": 42, "name": "record-call-test"}}]'
  exit 0
fi
if [ "$1" = "-f" ] && [ "$2" = "json" ] && [ "$3" = "list" ] && [ "$4" = "sink-inputs" ]; then
  echo '[{{"index": 99, "sink": 7, "properties": {{"application.process.binary": "brave", "application.name": "Brave"}}}}]'
  exit 0
fi
if [ "$1" = "move-sink-input" ]; then
  echo "Failure: No such entity" >&2
  exit {move_exit}
fi
exit 1
"#
        );
        fs::write(&path, script).unwrap();
        let mut perms = fs::metadata(&path).unwrap().permissions();
        perms.set_mode(0o755);
        fs::set_permissions(&path, perms).unwrap();
        path
    }

    #[test]
    fn route_browser_streams_errors_when_move_sink_input_fails_and_counts_success() {
        let tmp = tempfile::tempdir().unwrap();

        let failing = PactlAudioControl {
            pactl: write_fake_pactl(tmp.path(), 1).display().to_string(),
            pw_record: "pw-record".into(),
        };
        let err = failing
            .route_browser_streams("record-call-test")
            .expect_err("failed move-sink-input must not report Ok(matched)");
        assert!(
            err.to_string().contains("routing_move_failed"),
            "unexpected error: {err}"
        );

        let ok_dir = tempfile::tempdir().unwrap();
        let succeeding = PactlAudioControl {
            pactl: write_fake_pactl(ok_dir.path(), 0).display().to_string(),
            pw_record: "pw-record".into(),
        };
        assert_eq!(
            succeeding.route_browser_streams("record-call-test").unwrap(),
            1
        );
    }
}
