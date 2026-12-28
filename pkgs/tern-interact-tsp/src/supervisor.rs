use std::collections::{HashMap, VecDeque};
use std::fs;
use std::io::{self, BufRead, BufReader, Write};
use std::os::unix::fs::MetadataExt;
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

const RELOAD_INIT_ID: &str = "__tyler_reload_init__";
const DEFAULT_SHUTDOWN_TIMEOUT: Duration = Duration::from_secs(2);
const DEFAULT_INIT_REPLAY_TIMEOUT: Duration = Duration::from_secs(5);
const DEFAULT_MAX_QUEUED_LINES: usize = 256;
const DEFAULT_MAX_QUEUED_BYTES: usize = 4 * 1024 * 1024;
const DEFAULT_MAX_DRAIN_TIMEOUT: Duration = Duration::from_secs(30);
const IDLE_POLL_INTERVAL: Duration = Duration::from_millis(50);
const SPAWN_ENOENT_MAX_RETRIES: usize = 5;
const SPAWN_ENOENT_RETRY_DELAY: Duration = Duration::from_millis(20);

#[derive(Clone, Copy, Debug)]
struct SupervisorConfig {
    graceful_timeout: Duration,
    init_replay_timeout: Duration,
    max_queued_lines: usize,
    max_queued_bytes: usize,
    max_drain_timeout: Duration,
    require_nix_store: bool,
}

impl Default for SupervisorConfig {
    fn default() -> Self {
        Self {
            graceful_timeout: DEFAULT_SHUTDOWN_TIMEOUT,
            init_replay_timeout: DEFAULT_INIT_REPLAY_TIMEOUT,
            max_queued_lines: DEFAULT_MAX_QUEUED_LINES,
            max_queued_bytes: DEFAULT_MAX_QUEUED_BYTES,
            max_drain_timeout: DEFAULT_MAX_DRAIN_TIMEOUT,
            require_nix_store: false,
        }
    }
}

static SIGHUP_PENDING: AtomicBool = AtomicBool::new(false);
static TERMINATE_PENDING: AtomicBool = AtomicBool::new(false);

extern "C" fn handle_sighup(_sig: libc::c_int) {
    SIGHUP_PENDING.store(true, Ordering::SeqCst);
}

extern "C" fn handle_terminate(_sig: libc::c_int) {
    TERMINATE_PENDING.store(true, Ordering::SeqCst);
}

pub fn install_sighup_handler() {
    // SAFETY: `handle_sighup` only performs an async-signal-safe atomic store.
    unsafe {
        let mut sa: libc::sigaction = std::mem::zeroed();
        sa.sa_sigaction = handle_sighup as *const () as usize;
        libc::sigemptyset(&mut sa.sa_mask);
        sa.sa_flags = libc::SA_RESTART;
        libc::sigaction(libc::SIGHUP, &sa, std::ptr::null_mut());
    }
}

pub fn install_signal_handlers() {
    install_sighup_handler();
    // SAFETY: `handle_terminate` only performs an async-signal-safe atomic store.
    unsafe {
        let mut sa: libc::sigaction = std::mem::zeroed();
        sa.sa_sigaction = handle_terminate as *const () as usize;
        libc::sigemptyset(&mut sa.sa_mask);
        sa.sa_flags = libc::SA_RESTART;
        libc::sigaction(libc::SIGTERM, &sa, std::ptr::null_mut());
        libc::sigaction(libc::SIGINT, &sa, std::ptr::null_mut());
    }
}

fn is_terminate_pending(custom_terminate: Option<&Arc<AtomicBool>>) -> bool {
    match custom_terminate {
        Some(flag) => flag.load(Ordering::SeqCst),
        None => TERMINATE_PENDING.load(Ordering::SeqCst),
    }
}

fn id_key(id: &Value) -> Option<String> {
    if let Some(s) = id.as_str() {
        Some(format!("s:{s}"))
    } else if let Some(n) = id.as_i64() {
        Some(format!("n:{n}"))
    } else if let Some(n) = id.as_u64() {
        Some(format!("u:{n}"))
    } else if let Some(f) = id.as_f64() {
        if !f.is_finite() {
            return None;
        }
        if f.fract() == 0.0 {
            if f >= (i64::MIN as f64) && f < (i64::MAX as f64) {
                return Some(format!("n:{}", f as i64));
            }
            if f >= 0.0 && f < (u64::MAX as f64) {
                return Some(format!("u:{}", f as u64));
            }
        }
        Some(format!("f:{}", f.to_bits()))
    } else {
        None
    }
}

fn for_each_jsonrpc_message(val: &Value, mut f: impl FnMut(&Value)) {
    match val {
        Value::Object(_) => f(val),
        Value::Array(arr) => {
            for item in arr {
                if item.is_object() {
                    f(item);
                }
            }
        }
        _ => {}
    }
}

fn collect_request_ids(line: &str, out: &mut HashMap<String, Value>) {
    if let Ok(val) = serde_json::from_str::<Value>(line) {
        for_each_jsonrpc_message(&val, |msg| {
            if msg.get("method").is_some() {
                if let Some(id_val) = msg.get("id") {
                    if let Some(id_k) = id_key(id_val) {
                        out.insert(id_k, id_val.clone());
                    }
                }
            }
        });
    }
}

fn should_bypass_reload_queue(line: &str, in_flight_ids: &HashMap<String, Value>) -> bool {
    let Ok(val) = serde_json::from_str::<Value>(line) else {
        return false;
    };
    let is_bypass_item = |msg: &Value| -> bool {
        let method = msg.get("method").and_then(|v| v.as_str());
        // (a) client JSON-RPC response (method absent && id present)
        if method.is_none() && msg.get("id").is_some() {
            return true;
        }
        // (b) notifications/cancelled targeting an ID currently in in_flight_ids
        if method == Some("notifications/cancelled") {
            let target_id = msg
                .get("params")
                .and_then(|p| p.get("requestId").or_else(|| p.get("id")));
            if let Some(id_k) = target_id.and_then(id_key) {
                if in_flight_ids.contains_key(&id_k) {
                    return true;
                }
            }
        }
        false
    };
    match &val {
        Value::Object(_) => is_bypass_item(&val),
        Value::Array(arr) => !arr.is_empty() && arr.iter().all(is_bypass_item),
        _ => false,
    }
}

fn emit_internal_errors<W: Write>(
    client_out: &mut W,
    ids: &mut HashMap<String, Value>,
    message: &str,
) {
    let mut entries: Vec<(String, Value)> = ids.drain().collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));
    for (_, orig_id) in entries {
        let err_resp = json!({
            "jsonrpc": "2.0",
            "id": orig_id,
            "error": {
                "code": -32603,
                "message": message,
            }
        });
        if let Ok(line) = serde_json::to_string(&err_resp) {
            let _ = write_line_flush(client_out, &line);
        }
    }
}

fn path_identity(path: &Path) -> Option<(u64, u64)> {
    // Follow symlinks via `std::fs::metadata` so symlink flips change (st_dev, st_ino).
    fs::metadata(path).ok().map(|m| (m.dev(), m.ino()))
}

fn snapshot_watch_paths(paths: &[PathBuf]) -> Vec<Option<(u64, u64)>> {
    paths.iter().map(|p| path_identity(p)).collect()
}

fn refresh_watch_snapshot(
    paths: &[PathBuf],
    prev: &[Option<(u64, u64)>],
) -> Vec<Option<(u64, u64)>> {
    paths
        .iter()
        .enumerate()
        .map(|(i, p)| path_identity(p).or_else(|| prev.get(i).copied().flatten()))
        .collect()
}

fn warn_missing_watch_paths<W: Write>(
    paths: &[PathBuf],
    snapshot: &[Option<(u64, u64)>],
    err_out: &mut W,
) {
    for (path, id) in paths.iter().zip(snapshot.iter()) {
        if id.is_none() {
            let _ = writeln!(
                err_out,
                "tern-interact-tsp: warning: --watch path does not exist at startup: {}",
                path.display()
            );
        }
    }
}

fn watch_paths_changed(paths: &[PathBuf], prev: &[Option<(u64, u64)>]) -> bool {
    paths.iter().zip(prev.iter()).any(|(path, old_id)| {
        let cur = path_identity(path);
        // Only trigger reload when the new target exists and differs from the previous target,
        // avoiding transient ENOENT during non-atomic swaps.
        cur.is_some() && cur != *old_id
    })
}

fn read_line_retry_eintr<R: BufRead>(reader: &mut R, buf: &mut String) -> io::Result<usize> {
    buf.clear();
    loop {
        match reader.read_line(buf) {
            Ok(n) => return Ok(n),
            Err(ref e) if e.kind() == io::ErrorKind::Interrupted => continue,
            Err(e) => return Err(e),
        }
    }
}

enum SupervisorEvent {
    ParentLine(String),
    ParentEof,
    ChildLine { gen: u64, line: String },
    ChildEof { gen: u64 },
}

struct ChildHandle {
    gen: u64,
    process: Child,
    stdin: Option<ChildStdin>,
    reader_thread: Option<JoinHandle<()>>,
    graceful_timeout: Duration,
    reaped: bool,
}

impl Drop for ChildHandle {
    fn drop(&mut self) {
        shutdown_child(self, self.graceful_timeout);
    }
}

fn check_nix_store_canonical_and_uid(
    original: &Path,
    canonical: &Path,
    uid: u32,
    label: &str,
) -> Result<(), String> {
    let canon_str = canonical.to_string_lossy();
    if !canon_str.starts_with("/nix/store/") || canon_str.len() <= "/nix/store/".len() {
        return Err(format!(
            "--require-nix-store: refusing {label} `{}` (canonical `{}`) outside /nix/store/",
            original.display(),
            canonical.display()
        ));
    }
    if uid != 0 {
        return Err(format!(
            "--require-nix-store: refusing {label} `{}` (canonical `{}`) owned by uid {uid} (must be uid 0)",
            original.display(),
            canonical.display()
        ));
    }
    Ok(())
}

fn validate_nix_store_path(path: &Path, label: &str) -> Result<PathBuf, io::Error> {
    let canonical = fs::canonicalize(path)?;
    let meta = fs::metadata(&canonical)?;
    check_nix_store_canonical_and_uid(path, &canonical, meta.uid(), label)
        .map_err(|msg| io::Error::new(io::ErrorKind::PermissionDenied, msg))?;
    Ok(canonical)
}

fn validate_nix_store_targets(
    child_cmd: &[String],
    watch_paths: &[PathBuf],
) -> Result<PathBuf, io::Error> {
    let canonical_cmd = validate_nix_store_path(Path::new(&child_cmd[0]), "child command")?;
    for wp in watch_paths {
        if fs::symlink_metadata(wp).is_ok() {
            validate_nix_store_path(wp, "--watch path")?;
        }
    }
    Ok(canonical_cmd)
}

