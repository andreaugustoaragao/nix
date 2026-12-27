use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::os::unix::net::UnixListener;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::json;

use crate::secret::{constant_time_eq, format_shell_argv, random_hex, zero_bytes, SecretBuf};
use crate::vault::{call_vault_admin_socket, resolve_vault_admin_sockets};

pub const DEFAULT_SUDO_BIN: &str = "/run/wrappers/bin/sudo";
pub const DEFAULT_SYSTEMD_RUN_BIN: &str = "/run/current-system/sw/bin/systemd-run";
pub const ASKPASS_BIN_NAME: &str = "pi-elevate-askpass";
pub const MAX_OUTPUT_BYTES: usize = 50 * 1024;
pub const MAX_OUTPUT_LINES: usize = 2000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ElevatedRunResult {
    pub exit_code: Option<i32>,
    pub output: String,
    pub truncated: bool,
    pub auth_rejected: bool,
    pub timed_out: bool,
    pub wall_time_sec: f64,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct VaultSudoAuth {
    pub socket_path: PathBuf,
    pub status: String,
    pub reason: Option<String>,
    pub request_id: Option<String>,
    pub task: Option<String>,
    pub origin: String,
    pub alias: Option<String>,
    pub resource: String,
    pub permission: Option<String>,
    pub token: Option<String>,
    pub digest: Option<String>,
    pub choices: Vec<String>,
}

pub fn local_hostname() -> String {
    let mut buf = [0u8; 256];
    let rc = unsafe { libc::gethostname(buf.as_mut_ptr() as *mut libc::c_char, buf.len()) };
    if rc == 0 {
        let len = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
        if let Ok(s) = std::str::from_utf8(&buf[..len]) {
            let t = s.trim();
            if !t.is_empty() {
                return t.to_string();
            }
        }
    }
    std::env::var("HOSTNAME").unwrap_or_else(|_| "localhost".to_string())
}

pub fn has_no_new_privs() -> bool {
    let Ok(status) = fs::read_to_string("/proc/self/status") else {
        return false;
    };
    status.lines().any(|line| {
        line.strip_prefix("NoNewPrivs:")
            .map(|rest| rest.trim() == "1")
            .unwrap_or(false)
    })
}

fn is_immutable_executable(path: &Path) -> bool {
    if !path.is_absolute() {
        return false;
    }
    let Ok(meta) = fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    let mode = meta.permissions().mode();
    (mode & 0o111) != 0 && (mode & 0o222) == 0
}

pub fn resolve_askpass_binary() -> Result<PathBuf, String> {
    if let Ok(explicit) = std::env::var("PI_ELEVATE_ASKPASS") {
        let p = PathBuf::from(explicit.trim());
        if is_immutable_executable(&p) {
            return Ok(p);
        }
        return Err(format!(
            "PI_ELEVATE_ASKPASS ({}) is missing, not executable, or writable.",
            p.display()
        ));
    }
    if let Ok(path_env) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_env) {
            let candidate = dir.join(ASKPASS_BIN_NAME);
            if is_immutable_executable(&candidate) {
                return Ok(candidate);
            }
        }
    }
    Err(format!(
        "Could not find immutable executable {ASKPASS_BIN_NAME} on PATH."
    ))
}

pub fn resolve_systemd_run_binary() -> Option<PathBuf> {
    let mut candidates = vec![PathBuf::from(DEFAULT_SYSTEMD_RUN_BIN)];
    if let Ok(path_env) = std::env::var("PATH") {
        for dir in std::env::split_paths(&path_env) {
            candidates.push(dir.join("systemd-run"));
        }
    }
    for cand in candidates {
        if cand.is_absolute() {
            if let Ok(meta) = fs::metadata(&cand) {
                if meta.is_file() && (meta.permissions().mode() & 0o111) != 0 {
                    return Some(cand);
                }
            }
        }
    }
    None
}

fn resolve_runtime_base_dir() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_RUNTIME_DIR") {
        if !xdg.trim().is_empty() {
            return PathBuf::from(xdg);
        }
    }
    std::env::temp_dir()
}

