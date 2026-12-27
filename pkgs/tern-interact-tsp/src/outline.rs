use std::collections::HashSet;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::queue::write_atomic_0600;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineToolError {
    pub id: String,
    pub tool: String,
    pub target: Option<String>,
    pub snippet: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineTurn {
    pub i: usize,
    pub id: String,
    pub topic: String,
    pub bullets: Vec<String>,
    pub prompt: String,
    pub response: String,
    pub files: Vec<String>,
    pub tools: usize,
    pub err: bool,
    pub tool_errors: Vec<OutlineToolError>,
    pub time: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TernOutlineSnapshot {
    pub v: u32,
    pub source: String,
    pub pane: String,
    pub session_id: String,
    pub title: String,
    pub state: Option<String>,
    pub model: Option<String>,
    pub cwd: Option<String>,
    pub updated: String,
    pub count: usize,
    pub tool_error_count: usize,
    pub turns: Vec<OutlineTurn>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PaneBinding {
    pub agent: String,
    pub pane: String,
    pub session_id: String,
    pub cwd: Option<String>,
    pub updated_ms: u64,
}

fn state_home() -> PathBuf {
    if let Ok(xdg) = std::env::var("XDG_STATE_HOME") {
        if !xdg.trim().is_empty() {
            return PathBuf::from(xdg);
        }
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string());
    PathBuf::from(home).join(".local").join("state")
}

pub fn sanitize_pane_id(pane_id: &str) -> String {
    let mut out = String::new();
    for ch in pane_id.chars() {
        if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
            out.push(ch);
        } else {
            out.push('_');
        }
        if out.len() >= 80 {
            break;
        }
    }
    if out.is_empty() {
        "pane".to_string()
    } else {
        out
    }
}

pub fn pane_snapshot_path(pane_id: &str) -> PathBuf {
    state_home()
        .join("pi-outline")
        .join("panes")
        .join(format!("{}.json", sanitize_pane_id(pane_id)))
}

fn binding_path(pane_id: &str) -> PathBuf {
    state_home()
        .join("tern-agent-outline")
        .join("bindings")
        .join(format!("{}.json", sanitize_pane_id(pane_id)))
}

pub fn write_pane_binding(
    agent: &str,
    pane: &str,
    session_id: &str,
    cwd: Option<&str>,
) -> Result<(), String> {
    let binding = PaneBinding {
        agent: agent.to_string(),
        pane: pane.to_string(),
        session_id: session_id.to_string(),
        cwd: cwd.map(str::to_string),
        updated_ms: SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0),
    };
    let bytes = serde_json::to_vec(&binding).map_err(|e| format!("encode binding: {e}"))?;
    write_atomic_0600(&binding_path(pane), &bytes)
}

pub fn extract_hook_session_and_cwd(val: &Value) -> (Option<String>, Option<String>) {
    let session_keys = [
        "session_id",
        "sessionId",
        "thread_id",
        "threadId",
        "conversation_id",
        "conversationId",
    ];
    let cwd_keys = ["cwd", "working_directory", "workingDirectory", "workspace"];

    let find_str = |obj: &Value, keys: &[&str]| -> Option<String> {
        for &k in keys {
            if let Some(s) = obj.get(k).and_then(|v| v.as_str()) {
                let trimmed = s.trim();
                if !trimmed.is_empty() {
                    return Some(trimmed.to_string());
                }
            }
        }
        None
    };

    let mut sid = find_str(val, &session_keys);
    let mut cwd = find_str(val, &cwd_keys);
    for nested in ["session", "conversation", "payload", "context"] {
        if let Some(sub) = val.get(nested) {
            if sid.is_none() {
                sid = find_str(sub, &session_keys);
            }
            if cwd.is_none() {
                cwd = find_str(sub, &cwd_keys);
            }
        }
    }
    (sid, cwd)
}

/// Parse hook JSON from stdin (Codex/Agy/Cursor SessionStart or UserPromptSubmit)
/// and bind the current Tern pane to that session ID. Silently returns Ok(false)
/// when not running inside a Tern pane.
pub fn bind_pane_from_hook_json(
    agent: &str,
    pane_override: Option<&str>,
    raw_json: &str,
) -> Result<bool, String> {
    let pane = pane_override
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .or_else(|| {
            std::env::var("TERN_PANE")
                .ok()
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        });
    let Some(pane) = pane else {
        return Ok(false);
    };
    let Ok(val) = serde_json::from_str::<Value>(raw_json.trim()) else {
        return Ok(false);
    };
    let (Some(sid), cwd) = extract_hook_session_and_cwd(&val) else {
        return Ok(false);
    };
    write_pane_binding(agent, &pane, &sid, cwd.as_deref())?;
    Ok(true)
}

fn read_pane_binding(pane: &str) -> Option<PaneBinding> {
    let raw = fs::read_to_string(binding_path(pane)).ok()?;
    serde_json::from_str(&raw).ok()
}

pub fn sync_outline(
    agent: &str,
    pane: &str,
    cwd: Option<&str>,
    explicit_session: Option<&str>,
) -> Result<bool, String> {
    let binding = read_pane_binding(pane).filter(|b| b.agent == agent);
    let session_hint = explicit_session
        .filter(|s| !s.is_empty())
        .or_else(|| binding.as_ref().map(|b| b.session_id.as_str()));
    let cwd_hint = cwd
        .filter(|s| !s.is_empty())
        .or_else(|| binding.as_ref().and_then(|b| b.cwd.as_deref()));

    let snapshot = match agent {
        "codex" => build_codex_snapshot(pane, cwd_hint, session_hint)?,
        "agy" | "antigravity" => build_agy_snapshot(pane, cwd_hint, session_hint)?,
        "cursor" | "cursor-agent" | "grok" => build_cursor_snapshot(pane, cwd_hint, session_hint)?,
        other => return Err(format!("unsupported outline agent: {other}")),
    };

    let Some(snap) = snapshot else {
        return Ok(false);
    };
    let out_path = pane_snapshot_path(pane);
    let bytes = serde_json::to_vec(&snap).map_err(|e| format!("encode outline snapshot: {e}"))?;
    write_atomic_0600(&out_path, &bytes)?;
    Ok(true)
}

fn home_dir() -> PathBuf {
    PathBuf::from(std::env::var("HOME").unwrap_or_else(|_| "/tmp".to_string()))
}

fn utc_hhmmss() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    let h = (secs / 3600) % 24;
    let m = (secs / 60) % 60;
    let s = secs % 60;
    format!("{h:02}:{m:02}:{s:02}")
}