fn spawn_child_raw(
    child_cmd: &[String],
    watch_paths: &[PathBuf],
    require_nix_store: bool,
) -> Result<(Child, ChildStdin, BufReader<std::process::ChildStdout>), String> {
    if child_cmd.is_empty() {
        return Err("stdio-supervisor requires a child command after `--`".to_string());
    }
    let mut spawned: Option<Child> = None;
    let mut last_err: Option<io::Error> = None;
    for attempt in 0..=SPAWN_ENOENT_MAX_RETRIES {
        let exec_program: PathBuf = if require_nix_store {
            match validate_nix_store_targets(child_cmd, watch_paths) {
                Ok(canonical) => canonical,
                Err(e)
                    if e.kind() == io::ErrorKind::NotFound
                        && attempt < SPAWN_ENOENT_MAX_RETRIES =>
                {
                    last_err = Some(e);
                    thread::sleep(SPAWN_ENOENT_RETRY_DELAY);
                    continue;
                }
                Err(e) => {
                    return Err(format!("spawn {}: {e}", child_cmd[0]));
                }
            }
        } else {
            PathBuf::from(&child_cmd[0])
        };
        let mut cmd = Command::new(&exec_program);
        cmd.args(&child_cmd[1..])
            .env_remove("TYLER_VAULT_CTL_BIN")
            .env_remove("PI_ELEVATE_ASKPASS")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .process_group(0);
        #[cfg(target_os = "linux")]
        {
            let parent_pid = unsafe { libc::getpid() };
            // SAFETY: closure invokes only async-signal-safe syscalls (`prctl`, `getppid`, `raise`).
            unsafe {
                cmd.pre_exec(move || {
                    if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGTERM) != 0 {
                        return Err(io::Error::last_os_error());
                    }
                    if libc::getppid() != parent_pid {
                        libc::raise(libc::SIGTERM);
                    }
                    Ok(())
                });
            }
        }
        match cmd.spawn() {
            Ok(p) => {
                spawned = Some(p);
                break;
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound && attempt < SPAWN_ENOENT_MAX_RETRIES => {
                last_err = Some(e);
                thread::sleep(SPAWN_ENOENT_RETRY_DELAY);
            }
            Err(e) => {
                last_err = Some(e);
                break;
            }
        }
    }
    let mut process = match spawned {
        Some(p) => p,
        None => {
            let e = last_err.expect("spawn failed without error");
            return Err(format!("spawn {}: {e}", child_cmd[0]));
        }
    };
    let stdin = match process.stdin.take() {
        Some(s) => s,
        None => {
            let _ = process.kill();
            let _ = process.wait();
            return Err("child stdin unavailable".to_string());
        }
    };
    let stdout = match process.stdout.take() {
        Some(s) => s,
        None => {
            drop(stdin);
            let _ = process.kill();
            let _ = process.wait();
            return Err("child stdout unavailable".to_string());
        }
    };
    Ok((process, stdin, BufReader::new(stdout)))
}

fn spawn_child_reader(
    gen: u64,
    mut reader: BufReader<std::process::ChildStdout>,
    tx: mpsc::Sender<SupervisorEvent>,
) -> JoinHandle<()> {
    thread::spawn(move || {
        let mut line = String::new();
        loop {
            match read_line_retry_eintr(&mut reader, &mut line) {
                Ok(0) | Err(_) => {
                    let _ = tx.send(SupervisorEvent::ChildEof { gen });
                    break;
                }
                Ok(_) => {
                    let trimmed = line.trim_end_matches(['\r', '\n']).to_string();
                    if tx.send(SupervisorEvent::ChildLine { gen, line: trimmed }).is_err() {
                        break;
                    }
                }
            }
        }
    })
}

fn wait_for_exit(process: &mut Child, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    loop {
        match process.try_wait() {
            Ok(Some(_)) => return true,
            Ok(None) => {
                if Instant::now() >= deadline {
                    return false;
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(_) => return true,
        }
    }
}

fn shutdown_child(child: &mut ChildHandle, graceful_timeout: Duration) {
    // 1. Drop old child stdin and wait up to `graceful_timeout` (2s).
    drop(child.stdin.take());
    if !child.reaped {
        if !wait_for_exit(&mut child.process, graceful_timeout) {
            // 2. Send SIGTERM to the child's process group (and direct pid) and wait.
            let pid = child.process.id() as libc::pid_t;
            // SAFETY: `pid` is the leader of the process group we created with `process_group(0)`
            // and has not yet been reaped.
            unsafe {
                libc::kill(-pid, libc::SIGTERM);
            }
            if !wait_for_exit(&mut child.process, graceful_timeout) {
                unsafe {
                    libc::kill(-pid, libc::SIGKILL);
                }
                let _ = child.process.kill();
                let _ = child.process.wait();
            }
        }
        child.reaped = true;
    }
    // Detach old reader thread so a grandchild that escaped the process group cannot deadlock reload;
    // any stale events carry `gen != child.gen` and are ignored.
    let _ = child.reader_thread.take();
}

fn write_line_flush<W: Write>(w: &mut W, line: &str) -> Result<(), String> {
    writeln!(w, "{line}").map_err(|e| format!("write line: {e}"))?;
    w.flush().map_err(|e| format!("flush: {e}"))
}

fn check_reload_triggers(
    reload_pending: &mut bool,
    reload_pending_since: &mut Option<Instant>,
    watch_paths: &[PathBuf],
    watch_snapshot: &[Option<(u64, u64)>],
    custom_sighup: Option<&Arc<AtomicBool>>,
) -> bool {
    let sighup_fired = match custom_sighup {
        Some(flag) => flag.swap(false, Ordering::SeqCst),
        None => SIGHUP_PENDING.swap(false, Ordering::SeqCst),
    };
    if sighup_fired || watch_paths_changed(watch_paths, watch_snapshot) {
        if !*reload_pending {
            *reload_pending_since = Some(Instant::now());
        }
        *reload_pending = true;
    }
    *reload_pending
}

fn forward_parent_line(
    line: &str,
    child: &mut ChildHandle,
    cached_init_params: &mut Option<Value>,
    cached_initialized_line: &mut Option<String>,
    in_flight_ids: &mut HashMap<String, Value>,
) -> Result<(), String> {
    if let Ok(val) = serde_json::from_str::<Value>(line) {
        let is_single_obj = val.is_object();
        for_each_jsonrpc_message(&val, |msg| {
            let method = msg.get("method").and_then(|v| v.as_str());
            if method == Some("initialize") {
                let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));
                *cached_init_params = Some(params);
            } else if method == Some("notifications/initialized") {
                if is_single_obj {
                    *cached_initialized_line = Some(line.to_string());
                } else if let Ok(single) = serde_json::to_string(msg) {
                    *cached_initialized_line = Some(single);
                }
            }
            if method.is_some() {
                if let Some(id_val) = msg.get("id") {
                    if let Some(id_k) = id_key(id_val) {
                        in_flight_ids.insert(id_k, id_val.clone());
                    }
                }
            }
        });
    }
    let Some(stdin) = child.stdin.as_mut() else {
        return Err("child stdin closed".to_string());
    };
    write_line_flush(stdin, line)
}

enum InitReplayEvent {
    OtherLine(String),
    InitResponse {
        line: String,
        reader: BufReader<std::process::ChildStdout>,
    },
    Eof,
    Err(String),
}

#[allow(clippy::too_many_arguments)]
fn perform_reload<W: Write>(
    child: &mut ChildHandle,
    watch_paths: &[PathBuf],
    watch_snapshot: &mut Vec<Option<(u64, u64)>>,
    reload_pending: &mut bool,
    reload_pending_since: &mut Option<Instant>,
    custom_sighup: Option<&Arc<AtomicBool>>,
    child_cmd: &[String],
    cached_init_params: &Option<Value>,
    cached_initialized_line: &Option<String>,
    client_out: &mut W,
    tx: &mpsc::Sender<SupervisorEvent>,
    config: &SupervisorConfig,
) -> Result<(), String> {
    // 1. Drop old child stdin and wait up to 2s (then SIGTERM + wait).
    shutdown_child(child, config.graceful_timeout);

    // Refresh watch snapshot and coalesce any pending SIGHUP right before spawning v2 so
    // symlink-flip + SIGHUP pairs do not trigger a redundant double reload.
    *watch_snapshot = refresh_watch_snapshot(watch_paths, watch_snapshot);
    match custom_sighup {
        Some(flag) => flag.store(false, Ordering::SeqCst),
        None => SIGHUP_PENDING.store(false, Ordering::SeqCst),
    }
    *reload_pending = false;
    *reload_pending_since = None;

    // 2. Spawn new `<cmd> [args...]` and immediately wrap in `ChildHandle` guard so any early `?`
    // kills and reaps v2 and its process group instead of leaking it.
    let next_gen = child.gen + 1;
    let (process, new_stdin, new_reader) =
        spawn_child_raw(child_cmd, watch_paths, config.require_nix_store)?;
    let mut new_child = ChildHandle {
        gen: next_gen,
        process,
        stdin: Some(new_stdin),
        reader_thread: None,
        graceful_timeout: config.graceful_timeout,
        reaped: false,
    };

    // 3. Replay `initialize` with synthetic id `"__tyler_reload_init__"` and consume its single response
    // under a bounded timeout.
    let final_reader = if let Some(init_params) = cached_init_params {
        let init_req = json!({
            "jsonrpc": "2.0",
            "id": RELOAD_INIT_ID,
            "method": "initialize",
            "params": init_params,
        });
        let init_line = serde_json::to_string(&init_req)
            .map_err(|e| format!("encode replay initialize: {e}"))?;
        let new_stdin_ref = new_child
            .stdin
            .as_mut()
            .ok_or_else(|| "reloaded child stdin unavailable".to_string())?;
        write_line_flush(new_stdin_ref, &init_line)?;

        let (init_tx, init_rx) = mpsc::channel::<InitReplayEvent>();
        let mut helper_reader = new_reader;
        thread::spawn(move || {
            let mut buf = String::new();
            loop {
                match read_line_retry_eintr(&mut helper_reader, &mut buf) {
                    Ok(0) => {
                        let _ = init_tx.send(InitReplayEvent::Eof);
                        break;
                    }
                    Err(e) => {
                        let _ = init_tx.send(InitReplayEvent::Err(e.to_string()));
                        break;
                    }
                    Ok(_) => {
                        let trimmed = buf.trim_end_matches(['\r', '\n']);
                        if trimmed.is_empty() {
                            continue;
                        }
                        if let Ok(msg) = serde_json::from_str::<Value>(trimmed) {
                            let is_synthetic_resp = msg.get("method").is_none()
                                && msg.get("id").and_then(|v| v.as_str()) == Some(RELOAD_INIT_ID);
                            if is_synthetic_resp {
                                let _ = init_tx.send(InitReplayEvent::InitResponse {
                                    line: trimmed.to_string(),
                                    reader: helper_reader,
                                });
                                break;
                            }
                        }
                        if init_tx
                            .send(InitReplayEvent::OtherLine(trimmed.to_string()))
                            .is_err()
                        {
                            break;
                        }
                    }
                }
            }
        });

        let deadline = Instant::now() + config.init_replay_timeout;
        let returned_reader = loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            if remaining.is_zero() {
                return Err("timed out waiting for reloaded child initialize response".to_string());
            }
            match init_rx.recv_timeout(remaining) {
                Ok(InitReplayEvent::OtherLine(trimmed)) => {
                    // Never swallow unrelated responses or server notifications.
                    write_line_flush(client_out, &trimmed)?;
                }
                Ok(InitReplayEvent::InitResponse { line, reader }) => {
                    if let Ok(msg) = serde_json::from_str::<Value>(&line) {
                        if msg.get("error").is_some() {
                            return Err(format!(
                                "reloaded child returned error for initialize: {}",
                                msg["error"]
                            ));
                        }
                    }
                    break reader;
                }
                Ok(InitReplayEvent::Eof) | Err(mpsc::RecvTimeoutError::Disconnected) => {
                    return Err("reloaded child exited before answering initialize".to_string());
                }
                Ok(InitReplayEvent::Err(e)) => {
                    return Err(format!("read replay initialize response: {e}"));
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {
                    return Err(
                        "timed out waiting for reloaded child initialize response".to_string()
                    );
                }
            }
        };

        // 4. Replay `notifications/initialized` only if the client actually sent it.
        if let Some(init_notif) = cached_initialized_line {
            let new_stdin_ref = new_child
                .stdin
                .as_mut()
                .ok_or_else(|| "reloaded child stdin unavailable".to_string())?;
            write_line_flush(new_stdin_ref, init_notif)?;
        }

        // 5. Emit `notifications/tools/list_changed` to parent stdout.
        write_line_flush(
            client_out,
            r#"{"jsonrpc":"2.0","method":"notifications/tools/list_changed"}"#,
        )?;
        returned_reader
    } else {
        new_reader
    };

    let reader_thread = spawn_child_reader(next_gen, final_reader, tx.clone());
    new_child.reader_thread = Some(reader_thread);
    *child = new_child;
    Ok(())
}