pub fn probe_vault_sudo(
    argv: &[String],
    cwd: &str,
    reason: &str,
    agent: &str,
    task: Option<&str>,
) -> Option<VaultSudoAuth> {
    let origin = format!("sudo://{}", local_hostname());
    let resource = format_shell_argv(argv);
    let mut locked_candidate: Option<VaultSudoAuth> = None;

    for sock in resolve_vault_admin_sockets() {
        let mut params = json!({
            "origin": origin,
            "cwd": cwd,
            "argv": argv,
            "resource": resource,
            "agent": agent,
            "reason": reason,
        });
        if let Some(t) = task {
            params["task"] = json!(t);
        }
        let res = call_vault_admin_socket(&sock, "sudo_authorize", &params, 3000);
        if !res.ok {
            let err = res.error.unwrap_or_default();
            if err.to_ascii_lowercase().contains("locked")
                && !err.contains("unavailable")
                && !err.contains("ENOENT")
            {
                locked_candidate.get_or_insert_with(|| VaultSudoAuth {
                    socket_path: sock,
                    status: "locked".to_string(),
                    reason: Some(err),
                    request_id: None,
                    task: None,
                    origin: origin.clone(),
                    alias: None,
                    resource: resource.clone(),
                    permission: None,
                    token: None,
                    digest: None,
                    choices: Vec::new(),
                });
            }
            continue;
        }
        let d = res.data;
        let status = d
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("unavailable")
            .to_string();
        let auth = VaultSudoAuth {
            socket_path: sock,
            status: status.clone(),
            reason: d.get("reason").and_then(|v| v.as_str()).map(str::to_string),
            request_id: d
                .get("request_id")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            task: d.get("task").and_then(|v| v.as_str()).map(str::to_string),
            origin: d
                .get("origin")
                .and_then(|v| v.as_str())
                .unwrap_or(&origin)
                .to_string(),
            alias: d.get("alias").and_then(|v| v.as_str()).map(str::to_string),
            resource: d
                .get("resource")
                .and_then(|v| v.as_str())
                .unwrap_or(&resource)
                .to_string(),
            permission: d
                .get("permission")
                .and_then(|v| v.as_str())
                .map(str::to_string),
            token: d.get("token").and_then(|v| v.as_str()).map(str::to_string),
            digest: d.get("digest").and_then(|v| v.as_str()).map(str::to_string),
            choices: d
                .get("choices")
                .and_then(|v| v.as_array())
                .map(|arr| {
                    arr.iter()
                        .filter_map(|x| x.as_str().map(str::to_string))
                        .collect()
                })
                .unwrap_or_default(),
        };
        if status == "approved" || status == "pending" {
            return Some(auth);
        }
        if status == "locked" && locked_candidate.is_none() {
            locked_candidate = Some(auth);
        }
    }
    locked_candidate
}

pub fn decide_vault_sudo(
    socket_path: &Path,
    request_id: &str,
    decision: &str,
    resource: Option<&str>,
) -> Result<(), String> {
    let mut params = json!({
        "id": request_id,
        "decision": decision,
    });
    if let Some(res) = resource {
        params["resource"] = json!(res);
    }
    let out = call_vault_admin_socket(socket_path, "sudo_decide", &params, 5000);
    if out.ok {
        Ok(())
    } else {
        Err(out
            .error
            .unwrap_or_else(|| "sudo_decide failed".to_string()))
    }
}