fn extract_topic(text: &str) -> String {
    for line in text.lines() {
        let mut cleaned = line.trim();
        cleaned = cleaned.trim_start_matches('#').trim();
        for prefix in ["- ", "* ", "+ "] {
            if let Some(rest) = cleaned.strip_prefix(prefix) {
                cleaned = rest.trim();
            }
        }
        let cleaned = cleaned.replace('`', "");
        if !cleaned.is_empty() {
            return truncate_chars(&cleaned, 56);
        }
    }
    "Turn".to_string()
}

fn extract_bullets(response: &str, files: &[String], tools: usize) -> Vec<String> {
    let mut bullets = Vec::new();
    for line in response.lines() {
        let t = line.trim();
        let rest = t
            .strip_prefix("- ")
            .or_else(|| t.strip_prefix("* "))
            .or_else(|| t.strip_prefix("+ "))
            .or_else(|| {
                let mut chars = t.char_indices();
                let mut digits = 0;
                while let Some((_, ch)) = chars.next() {
                    if ch.is_ascii_digit() {
                        digits += 1;
                    } else if digits > 0 && (ch == '.' || ch == ')') {
                        return t.get(digits + 1..).map(str::trim_start);
                    } else {
                        break;
                    }
                }
                None
            });
        if let Some(item) = rest {
            let clean = item.replace("**", "");
            if clean.chars().count() >= 6 {
                bullets.push(truncate_chars(&clean, 96));
                if bullets.len() >= 3 {
                    return bullets;
                }
            }
        }
    }
    if !bullets.is_empty() {
        return bullets;
    }

    let mut in_fence = false;
    for line in response.lines() {
        let t = line.trim();
        if t.starts_with("```") {
            in_fence = !in_fence;
            continue;
        }
        if !in_fence && !t.is_empty() && !t.starts_with('#') {
            let clean = t.replace("**", "");
            if clean.chars().count() >= 8 {
                bullets.push(truncate_chars(&clean, 96));
                if bullets.len() >= 3 {
                    return bullets;
                }
            }
        }
    }

    if bullets.is_empty() && tools > 0 {
        if !files.is_empty() {
            bullets.push(format!("{tools} tool call(s) across {} file(s)", files.len()));
        } else {
            bullets.push(format!("{tools} tool call(s)"));
        }
    }
    bullets
}

fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        return s.to_string();
    }
    let mut out: String = s.chars().take(max.saturating_sub(1)).collect();
    out.push('…');
    out
}

// ---------------------------------------------------------------------------
// Codex rollout JSONL adapter
// ---------------------------------------------------------------------------

fn find_codex_rollout(cwd: Option<&str>, session_id: Option<&str>) -> Option<PathBuf> {
    let sessions_root = home_dir().join(".codex").join("sessions");
    if !sessions_root.is_dir() {
        return None;
    }
    let mut candidates: Vec<(SystemTime, PathBuf)> = Vec::new();
    collect_jsonl_files(&sessions_root, &mut candidates, 4);
    candidates.sort_by(|a, b| b.0.cmp(&a.0));

    if let Some(sid) = session_id {
        if let Some((_, p)) = candidates
            .iter()
            .find(|(_, p)| p.to_string_lossy().contains(sid))
        {
            return Some(p.clone());
        }
    }

    if let Some(want_cwd) = cwd {
        for (_, p) in candidates.iter().take(25) {
            if codex_file_matches_cwd(p, want_cwd) {
                return Some(p.clone());
            }
        }
    }

    candidates.first().map(|(_, p)| p.clone())
}

fn collect_jsonl_files(dir: &Path, out: &mut Vec<(SystemTime, PathBuf)>, depth: usize) {
    if depth == 0 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            collect_jsonl_files(&path, out, depth - 1);
        } else if path.extension().and_then(|s| s.to_str()) == Some("jsonl") {
            let mtime = entry
                .metadata()
                .and_then(|m| m.modified())
                .unwrap_or(UNIX_EPOCH);
            out.push((mtime, path));
        }
    }
}

fn codex_file_matches_cwd(path: &Path, want_cwd: &str) -> bool {
    let Ok(raw) = fs::read_to_string(path) else {
        return false;
    };
    for line in raw.lines().take(60) {
        let Ok(obj) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if obj.get("type").and_then(|v| v.as_str()) == Some("turn_context") {
            if obj
                .get("payload")
                .and_then(|p| p.get("cwd"))
                .and_then(|v| v.as_str())
                == Some(want_cwd)
            {
                return true;
            }
        }
    }
    false
}