/// Zero-drop stdio JSON-RPC MCP supervisor with SIGHUP and watch-path hot-reload.
pub fn run_stdio_supervisor(
    watch_paths: &[PathBuf],
    child_cmd: &[String],
    require_nix_store: bool,
) -> Result<(), String> {
    install_signal_handlers();
    let stdin = io::stdin();
    let stdout = io::stdout();
    let config = SupervisorConfig {
        require_nix_store,
        ..SupervisorConfig::default()
    };
    run_stdio_supervisor_with_config(
        watch_paths,
        child_cmd,
        BufReader::new(stdin),
        stdout,
        None,
        None,
        config,
    )
}

#[cfg(test)]
fn run_stdio_supervisor_with_io<R, W>(
    watch_paths: &[PathBuf],
    child_cmd: &[String],
    client_in: R,
    client_out: W,
    custom_sighup: Option<Arc<AtomicBool>>,
    graceful_timeout: Duration,
) -> Result<(), String>
where
    R: BufRead + Send + 'static,
    W: Write,
{
    let config = SupervisorConfig {
        graceful_timeout,
        ..SupervisorConfig::default()
    };
    run_stdio_supervisor_with_config(
        watch_paths,
        child_cmd,
        client_in,
        client_out,
        custom_sighup,
        None,
        config,
    )
}

fn drain_queued_parent_lines(
    queued_parent_lines: &mut VecDeque<String>,
    queued_parent_bytes: &mut usize,
    child: &mut ChildHandle,
    cached_init_params: &mut Option<Value>,
    cached_initialized_line: &mut Option<String>,
    in_flight_ids: &mut HashMap<String, Value>,
) -> Result<(), String> {
    while let Some(queued) = queued_parent_lines.pop_front() {
        *queued_parent_bytes = queued_parent_bytes.saturating_sub(queued.len());
        forward_parent_line(
            &queued,
            child,
            cached_init_params,
            cached_initialized_line,
            in_flight_ids,
        )?;
    }
    Ok(())
}

