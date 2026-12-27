use std::collections::HashSet;
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::secret::random_hex;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum InteractionKind {
    TylerApproval,
    TylerVault,
    Elevate,
    GpgUnlock,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InteractionRequest {
    pub id: String,
    pub pane: String,
    pub agent: String,
    pub kind: InteractionKind,
    pub title: String,
    pub cwd: String,
    pub created_ms: u64,
    pub payload: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InteractionResponse {
    pub id: String,
    pub ok: bool,
    #[serde(default)]
    pub cancelled: bool,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub data: Value,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PendingSummary {
    pub id: String,
    pub pane: String,
    pub agent: String,
    pub kind: InteractionKind,
    pub title: String,
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn queue_root_dir() -> Result<PathBuf, String> {
    let base = if let Ok(explicit) = std::env::var("TERN_AGENT_INTERACT_DIR") {
        if !explicit.trim().is_empty() {
            PathBuf::from(explicit)
        } else {
            default_runtime_dir()?
        }
    } else {
        default_runtime_dir()?
    };
    ensure_dir_0700(&base)?;
    let req_dir = base.join("requests");
    ensure_dir_0700(&req_dir)?;
    Ok(req_dir)
}

fn default_runtime_dir() -> Result<PathBuf, String> {
    if let Ok(xdg) = std::env::var("XDG_RUNTIME_DIR") {
        if !xdg.trim().is_empty() {
            return Ok(PathBuf::from(xdg).join("tern-agent-interact"));
        }
    }
    let uid = unsafe { libc::getuid() };
    Ok(PathBuf::from(format!("/tmp/tern-agent-interact-{uid}")))
}

pub fn ensure_dir_0700(dir: &Path) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| format!("mkdir {}: {e}", dir.display()))?;
    fs::set_permissions(dir, fs::Permissions::from_mode(0o700))
        .map_err(|e| format!("chmod 0700 {}: {e}", dir.display()))?;
    Ok(())
}

pub fn write_atomic_0600(path: &Path, content: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("path has no parent: {}", path.display()))?;
    ensure_dir_0700(parent)?;
    let suffix = random_hex(6).unwrap_or_else(|_| format!("{}", std::process::id()));
    let tmp = parent.join(format!(".tmp-{suffix}"));
    {
        let mut f = OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|e| format!("create {}: {e}", tmp.display()))?;
        f.write_all(content)
            .map_err(|e| format!("write {}: {e}", tmp.display()))?;
        let _ = f.sync_all();
    }
    fs::rename(&tmp, path).map_err(|e| {
        let _ = fs::remove_file(&tmp);
        format!("rename {} -> {}: {e}", tmp.display(), path.display())
    })?;
    Ok(())
}

pub fn validate_request_id(id: &str) -> Result<(), String> {
    if id.is_empty()
        || id.len() > 64
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(format!("invalid request id: {id:?}"));
    }
    Ok(())
}

pub fn req_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.req.json"))
}

pub fn claim_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.claimed"))
}

pub fn res_path(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.res.json"))
}

pub fn load_request(id: &str) -> Result<InteractionRequest, String> {
    validate_request_id(id)?;
    let dir = queue_root_dir()?;
    let path = req_path(&dir, id);
    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("read request {}: {e}", path.display()))?;
    serde_json::from_str(&raw).map_err(|e| format!("parse request {id}: {e}"))
}

pub fn write_response(res: &InteractionResponse) -> Result<(), String> {
    validate_request_id(&res.id)?;
    let dir = queue_root_dir()?;
    let bytes = serde_json::to_vec(res).map_err(|e| format!("encode response: {e}"))?;
    write_atomic_0600(&res_path(&dir, &res.id), &bytes)?;
    let _ = fs::remove_file(req_path(&dir, &res.id));
    let _ = fs::remove_file(claim_path(&dir, &res.id));
    Ok(())
}

