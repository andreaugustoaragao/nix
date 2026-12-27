use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use serde::Deserialize;
use serde_json::Value;

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolError {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub tool: String,
    #[serde(default)]
    pub target: Option<String>,
    #[serde(default)]
    pub args: Option<String>,
    #[serde(default)]
    pub snippet: String,
    #[serde(default)]
    pub output: String,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutlineTurn {
    #[serde(default)]
    pub i: usize,
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub topic: String,
    #[serde(default)]
    pub bullets: Vec<String>,
    #[serde(default)]
    pub prompt: String,
    #[serde(default)]
    pub response: String,
    #[serde(default)]
    pub files: Vec<String>,
    #[serde(default)]
    pub tools: usize,
    #[serde(default)]
    pub err: bool,
    #[serde(default)]
    pub tool_errors: Vec<ToolError>,
    #[serde(default)]
    pub time: String,
    #[serde(default)]
    pub dur_ms: u64,
    #[serde(default)]
    pub dur: String,
    #[serde(default)]
    pub gap: String,
    #[serde(default)]
    pub tok: String,
    #[serde(default)]
    pub cache: String,
    #[serde(default)]
    pub cost: String,
    #[serde(default)]
    pub imgs: Vec<String>,
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TernOutlineSnapshot {
    #[serde(default)]
    pub v: u32,
    #[serde(default)]
    pub source: String,
    #[serde(default)]
    pub pane: String,
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub cwd: String,
    #[serde(default)]
    pub updated_at: u64,
    #[serde(default)]
    pub updated: String,
    #[serde(default)]
    pub count: usize,
    #[serde(default)]
    pub tool_error_count: usize,
    #[serde(default)]
    pub timing: String,
    #[serde(default)]
    pub max_dur_ms: u64,
    #[serde(default)]
    pub turns: Vec<OutlineTurn>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FilterTab {
    All,
    Errors,
    Files,
}

impl FilterTab {
    pub const ALL: [Self; 3] = [Self::All, Self::Errors, Self::Files];

    pub const fn id(self) -> &'static str {
        match self {
            Self::All => "all",
            Self::Errors => "errors",
            Self::Files => "files",
        }
    }

    pub fn from_id(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|t| t.id() == id)
    }

    pub const fn index(self) -> usize {
        match self {
            Self::All => 0,
            Self::Errors => 1,
            Self::Files => 2,
        }
    }

    pub const fn turn(self, back: bool) -> Self {
        let n = Self::ALL.len();
        Self::ALL[(self.index() + if back { n - 1 } else { 1 }) % n]
    }
}

impl OutlineTurn {
    pub fn has_any_error(&self) -> bool {
        self.err || !self.tool_errors.is_empty()
    }

    pub fn has_files(&self) -> bool {
        !self.files.is_empty()
    }

    pub fn row_id(&self) -> String {
        if !self.id.is_empty() {
            self.id.clone()
        } else {
            format!("t{}", self.i)
        }
    }
}

impl TernOutlineSnapshot {
    pub fn filtered_turns(&self, tab: FilterTab) -> Vec<&OutlineTurn> {
        self.turns
            .iter()
            .filter(|t| match tab {
                FilterTab::All => true,
                FilterTab::Errors => t.has_any_error(),
                FilterTab::Files => t.has_files(),
            })
            .collect()
    }

    #[allow(dead_code)]
    pub fn max_turn_dur_label(&self) -> String {
        if let Some(best) = self
            .turns
            .iter()
            .filter(|t| t.dur_ms > 0)
            .max_by_key(|t| t.dur_ms)
        {
            if !best.dur.is_empty() {
                return best.dur.clone();
            }
            return format!("{:.1}s", best.dur_ms as f64 / 1000.0);
        }
        "—".to_string()
    }
}

pub fn panes_dir() -> PathBuf {
    if let Ok(state) = std::env::var("XDG_STATE_HOME") {
        if !state.is_empty() {
            return PathBuf::from(state).join("pi-outline").join("panes");
        }
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home)
        .join(".local")
        .join("state")
        .join("pi-outline")
        .join("panes")
}

pub fn sanitize_pane_id(pane_id: &str) -> String {
    let mut out = String::with_capacity(pane_id.len());
    let mut last_underscore = false;
    for ch in pane_id.chars() {
        if ch.is_ascii_alphanumeric() || ch == '.' || ch == '_' || ch == '-' {
            out.push(ch);
            last_underscore = false;
        } else if !last_underscore {
            out.push('_');
            last_underscore = true;
        }
    }
    out.truncate(80);
    if out.is_empty() {
        "pane".to_string()
    } else {
        out
    }
}

pub fn pane_snapshot_path(pane_id: &str) -> PathBuf {
    panes_dir().join(format!("{}.json", sanitize_pane_id(pane_id)))
}

pub fn find_newest_snapshot(dir: &Path) -> Option<PathBuf> {
    let entries = fs::read_dir(dir).ok()?;
    entries
        .filter_map(|e| e.ok())
        .map(|e| e.path())
        .filter(|p| p.extension().and_then(|s| s.to_str()) == Some("json"))
        .filter_map(|p| {
            let mtime = fs::metadata(&p).ok()?.modified().ok()?;
            Some((mtime, p))
        })
        .max_by_key(|(mtime, _)| *mtime)
        .map(|(_, p)| p)
}

pub fn load_snapshot(path: &Path) -> Result<TernOutlineSnapshot, String> {
    let raw = fs::read_to_string(path).map_err(|e| format!("{}: {e}", path.display()))?;
    let snap: TernOutlineSnapshot =
        serde_json::from_str(&raw).map_err(|e| format!("invalid snapshot JSON: {e}"))?;
    Ok(snap)
}

#[allow(dead_code)]
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionBrief {
    #[serde(default)]
    pub topic: String,
    #[serde(default)]
    pub goal: String,
    #[serde(default)]
    pub now: String,
    #[serde(default)]
    pub waiting_on: Option<String>,
    #[serde(default)]
    pub completed: Vec<String>,
    #[serde(default)]
    pub updated_at: u64,
}

#[derive(Debug, Deserialize)]
struct SessionBriefEntry {
    #[serde(rename = "type")]
    kind: String,
    #[serde(rename = "customType", default)]
    custom_type: String,
    data: Option<SessionBrief>,
}

pub fn sessions_dir() -> PathBuf {
    if let Ok(agent_dir) = std::env::var("PI_AGENT_DIR") {
        if !agent_dir.is_empty() {
            return PathBuf::from(agent_dir).join("sessions");
        }
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".pi").join("agent").join("sessions")
}

pub fn omp_sessions_dir() -> PathBuf {
    if let Ok(agent_dir) = std::env::var("PI_CODING_AGENT_DIR") {
        if !agent_dir.is_empty() {
            return PathBuf::from(agent_dir).join("sessions");
        }
    }
    let home = std::env::var("HOME").unwrap_or_else(|_| ".".to_string());
    PathBuf::from(home).join(".omp").join("agent").join("sessions")
}

pub fn encode_session_cwd(cwd: &str) -> String {
    let trimmed = cwd.trim_start_matches('/');
    format!("--{}--", trimmed.replace('/', "-"))
}

pub fn encode_omp_session_cwd(cwd: &str, home: &str) -> String {
    let norm_home = home.trim_end_matches('/');
    if !norm_home.is_empty() {
        if let Some(rel) = cwd.strip_prefix(norm_home).and_then(|r| r.strip_prefix('/')) {
            return format!("-{}", rel.replace('/', "-"));
        }
    }
    if let Some(rel) = cwd.strip_prefix("/tmp/") {
        return format!("-tmp-{}", rel.replace('/', "-"));
    }
    if cwd == "/tmp" {
        return "-tmp".to_string();
    }
    encode_session_cwd(cwd)
}

fn find_session_file_in_dir(dir: &Path, suffix: &str) -> Option<PathBuf> {
    let entries = fs::read_dir(dir).ok()?;
    for entry in entries.filter_map(|e| e.ok()) {
        let path = entry.path();
        if let Some(name) = path.file_name().and_then(|s| s.to_str()) {
            if name.ends_with(suffix) && path.is_file() {
                return Some(path);
            }
        }
    }
    None
}

fn find_session_file_in_root(root: &Path, cwd: &str, suffix: &str, is_omp: bool) -> Option<PathBuf> {
    if !cwd.is_empty() {
        let home = std::env::var("HOME").unwrap_or_default();
        let encoded = if is_omp {
            encode_omp_session_cwd(cwd, &home)
        } else {
            encode_session_cwd(cwd)
        };
        let dir = root.join(encoded);
        if let Some(found) = find_session_file_in_dir(&dir, suffix) {
            return Some(found);
        }
        if is_omp {
            let fallback_dir = root.join(encode_session_cwd(cwd));
            if let Some(found) = find_session_file_in_dir(&fallback_dir, suffix) {
                return Some(found);
            }
        }
    }
    let subdirs = fs::read_dir(root).ok()?;
    for entry in subdirs.filter_map(|e| e.ok()) {
        let path = entry.path();
        if path.is_dir() {
            if let Some(found) = find_session_file_in_dir(&path, suffix) {
                return Some(found);
            }
        }
    }
    None
}

pub fn find_session_file_for_source(source: &str, cwd: &str, session_id: &str) -> Option<PathBuf> {
    if session_id.is_empty() {
        return None;
    }
    let suffix = format!("_{session_id}.jsonl");
    let pi_root = sessions_dir();
    let omp_root = omp_sessions_dir();
    let roots: [(&Path, bool); 2] = if source == "omp" {
        [(&omp_root, true), (&pi_root, false)]
    } else {
        [(&pi_root, false), (&omp_root, true)]
    };
    for (root, is_omp) in roots {
        if let Some(found) = find_session_file_in_root(root, cwd, &suffix, is_omp) {
            return Some(found);
        }
    }
    None
}

pub fn parse_latest_session_brief(raw: &str) -> Option<SessionBrief> {
    let mut latest = None;
    for line in raw.lines() {
        if !line.contains("\"session-brief:v1\"") {
            continue;
        }
        if let Ok(entry) = serde_json::from_str::<SessionBriefEntry>(line) {
            if entry.kind == "custom" && entry.custom_type == "session-brief:v1" {
                if let Some(data) = entry.data {
                    if !data.goal.trim().is_empty() || !data.topic.trim().is_empty() {
                        latest = Some(data);
                    }
                }
            }
        }
    }
    latest
}

pub fn load_session_brief(path: &Path) -> Option<SessionBrief> {
    let raw = fs::read_to_string(path).ok()?;
    parse_latest_session_brief(&raw)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChangeKind {
    Edit,
    Write,
}

#[allow(dead_code)]
#[derive(Debug, Clone)]
pub struct FileChange {
    pub path: String,
    pub name: String,
    pub kind: ChangeKind,
    pub patch: String,
    pub added: usize,
    pub removed: usize,
}

fn file_basename(path: &str) -> String {
    Path::new(path)
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or(path)
        .to_string()
}

fn count_patch_lines(patch: &str) -> (usize, usize) {
    let mut added = 0;
    let mut removed = 0;
    for line in patch.lines() {
        if line.starts_with("+++") || line.starts_with("---") || line.starts_with("@@") {
            continue;
        }
        if line.starts_with('+') {
            added += 1;
        } else if line.starts_with('-') {
            removed += 1;
        }
    }
    (added, removed)
}

fn extract_path_from_patch(patch: &str) -> Option<String> {
    for line in patch.lines() {
        if let Some(rest) = line.strip_prefix("+++ ") {
            let trimmed = rest.trim();
            if trimmed != "/dev/null" && !trimmed.is_empty() {
                return Some(trimmed.strip_prefix("b/").unwrap_or(trimmed).to_string());
            }
        }
    }
    None
}

fn synthesize_write_patch(path: &str, content: &str) -> (String, usize) {
    const MAX_LINES: usize = 160;
    let lines: Vec<&str> = content.lines().collect();
    let total = lines.len();
    let shown = total.min(MAX_LINES);
    let mut out = format!("--- /dev/null\n+++ {path}\n@@ -0,0 +1,{shown} @@\n");
    for line in lines.iter().take(shown) {
        out.push('+');
        out.push_str(line);
        out.push('\n');
    }
    if total > MAX_LINES {
        out.push_str(&format!("+... ({} more lines truncated)\n", total - MAX_LINES));
    }
    (out, total)
}

fn record_file_change(
    map: &mut HashMap<String, Vec<FileChange>>,
    turn_id: &str,
    path: String,
    kind: ChangeKind,
    patch: String,
    added: usize,
    removed: usize,
) {
    let list = map.entry(turn_id.to_string()).or_default();
    if let Some(existing) = list.iter_mut().find(|c| c.path == path) {
        if !existing.patch.ends_with('\n') {
            existing.patch.push('\n');
        }
        existing.patch.push_str(&patch);
        existing.added += added;
        existing.removed += removed;
        if kind == ChangeKind::Edit {
            existing.kind = ChangeKind::Edit;
        }
    } else {
        list.push(FileChange {
            name: file_basename(&path),
            path,
            kind,
            patch,
            added,
            removed,
        });
    }
}

fn convert_omp_numbered_diff(path: &str, raw: &str) -> Option<(String, usize, usize)> {
    if raw.trim().is_empty() {
        return None;
    }
    let mut body = Vec::new();
    let mut added = 0usize;
    let mut removed = 0usize;
    for line in raw.lines() {
        if line.trim().is_empty() {
            if !body.is_empty() {
                body.push("@@ ... @@".to_string());
            }
            continue;
        }
        let Some((prefix, rest)) = line.split_once('|') else {
            body.push(format!(" {line}"));
            continue;
        };
        let trimmed_prefix = prefix.trim();
        if trimmed_prefix.starts_with('+') {
            added += 1;
            body.push(format!("+{rest}"));
        } else if trimmed_prefix.starts_with('-') {
            removed += 1;
            body.push(format!("-{rest}"));
        } else {
            body.push(format!(" {rest}"));
        }
    }
    if added == 0 && removed == 0 {
        return None;
    }
    let mut out = format!("--- a/{path}\n+++ b/{path}\n@@ -1 +1 @@\n");
    for row in body {
        out.push_str(&row);
        out.push('\n');
    }
    Some((out, added, removed))
}

pub fn parse_session_turn_diffs(
    raw: &str,
    known_turn_ids: &HashSet<String>,
) -> HashMap<String, Vec<FileChange>> {
    let mut result: HashMap<String, Vec<FileChange>> = HashMap::new();
    let mut current_turn_id: Option<String> = None;
    let mut pending_calls: HashMap<String, (String, Option<String>, Option<String>)> =
        HashMap::new();

    for line in raw.lines() {
        if !line.contains("\"message\"") {
            continue;
        }
        let Ok(entry) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if entry.get("type").and_then(Value::as_str) != Some("message") {
            continue;
        }
        let Some(msg) = entry.get("message") else {
            continue;
        };
        let role = msg.get("role").and_then(Value::as_str).unwrap_or("");
        match role {
            "user" => {
                let text = msg
                    .get("content")
                    .and_then(Value::as_str)
                    .or_else(|| {
                        msg.get("content")
                            .and_then(Value::as_array)
                            .and_then(|arr| arr.first())
                            .and_then(|p| p.get("text"))
                            .and_then(Value::as_str)
                    })
                    .unwrap_or("");
                if let Some(id) = entry.get("id").and_then(Value::as_str) {
                    if known_turn_ids.contains(id) {
                        current_turn_id = Some(id.to_string());
                    } else if !text.trim_start().starts_with("[Orchestrator →") {
                        current_turn_id = None;
                    }
                }
            }
            "assistant" => {
                if let Some(parts) = msg.get("content").and_then(Value::as_array) {
                    for part in parts {
                        if part.get("type").and_then(Value::as_str) != Some("toolCall") {
                            continue;
                        }
                        let name = part.get("name").and_then(Value::as_str).unwrap_or("");
                        if name != "edit" && name != "write" {
                            continue;
                        }
                        let Some(id) = part.get("id").and_then(Value::as_str) else {
                            continue;
                        };
                        let args = part.get("arguments");
                        let path = args
                            .and_then(|a| a.get("path"))
                            .and_then(Value::as_str)
                            .map(ToString::to_string);
                        let content = args
                            .and_then(|a| a.get("content"))
                            .and_then(Value::as_str)
                            .map(ToString::to_string);
                        pending_calls.insert(id.to_string(), (name.to_string(), path, content));
                    }
                }
            }
            "toolResult" => {
                if msg.get("isError").and_then(Value::as_bool) == Some(true) {
                    continue;
                }
                let Some(turn_id) = current_turn_id.as_deref() else {
                    continue;
                };
                let tool_name = msg.get("toolName").and_then(Value::as_str).unwrap_or("");
                if tool_name != "edit" && tool_name != "write" {
                    continue;
                }
                let call = msg
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .and_then(|id| pending_calls.remove(id));
                if tool_name == "edit" {
                    let details = msg.get("details");
                    if let Some(patch) = details.and_then(|d| d.get("patch")).and_then(Value::as_str) {
                        if !patch.trim().is_empty() {
                            let path = call
                                .and_then(|(_, p, _)| p)
                                .or_else(|| extract_path_from_patch(patch))
                                .unwrap_or_else(|| "unknown".to_string());
                            let (added, removed) = count_patch_lines(patch);
                            record_file_change(
                                &mut result,
                                turn_id,
                                path,
                                ChangeKind::Edit,
                                patch.to_string(),
                                added,
                                removed,
                            );
                        }
                    } else if let Some(per_file) = details
                        .and_then(|d| d.get("perFileResults"))
                        .and_then(Value::as_array)
                    {
                        for entry in per_file {
                            let Some(path) = entry.get("path").and_then(Value::as_str) else {
                                continue;
                            };
                            let Some(raw_diff) = entry.get("diff").and_then(Value::as_str) else {
                                continue;
                            };
                            if let Some((patch, added, removed)) =
                                convert_omp_numbered_diff(path, raw_diff)
                            {
                                record_file_change(
                                    &mut result,
                                    turn_id,
                                    path.to_string(),
                                    ChangeKind::Edit,
                                    patch,
                                    added,
                                    removed,
                                );
                            }
                        }
                    }
                } else if tool_name == "write" {
                    let Some((_, Some(path), Some(content))) = call else {
                        continue;
                    };
                    let (patch, added) = synthesize_write_patch(&path, &content);
                    record_file_change(
                        &mut result,
                        turn_id,
                        path,
                        ChangeKind::Write,
                        patch,
                        added,
                        0,
                    );
                }
            }
            _ => {}
        }
    }

    result
}

pub fn load_session_turn_diffs(
    path: &Path,
    known_turn_ids: &HashSet<String>,
) -> HashMap<String, Vec<FileChange>> {
    let Ok(raw) = fs::read_to_string(path) else {
        return HashMap::new();
    };
    parse_session_turn_diffs(&raw, known_turn_ids)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_pane_id_replaces_unsafe_chars() {
        assert_eq!(sanitize_pane_id("27"), "27");
        assert_eq!(sanitize_pane_id("pane/1:a"), "pane_1_a");
        assert_eq!(sanitize_pane_id(""), "pane");
    }

    #[test]
    fn deserialize_and_filter_snapshot() {
        let json = r#"{
            "v": 1,
            "source": "pi",
            "pane": "27",
            "sessionId": "abc",
            "cwd": "/tmp",
            "updatedAt": 1234,
            "updated": "17:52",
            "count": 2,
            "toolErrorCount": 1,
            "timing": "10s active",
            "maxDurMs": 8000,
            "turns": [
                {
                    "i": 1,
                    "id": "t1",
                    "topic": "First",
                    "bullets": ["Did a thing"],
                    "prompt": "hello",
                    "response": "world",
                    "files": ["src/main.rs"],
                    "tools": 2,
                    "err": false,
                    "toolErrors": [],
                    "time": "17:43",
                    "durMs": 8000,
                    "dur": "8s",
                    "tok": "12k",
                    "cost": "$0.02"
                },
                {
                    "i": 2,
                    "id": "t2",
                    "topic": "Second",
                    "err": true,
                    "toolErrors": [{"id":"c1","tool":"bash","snippet":"boom","output":"err"}]
                }
            ]
        }"#;
        let snap: TernOutlineSnapshot = serde_json::from_str(json).expect("parse snapshot");
        assert_eq!(snap.v, 1);
        assert_eq!(snap.filtered_turns(FilterTab::All).len(), 2);
        assert_eq!(snap.filtered_turns(FilterTab::Errors).len(), 1);
        assert_eq!(snap.filtered_turns(FilterTab::Files).len(), 1);
        assert_eq!(snap.max_turn_dur_label(), "8s");
    }

    #[test]
    fn encode_session_cwd_matches_pi_layout() {
        assert_eq!(encode_session_cwd("/tmp"), "--tmp--");
        assert_eq!(
            encode_session_cwd("/home/aragao/projects/personal/pi-outline-tsp"),
            "--home-aragao-projects-personal-pi-outline-tsp--"
        );
    }

    #[test]
    fn parse_latest_session_brief_takes_last_entry() {
        let jsonl = r#"{"type":"user","text":"hi"}
{"type":"custom","customType":"session-brief:v1","data":{"topic":"Old","goal":"Old goal","now":"working"}}
{"type":"custom","customType":"session-brief:v1","data":{"topic":"New","goal":"Ship it","now":"Done","waitingOn":"Confirm"}}
"#;
        let brief = parse_latest_session_brief(jsonl).expect("brief");
        assert_eq!(brief.topic, "New");
        assert_eq!(brief.goal, "Ship it");
        assert_eq!(brief.now, "Done");
        assert_eq!(brief.waiting_on.as_deref(), Some("Confirm"));
    }

    #[test]
    fn parse_session_turn_diffs_extracts_edit_and_write() {
        let jsonl = r#"{"type":"message","id":"u1","message":{"role":"user","content":"go"}}
{"type":"message","id":"a1","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"write","arguments":{"path":"/tmp/a.rs","content":"fn main() {}\n"}},{"type":"toolCall","id":"c2","name":"edit","arguments":{"path":"/tmp/b.rs"}}]}}
{"type":"message","id":"r1","message":{"role":"toolResult","toolName":"write","toolCallId":"c1","isError":false,"content":[{"type":"text","text":"ok"}]}}
{"type":"message","id":"r2","message":{"role":"toolResult","toolName":"edit","toolCallId":"c2","isError":false,"details":{"patch":"--- /tmp/b.rs\n+++ /tmp/b.rs\n@@ -1,2 +1,2 @@\n-old\n+new\n+more\n"}}}
"#;
        let mut known = HashSet::new();
        known.insert("u1".to_string());
        let diffs = parse_session_turn_diffs(jsonl, &known);
        let list = diffs.get("u1").expect("u1 diffs");
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].name, "a.rs");
        assert_eq!(list[0].kind, ChangeKind::Write);
        assert_eq!(list[0].added, 1);
        assert_eq!(list[0].removed, 0);
        assert_eq!(list[1].name, "b.rs");
        assert_eq!(list[1].kind, ChangeKind::Edit);
        assert_eq!(list[1].added, 2);
        assert_eq!(list[1].removed, 1);
    }

    #[test]
    fn parse_session_turn_diffs_isolates_unknown_user_turn() {
        let jsonl = r#"{"type":"message","id":"u1","message":{"role":"user","content":"go"}}
{"type":"message","id":"o1","message":{"role":"user","content":"[Orchestrator → Executor] do work"}}
{"type":"message","id":"a1","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"write","arguments":{"path":"/tmp/a.rs","content":"fn a() {}\n"}}]}}
{"type":"message","id":"r1","message":{"role":"toolResult","toolName":"write","toolCallId":"c1","isError":false}}
{"type":"message","id":"u2","message":{"role":"user","content":"new turn not in snapshot yet"}}
{"type":"message","id":"a2","message":{"role":"assistant","content":[{"type":"toolCall","id":"c2","name":"write","arguments":{"path":"/tmp/b.rs","content":"fn b() {}\n"}}]}}
{"type":"message","id":"r2","message":{"role":"toolResult","toolName":"write","toolCallId":"c2","isError":false}}
"#;
        let mut known = HashSet::new();
        known.insert("u1".to_string());
        let diffs = parse_session_turn_diffs(jsonl, &known);
        let list = diffs.get("u1").expect("u1 diffs");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "a.rs");
    }

    #[test]
    fn parse_session_turn_diffs_extracts_omp_per_file_results_and_encodes_omp_cwd() {
        assert_eq!(
            encode_omp_session_cwd("/home/aragao/projects/personal/nix", "/home/aragao"),
            "-projects-personal-nix"
        );
        assert_eq!(encode_omp_session_cwd("/tmp/work", "/home/aragao"), "-tmp-work");
        assert_eq!(encode_omp_session_cwd("/etc/nixos", "/home/aragao"), "--etc-nixos--");

        let jsonl = r#"{"type":"message","id":"u1","message":{"role":"user","content":"edit"}}
{"type":"message","id":"a1","message":{"role":"assistant","content":[{"type":"toolCall","id":"c1","name":"edit","arguments":{"input":"[src/lib.rs#ABCD]\nPUT 2.=2:\n+let x = 2;"}}]}}
{"type":"message","id":"r1","message":{"role":"toolResult","toolName":"edit","toolCallId":"c1","isError":false,"details":{"perFileResults":[{"path":"/repo/src/lib.rs","diff":" 1|fn main() {\n-2|let x = 1;\n+2|let x = 2;\n+3|println!(\"{x}\");\n 4|}"}]}}}
"#;
        let mut known = HashSet::new();
        known.insert("u1".to_string());
        let diffs = parse_session_turn_diffs(jsonl, &known);
        let list = diffs.get("u1").expect("u1 omp diffs");
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].name, "lib.rs");
        assert_eq!(list[0].kind, ChangeKind::Edit);
        assert_eq!(list[0].added, 2);
        assert_eq!(list[0].removed, 1);
        assert!(list[0].patch.contains("+let x = 2;"));
        assert!(list[0].patch.contains("-let x = 1;"));
    }
}