fn run_stdio_supervisor_with_config<R, W>(
    watch_paths: &[PathBuf],
    child_cmd: &[String],
    mut client_in: R,
    mut client_out: W,
    custom_sighup: Option<Arc<AtomicBool>>,
    custom_terminate: Option<Arc<AtomicBool>>,
    config: SupervisorConfig,
) -> Result<(), String>
where
    R: BufRead + Send + 'static,
    W: Write,
{
    if child_cmd.is_empty() {
        return Err("stdio-supervisor requires a child command after `--`".to_string());
    }

    let mut watch_snapshot = snapshot_watch_paths(watch_paths);
    warn_missing_watch_paths(watch_paths, &watch_snapshot, &mut io::stderr());
    let (tx, rx) = mpsc::channel::<SupervisorEvent>();

    let (process, stdin, reader) =
        spawn_child_raw(child_cmd, watch_paths, config.require_nix_store)?;
    let reader_thread = spawn_child_reader(0, reader, tx.clone());
    let mut child = ChildHandle {
        gen: 0,
        process,
        stdin: Some(stdin),
        reader_thread: Some(reader_thread),
        graceful_timeout: config.graceful_timeout,
        reaped: false,
    };

    let parent_tx = tx.clone();
    let _parent_reader = thread::spawn(move || {
        let mut line = String::new();
        loop {
            match read_line_retry_eintr(&mut client_in, &mut line) {
                Ok(0) | Err(_) => {
                    let _ = parent_tx.send(SupervisorEvent::ParentEof);
                    break;
                }
                Ok(_) => {
                    let trimmed = line.trim_end_matches(['\r', '\n']).to_string();
                    if parent_tx.send(SupervisorEvent::ParentLine(trimmed)).is_err() {
                        break;
                    }
                }
            }
        }
    });

    let mut cached_init_params: Option<Value> = None;
    let mut cached_initialized_line: Option<String> = None;
    let mut in_flight_ids: HashMap<String, Value> = HashMap::new();
    let mut queued_parent_lines: VecDeque<String> = VecDeque::new();
    let mut queued_parent_bytes: usize = 0;
    let mut reload_pending = false;
    let mut reload_pending_since: Option<Instant> = None;
    let mut parent_eof = false;

    loop {
        if is_terminate_pending(custom_terminate.as_ref()) {
            for queued in queued_parent_lines.drain(..) {
                collect_request_ids(&queued, &mut in_flight_ids);
            }
            emit_internal_errors(&mut client_out, &mut in_flight_ids, "supervisor terminated");
            shutdown_child(&mut child, config.graceful_timeout);
            return Ok(());
        }

        let ev = match rx.recv_timeout(IDLE_POLL_INTERVAL) {
            Ok(ev) => Some(ev),
            Err(mpsc::RecvTimeoutError::Timeout) => None,
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        };

        let mut handle_child_exit_now = false;

        match ev {
            None => {
                // Idle tick: poll child process directly so child death with a grandchild holding
                // stdout open never hangs or leaves a zombie.
                match child.process.try_wait() {
                    Ok(Some(_)) | Err(_) => {
                        child.reaped = true;
                        handle_child_exit_now = true;
                    }
                    Ok(None) => {}
                }

                if !handle_child_exit_now && (!parent_eof || !queued_parent_lines.is_empty()) {
                    check_reload_triggers(
                        &mut reload_pending,
                        &mut reload_pending_since,
                        watch_paths,
                        &watch_snapshot,
                        custom_sighup.as_ref(),
                    );
                    let drain_timed_out = reload_pending
                        && !in_flight_ids.is_empty()
                        && reload_pending_since
                            .is_some_and(|t| t.elapsed() >= config.max_drain_timeout);
                    if drain_timed_out {
                        emit_internal_errors(
                            &mut client_out,
                            &mut in_flight_ids,
                            "reload drain timeout exceeded; terminating old child",
                        );
                        if cached_init_params.is_some() {
                            perform_reload(
                                &mut child,
                                watch_paths,
                                &mut watch_snapshot,
                                &mut reload_pending,
                                &mut reload_pending_since,
                                custom_sighup.as_ref(),
                                child_cmd,
                                &cached_init_params,
                                &cached_initialized_line,
                                &mut client_out,
                                &tx,
                                &config,
                            )?;
                            drain_queued_parent_lines(
                                &mut queued_parent_lines,
                                &mut queued_parent_bytes,
                                &mut child,
                                &mut cached_init_params,
                                &mut cached_initialized_line,
                                &mut in_flight_ids,
                            )?;
                            if parent_eof {
                                if in_flight_ids.is_empty() {
                                    shutdown_child(&mut child, config.graceful_timeout);
                                    return Ok(());
                                } else {
                                    drop(child.stdin.take());
                                }
                            }
                        } else {
                            for queued in queued_parent_lines.drain(..) {
                                collect_request_ids(&queued, &mut in_flight_ids);
                            }
                            emit_internal_errors(
                                &mut client_out,
                                &mut in_flight_ids,
                                "reload drain timeout exceeded before initialize completed",
                            );
                            shutdown_child(&mut child, config.graceful_timeout);
                            return Err(
                                "reload drain timeout exceeded before initialize completed"
                                    .to_string(),
                            );
                        }
                    } else if reload_pending
                        && in_flight_ids.is_empty()
                        && cached_init_params.is_some()
                    {
                        perform_reload(
                            &mut child,
                            watch_paths,
                            &mut watch_snapshot,
                            &mut reload_pending,
                            &mut reload_pending_since,
                            custom_sighup.as_ref(),
                            child_cmd,
                            &cached_init_params,
                            &cached_initialized_line,
                            &mut client_out,
                            &tx,
                            &config,
                        )?;
                        drain_queued_parent_lines(
                            &mut queued_parent_lines,
                            &mut queued_parent_bytes,
                            &mut child,
                            &mut cached_init_params,
                            &mut cached_initialized_line,
                            &mut in_flight_ids,
                        )?;
                        if parent_eof {
                            if in_flight_ids.is_empty() {
                                shutdown_child(&mut child, config.graceful_timeout);
                                return Ok(());
                            } else {
                                drop(child.stdin.take());
                            }
                        }
                    }
                }
            }
            Some(SupervisorEvent::ParentLine(line)) => {
                if line.trim().is_empty() {
                    continue;
                }
                check_reload_triggers(
                    &mut reload_pending,
                    &mut reload_pending_since,
                    watch_paths,
                    &watch_snapshot,
                    custom_sighup.as_ref(),
                );
                if reload_pending {
                    if in_flight_ids.is_empty() {
                        perform_reload(
                            &mut child,
                            watch_paths,
                            &mut watch_snapshot,
                            &mut reload_pending,
                            &mut reload_pending_since,
                            custom_sighup.as_ref(),
                            child_cmd,
                            &cached_init_params,
                            &cached_initialized_line,
                            &mut client_out,
                            &tx,
                            &config,
                        )?;
                        drain_queued_parent_lines(
                            &mut queued_parent_lines,
                            &mut queued_parent_bytes,
                            &mut child,
                            &mut cached_init_params,
                            &mut cached_initialized_line,
                            &mut in_flight_ids,
                        )?;
                        forward_parent_line(
                            &line,
                            &mut child,
                            &mut cached_init_params,
                            &mut cached_initialized_line,
                            &mut in_flight_ids,
                        )?;
                    } else if should_bypass_reload_queue(&line, &in_flight_ids) {
                        // Forward client responses and in-flight cancellation notifications directly to v1.
                        forward_parent_line(
                            &line,
                            &mut child,
                            &mut cached_init_params,
                            &mut cached_initialized_line,
                            &mut in_flight_ids,
                        )?;
                    } else if reload_pending_since
                        .is_some_and(|t| t.elapsed() >= config.max_drain_timeout)
                    {
                        emit_internal_errors(
                            &mut client_out,
                            &mut in_flight_ids,
                            "reload drain timeout exceeded; terminating old child",
                        );
                        if cached_init_params.is_some() {
                            perform_reload(
                                &mut child,
                                watch_paths,
                                &mut watch_snapshot,
                                &mut reload_pending,
                                &mut reload_pending_since,
                                custom_sighup.as_ref(),
                                child_cmd,
                                &cached_init_params,
                                &cached_initialized_line,
                                &mut client_out,
                                &tx,
                                &config,
                            )?;
                            drain_queued_parent_lines(
                                &mut queued_parent_lines,
                                &mut queued_parent_bytes,
                                &mut child,
                                &mut cached_init_params,
                                &mut cached_initialized_line,
                                &mut in_flight_ids,
                            )?;
                            forward_parent_line(
                                &line,
                                &mut child,
                                &mut cached_init_params,
                                &mut cached_initialized_line,
                                &mut in_flight_ids,
                            )?;
                        } else {
                            for queued in queued_parent_lines.drain(..) {
                                collect_request_ids(&queued, &mut in_flight_ids);
                            }
                            collect_request_ids(&line, &mut in_flight_ids);
                            emit_internal_errors(
                                &mut client_out,
                                &mut in_flight_ids,
                                "reload drain timeout exceeded before initialize completed",
                            );
                            shutdown_child(&mut child, config.graceful_timeout);
                            return Err(
                                "reload drain timeout exceeded before initialize completed"
                                    .to_string(),
                            );
                        }
                    } else if queued_parent_lines.len() >= config.max_queued_lines
                        || queued_parent_bytes.saturating_add(line.len()) > config.max_queued_bytes
                    {
                        for queued in queued_parent_lines.drain(..) {
                            collect_request_ids(&queued, &mut in_flight_ids);
                        }
                        collect_request_ids(&line, &mut in_flight_ids);
                        emit_internal_errors(
                            &mut client_out,
                            &mut in_flight_ids,
                            "reload queue limit exceeded",
                        );
                        shutdown_child(&mut child, config.graceful_timeout);
                        return Err("reload queue limit exceeded".to_string());
                    } else {
                        // Hold new requests until in-flight calls drain and child reloads.
                        queued_parent_bytes = queued_parent_bytes.saturating_add(line.len());
                        queued_parent_lines.push_back(line);
                    }
                } else {
                    forward_parent_line(
                        &line,
                        &mut child,
                        &mut cached_init_params,
                        &mut cached_initialized_line,
                        &mut in_flight_ids,
                    )?;
                }
            }
            Some(SupervisorEvent::ParentEof) => {
                parent_eof = true;
                if queued_parent_lines.is_empty() {
                    if in_flight_ids.is_empty() {
                        shutdown_child(&mut child, config.graceful_timeout);
                        return Ok(());
                    } else {
                        // Signal EOF to child so it finishes in-flight responses and exits cleanly.
                        drop(child.stdin.take());
                    }
                }
            }
            Some(SupervisorEvent::ChildLine { gen, line }) => {
                if gen != child.gen {
                    continue;
                }
                if !line.trim().is_empty() {
                    write_line_flush(&mut client_out, &line)?;
                    if let Ok(val) = serde_json::from_str::<Value>(&line) {
                        for_each_jsonrpc_message(&val, |msg| {
                            if msg.get("method").is_none() {
                                if let Some(id_k) = msg.get("id").and_then(id_key) {
                                    in_flight_ids.remove(&id_k);
                                }
                            }
                        });
                    }
                }

                if in_flight_ids.is_empty() {
                    check_reload_triggers(
                        &mut reload_pending,
                        &mut reload_pending_since,
                        watch_paths,
                        &watch_snapshot,
                        custom_sighup.as_ref(),
                    );
                    if reload_pending && (!parent_eof || !queued_parent_lines.is_empty()) {
                        perform_reload(
                            &mut child,
                            watch_paths,
                            &mut watch_snapshot,
                            &mut reload_pending,
                            &mut reload_pending_since,
                            custom_sighup.as_ref(),
                            child_cmd,
                            &cached_init_params,
                            &cached_initialized_line,
                            &mut client_out,
                            &tx,
                            &config,
                        )?;
                        drain_queued_parent_lines(
                            &mut queued_parent_lines,
                            &mut queued_parent_bytes,
                            &mut child,
                            &mut cached_init_params,
                            &mut cached_initialized_line,
                            &mut in_flight_ids,
                        )?;
                        if parent_eof {
                            if in_flight_ids.is_empty() {
                                shutdown_child(&mut child, config.graceful_timeout);
                                return Ok(());
                            } else {
                                drop(child.stdin.take());
                            }
                        }
                    } else if parent_eof && queued_parent_lines.is_empty() {
                        shutdown_child(&mut child, config.graceful_timeout);
                        return Ok(());
                    }
                }
            }
            Some(SupervisorEvent::ChildEof { gen }) => {
                if gen != child.gen {
                    continue;
                }
                handle_child_exit_now = true;
            }
        }

        if handle_child_exit_now {
            if parent_eof && queued_parent_lines.is_empty() && in_flight_ids.is_empty() {
                shutdown_child(&mut child, config.graceful_timeout);
                return Ok(());
            }
            check_reload_triggers(
                &mut reload_pending,
                &mut reload_pending_since,
                watch_paths,
                &watch_snapshot,
                custom_sighup.as_ref(),
            );
            if reload_pending
                && in_flight_ids.is_empty()
                && (!parent_eof || !queued_parent_lines.is_empty())
            {
                perform_reload(
                    &mut child,
                    watch_paths,
                    &mut watch_snapshot,
                    &mut reload_pending,
                    &mut reload_pending_since,
                    custom_sighup.as_ref(),
                    child_cmd,
                    &cached_init_params,
                    &cached_initialized_line,
                    &mut client_out,
                    &tx,
                    &config,
                )?;
                drain_queued_parent_lines(
                    &mut queued_parent_lines,
                    &mut queued_parent_bytes,
                    &mut child,
                    &mut cached_init_params,
                    &mut cached_initialized_line,
                    &mut in_flight_ids,
                )?;
                if parent_eof {
                    if in_flight_ids.is_empty() {
                        shutdown_child(&mut child, config.graceful_timeout);
                        return Ok(());
                    } else {
                        drop(child.stdin.take());
                    }
                }
            } else {
                for queued in queued_parent_lines.drain(..) {
                    collect_request_ids(&queued, &mut in_flight_ids);
                }
                let had_in_flight = !in_flight_ids.is_empty();
                emit_internal_errors(
                    &mut client_out,
                    &mut in_flight_ids,
                    "child process exited unexpectedly",
                );
                shutdown_child(&mut child, config.graceful_timeout);
                if had_in_flight {
                    return Err("child exited while requests were still in flight".to_string());
                }
                return Err("child exited unexpectedly".to_string());
            }
        }
    }

    shutdown_child(&mut child, config.graceful_timeout);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::secret::random_hex;
    use std::net::Shutdown;
    use std::os::unix::fs::{symlink, PermissionsExt};
    use std::os::unix::net::UnixStream;

    fn make_temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "tern-supervisor-test-{label}-{}",
            random_hex(6).unwrap()
        ));
        fs::create_dir_all(&dir).unwrap();
        fs::set_permissions(&dir, fs::Permissions::from_mode(0o700)).unwrap();
        dir
    }

    fn write_exec_script(path: &Path, body: &str) {
        fs::write(path, body).unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }

    fn atomic_symlink_flip(target: &Path, link: &Path) {
        let tmp = link.with_extension("tmp-link");
        let _ = fs::remove_file(&tmp);
        symlink(target, &tmp).unwrap();
        fs::rename(&tmp, link).unwrap();
    }

    fn read_json_line(reader: &mut BufReader<UnixStream>) -> Value {
        let mut line = String::new();
        let n = reader.read_line(&mut line).expect("read json line");
        assert!(n > 0, "unexpected EOF while waiting for supervisor output");
        serde_json::from_str(line.trim()).unwrap_or_else(|e| {
            panic!("invalid json line `{}`: {e}", line.trim());
        })
    }

    fn wait_for_file(path: &Path, timeout: Duration) {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if path.exists() {
                return;
            }
            thread::sleep(Duration::from_millis(10));
        }
        panic!("timed out waiting for {}", path.display());
    }

    #[test]
    fn zero_drop_hot_reload_completes_in_flight_v1_replays_init_and_serves_v2() {
        let dir = make_temp_dir("e2e-reload");
        let v1_script = dir.join("server_v1.sh");
        let v2_script = dir.join("server_v2.sh");
        let link_path = dir.join("current_server");
        let inflight_marker = dir.join("v1_inflight");
        let release_file = dir.join("v1_release");
        let v2_log = dir.join("v2_received.log");

        write_exec_script(
            &v1_script,
            &format!(
                r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"jsonrpc":"2.0","id":1,"result":{{"protocolVersion":"2025-03-26","serverInfo":{{"name":"mock","version":"v1"}}}}}}\n'
      ;;
    *'"method":"notifications/initialized"'*)
      ;;
    *'"method":"tools/call"'*)
      : > '{inflight}'
      while [ ! -f '{release}' ]; do
        sleep 0.02
      done
      printf '{{"jsonrpc":"2.0","id":2,"result":{{"content":[{{"type":"text","text":"served-by-v1"}}],"isError":false}}}}\n'
      ;;
  esac
done
"#,
                inflight = inflight_marker.display(),
                release = release_file.display()
            ),
        );

        write_exec_script(
            &v2_script,
            &format!(
                r#"#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> '{log}'
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"jsonrpc":"2.0","id":"__tyler_reload_init__","result":{{"protocolVersion":"2025-03-26","serverInfo":{{"name":"mock","version":"v2"}}}}}}\n'
      ;;
    *'"method":"notifications/initialized"'*)
      ;;
    *'"method":"tools/call"'*)
      printf '{{"jsonrpc":"2.0","id":3,"result":{{"content":[{{"type":"text","text":"served-by-v2"}}],"isError":false}}}}\n'
      ;;
  esac