pub fn parse_codex_rollout(raw: &str, pane: &str) -> TernOutlineSnapshot {
    let mut session_id = String::new();
    let mut model: Option<String> = None;
    let mut cwd: Option<String> = None;
    let mut turns: Vec<OutlineTurn> = Vec::new();

    let mut cur_id = String::new();
    let mut cur_prompt = String::new();
    let mut cur_responses: Vec<String> = Vec::new();
    let mut cur_files: Vec<String> = Vec::new();
    let mut cur_file_set: HashSet<String> = HashSet::new();
    let mut cur_tools: usize = 0;
    let mut cur_errors: Vec<OutlineToolError> = Vec::new();
    let mut cur_time: Option<String> = None;
    let mut has_open_turn = false;

    let flush = |turns: &mut Vec<OutlineTurn>,
                 has_open: &mut bool,
                 cur_id: &mut String,
                 cur_prompt: &mut String,
                 cur_responses: &mut Vec<String>,
                 cur_files: &mut Vec<String>,
                 cur_file_set: &mut HashSet<String>,
                 cur_tools: &mut usize,
                 cur_errors: &mut Vec<OutlineToolError>,
                 cur_time: &mut Option<String>| {
        if !*has_open {
            return;
        }
        let resp = cur_responses.join("\n\n");
        let topic = extract_topic(cur_prompt);
        let bullets = extract_bullets(&resp, cur_files, *cur_tools);
        let err = !cur_errors.is_empty();
        let idx = turns.len() + 1;
        let id = if cur_id.is_empty() {
            format!("codex-{idx}")
        } else {
            cur_id.clone()
        };
        turns.push(OutlineTurn {
            i: idx,
            id,
            topic,
            bullets,
            prompt: std::mem::take(cur_prompt),
            response: resp,
            files: std::mem::take(cur_files),
            tools: *cur_tools,
            err,
            tool_errors: std::mem::take(cur_errors),
            time: cur_time.take(),
        });
        cur_id.clear();
        cur_responses.clear();
        cur_file_set.clear();
        *cur_tools = 0;
        *has_open = false;
    };

    for line in raw.lines() {
        let Ok(obj) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let top_type = obj.get("type").and_then(|v| v.as_str()).unwrap_or("");
        let payload = obj.get("payload").unwrap_or(&Value::Null);
        let ts_hhmm = obj
            .get("timestamp")
            .and_then(|v| v.as_str())
            .and_then(|t| t.split('T').nth(1))
            .map(|t| t.chars().take(5).collect::<String>());

        match top_type {
            "session_meta" => {
                if let Some(id) = payload
                    .get("session_id")
                    .or_else(|| payload.get("id"))
                    .and_then(|v| v.as_str())
                {
                    session_id = id.to_string();
                }
            }
            "turn_context" => {
                if let Some(c) = payload.get("cwd").and_then(|v| v.as_str()) {
                    cwd = Some(c.to_string());
                }
            }
            "event_msg" => {
                let ptype = payload.get("type").and_then(|v| v.as_str()).unwrap_or("");
                match ptype {
                    "thread_settings_applied" => {
                        if let Some(m) = payload
                            .get("thread_settings")
                            .and_then(|s| s.get("model"))
                            .and_then(|v| v.as_str())
                        {
                            model = Some(m.to_string());
                        }
                    }
                    "item_completed" => {
                        let item = payload.get("item").unwrap_or(&Value::Null);
                        let itype = item.get("type").and_then(|v| v.as_str()).unwrap_or("");
                        match itype {
                            "UserMessage" => {
                                flush(
                                    &mut turns,
                                    &mut has_open_turn,
                                    &mut cur_id,
                                    &mut cur_prompt,
                                    &mut cur_responses,
                                    &mut cur_files,
                                    &mut cur_file_set,
                                    &mut cur_tools,
                                    &mut cur_errors,
                                    &mut cur_time,
                                );
                                let text = extract_codex_item_text(item);
                                if !text.is_empty() {
                                    has_open_turn = true;
                                    cur_id = payload
                                        .get("turn_id")
                                        .and_then(|v| v.as_str())
                                        .unwrap_or("")
                                        .to_string();
                                    cur_prompt = text;
                                    cur_time = ts_hhmm;
                                }
                            }
                            "AgentMessage" => {
                                let text = extract_codex_item_text(item);
                                if !text.is_empty() {
                                    if !has_open_turn {
                                        has_open_turn = true;
                                        cur_time = ts_hhmm;
                                    }
                                    cur_responses.push(text);
                                }
                            }
                            "CommandExecution" | "McpToolCall" | "FileChange" => {
                                if !has_open_turn {
                                    has_open_turn = true;
                                    cur_time = ts_hhmm;
                                }
                                cur_tools += 1;
                                if let Some(changes) =
                                    item.get("changes").and_then(|v| v.as_array())
                                {
                                    for ch in changes {
                                        if let Some(p) = ch.get("path").and_then(|v| v.as_str()) {
                                            if cur_file_set.insert(p.to_string()) {
                                                cur_files.push(p.to_string());
                                            }
                                        }
                                    }
                                }
                                if let Some(p) = item.get("path").and_then(|v| v.as_str()) {
                                    if cur_file_set.insert(p.to_string()) {
                                        cur_files.push(p.to_string());
                                    }
                                }
                                let exit_code = item.get("exit_code").and_then(|v| v.as_i64());
                                let status = item.get("status").and_then(|v| v.as_str());
                                let is_err = exit_code.map(|c| c != 0).unwrap_or(false)
                                    || matches!(status, Some("failed" | "error"));
                                if is_err {
                                    cur_errors.push(OutlineToolError {
                                        id: item
                                            .get("id")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("err")
                                            .to_string(),
                                        tool: itype.to_string(),
                                        target: item
                                            .get("command")
                                            .or_else(|| item.get("tool"))
                                            .and_then(|v| v.as_str())
                                            .map(|s| truncate_chars(s, 80)),
                                        snippet: item
                                            .get("error")
                                            .or_else(|| item.get("aggregated_output"))
                                            .and_then(|v| v.as_str())
                                            .map(|s| truncate_chars(s, 140)),
                                    });
                                }
                            }
                            _ => {}
                        }
                    }
                    "task_complete" => {
                        if let Some(last_msg) =
                            payload.get("last_agent_message").and_then(|v| v.as_str())
                        {
                            let trimmed = last_msg.trim();
                            if !trimmed.is_empty() && cur_responses.is_empty() {
                                if !has_open_turn {
                                    has_open_turn = true;
                                }
                                cur_responses.push(trimmed.to_string());
                            }
                        }
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }

    flush(
        &mut turns,
        &mut has_open_turn,
        &mut cur_id,
        &mut cur_prompt,
        &mut cur_responses,
        &mut cur_files,
        &mut cur_file_set,
        &mut cur_tools,
        &mut cur_errors,
        &mut cur_time,
    );

    let tool_error_count = turns.iter().map(|t| t.tool_errors.len()).sum();
    let count = turns.len();
    TernOutlineSnapshot {
        v: 1,
        source: "codex".to_string(),
        pane: pane.to_string(),
        session_id,
        title: "Codex".to_string(),
        state: None,
        model,
        cwd,
        updated: utc_hhmmss(),
        count,
        tool_error_count,
        turns,
    }
}

fn extract_codex_item_text(item: &Value) -> String {
    if let Some(s) = item.get("text").and_then(|v| v.as_str()) {
        return s.trim().to_string();
    }
    if let Some(arr) = item.get("content").and_then(|v| v.as_array()) {
        let mut parts = Vec::new();
        for entry in arr {
            if let Some(t) = entry.get("text").and_then(|v| v.as_str()) {
                let tr = t.trim();
                if !tr.is_empty() {
                    parts.push(tr.to_string());
                }
            }
        }
        return parts.join("\n");
    }
    String::new()
}

fn build_codex_snapshot(
    pane: &str,
    cwd: Option<&str>,
    session_id: Option<&str>,
) -> Result<Option<TernOutlineSnapshot>, String> {
    let Some(path) = find_codex_rollout(cwd, session_id) else {
        return Ok(None);
    };
    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("read codex rollout {}: {e}", path.display()))?;
    Ok(Some(parse_codex_rollout(&raw, pane)))
}

// ---------------------------------------------------------------------------
// Cursor JSONL transcript adapter
// ---------------------------------------------------------------------------

fn encode_cursor_cwd(cwd: &str) -> String {
    cwd.trim_start_matches('/')
        .chars()
        .map(|c| if c == '/' || c == '.' { '-' } else { c })
        .collect()
}

fn find_cursor_transcript(cwd: Option<&str>, session_id: Option<&str>) -> Option<PathBuf> {
    let projects_root = home_dir().join(".cursor").join("projects");
    if !projects_root.is_dir() {
        return None;
    }
    let mut search_roots = Vec::new();
    if let Some(c) = cwd {
        let exact = projects_root.join(encode_cursor_cwd(c)).join("agent-transcripts");
        if exact.is_dir() {
            search_roots.push(exact);
        }
    }
    if search_roots.is_empty() {
        if let Ok(entries) = fs::read_dir(&projects_root) {
            for e in entries.flatten() {
                let t = e.path().join("agent-transcripts");
                if t.is_dir() {
                    search_roots.push(t);
                }
            }
        }
    }
    let mut files = Vec::new();
    for root in search_roots {
        collect_jsonl_files(&root, &mut files, 3);
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));
    if let Some(sid) = session_id {
        if let Some((_, p)) = files.iter().find(|(_, p)| p.to_string_lossy().contains(sid)) {
            return Some(p.clone());
        }
    }
    files.first().map(|(_, p)| p.clone())
}

pub fn parse_cursor_transcript(raw: &str, pane: &str, cwd: Option<&str>) -> TernOutlineSnapshot {
    let mut turns = Vec::new();
    let mut cur_prompt = String::new();
    let mut cur_responses: Vec<String> = Vec::new();
    let mut has_turn = false;

    let flush = |turns: &mut Vec<OutlineTurn>,
                 has_turn: &mut bool,
                 cur_prompt: &mut String,
                 cur_responses: &mut Vec<String>| {
        if !*has_turn {
            return;
        }
        let resp = cur_responses.join("\n\n");
        let topic = extract_topic(cur_prompt);
        let bullets = extract_bullets(&resp, &[], 0);
        let idx = turns.len() + 1;
        turns.push(OutlineTurn {
            i: idx,
            id: format!("cursor-{idx}"),
            topic,
            bullets,
            prompt: std::mem::take(cur_prompt),
            response: resp,
            files: Vec::new(),
            tools: 0,
            err: false,
            tool_errors: Vec::new(),
            time: None,
        });
        cur_responses.clear();
        *has_turn = false;
    };

    for line in raw.lines() {
        let Ok(obj) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        let role = obj.get("role").and_then(|v| v.as_str()).unwrap_or("");
        let mut texts = Vec::new();
        if let Some(content) = obj
            .get("message")
            .and_then(|m| m.get("content"))
            .and_then(|c| c.as_array())
        {
            for part in content {
                if let Some(t) = part.get("text").and_then(|v| v.as_str()) {
                    texts.push(t.to_string());
                }
            }
        }
        let joined = strip_cursor_tags(&texts.join("\n"));
        if role == "user" && !joined.is_empty() {
            flush(&mut turns, &mut has_turn, &mut cur_prompt, &mut cur_responses);
            cur_prompt = joined;
            has_turn = true;
        } else if role == "assistant" && !joined.is_empty() {
            if !has_turn {
                has_turn = true;
            }
            cur_responses.push(joined);
        }
    }
    flush(&mut turns, &mut has_turn, &mut cur_prompt, &mut cur_responses);

    let count = turns.len();
    TernOutlineSnapshot {
        v: 1,
        source: "cursor".to_string(),
        pane: pane.to_string(),
        session_id: String::new(),
        title: "Cursor".to_string(),
        state: None,
        model: None,
        cwd: cwd.map(str::to_string),
        updated: utc_hhmmss(),
        count,
        tool_error_count: 0,
        turns,
    }
}

fn strip_cursor_tags(raw: &str) -> String {
    if let Some(start) = raw.find("<user_query>") {
        let after = &raw[start + "<user_query>".len()..];
        if let Some(end) = after.find("</user_query>") {
            return after[..end].trim().to_string();
        }
    }
    raw.trim().to_string()
}

fn build_cursor_snapshot(
    pane: &str,
    cwd: Option<&str>,
    session_id: Option<&str>,
) -> Result<Option<TernOutlineSnapshot>, String> {
    let Some(path) = find_cursor_transcript(cwd, session_id) else {
        return Ok(None);
    };
    let raw = fs::read_to_string(&path)
        .map_err(|e| format!("read cursor transcript {}: {e}", path.display()))?;
    let mut snap = parse_cursor_transcript(&raw, pane, cwd);
    snap.session_id = path
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or("")
        .to_string();
    Ok(Some(snap))
}

// ---------------------------------------------------------------------------
// Antigravity (agy) SQLite summary/FTS adapter
// ---------------------------------------------------------------------------

fn build_agy_snapshot(
    pane: &str,
    cwd: Option<&str>,
    session_id: Option<&str>,
) -> Result<Option<TernOutlineSnapshot>, String> {
    let db_path = home_dir()
        .join(".gemini")
        .join("antigravity-cli")
        .join("conversation_summaries.db");
    if !db_path.is_file() {
        return Ok(None);
    }

    let sql = if let Some(sid) = session_id {
        let safe = sid.replace('\'', "''");
        format!(
            "SELECT conversation_id, title, workspace_uris, step_count, status \
             FROM conversation_summaries WHERE conversation_id = '{safe}' LIMIT 1;"
        )
    } else if let Some(c) = cwd {
        let needle = format!("file://{c}").replace('\'', "''");
        format!(
            "SELECT conversation_id, title, workspace_uris, step_count, status \
             FROM conversation_summaries \
             WHERE workspace_uris LIKE '%{needle}%' \
             ORDER BY last_modified_time DESC LIMIT 1;"
        )
    } else {
        "SELECT conversation_id, title, workspace_uris, step_count, status \
         FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT 1;"
            .to_string()
    };

    let rows = run_sqlite_json(&db_path, &sql)?;
    let Some(summary) = rows.first() else {
        return Ok(None);
    };
    let conv_id = summary
        .get("conversation_id")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    if conv_id.is_empty() {
        return Ok(None);
    }
    let title = summary
        .get("title")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("Antigravity")
        .to_string();
    let status = summary.get("status").and_then(|v| v.as_str()).unwrap_or("");
    let state = if status.contains("RUNNING") {
        Some("working".to_string())
    } else {
        Some("idle".to_string())
    };

    let safe_id = conv_id.replace('\'', "''");
    let fts_sql = format!(
        "SELECT chunk_index, user_body, agent_body FROM conversations_fts \
         WHERE conversation_id = '{safe_id}' AND chunk_index >= 0 \
         ORDER BY chunk_index ASC;"
    );
    let chunks = run_sqlite_json(&db_path, &fts_sql).unwrap_or_default();
    let turns = parse_agy_fts_chunks(&chunks);
    let count = turns.len();

    Ok(Some(TernOutlineSnapshot {
        v: 1,
        source: "agy".to_string(),
        pane: pane.to_string(),
        session_id: conv_id,
        title,
        state,
        model: None,
        cwd: cwd.map(str::to_string),
        updated: utc_hhmmss(),
        count,
        tool_error_count: 0,
        turns,
    }))
}

pub fn parse_agy_fts_chunks(chunks: &[Value]) -> Vec<OutlineTurn> {
    let mut user_lines: Vec<String> = Vec::new();
    let mut agent_blocks: Vec<String> = Vec::new();

    for chunk in chunks {
        if let Some(u) = chunk.get("user_body").and_then(|v| v.as_str()) {
            for line in u.lines() {
                let t = line.trim();
                if !t.is_empty() {
                    user_lines.push(t.to_string());
                }
            }
        }
        if let Some(a) = chunk.get("agent_body").and_then(|v| v.as_str()) {
            for block in a.split("\n\n\n") {
                let t = block.trim();
                if !t.is_empty() {
                    agent_blocks.push(t.to_string());
                }
            }
        }
    }

    let mut turns = Vec::new();
    let total = user_lines.len().max(if agent_blocks.is_empty() { 0 } else { 1 });
    for i in 0..total {
        let prompt = user_lines.get(i).cloned().unwrap_or_default();
        let response = agent_blocks.get(i).cloned().unwrap_or_default();
        let topic = if !prompt.is_empty() {
            extract_topic(&prompt)
        } else {
            extract_topic(&response)
        };
        let bullets = extract_bullets(&response, &[], 0);
        turns.push(OutlineTurn {
            i: i + 1,
            id: format!("agy-{}", i + 1),
            topic,
            bullets,
            prompt,
            response,
            files: Vec::new(),
            tools: 0,
            err: false,
            tool_errors: Vec::new(),
            time: None,
        });
    }
    turns
}

fn run_sqlite_json(db_path: &Path, sql: &str) -> Result<Vec<Value>, String> {
    let out = Command::new("sqlite3")
        .args(["-readonly", "-json", &db_path.to_string_lossy(), sql])
        .stdin(Stdio::null())
        .output()
        .map_err(|e| format!("spawn sqlite3: {e}"))?;
    if !out.status.success() {
        return Ok(Vec::new());
    }
    let stdout = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if stdout.is_empty() {
        return Ok(Vec::new());
    }
    serde_json::from_str::<Vec<Value>>(&stdout).or_else(|_| Ok(vec![json!({})]))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_codex_rollout_extracts_turns_tools_and_errors() {
        let raw = r#"{"timestamp":"2026-12-25T06:09:56.821Z","type":"session_meta","payload":{"session_id":"sess-1"}}
{"timestamp":"2026-12-25T06:09:58.000Z","type":"turn_context","payload":{"cwd":"/tmp/demo"}}
{"timestamp":"2026-12-25T06:09:58.060Z","type":"event_msg","payload":{"type":"thread_settings_applied","thread_settings":{"model":"gpt-6.1-sol"}}}
{"timestamp":"2026-12-25T06:10:00.000Z","type":"event_msg","payload":{"type":"item_completed","turn_id":"t1","item":{"type":"UserMessage","text":"Fix the parser bug"}}}
{"timestamp":"2026-12-25T06:10:02.000Z","type":"event_msg","payload":{"type":"item_completed","turn_id":"t1","item":{"type":"FileChange","id":"fc1","changes":[{"path":"src/parser.rs"}]}}}
{"timestamp":"2026-12-25T06:10:03.000Z","type":"event_msg","payload":{"type":"item_completed","turn_id":"t1","item":{"type":"CommandExecution","id":"c1","command":"cargo test","exit_code":1,"aggregated_output":"test failed"}}}
{"timestamp":"2026-12-25T06:10:05.000Z","type":"event_msg","payload":{"type":"item_completed","turn_id":"t1","item":{"type":"AgentMessage","text":"- Fixed parser edge case\n- Added regression test"}}}
"#;
        let snap = parse_codex_rollout(raw, "42");
        assert_eq!(snap.source, "codex");
        assert_eq!(snap.session_id, "sess-1");
        assert_eq!(snap.model.as_deref(), Some("gpt-6.1-sol"));
        assert_eq!(snap.cwd.as_deref(), Some("/tmp/demo"));
        assert_eq!(snap.count, 1);
        assert_eq!(snap.tool_error_count, 1);
        assert_eq!(snap.turns[0].topic, "Fix the parser bug");
        assert_eq!(snap.turns[0].files, vec!["src/parser.rs"]);
        assert_eq!(snap.turns[0].tools, 2);
        assert!(snap.turns[0].err);
        assert_eq!(snap.turns[0].bullets.len(), 2);
    }

    #[test]
    fn parse_cursor_transcript_strips_query_tags() {
        let raw = r#"{"role":"user","message":{"content":[{"type":"text","text":"<timestamp>Sun</timestamp>\n<user_query>\nRefactor auth\n</user_query>"}]}}
{"role":"assistant","message":{"content":[{"type":"text","text":"- Split auth middleware\n- Verified tests"}]}}
"#;
        let snap = parse_cursor_transcript(raw, "15", Some("/tmp/proj"));
        assert_eq!(snap.source, "cursor");
        assert_eq!(snap.count, 1);
        assert_eq!(snap.turns[0].topic, "Refactor auth");
        assert_eq!(snap.turns[0].bullets.len(), 2);
    }

    #[test]
    fn parse_agy_fts_chunks_builds_turns() {
        let chunks = vec![json!({
            "chunk_index": 0,
            "user_body": "Investigate memory leak\nCheck heap profile",
            "agent_body": "Found leak in cache.\n\n\nHeap profile confirms fix."
        })];
        let turns = parse_agy_fts_chunks(&chunks);
        assert_eq!(turns.len(), 2);
        assert_eq!(turns[0].topic, "Investigate memory leak");
        assert_eq!(turns[1].topic, "Check heap profile");
    }

    #[test]
    fn extract_hook_session_and_cwd_handles_codex_and_agy_shapes() {
        let codex = json!({"session_id": "01a2-codex", "cwd": "/tmp/repo"});
        assert_eq!(
            extract_hook_session_and_cwd(&codex),
            (Some("01a2-codex".into()), Some("/tmp/repo".into()))
        );
        let codex_thread = json!({"payload": {"thread_id": "th-99", "cwd": "/tmp/t"}});
        assert_eq!(
            extract_hook_session_and_cwd(&codex_thread),
            (Some("th-99".into()), Some("/tmp/t".into()))
        );
        let agy = json!({"conversationId": "conv-abc", "workingDirectory": "/tmp/agy"});
        assert_eq!(
            extract_hook_session_and_cwd(&agy),
            (Some("conv-abc".into()), Some("/tmp/agy".into()))
        );
    }
}