pub fn reauthorize_vault_sudo(
    socket_path: &Path,
    argv: &[String],
    cwd: &str,
    reason: &str,
    agent: &str,
    request_id: Option<&str>,
    task: Option<&str>,
) -> Result<VaultSudoAuth, String> {
    let origin = format!("sudo://{}", local_hostname());
    let resource = format_shell_argv(argv);
    let mut params = json!({
        "origin": origin,
        "cwd": cwd,
        "argv": argv,
        "resource": resource,
        "agent": agent,
        "reason": reason,
    });
    if let Some(rid) = request_id {
        params["request_id"] = json!(rid);
    }
    if let Some(t) = task {
        params["task"] = json!(t);
    }
    let res = call_vault_admin_socket(socket_path, "sudo_authorize", &params, 5000);
    if !res.ok {
        return Err(res
            .error
            .unwrap_or_else(|| "sudo_authorize failed".to_string()));
    }
    let d = res.data;
    Ok(VaultSudoAuth {
        socket_path: socket_path.to_path_buf(),
        status: d
            .get("status")
            .and_then(|v| v.as_str())
            .unwrap_or("unavailable")
            .to_string(),
        reason: d.get("reason").and_then(|v| v.as_str()).map(str::to_string),
        request_id: d
            .get("request_id")
            .and_then(|v| v.as_str())
            .map(str::to_string),
        task: d.get("task").and_then(|v| v.as_str()).map(str::to_string),
        origin: d
            .get("origin")
            .and_then(|v| v.as_str())
            .unwrap_or(&origin)
            .to_string(),
        alias: d.get("alias").and_then(|v| v.as_str()).map(str::to_string),
        resource: d
            .get("resource")
            .and_then(|v| v.as_str())
            .unwrap_or(&resource)
            .to_string(),
        permission: d
            .get("permission")
            .and_then(|v| v.as_str())
            .map(str::to_string),
        token: d.get("token").and_then(|v| v.as_str()).map(str::to_string),
        digest: d.get("digest").and_then(|v| v.as_str()).map(str::to_string),
        choices: d
            .get("choices")
            .and_then(|v| v.as_array())
            .map(|arr| {
                arr.iter()
                    .filter_map(|x| x.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default(),
    })
}

fn is_hex_64(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

pub fn run_elevated_with_vault(
    argv: &[String],
    cwd: &str,
    socket_path: &Path,
    token: &str,
    digest: &str,
    timeout_secs: u64,
) -> Result<ElevatedRunResult, String> {
    if argv.is_empty() || argv[0].is_empty() {
        return Err("argv must contain at least one executable".to_string());
    }
    if !is_hex_64(token) || !is_hex_64(digest) {
        return Err("Invalid vault sudo claim token or digest".to_string());
    }
    let askpass_bin = resolve_askpass_binary()?;
    let use_systemd = has_no_new_privs();
    let base_dir = resolve_runtime_base_dir();
    let session_id = random_hex(8)?;
    let session_dir = base_dir.join(format!("pi-e-{session_id}"));
    let meta_path = session_dir.join("n");
    let sentinel_path = session_dir.join("c");

    fs::create_dir(&session_dir).map_err(|e| format!("mkdir {}: {e}", session_dir.display()))?;
    fs::set_permissions(&session_dir, fs::Permissions::from_mode(0o700))
        .map_err(|e| format!("chmod {}: {e}", session_dir.display()))?;

    let meta_json = json!({
        "socket_path": socket_path.to_string_lossy(),
        "token": token,
        "digest": digest,
    });
    let write_res = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&meta_path)
        .and_then(|mut f| f.write_all(meta_json.to_string().as_bytes()));
    if let Err(e) = write_res {
        let _ = fs::remove_dir_all(&session_dir);
        return Err(format!("write vault askpass metadata: {e}"));
    }

    let prompt = format!("pi-elevate-vault:{session_id}");
    let run_res = spawn_sudo_with_askpass(
        argv,
        cwd,
        &prompt,
        &askpass_bin,
        &base_dir,
        use_systemd,
        timeout_secs,
    );

    let claimed = sentinel_path.exists();
    let _ = fs::remove_dir_all(&session_dir);
    invalidate_sudo_ticket(use_systemd);

    let (exit_code, raw_output, timed_out, wall_time_sec) = run_res?;
    let auth_rejected = claimed && exit_code == Some(1) && looks_like_auth_rejection(&raw_output);
    let (output, truncated) = truncate_tail(&raw_output);
    Ok(ElevatedRunResult {
        exit_code,
        output,
        truncated,
        auth_rejected,
        timed_out,
        wall_time_sec,
    })
}

pub fn run_elevated_pam(
    argv: &[String],
    cwd: &str,
    password: &mut SecretBuf,
    timeout_secs: u64,
) -> Result<ElevatedRunResult, String> {
    if argv.is_empty() || argv[0].is_empty() {
        password.clear();
        return Err("argv must contain at least one executable".to_string());
    }
    if password.is_empty() {
        return Err("Password must not be empty".to_string());
    }
    let askpass_bin = resolve_askpass_binary()?;
    let use_systemd = has_no_new_privs();
    let base_dir = resolve_runtime_base_dir();
    let session_id = random_hex(8)?;
    let nonce_hex = random_hex(32)?;
    let session_dir = base_dir.join(format!("pi-e-{session_id}"));
    let nonce_path = session_dir.join("n");
    let sock_path = session_dir.join("s");

    fs::create_dir(&session_dir).map_err(|e| format!("mkdir {}: {e}", session_dir.display()))?;
    fs::set_permissions(&session_dir, fs::Permissions::from_mode(0o700))
        .map_err(|e| format!("chmod {}: {e}", session_dir.display()))?;

    let write_nonce = OpenOptions::new()
        .create_new(true)
        .write(true)
        .mode(0o600)
        .open(&nonce_path)
        .and_then(|mut f| f.write_all(nonce_hex.as_bytes()));
    if let Err(e) = write_nonce {
        password.clear();
        let _ = fs::remove_dir_all(&session_dir);
        return Err(format!("write askpass nonce: {e}"));
    }

    let listener = match UnixListener::bind(&sock_path) {
        Ok(l) => l,
        Err(e) => {
            password.clear();
            let _ = fs::remove_dir_all(&session_dir);
            return Err(format!("bind {}: {e}", sock_path.display()));
        }
    };
    let _ = fs::set_permissions(&sock_path, fs::Permissions::from_mode(0o600));
    let _ = listener.set_nonblocking(true);

    struct BrokerState {
        secret: SecretBuf,
        consumed: bool,
        auth_rejected: bool,
        stop: bool,
    }

    let shared = Arc::new(Mutex::new(BrokerState {
        secret: password.clone_buf(),
        consumed: false,
        auth_rejected: false,
        stop: false,
    }));
    password.clear();

    let server_state = Arc::clone(&shared);
    let expected_nonce = nonce_hex.into_bytes();
    let server_handle = thread::spawn(move || {
        let mut nonce_owned = expected_nonce;
        loop {
            if server_state.lock().map(|s| s.stop).unwrap_or(true) {
                break;
            }
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let _ = stream.set_read_timeout(Some(Duration::from_millis(2500)));
                    let _ = stream.set_write_timeout(Some(Duration::from_millis(2500)));
                    let mut reader = BufReader::new(stream.try_clone().unwrap_or_else(|_| {
                        // unreachable on unix sockets with valid fd
                        panic!("clone unix stream")
                    }));
                    let mut line = Vec::new();
                    if reader.read_until(b'\n', &mut line).is_ok() {
                        if line.ends_with(b"\n") {
                            line.pop();
                        }
                        if constant_time_eq(&line, &nonce_owned) {
                            if let Ok(mut st) = server_state.lock() {
                                if !st.consumed {
                                    st.consumed = true;
                                    let _ = stream.write_all(st.secret.as_bytes());
                                    st.secret.clear();
                                } else {
                                    st.auth_rejected = true;
                                }
                            }
                        }
                    }
                    zero_bytes(&mut line);
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    thread::sleep(Duration::from_millis(10));
                }
                Err(_) => break,
            }
        }
        zero_bytes(&mut nonce_owned);
    });

    let prompt = format!("pi-elevate:{session_id}");
    let run_res = spawn_sudo_with_askpass(
        argv,
        cwd,
        &prompt,
        &askpass_bin,
        &base_dir,
        use_systemd,
        timeout_secs,
    );

    if let Ok(mut st) = shared.lock() {
        st.stop = true;
        st.secret.clear();
    }
    let _ = server_handle.join();
    let _ = fs::remove_dir_all(&session_dir);
    invalidate_sudo_ticket(use_systemd);

    let (exit_code, raw_output, timed_out, wall_time_sec) = run_res?;
    let (consumed, mut auth_rejected) = shared
        .lock()
        .map(|s| (s.consumed, s.auth_rejected))
        .unwrap_or((false, false));
    if !auth_rejected && consumed && exit_code == Some(1) && looks_like_auth_rejection(&raw_output)
    {
        auth_rejected = true;
    }

    let (output, truncated) = truncate_tail(&raw_output);
    Ok(ElevatedRunResult {
        exit_code,
        output,
        truncated,
        auth_rejected,
        timed_out,
        wall_time_sec,
    })
}

fn spawn_sudo_with_askpass(
    argv: &[String],
    cwd: &str,
    prompt: &str,
    askpass_bin: &Path,
    base_dir: &Path,
    use_systemd: bool,
    timeout_secs: u64,
) -> Result<(Option<i32>, String, bool, f64), String> {
    let start = Instant::now();
    let mut sudo_args: Vec<String> = vec![
        "-k".into(),
        "-A".into(),
        "-p".into(),
        prompt.to_string(),
        "--".into(),
    ];
    sudo_args.extend(argv.iter().cloned());

    let mut cmd = if use_systemd {
        let systemd = resolve_systemd_run_binary().ok_or_else(|| {
            "NoNewPrivs is enabled and systemd-run --user was not found.".to_string()
        })?;
        let mut c = Command::new(systemd);
        c.args([
            "--user",
            "--quiet",
            "--wait",
            "--pipe",
            "--collect",
            &format!("--working-directory={cwd}"),
            &format!("--setenv=SUDO_ASKPASS={}", askpass_bin.display()),
            &format!("--setenv=XDG_RUNTIME_DIR={}", base_dir.display()),
            "--",
            DEFAULT_SUDO_BIN,
        ]);
        c.args(&sudo_args);
        c
    } else {
        let mut c = Command::new(DEFAULT_SUDO_BIN);
        c.args(&sudo_args);
        c
    };

    cmd.current_dir(cwd)
        .env("SUDO_ASKPASS", askpass_bin)
        .env("XDG_RUNTIME_DIR", base_dir)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(|e| format!("spawn sudo: {e}"))?;
    let mut stdout_pipe = child.stdout.take();
    let mut stderr_pipe = child.stderr.take();

    let out_handle = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut r) = stdout_pipe {
            let _ = r.read_to_end(&mut buf);
        }
        buf
    });
    let err_handle = thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(ref mut r) = stderr_pipe {
            let _ = r.read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + Duration::from_secs(timeout_secs.clamp(1, 600));
    let mut timed_out = false;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    timed_out = true;
                    let _ = child.kill();
                    break child
                        .wait()
                        .map_err(|e| format!("wait killed sudo: {e}"))?;
                }
                thread::sleep(Duration::from_millis(25));
            }
            Err(e) => return Err(format!("wait sudo: {e}")),
        }
    };

    let mut combined = out_handle.join().unwrap_or_default();
    combined.extend(err_handle.join().unwrap_or_default());
    let text = String::from_utf8_lossy(&combined).to_string();
    Ok((status.code(), text, timed_out, start.elapsed().as_secs_f64()))
}