done
"#,
                log = v2_log.display()
            ),
        );

        symlink(&v1_script, &link_path).unwrap();

        let (parent_sock, sup_sock) = UnixStream::pair().unwrap();
        parent_sock
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut parent_reader = BufReader::new(parent_sock.try_clone().unwrap());
        let mut parent_writer = parent_sock;

        let sighup_flag = Arc::new(AtomicBool::new(false));
        let sup_sighup = Arc::clone(&sighup_flag);
        let watch_paths = vec![link_path.clone()];
        let child_cmd = vec![link_path.to_string_lossy().to_string()];

        let sup_handle = thread::spawn(move || {
            let sup_in = BufReader::new(sup_sock.try_clone().unwrap());
            run_stdio_supervisor_with_io(
                &watch_paths,
                &child_cmd,
                sup_in,
                sup_sock,
                Some(sup_sighup),
                Duration::from_secs(2),
            )
        });

        // 1. Complete initialize + notifications/initialized on v1.
        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","clientInfo":{"name":"test-client","version":"1.0"}}}"#,
        )
        .unwrap();
        let init_resp = read_json_line(&mut parent_reader);
        assert_eq!(init_resp["id"], json!(1));
        assert_eq!(init_resp["result"]["serverInfo"]["version"], json!("v1"));

        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
        )
        .unwrap();

        // 2. Start in-flight tools/call on v1 and wait until v1 is actively holding it.
        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"echo","arguments":{"n":1}}}"#,
        )
        .unwrap();
        wait_for_file(&inflight_marker, Duration::from_secs(3));

        // 3. Flip --watch symlink to v2 AND trigger SIGHUP while id 2 is in-flight.
        atomic_symlink_flip(&v2_script, &link_path);
        sighup_flag.store(true, Ordering::SeqCst);

        // Give the supervisor loop multiple ticks to prove it does NOT prematurely kill v1.
        thread::sleep(Duration::from_millis(120));
        assert!(
            !v2_log.exists(),
            "v2 must NOT be spawned while v1 still has an in-flight call"
        );

        // 4. Release v1 so id 2 finishes cleanly.
        fs::write(&release_file, b"go\n").unwrap();

        let call1_resp = read_json_line(&mut parent_reader);
        assert_eq!(call1_resp["id"], json!(2));
        assert_eq!(
            call1_resp["result"]["content"][0]["text"],
            json!("served-by-v1")
        );

        // 5. Parent receives notifications/tools/list_changed (and synthetic init response was swallowed).
        let list_changed = read_json_line(&mut parent_reader);
        assert_eq!(
            list_changed,
            json!({"jsonrpc": "2.0", "method": "notifications/tools/list_changed"})
        );

        // 6. Next tools/call (id 3) is served by v2.
        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"echo","arguments":{"n":2}}}"#,
        )
        .unwrap();
        let call2_resp = read_json_line(&mut parent_reader);
        assert_eq!(call2_resp["id"], json!(3));
        assert_eq!(
            call2_resp["result"]["content"][0]["text"],
            json!("served-by-v2")
        );

        // 7. Close parent stdin -> supervisor exits cleanly.
        parent_writer.shutdown(Shutdown::Write).unwrap();
        sup_handle.join().unwrap().unwrap();

        // Verify v2 received replayed initialize (with synthetic id & cached params) + notifications/initialized + tools/call.
        let v2_lines: Vec<Value> = fs::read_to_string(&v2_log)
            .unwrap()
            .lines()
            .filter(|l| !l.trim().is_empty())
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(v2_lines.len(), 3, "v2 log: {v2_lines:?}");
        assert_eq!(v2_lines[0]["id"], json!(RELOAD_INIT_ID));
        assert_eq!(v2_lines[0]["method"], json!("initialize"));
        assert_eq!(
            v2_lines[0]["params"]["clientInfo"]["name"],
            json!("test-client")
        );
        assert_eq!(v2_lines[1]["method"], json!("notifications/initialized"));
        assert_eq!(v2_lines[2]["id"], json!(3));
        assert_eq!(v2_lines[2]["method"], json!("tools/call"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn symlink_flip_alone_queues_new_request_during_drain_and_forwards_to_v2() {
        let dir = make_temp_dir("symlink-queue");
        let v1_script = dir.join("server_v1.sh");
        let v2_script = dir.join("server_v2.sh");
        let link_path = dir.join("current_server");
        let inflight_marker = dir.join("v1_inflight");
        let release_file = dir.join("v1_release");

        write_exec_script(
            &v1_script,
            &format!(
                r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"jsonrpc":"2.0","id":1,"result":{{"serverInfo":{{"version":"v1"}}}}}}\n'
      ;;
    *'"id":2'*)
      : > '{inflight}'
      while [ ! -f '{release}' ]; do
        sleep 0.02
      done
      printf '{{"jsonrpc":"2.0","id":2,"result":{{"content":[{{"type":"text","text":"v1-done"}}]}}}}\n'
      ;;
    *'"id":3'*)
      printf '{{"jsonrpc":"2.0","id":3,"result":{{"content":[{{"type":"text","text":"WRONG_V1"}}]}}}}\n'
      ;;
  esac
done
"#,
                inflight = inflight_marker.display(),
                release = release_file.display()
            ),
        );

        write_exec_script(
            &v2_script,
            r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"__tyler_reload_init__","result":{"serverInfo":{"version":"v2"}}}\n'
      ;;
    *'"id":3'*)
      printf '{"jsonrpc":"2.0","id":3,"result":{"content":[{"type":"text","text":"v2-served-queued"}]}}\n'
      ;;
  esac
done
"#,
        );

        symlink(&v1_script, &link_path).unwrap();

        let (parent_sock, sup_sock) = UnixStream::pair().unwrap();
        parent_sock
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut parent_reader = BufReader::new(parent_sock.try_clone().unwrap());
        let mut parent_writer = parent_sock;

        let watch_paths = vec![link_path.clone()];
        let child_cmd = vec![link_path.to_string_lossy().to_string()];
        let sighup_flag = Arc::new(AtomicBool::new(false));

        let sup_handle = thread::spawn(move || {
            let sup_in = BufReader::new(sup_sock.try_clone().unwrap());
            run_stdio_supervisor_with_io(
                &watch_paths,
                &child_cmd,
                sup_in,
                sup_sock,
                Some(sighup_flag),
                Duration::from_secs(2),
            )
        });

        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
        )
        .unwrap();
        let _ = read_json_line(&mut parent_reader);
        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
        )
        .unwrap();

        // Hold id 2 in-flight on v1
        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"a"}}"#,
        )
        .unwrap();
        wait_for_file(&inflight_marker, Duration::from_secs(3));

        // Flip symlink ONLY (no SIGHUP), then immediately send id 3 while id 2 is still in-flight!
        atomic_symlink_flip(&v2_script, &link_path);
        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"b"}}"#,
        )
        .unwrap();

        thread::sleep(Duration::from_millis(80));
        // Release id 2 -> v1 finishes id 2, supervisor reloads to v2, emits list_changed, forwards queued id 3 to v2!
        fs::write(&release_file, b"go\n").unwrap();

        let r2 = read_json_line(&mut parent_reader);
        assert_eq!(r2["id"], json!(2));
        assert_eq!(r2["result"]["content"][0]["text"], json!("v1-done"));

        let notif = read_json_line(&mut parent_reader);
        assert_eq!(
            notif,
            json!({"jsonrpc": "2.0", "method": "notifications/tools/list_changed"})
        );

        let r3 = read_json_line(&mut parent_reader);
        assert_eq!(r3["id"], json!(3));
        assert_eq!(
            r3["result"]["content"][0]["text"],
            json!("v2-served-queued")
        );

        parent_writer.shutdown(Shutdown::Write).unwrap();
        sup_handle.join().unwrap().unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn install_sighup_handler_sets_atomic_flag_on_real_signal() {
        install_sighup_handler();
        SIGHUP_PENDING.store(false, Ordering::SeqCst);
        // SAFETY: sending SIGHUP to self after installing `handle_sighup`.
        unsafe {
            libc::raise(libc::SIGHUP);
        }
        assert!(SIGHUP_PENDING.swap(false, Ordering::SeqCst));
    }

    #[test]
    fn reload_sends_sigterm_if_old_child_ignores_eof_and_forwards_unrelated_notifications() {
        let dir = make_temp_dir("sigterm-notif");
        let v1_script = dir.join("server_v1.sh");
        let v2_script = dir.join("server_v2.sh");
        let link_path = dir.join("current_server");

        // v1 answers initialize, then ignores stdin EOF by sleeping until SIGTERM.
        write_exec_script(
            &v1_script,
            r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":1,"result":{"serverInfo":{"version":"v1"}}}\n'
      ;;
  esac
done
sleep 30
"#,
        );

        // v2 emits an unrelated server notification BEFORE replying to __tyler_reload_init__.
        write_exec_script(
            &v2_script,
            r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","method":"notifications/message","params":{"data":"v2-starting"}}\n'
      printf '{"jsonrpc":"2.0","id":"__tyler_reload_init__","result":{"serverInfo":{"version":"v2"}}}\n'
      ;;
    *'"method":"tools/call"'*)
      printf '{"jsonrpc":"2.0","id":9,"result":{"content":[{"type":"text","text":"v2-ok"}]}}\n'
      ;;
  esac
done
"#,
        );

        symlink(&v1_script, &link_path).unwrap();

        let (parent_sock, sup_sock) = UnixStream::pair().unwrap();
        parent_sock
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut parent_reader = BufReader::new(parent_sock.try_clone().unwrap());
        let mut parent_writer = parent_sock;

        let watch_paths = vec![link_path.clone()];
        let child_cmd = vec![link_path.to_string_lossy().to_string()];
        let sighup_flag = Arc::new(AtomicBool::new(false));
        let sup_sighup = Arc::clone(&sighup_flag);

        let sup_handle = thread::spawn(move || {
            let sup_in = BufReader::new(sup_sock.try_clone().unwrap());
            run_stdio_supervisor_with_io(
                &watch_paths,
                &child_cmd,
                sup_in,
                sup_sock,
                Some(sup_sighup),
                Duration::from_millis(100),
            )
        });

        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
        )
        .unwrap();
        let init_resp = read_json_line(&mut parent_reader);
        assert_eq!(init_resp["id"], json!(1));
        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
        )
        .unwrap();

        atomic_symlink_flip(&v2_script, &link_path);
        sighup_flag.store(true, Ordering::SeqCst);

        // Unrelated notification from v2 must be forwarded, NOT swallowed.
        let notif_msg = read_json_line(&mut parent_reader);
        assert_eq!(notif_msg["method"], json!("notifications/message"));
        assert_eq!(notif_msg["params"]["data"], json!("v2-starting"));

        let list_changed = read_json_line(&mut parent_reader);
        assert_eq!(
            list_changed,
            json!({"jsonrpc": "2.0", "method": "notifications/tools/list_changed"})
        );

        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"ping"}}"#,
        )
        .unwrap();
        let call_resp = read_json_line(&mut parent_reader);
        assert_eq!(call_resp["id"], json!(9));
        assert_eq!(call_resp["result"]["content"][0]["text"], json!("v2-ok"));

        parent_writer.shutdown(Shutdown::Write).unwrap();
        sup_handle.join().unwrap().unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn drain_forwards_client_response_and_inflight_cancellation_directly_to_v1() {
        let dir = make_temp_dir("drain-passthrough");
        let v1_script = dir.join("server_v1.sh");
        let v2_script = dir.join("server_v2.sh");
        let link_path = dir.join("current_server");
        let v1_log = dir.join("v1.log");
        let v2_log = dir.join("v2.log");
        let v1_inflight = dir.join("v1_inflight");

        // v1 holds id 2 until it receives BOTH the client response (id "srv-req-1") AND
        // notifications/cancelled for requestId 2.
        write_exec_script(
            &v1_script,
            &format!(
                r#"#!/bin/sh
got_resp=0
got_cancel=0
while IFS= read -r line; do
  printf '%s\n' "$line" >> '{v1_log}'
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"jsonrpc":"2.0","id":1,"result":{{"serverInfo":{{"version":"v1"}}}}}}\n'
      ;;
    *'"id":2'*)
      : > '{inflight}'
      ;;
    *'"id":"srv-req-1"'*)
      got_resp=1
      ;;
    *'"notifications/cancelled"'*)
      got_cancel=1
      ;;
  esac
  if [ "$got_resp" = "1" ] && [ "$got_cancel" = "1" ]; then
    printf '{{"jsonrpc":"2.0","id":2,"error":{{"code":-32800,"message":"cancelled"}}}}\n'
    got_resp=0
    got_cancel=0
  fi