/// Atomically claim any unclaimed pending requests and return summaries.
pub fn claim_pending_requests(dir: &Path) -> Result<Vec<PendingSummary>, String> {
    let mut found = Vec::new();
    let entries = fs::read_dir(dir).map_err(|e| format!("readdir {}: {e}", dir.display()))?;
    let mut req_files: Vec<PathBuf> = entries
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.ends_with(".req.json"))
                .unwrap_or(false)
        })
        .collect();
    req_files.sort();

    let cutoff_ms = now_ms().saturating_sub(15 * 60 * 1000);
    for path in req_files {
        let Some(fname) = path.file_name().and_then(|n| n.to_str()) else {
            continue;
        };
        let id = fname.trim_end_matches(".req.json");
        if validate_request_id(id).is_err() {
            continue;
        }
        let cp = claim_path(dir, id);
        if cp.exists() || res_path(dir, id).exists() {
            continue;
        }
        let raw = match fs::read_to_string(&path) {
            Ok(s) => s,
            Err(_) => continue,
        };
        let req: InteractionRequest = match serde_json::from_str(&raw) {
            Ok(r) => r,
            Err(_) => continue,
        };
        if req.created_ms > 0 && req.created_ms < cutoff_ms {
            let _ = fs::remove_file(&path);
            continue;
        }
        // Atomic O_CREAT | O_EXCL claim so only one Tern window opens the drawer.
        match OpenOptions::new()
            .create_new(true)
            .write(true)
            .mode(0o600)
            .open(&cp)
        {
            Ok(mut f) => {
                let _ = writeln!(f, "{}", now_ms());
                found.push(PendingSummary {
                    id: req.id,
                    pane: req.pane,
                    agent: req.agent,
                    kind: req.kind,
                    title: req.title,
                });
            }
            Err(_) => continue,
        }
    }
    Ok(found)
}

/// Long-poll the queue directory until at least one unclaimed request arrives or timeout elapses.
pub fn watch_queue(timeout_ms: u64) -> Result<Vec<PendingSummary>, String> {
    let dir = queue_root_dir()?;
    let deadline = Instant::now() + Duration::from_millis(timeout_ms);
    loop {
        let claimed = claim_pending_requests(&dir)?;
        if !claimed.is_empty() {
            return Ok(claimed);
        }
        if Instant::now() >= deadline {
            return Ok(Vec::new());
        }
        let rem = deadline.saturating_duration_since(Instant::now());
        std::thread::sleep(rem.min(Duration::from_millis(50)));
    }
}