fn invalidate_sudo_ticket(use_systemd: bool) {
    if use_systemd {
        if let Some(systemd) = resolve_systemd_run_binary() {
            let _ = Command::new(systemd)
                .args(["--user", "--quiet", "--wait", "--collect", "--", DEFAULT_SUDO_BIN, "-K"])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .status();
            return;
        }
    }
    let _ = Command::new(DEFAULT_SUDO_BIN)
        .arg("-K")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn looks_like_auth_rejection(raw: &str) -> bool {
    let lower = raw.to_ascii_lowercase();
    lower.contains("incorrect password attempt")
        || lower.contains("sorry, try again")
        || lower.contains("authentication failure")
        || lower.contains("no password was provided")
        || lower.contains("a password is required")
}

fn truncate_tail(raw: &str) -> (String, bool) {
    let lines: Vec<&str> = raw.lines().collect();
    if raw.len() <= MAX_OUTPUT_BYTES && lines.len() <= MAX_OUTPUT_LINES {
        return (raw.to_string(), false);
    }
    let start_line = lines.len().saturating_sub(MAX_OUTPUT_LINES);
    let mut joined = lines[start_line..].join("\n");
    if joined.len() > MAX_OUTPUT_BYTES {
        let cut = joined.len() - MAX_OUTPUT_BYTES;
        let boundary = joined.ceil_char_boundary(cut);
        joined = joined[boundary..].to_string();
    }
    (joined, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn looks_like_auth_rejection_detects_pam_messages() {
        assert!(looks_like_auth_rejection("sudo: 1 incorrect password attempt"));
        assert!(looks_like_auth_rejection("Sorry, try again."));
        assert!(!looks_like_auth_rejection("command not found"));
    }
}