done
"#,
                v1_log = v1_log.display(),
                inflight = v1_inflight.display()
            ),
        );

        write_exec_script(
            &v2_script,
            &format!(
                r#"#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> '{v2_log}'
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"jsonrpc":"2.0","id":"__tyler_reload_init__","result":{{"serverInfo":{{"version":"v2"}}}}}}\n'
      ;;
    *'"id":3'*)
      printf '{{"jsonrpc":"2.0","id":3,"result":{{"content":[{{"type":"text","text":"v2-after-cancel"}}]}}}}\n'
      ;;
  esac
done
"#,
                v2_log = v2_log.display()
            ),
        );

        symlink(&v1_script, &link_path).unwrap();

        let (parent_sock, sup_sock) = UnixStream::pair().unwrap();
        parent_sock
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut parent_reader = BufReader::new(parent_sock.try_clone().unwrap());
        let mut parent_writer = parent_sock;

        let watch_paths = vec![link_path.clone()];
        let child_cmd = vec![link_path.to_string_lossy().to_string()];
        let sighup_flag = Arc::new(AtomicBool::new(false));
        let sup_sighup = Arc::clone(&sighup_flag);

        let sup_handle = thread::spawn(move || {
            let sup_in = BufReader::new(sup_sock.try_clone().unwrap());
            run_stdio_supervisor_with_io(
                &watch_paths,
                &child_cmd,
                sup_in,
                sup_sock,
                Some(sup_sighup),
                Duration::from_millis(200),
            )
        });

        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
        )
        .unwrap();
        let _ = read_json_line(&mut parent_reader);
        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","method":"notifications/initialized"}"#,
        )
        .unwrap();

        // Start in-flight id 2 on v1.
        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"slow"}}"#,
        )
        .unwrap();
        wait_for_file(&v1_inflight, Duration::from_secs(3));

        // Trigger reload while id 2 is in-flight.
        atomic_symlink_flip(&v2_script, &link_path);
        sighup_flag.store(true, Ordering::SeqCst);

        // Send a new request (id 3, should be queued for v2), a client response (should bypass to v1),
        // and notifications/cancelled for id 2 (should bypass to v1).
        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"after"}}"#,
        )
        .unwrap();
        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","id":"srv-req-1","result":{"ok":true}}"#,
        )
        .unwrap();
        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","method":"notifications/cancelled","params":{"requestId":2}}"#,
        )
        .unwrap();

        let r2 = read_json_line(&mut parent_reader);
        assert_eq!(r2["id"], json!(2));
        assert_eq!(r2["error"]["code"], json!(-32800));

        let notif = read_json_line(&mut parent_reader);
        assert_eq!(notif["method"], json!("notifications/tools/list_changed"));

        let r3 = read_json_line(&mut parent_reader);
        assert_eq!(r3["id"], json!(3));
        assert_eq!(r3["result"]["content"][0]["text"], json!("v2-after-cancel"));

        parent_writer.shutdown(Shutdown::Write).unwrap();
        sup_handle.join().unwrap().unwrap();

        let v2_contents = fs::read_to_string(&v2_log).unwrap();
        assert!(!v2_contents.contains("srv-req-1"), "client response must not be queued for v2");
        assert!(
            !v2_contents.contains("notifications/cancelled"),
            "in-flight cancel must not be queued for v2"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn bounded_queue_fails_cleanly_with_32603_and_drain_timeout_forces_reload() {
        // Part A: queue count cap exceeded -> emits -32603 for in-flight + queued + incoming and returns Err
        {
            let dir = make_temp_dir("queue-cap");
            let v1_script = dir.join("server_v1.sh");
            let inflight = dir.join("inflight");
            write_exec_script(
                &v1_script,
                &format!(
                    r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"jsonrpc":"2.0","id":1,"result":{{}}}}\n'
      ;;
    *'"id":2'*)
      : > '{inflight}'
      sleep 30
      ;;
  esac
done
"#,
                    inflight = inflight.display()
                ),
            );

            let (parent_sock, sup_sock) = UnixStream::pair().unwrap();
            parent_sock
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut parent_reader = BufReader::new(parent_sock.try_clone().unwrap());
            let mut parent_writer = parent_sock;

            let child_cmd = vec![v1_script.to_string_lossy().to_string()];
            let sighup_flag = Arc::new(AtomicBool::new(false));
            let sup_sighup = Arc::clone(&sighup_flag);
            let cfg = SupervisorConfig {
                graceful_timeout: Duration::from_millis(100),
                init_replay_timeout: Duration::from_secs(2),
                max_queued_lines: 1,
                max_queued_bytes: 1024 * 1024,
                max_drain_timeout: Duration::from_secs(10),
                require_nix_store: false,
            };
            let sup_handle = thread::spawn(move || {
                let sup_in = BufReader::new(sup_sock.try_clone().unwrap());
                run_stdio_supervisor_with_config(
                    &[],
                    &child_cmd,
                    sup_in,
                    sup_sock,
                    Some(sup_sighup),
                    None,
                    cfg,
                )
            });

            write_line_flush(
                &mut parent_writer,
                r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
            )
            .unwrap();
            let _ = read_json_line(&mut parent_reader);
            write_line_flush(
                &mut parent_writer,
                r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{}}"#,
            )
            .unwrap();
            wait_for_file(&inflight, Duration::from_secs(3));

            sighup_flag.store(true, Ordering::SeqCst);
            // Queue 1st request (fits cap=1) and 2nd request (overflows cap=1).
            write_line_flush(
                &mut parent_writer,
                r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{}}"#,
            )
            .unwrap();
            write_line_flush(
                &mut parent_writer,
                r#"{"jsonrpc":"2.0","id":"req-4","method":"tools/call","params":{}}"#,
            )
            .unwrap();

            let mut errs = Vec::new();
            for _ in 0..3 {
                errs.push(read_json_line(&mut parent_reader));
            }
            let sup_res = sup_handle.join().unwrap();
            assert!(sup_res.is_err(), "queue overflow must return Err");
            assert!(
                sup_res.unwrap_err().contains("queue limit"),
                "expected queue limit error"
            );
            let err_ids: Vec<Value> = errs.iter().map(|e| e["id"].clone()).collect();
            assert!(err_ids.contains(&json!(2)));
            assert!(err_ids.contains(&json!(3)));
            assert!(err_ids.contains(&json!("req-4")));
            for e in &errs {
                assert_eq!(e["error"]["code"], json!(-32603));
            }
            let _ = fs::remove_dir_all(&dir);
        }

        // Part B: max_drain_timeout elapses -> emits -32603 for stuck v1 call and forces reload to v2
        {
            let dir = make_temp_dir("drain-timeout");
            let v1_script = dir.join("server_v1.sh");
            let v2_script = dir.join("server_v2.sh");
            let link_path = dir.join("current");
            let inflight = dir.join("inflight");

            write_exec_script(
                &v1_script,
                &format!(
                    r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"jsonrpc":"2.0","id":1,"result":{{}}}}\n'
      ;;
    *'"id":2'*)
      : > '{inflight}'
      sleep 30
      ;;
  esac
done
"#,
                    inflight = inflight.display()
                ),
            );
            write_exec_script(
                &v2_script,
                r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{"jsonrpc":"2.0","id":"__tyler_reload_init__","result":{}}\n'
      ;;
    *'"id":3'*)
      printf '{"jsonrpc":"2.0","id":3,"result":{"ok":"v2-recovered"}}\n'
      ;;
  esac
done
"#,
            );
            symlink(&v1_script, &link_path).unwrap();

            let (parent_sock, sup_sock) = UnixStream::pair().unwrap();
            parent_sock
                .set_read_timeout(Some(Duration::from_secs(5)))
                .unwrap();
            let mut parent_reader = BufReader::new(parent_sock.try_clone().unwrap());
            let mut parent_writer = parent_sock;

            let watch_paths = vec![link_path.clone()];
            let child_cmd = vec![link_path.to_string_lossy().to_string()];
            let sighup_flag = Arc::new(AtomicBool::new(false));
            let sup_sighup = Arc::clone(&sighup_flag);
            let cfg = SupervisorConfig {
                graceful_timeout: Duration::from_millis(100),
                init_replay_timeout: Duration::from_secs(2),
                max_queued_lines: 16,
                max_queued_bytes: 1024 * 1024,
                max_drain_timeout: Duration::from_millis(150),
                require_nix_store: false,
            };
            let sup_handle = thread::spawn(move || {
                let sup_in = BufReader::new(sup_sock.try_clone().unwrap());
                run_stdio_supervisor_with_config(
                    &watch_paths,
                    &child_cmd,
                    sup_in,
                    sup_sock,
                    Some(sup_sighup),
                    None,
                    cfg,
                )
            });

            write_line_flush(
                &mut parent_writer,
                r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
            )
            .unwrap();
            let _ = read_json_line(&mut parent_reader);
            write_line_flush(
                &mut parent_writer,
                r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{}}"#,
            )
            .unwrap();
            wait_for_file(&inflight, Duration::from_secs(3));

            atomic_symlink_flip(&v2_script, &link_path);
            sighup_flag.store(true, Ordering::SeqCst);
            write_line_flush(
                &mut parent_writer,
                r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{}}"#,
            )
            .unwrap();

            // Stuck id 2 gets -32603 when drain timeout expires, then list_changed, then id 3 on v2!
            let e2 = read_json_line(&mut parent_reader);
            assert_eq!(e2["id"], json!(2));
            assert_eq!(e2["error"]["code"], json!(-32603));

            let notif = read_json_line(&mut parent_reader);
            assert_eq!(notif["method"], json!("notifications/tools/list_changed"));

            let r3 = read_json_line(&mut parent_reader);
            assert_eq!(r3["id"], json!(3));
            assert_eq!(r3["result"]["ok"], json!("v2-recovered"));

            parent_writer.shutdown(Shutdown::Write).unwrap();
            sup_handle.join().unwrap().unwrap();
            let _ = fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn child_crash_with_grandchild_holding_stdout_emits_32603_and_exits_nonzero_without_hanging() {
        let dir = make_temp_dir("grandchild-crash");
        let crash_script = dir.join("crash_with_grandchild.sh");
        let grandchild_pid_file = dir.join("grandchild.pid");

        // On tools/call id "str-99", spawn a grandchild holding stdout open for 10s and exit immediately!
        write_exec_script(
            &crash_script,
            &format!(
                r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"jsonrpc":"2.0","id":1,"result":{{}}}}\n'
      ;;
    *'"id":"str-99"'*)
      sleep 10 &
      printf '%s\n' "$!" > '{gpid}'
      exit 42
      ;;
  esac