/// Enqueue a request for the Tern plugin drawer and block until `tern-interact-tsp ui` writes the response.
pub fn enqueue_and_wait(
    pane: &str,
    agent: &str,
    kind: InteractionKind,
    title: &str,
    cwd: &str,
    payload: Value,
    timeout_secs: u64,
) -> Result<InteractionResponse, String> {
    let dir = queue_root_dir()?;
    let id = random_hex(12)?;
    let req = InteractionRequest {
        id: id.clone(),
        pane: pane.to_string(),
        agent: agent.to_string(),
        kind,
        title: title.to_string(),
        cwd: cwd.to_string(),
        created_ms: now_ms(),
        payload,
    };
    let req_bytes = serde_json::to_vec(&req).map_err(|e| format!("encode request: {e}"))?;
    let rp = req_path(&dir, &id);
    let resp = res_path(&dir, &id);
    write_atomic_0600(&rp, &req_bytes)?;

    let deadline = Instant::now() + Duration::from_secs(timeout_secs.max(5));
    let mut fallback_spawned = false;
    let fallback_after = Instant::now() + Duration::from_millis(1200);

    loop {
        if resp.exists() {
            let raw = fs::read_to_string(&resp)
                .map_err(|e| format!("read response {}: {e}", resp.display()))?;
            let _ = fs::remove_file(&resp);
            let _ = fs::remove_file(&rp);
            let _ = fs::remove_file(claim_path(&dir, &id));
            let parsed: InteractionResponse =
                serde_json::from_str(&raw).map_err(|e| format!("parse response: {e}"))?;
            return Ok(parsed);
        }

        // Fallback: if the Tern `agent-interact` window plugin hasn't claimed the request
        // within 1.2s (e.g. plugin not loaded yet or headless test), directly launch via `tern split`.
        if !fallback_spawned && Instant::now() >= fallback_after && !claim_path(&dir, &id).exists()
        {
            fallback_spawned = true;
            if let Ok(mut f) = OpenOptions::new()
                .create_new(true)
                .write(true)
                .mode(0o600)
                .open(claim_path(&dir, &id))
            {
                let _ = writeln!(f, "fallback:{}", now_ms());
                let exe = std::env::current_exe()
                    .map(|p| p.to_string_lossy().to_string())
                    .unwrap_or_else(|_| "tern-interact-tsp".to_string());
                let _ = Command::new("tern")
                    .args(["split", pane, "right", "--", &exe, "ui", "--request", &id])
                    .spawn();
            }
        }

        if Instant::now() >= deadline {
            let _ = fs::remove_file(&rp);
            let _ = fs::remove_file(claim_path(&dir, &id));
            return Err(format!(
                "Timed out after {timeout_secs}s waiting for interactive response in Tern drawer."
            ));
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// Resolve the active Tern pane ID for the current MCP/proxy process.
/// Checks `TERN_PANE` first; if stripped by an agent (e.g. Codex/Agy ACP), walks `/proc/<pid>/stat`
/// ancestors and matches against live Tern panes via `tern ls --json`.
pub fn resolve_tern_pane() -> Option<String> {
    if let Ok(pane) = std::env::var("TERN_PANE") {
        let trimmed = pane.trim();
        if !trimmed.is_empty() {
            return Some(trimmed.to_string());
        }
    }
    let ancestors = collect_ancestor_pids(std::process::id());
    if ancestors.is_empty() {
        return None;
    }
    let ancestor_set: HashSet<u32> = ancestors.into_iter().collect();

    // Try `tern ls --json` and `tern inspect --json` to match any ancestor PID to a pane ID.
    for sub in ["ls", "inspect"] {
        let output = Command::new("tern").args([sub, "--json"]).output().ok()?;
        if !output.status.success() {
            continue;
        }
        let Ok(val) = serde_json::from_slice::<Value>(&output.stdout) else {
            continue;
        };
        if let Some(pane) = find_pane_for_pids(&val, &ancestor_set) {
            return Some(pane);
        }
    }
    None
}

fn collect_ancestor_pids(mut pid: u32) -> Vec<u32> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    while pid > 1 && seen.insert(pid) && out.len() < 32 {
        out.push(pid);
        match read_parent_pid(pid) {
            Some(ppid) if ppid > 1 => pid = ppid,
            _ => break,
        }
    }
    out
}

fn read_parent_pid(pid: u32) -> Option<u32> {
    let raw = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let rparen = raw.rfind(')')?;
    let after = raw.get(rparen + 2..)?;
    let mut parts = after.split_whitespace();
    let _state = parts.next()?;
    let ppid_str = parts.next()?;
    ppid_str.parse::<u32>().ok()
}

fn find_pane_for_pids(val: &Value, pids: &HashSet<u32>) -> Option<String> {
    match val {
        Value::Object(map) => {
            if let Some(pid) = map.get("pid").and_then(|v| v.as_u64()) {
                if pids.contains(&(pid as u32)) {
                    if let Some(p) = map.get("pane").or_else(|| map.get("id")) {
                        if let Some(n) = p.as_u64() {
                            return Some(n.to_string());
                        }
                        if let Some(s) = p.as_str() {
                            if !s.is_empty() {
                                return Some(s.to_string());
                            }
                        }
                    }
                }
            }
            for v in map.values() {
                if let Some(found) = find_pane_for_pids(v, pids) {
                    return Some(found);
                }
            }
            None
        }
        Value::Array(items) => {
            for item in items {
                if let Some(found) = find_pane_for_pids(item, pids) {
                    return Some(found);
                }
            }
            None
        }
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn claim_pending_is_atomic_and_single_claim() {
        let dir = std::env::temp_dir().join(format!(
            "tern-interact-queue-test-{}",
            random_hex(6).unwrap()
        ));
        ensure_dir_0700(&dir).unwrap();
        let req = InteractionRequest {
            id: "req_test_1".to_string(),
            pane: "42".to_string(),
            agent: "codex".to_string(),
            kind: InteractionKind::TylerApproval,
            title: "Approve action".to_string(),
            cwd: "/tmp".to_string(),
            created_ms: now_ms(),
            payload: json!({"request_id": 7}),
        };
        write_atomic_0600(&req_path(&dir, &req.id), &serde_json::to_vec(&req).unwrap()).unwrap();

        let first = claim_pending_requests(&dir).unwrap();
        assert_eq!(first.len(), 1);
        assert_eq!(first[0].id, "req_test_1");
        assert_eq!(first[0].pane, "42");

        // Second claim sees nothing because it's already claimed.
        let second = claim_pending_requests(&dir).unwrap();
        assert!(second.is_empty());

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn find_pane_for_pids_matches_nested_json() {
        let sample = json!({
            "sessions": [
                {
                    "panes": [
                        {"pane": 12, "pid": 9999},
                        {"pane": 27, "pid": 43210}
                    ]
                }
            ]
        });
        let pids: HashSet<u32> = [43210].into_iter().collect();
        assert_eq!(find_pane_for_pids(&sample, &pids), Some("27".to_string()));
    }
}