done
"#,
                gpid = grandchild_pid_file.display()
            ),
        );

        let (parent_sock, sup_sock) = UnixStream::pair().unwrap();
        parent_sock
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut parent_reader = BufReader::new(parent_sock.try_clone().unwrap());
        let mut parent_writer = parent_sock;

        let child_cmd = vec![crash_script.to_string_lossy().to_string()];
        let sup_handle = thread::spawn(move || {
            let sup_in = BufReader::new(sup_sock.try_clone().unwrap());
            run_stdio_supervisor_with_io(
                &[],
                &child_cmd,
                sup_in,
                sup_sock,
                None,
                Duration::from_millis(100),
            )
        });

        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
        )
        .unwrap();
        let _ = read_json_line(&mut parent_reader);

        let started = Instant::now();
        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","id":"str-99","method":"tools/call","params":{}}"#,
        )
        .unwrap();

        let err_resp = read_json_line(&mut parent_reader);
        assert_eq!(err_resp["id"], json!("str-99"));
        assert_eq!(err_resp["error"]["code"], json!(-32603));

        let res = sup_handle.join().unwrap();
        assert!(res.is_err(), "unexpected child crash must return Err (exit 1)");
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "supervisor hung waiting on grandchild stdout ({:?})",
            started.elapsed()
        );

        if let Ok(pid_str) = fs::read_to_string(&grandchild_pid_file) {
            if let Ok(pid) = pid_str.trim().parse::<libc::pid_t>() {
                unsafe {
                    libc::kill(pid, libc::SIGKILL);
                }
            }
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn unexpected_child_exit_when_idle_returns_err() {
        let dir = make_temp_dir("idle-crash");
        let crash_script = dir.join("idle_crash.sh");
        write_exec_script(
            &crash_script,
            r#"#!/bin/sh
IFS= read -r line
printf '{"jsonrpc":"2.0","id":1,"result":{}}\n'
exit 1
"#,
        );

        let (parent_sock, sup_sock) = UnixStream::pair().unwrap();
        parent_sock
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut parent_reader = BufReader::new(parent_sock.try_clone().unwrap());
        let mut parent_writer = parent_sock;

        let child_cmd = vec![crash_script.to_string_lossy().to_string()];
        let sup_handle = thread::spawn(move || {
            let sup_in = BufReader::new(sup_sock.try_clone().unwrap());
            run_stdio_supervisor_with_io(
                &[],
                &child_cmd,
                sup_in,
                sup_sock,
                None,
                Duration::from_millis(100),
            )
        });

        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
        )
        .unwrap();
        let r1 = read_json_line(&mut parent_reader);
        assert_eq!(r1["id"], json!(1));

        // Parent stdin stays open while child exits unexpectedly with no in-flight requests.
        let res = sup_handle.join().unwrap();
        assert!(
            res.is_err(),
            "unexpected child exit must return Err even when in_flight_ids is empty"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn reload_fails_and_kills_v2_on_initialize_error_or_timeout() {
        // Case A: v2 returns JSON-RPC error for synthetic initialize
        {
            let dir = make_temp_dir("init-err");
            let v1 = dir.join("v1.sh");
            let v2 = dir.join("v2.sh");
            let link = dir.join("cur");
            let v2_pid_file = dir.join("v2.pid");

            write_exec_script(
                &v1,
                r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*) printf '{"jsonrpc":"2.0","id":1,"result":{}}\n' ;;
  esac
done
"#,
            );
            write_exec_script(
                &v2,
                &format!(
                    r#"#!/bin/sh
printf '%s\n' "$$" > '{pid}'
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"jsonrpc":"2.0","id":"__tyler_reload_init__","error":{{"code":-32000,"message":"init failed"}}}}\n'
      sleep 30
      ;;
  esac
done
"#,
                    pid = v2_pid_file.display()
                ),
            );
            symlink(&v1, &link).unwrap();

            let (parent_sock, sup_sock) = UnixStream::pair().unwrap();
            parent_sock
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut parent_reader = BufReader::new(parent_sock.try_clone().unwrap());
            let mut parent_writer = parent_sock;

            let watch_paths = vec![link.clone()];
            let child_cmd = vec![link.to_string_lossy().to_string()];
            let sighup_flag = Arc::new(AtomicBool::new(false));
            let sup_sighup = Arc::clone(&sighup_flag);
            let cfg = SupervisorConfig {
                graceful_timeout: Duration::from_millis(100),
                init_replay_timeout: Duration::from_secs(2),
                ..SupervisorConfig::default()
            };
            let sup_handle = thread::spawn(move || {
                let sup_in = BufReader::new(sup_sock.try_clone().unwrap());
                run_stdio_supervisor_with_config(
                    &watch_paths,
                    &child_cmd,
                    sup_in,
                    sup_sock,
                    Some(sup_sighup),
                    None,
                    cfg,
                )
            });

            write_line_flush(
                &mut parent_writer,
                r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
            )
            .unwrap();
            let _ = read_json_line(&mut parent_reader);

            atomic_symlink_flip(&v2, &link);
            sighup_flag.store(true, Ordering::SeqCst);

            let res = sup_handle.join().unwrap();
            assert!(res.is_err(), "initialize error response must fail reload");
            assert!(res.unwrap_err().contains("error for initialize"));

            // Verify v2 was killed and reaped by ChildHandle Drop guard.
            let v2_pid: libc::pid_t = fs::read_to_string(&v2_pid_file)
                .unwrap()
                .trim()
                .parse()
                .unwrap();
            assert_ne!(unsafe { libc::kill(v2_pid, 0) }, 0, "v2 must not be leaked");
            let _ = fs::remove_dir_all(&dir);
        }

        // Case B: v2 hangs on initialize -> bounded timeout triggers and kills v2
        {
            let dir = make_temp_dir("init-timeout");
            let v1 = dir.join("v1.sh");
            let v2 = dir.join("v2.sh");
            let link = dir.join("cur");
            let v2_pid_file = dir.join("v2.pid");

            write_exec_script(
                &v1,
                r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*) printf '{"jsonrpc":"2.0","id":1,"result":{}}\n' ;;
  esac
done
"#,
            );
            write_exec_script(
                &v2,
                &format!(
                    r#"#!/bin/sh
printf '%s\n' "$$" > '{pid}'
sleep 30
"#,
                    pid = v2_pid_file.display()
                ),
            );
            symlink(&v1, &link).unwrap();

            let (parent_sock, sup_sock) = UnixStream::pair().unwrap();
            parent_sock
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut parent_reader = BufReader::new(parent_sock.try_clone().unwrap());
            let mut parent_writer = parent_sock;

            let watch_paths = vec![link.clone()];
            let child_cmd = vec![link.to_string_lossy().to_string()];
            let sighup_flag = Arc::new(AtomicBool::new(false));
            let sup_sighup = Arc::clone(&sighup_flag);
            let cfg = SupervisorConfig {
                graceful_timeout: Duration::from_millis(100),
                init_replay_timeout: Duration::from_millis(200),
                ..SupervisorConfig::default()
            };
            let sup_handle = thread::spawn(move || {
                let sup_in = BufReader::new(sup_sock.try_clone().unwrap());
                run_stdio_supervisor_with_config(
                    &watch_paths,
                    &child_cmd,
                    sup_in,
                    sup_sock,
                    Some(sup_sighup),
                    None,
                    cfg,
                )
            });

            write_line_flush(
                &mut parent_writer,
                r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
            )
            .unwrap();
            let _ = read_json_line(&mut parent_reader);

            let started = Instant::now();
            atomic_symlink_flip(&v2, &link);
            sighup_flag.store(true, Ordering::SeqCst);

            let res = sup_handle.join().unwrap();
            assert!(res.is_err(), "initialize timeout must fail reload");
            assert!(res.unwrap_err().contains("timed out"));
            assert!(started.elapsed() < Duration::from_secs(2));

            let v2_pid: libc::pid_t = fs::read_to_string(&v2_pid_file)
                .unwrap()
                .trim()
                .parse()
                .unwrap();
            assert_ne!(unsafe { libc::kill(v2_pid, 0) }, 0, "timed-out v2 must be killed");
            let _ = fs::remove_dir_all(&dir);
        }
    }

    #[test]
    fn reload_skips_notifications_initialized_when_never_sent_and_preserves_watch_snapshot() {
        let dir = make_temp_dir("no-init-notif");
        let v1 = dir.join("v1.sh");
        let v2 = dir.join("v2.sh");
        let link = dir.join("cur");
        let v2_log = dir.join("v2.log");

        write_exec_script(
            &v1,
            r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*) printf '{"jsonrpc":"2.0","id":1,"result":{}}\n' ;;
  esac
done
"#,
        );
        write_exec_script(
            &v2,
            &format!(
                r#"#!/bin/sh
while IFS= read -r line; do
  printf '%s\n' "$line" >> '{log}'
  case "$line" in
    *'"method":"initialize"'*) printf '{{"jsonrpc":"2.0","id":"__tyler_reload_init__","result":{{}}}}\n' ;;
  esac
done
"#,
                log = v2_log.display()
            ),
        );
        symlink(&v1, &link).unwrap();

        // Also test refresh_watch_snapshot preserving Some((dev, ino)) when path temporarily disappears.
        let orig_snap = snapshot_watch_paths(&[link.clone()]);
        assert!(orig_snap[0].is_some());
        let missing = dir.join("missing_path");
        let preserved = refresh_watch_snapshot(&[missing.clone()], &orig_snap);
        assert_eq!(preserved, orig_snap);

        // And warn_missing_watch_paths logs a warning for non-existent paths.
        let mut warn_buf = Vec::new();
        warn_missing_watch_paths(&[missing.clone()], &[None], &mut warn_buf);
        let warn_str = String::from_utf8(warn_buf).unwrap();
        assert!(warn_str.contains("warning: --watch path does not exist at startup"));
        assert!(warn_str.contains(&missing.display().to_string()));

        let (parent_sock, sup_sock) = UnixStream::pair().unwrap();
        parent_sock
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut parent_reader = BufReader::new(parent_sock.try_clone().unwrap());
        let mut parent_writer = parent_sock;

        let watch_paths = vec![link.clone()];
        let child_cmd = vec![link.to_string_lossy().to_string()];
        let sighup_flag = Arc::new(AtomicBool::new(false));
        let sup_sighup = Arc::clone(&sighup_flag);

        let sup_handle = thread::spawn(move || {
            let sup_in = BufReader::new(sup_sock.try_clone().unwrap());
            run_stdio_supervisor_with_io(
                &watch_paths,
                &child_cmd,
                sup_in,
                sup_sock,
                Some(sup_sighup),
                Duration::from_millis(100),
            )
        });

        // Send initialize ONLY (no notifications/initialized) then reload.
        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
        )
        .unwrap();
        let _ = read_json_line(&mut parent_reader);

        atomic_symlink_flip(&v2, &link);
        sighup_flag.store(true, Ordering::SeqCst);

        let notif = read_json_line(&mut parent_reader);
        assert_eq!(notif["method"], json!("notifications/tools/list_changed"));

        parent_writer.shutdown(Shutdown::Write).unwrap();
        sup_handle.join().unwrap().unwrap();

        let v2_content = fs::read_to_string(&v2_log).unwrap();
        assert!(v2_content.contains(RELOAD_INIT_ID));
        assert!(
            !v2_content.contains("notifications/initialized"),
            "must NOT fabricate notifications/initialized when client never sent it: {v2_content}"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn read_line_retry_eintr_retries_interrupted_instead_of_eof() {
        struct EintrReader {
            eintr_left: usize,
            inner: io::Cursor<Vec<u8>>,
        }
        impl io::Read for EintrReader {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                self.inner.read(buf)
            }
        }
        impl BufRead for EintrReader {
            fn fill_buf(&mut self) -> io::Result<&[u8]> {
                if self.eintr_left > 0 {
                    self.eintr_left -= 1;
                    return Err(io::Error::new(io::ErrorKind::Interrupted, "simulated EINTR"));
                }
                self.inner.fill_buf()
            }
            fn consume(&mut self, amt: usize) {
                self.inner.consume(amt);
            }
        }

        let mut reader = EintrReader {
            eintr_left: 3,
            inner: io::Cursor::new(b"hello\n".to_vec()),
        };
        let mut line = String::new();
        let n = read_line_retry_eintr(&mut reader, &mut line).unwrap();
        assert_eq!(n, 6);
        assert_eq!(line, "hello\n");
    }

    #[test]
    fn id_key_normalizes_integral_floats_and_tracks_jsonrpc_batches() {
        assert_eq!(id_key(&json!(1)), id_key(&json!(1.0)));
        assert_eq!(id_key(&json!(0)), id_key(&json!(-0.0)));
        assert_eq!(id_key(&json!(-42)), id_key(&json!(-42.0)));
        assert_ne!(id_key(&json!(1)), id_key(&json!(1.5)));
        assert_eq!(id_key(&json!(null)), None);

        // End-to-end batch request + float-id response matching during hot reload drain.
        let dir = make_temp_dir("batch-float");
        let v1 = dir.join("v1.sh");
        let v2 = dir.join("v2.sh");
        let link = dir.join("cur");
        let inflight = dir.join("inflight");
        let release = dir.join("release");

        write_exec_script(
            &v1,
            &format!(
                r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*)
      printf '{{"jsonrpc":"2.0","id":1,"result":{{}}}}\n'
      ;;
    *'['*)
      : > '{inflight}'
      while [ ! -f '{release}' ]; do sleep 0.02; done
      printf '[{{"jsonrpc":"2.0","id":10.0,"result":"ok10"}},{{"jsonrpc":"2.0","id":"b","result":"okb"}}]\n'
      ;;
  esac
done
"#,
                inflight = inflight.display(),
                release = release.display()
            ),
        );
        write_exec_script(
            &v2,
            r#"#!/bin/sh
while IFS= read -r line; do
  case "$line" in
    *'"method":"initialize"'*) printf '{"jsonrpc":"2.0","id":"__tyler_reload_init__","result":{}}\n' ;;
  esac
done
"#,
        );
        symlink(&v1, &link).unwrap();

        let (parent_sock, sup_sock) = UnixStream::pair().unwrap();
        parent_sock
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        let mut parent_reader = BufReader::new(parent_sock.try_clone().unwrap());
        let mut parent_writer = parent_sock;

        let watch_paths = vec![link.clone()];
        let child_cmd = vec![link.to_string_lossy().to_string()];
        let sighup_flag = Arc::new(AtomicBool::new(false));
        let sup_sighup = Arc::clone(&sighup_flag);

        let sup_handle = thread::spawn(move || {
            let sup_in = BufReader::new(sup_sock.try_clone().unwrap());
            run_stdio_supervisor_with_io(
                &watch_paths,
                &child_cmd,
                sup_in,
                sup_sock,
                Some(sup_sighup),
                Duration::from_millis(100),
            )
        });

        write_line_flush(
            &mut parent_writer,
            r#"{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}"#,
        )
        .unwrap();
        let _ = read_json_line(&mut parent_reader);

        // Send a JSON-RPC batch with integer id 10 and string id "b".
        write_line_flush(
            &mut parent_writer,
            r#"[{"jsonrpc":"2.0","id":10,"method":"tools/call","params":{}},{"jsonrpc":"2.0","id":"b","method":"tools/call","params":{}}]"#,
        )
        .unwrap();
        wait_for_file(&inflight, Duration::from_secs(3));

        // Flip and trigger SIGHUP while batch is in flight; v1 must NOT be killed prematurely.
        atomic_symlink_flip(&v2, &link);
        sighup_flag.store(true, Ordering::SeqCst);
        thread::sleep(Duration::from_millis(100));

        // Release v1; v1 replies with batch using float id `10.0` (matching integer `10`) and `"b"`.
        fs::write(&release, b"go\n").unwrap();
        let batch_resp = read_json_line(&mut parent_reader);
        assert!(batch_resp.is_array());
        assert_eq!(batch_resp.as_array().unwrap().len(), 2);

        // Once both batch IDs cleared, supervisor reloads to v2 and emits list_changed.
        let notif = read_json_line(&mut parent_reader);
        assert_eq!(notif["method"], json!("notifications/tools/list_changed"));

        parent_writer.shutdown(Shutdown::Write).unwrap();
        sup_handle.join().unwrap().unwrap();
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn terminate_signal_flag_shuts_down_child_cleanly() {
        let dir = make_temp_dir("term-shutdown");
        let v1 = dir.join("v1.sh");
        let pid_file = dir.join("v1.pid");
        write_exec_script(
            &v1,
            &format!(
                r#"#!/bin/sh
printf '%s\n' "$$" > '{pid}'
sleep 30
"#,
                pid = pid_file.display()
            ),
        );

        let (parent_sock, sup_sock) = UnixStream::pair().unwrap();
        let term_flag = Arc::new(AtomicBool::new(false));
        let sup_term = Arc::clone(&term_flag);
        let child_cmd = vec![v1.to_string_lossy().to_string()];
        let cfg = SupervisorConfig {
            graceful_timeout: Duration::from_millis(100),
            ..SupervisorConfig::default()
        };
        let sup_handle = thread::spawn(move || {
            let sup_in = BufReader::new(sup_sock.try_clone().unwrap());
            run_stdio_supervisor_with_config(
                &[],
                &child_cmd,
                sup_in,
                sup_sock,
                None,
                Some(sup_term),
                cfg,
            )
        });

        wait_for_file(&pid_file, Duration::from_secs(3));
        let child_pid: libc::pid_t = fs::read_to_string(&pid_file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        assert_eq!(unsafe { libc::kill(child_pid, 0) }, 0);

        term_flag.store(true, Ordering::SeqCst);
        sup_handle.join().unwrap().unwrap();
        drop(parent_sock);

        assert_ne!(
            unsafe { libc::kill(child_pid, 0) },
            0,
            "child must be terminated and reaped when supervisor receives SIGTERM/SIGINT"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn require_nix_store_rejects_non_store_and_non_root_paths() {
        let dir = make_temp_dir("require-nix-store");
        let tmp_script = dir.join("evil.sh");
        write_exec_script(&tmp_script, "#!/bin/sh\necho hi\n");

        // Direct validation rejects /tmp path (outside /nix/store/ and non-root).
        let err = validate_nix_store_path(&tmp_script, "child command").unwrap_err();
        assert_eq!(err.kind(), io::ErrorKind::PermissionDenied);
        assert!(
            err.to_string().contains("outside /nix/store/"),
            "unexpected err: {err}"
        );

        // Symlink pointing to /tmp is also rejected after canonicalization.
        let link = dir.join("link_to_evil");
        symlink(&tmp_script, &link).unwrap();
        let link_err = validate_nix_store_path(&link, "child command").unwrap_err();
        assert!(
            link_err.to_string().contains("outside /nix/store/"),
            "unexpected err: {link_err}"
        );

        // Core predicate enforces both strict `/nix/store/` prefix and `uid == 0`.
        assert!(check_nix_store_canonical_and_uid(
            Path::new("/home/user/link"),
            Path::new("/nix/store/abc-pkg/bin/tool"),
            0,
            "child command",
        )
        .is_ok());
        let uid_err = check_nix_store_canonical_and_uid(
            Path::new("/home/user/link"),
            Path::new("/nix/store/abc-pkg/bin/tool"),
            1000,
            "child command",
        )
        .unwrap_err();
        assert!(uid_err.contains("owned by uid 1000"), "got: {uid_err}");
        assert!(check_nix_store_canonical_and_uid(
            Path::new("/nix/store-evil/bin/tool"),
            Path::new("/nix/store-evil/bin/tool"),
            0,
            "child command",
        )
        .is_err());
        assert!(check_nix_store_canonical_and_uid(
            Path::new("/nix/store"),
            Path::new("/nix/store"),
            0,
            "child command",
        )
        .is_err());

        // End-to-end spawn refusal via supervisor config with require_nix_store=true.
        let (parent_sock, sup_sock) = UnixStream::pair().unwrap();
        let child_cmd = vec![tmp_script.to_string_lossy().to_string()];
        let cfg = SupervisorConfig {
            require_nix_store: true,
            ..SupervisorConfig::default()
        };
        let sup_in = BufReader::new(sup_sock.try_clone().unwrap());
        let res = run_stdio_supervisor_with_config(
            &[link.clone()],
            &child_cmd,
            sup_in,
            sup_sock,
            None,
            None,
            cfg,
        );
        drop(parent_sock);
        let msg = res.unwrap_err();
        assert!(
            msg.contains("--require-nix-store"),
            "expected --require-nix-store refusal, got: {msg}"
        );

        // Also reject an existing non-store --watch path even when child_cmd is checked first.
        if Path::new("/nix/store").exists() {
            if let Ok(exe) = std::env::current_exe() {
                if let Ok(canon) = fs::canonicalize(&exe) {
                    if canon.to_string_lossy().starts_with("/nix/store/")
                        && fs::metadata(&canon).map(|m| m.uid() == 0).unwrap_or(false)
                    {
                        let watch_err = validate_nix_store_targets(
                            &[canon.to_string_lossy().to_string()],
                            &[tmp_script.clone()],
                        )
                        .unwrap_err();
                        assert!(
                            watch_err.to_string().contains("--watch path"),
                            "got: {watch_err}"
                        );
                    }
                }
            }
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn spawn_child_raw_clears_inherited_wrapper_env_vars() {
        let dir = make_temp_dir("clean-env");
        let script = dir.join("print_env.sh");
        write_exec_script(
            &script,
            "#!/bin/sh\nprintf 'TYLER=%s|ASKPASS=%s\\n' \"${TYLER_VAULT_CTL_BIN-UNSET}\" \"${PI_ELEVATE_ASKPASS-UNSET}\"\n",
        );

        let prev_tyler = std::env::var("TYLER_VAULT_CTL_BIN").ok();
        let prev_askpass = std::env::var("PI_ELEVATE_ASKPASS").ok();
        std::env::set_var("TYLER_VAULT_CTL_BIN", "/nix/store/stale-tyler-vault-ctl");
        std::env::set_var("PI_ELEVATE_ASKPASS", "/nix/store/stale-askpass");

        let child_cmd = vec![script.to_string_lossy().to_string()];
        let spawn_res = spawn_child_raw(&child_cmd, &[], false);

        match prev_tyler {
            Some(v) => std::env::set_var("TYLER_VAULT_CTL_BIN", v),
            None => std::env::remove_var("TYLER_VAULT_CTL_BIN"),
        }
        match prev_askpass {
            Some(v) => std::env::set_var("PI_ELEVATE_ASKPASS", v),
            None => std::env::remove_var("PI_ELEVATE_ASKPASS"),
        }

        let (mut child, stdin, mut reader) = spawn_res.unwrap();
        drop(stdin);
        let mut line = String::new();
        reader.read_line(&mut line).unwrap();
        let _ = child.wait();
        assert_eq!(line.trim(), "TYLER=UNSET|ASKPASS=UNSET");

        let _ = fs::remove_dir_all(&dir);
    }
}
