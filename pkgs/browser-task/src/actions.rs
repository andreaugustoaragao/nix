use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::File;
use std::io::{self, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::cdp::Cdp;

const MAX_EXPRESSION: usize = 64 * 1024;
const MAX_TEXT: usize = 64 * 1024;
const MAX_RESULT: usize = 100_000;
const MAX_SCREENSHOT: usize = 16 * 1024 * 1024;
const MAX_PIXELS: u64 = 16 * 1024 * 1024;
const MAX_UPLOAD_BYTES: u64 = 26_214_400;
const MAX_DOWNLOAD_BYTES: u64 = 26_214_400;

struct BoundedCount(usize);

impl Write for BoundedCount {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0 = self.0.saturating_add(bytes.len());
        if self.0 > MAX_RESULT {
            return Err(io::Error::other("evaluate result too large"));
        }
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

#[derive(Debug, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum Target {
    Ref(RefTarget),
    Role(RoleTarget),
}

#[derive(Debug, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RefTarget {
    pub r#ref: String,
}

#[derive(Debug, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RoleTarget {
    pub role: String,
    pub name: String,
    #[serde(default)]
    pub exact: bool,
}

#[derive(Debug, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum UploadTarget {
    Known(Target),
    Selector(SelectorTarget),
}

#[derive(Debug, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SelectorTarget {
    pub selector: String,
}

#[derive(Debug, Serialize, Deserialize, JsonSchema, Clone, Copy)]
#[serde(rename_all = "snake_case")]
pub enum WaitState {
    Visible,
    Hidden,
    Attached,
    Detached,
}

#[derive(Debug, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
pub enum Action {
    #[serde(skip)]
    #[schemars(skip)]
    Assistance {
        request: crate::assistance::UserAction,
    },
    Navigate {
        url: String,
    },
    Snapshot {
        max_nodes: Option<u16>,
        max_chars: Option<u32>,
        depth: Option<u8>,
    },
    Evaluate {
        expression: String,
    },
    Click {
        target: Target,
    },
    Fill {
        target: Target,
        text: String,
    },
    Key {
        key: String,
    },
    Wait {
        target: Target,
        state: Option<WaitState>,
    },
    Scroll {
        x: i32,
        y: i32,
    },
    Viewport {
        width: u16,
        height: u16,
    },
    Screenshot {
        full_page: Option<bool>,
    },
    Upload {
        target: UploadTarget,
        files: Vec<String>,
    },
    Download {
        url: String,
        dest_dir: String,
        max_bytes: Option<u64>,
        allowed_hosts: Option<Vec<String>>,
    },
}

impl Action {
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Assistance { request } => request.kind(),
            Self::Navigate { .. } => "navigate",
            Self::Snapshot { .. } => "snapshot",
            Self::Evaluate { .. } => "evaluate",
            Self::Click { .. } => "click",
            Self::Fill { .. } => "fill",
            Self::Key { .. } => "key",
            Self::Wait { .. } => "wait",
            Self::Scroll { .. } => "scroll",
            Self::Viewport { .. } => "viewport",
            Self::Screenshot { .. } => "screenshot",
            Self::Upload { .. } => "upload",
            Self::Download { .. } => "download",
        }
    }
}

#[derive(Serialize, Deserialize, Default)]
pub struct RefRecord {
    pub backend_node_id: u64,
    pub loader_id: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Viewport {
    pub width: u16,
    pub height: u16,
}

pub struct ActionOutput {
    pub result: Value,
    pub screenshot: Option<Vec<u8>>,
}

impl ActionOutput {
    fn value(result: Value) -> Self {
        Self {
            result,
            screenshot: None,
        }
    }
}

fn checked_call(
    cdp: &mut Cdp,
    method: &str,
    params: Value,
    session: &str,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<Value, String> {
    if cancel.load(Ordering::Relaxed) {
        return Err("action cancelled".into());
    }
    if Instant::now() >= deadline {
        return Err("action timed out".into());
    }
    cdp.call(method, params, Some(session), deadline, cancel)
}

fn loader_id(
    cdp: &mut Cdp,
    session: &str,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<String, String> {
    let tree = checked_call(
        cdp,
        "Page.getFrameTree",
        json!({}),
        session,
        deadline,
        cancel,
    )?;
    tree.pointer("/frameTree/frame/loaderId")
        .and_then(Value::as_str)
        .map(str::to_owned)
        .ok_or_else(|| "page has no main-frame loader".into())
}

fn validate_url(url: &str) -> Result<(), String> {
    if url == "about:blank" {
        return Ok(());
    }
    let rest = url
        .strip_prefix("http://")
        .or_else(|| url.strip_prefix("https://"))
        .ok_or_else(|| "navigate requires an http, https, or about:blank URL".to_string())?;
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || url.chars().any(char::is_whitespace) {
        return Err("navigate URL has no host or contains whitespace".into());
    }
    Ok(())
}

static EVAL_OBJECT_GROUP_SEQ: AtomicU64 = AtomicU64::new(1);

fn evaluate_internal(
    cdp: &mut Cdp,
    session: &str,
    expression: &str,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<Value, String> {
    if expression.len() > MAX_EXPRESSION {
        return Err("JavaScript expression exceeds 64 KiB".into());
    }
    let millis = deadline
        .saturating_duration_since(Instant::now())
        .as_millis()
        .clamp(1, 300_000) as u64;
    let group = format!(
        "browser-task-eval-{}",
        EVAL_OBJECT_GROUP_SEQ.fetch_add(1, Ordering::Relaxed)
    );
    let outcome = evaluate_in_group(cdp, session, expression, &group, millis, deadline, cancel);
    let _ = cdp.recovery_call(
        "Runtime.releaseObjectGroup",
        json!({ "objectGroup": group }),
        Some(session),
        Instant::now() + Duration::from_secs(2),
    );
    outcome
}

fn evaluate_in_group(
    cdp: &mut Cdp,
    session: &str,
    expression: &str,
    group: &str,
    millis: u64,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<Value, String> {
    let mut response = checked_call(
        cdp,
        "Runtime.evaluate",
        json!({
            "expression": expression,
            "objectGroup": group,
            "returnByValue": false,
            "awaitPromise": false,
            "timeout": millis,
            "generatePreview": false
        }),
        session,
        deadline,
        cancel,
    )?;
    if let Some(exception) = response.get("exceptionDetails") {
        let description = exception
            .pointer("/exception/description")
            .or_else(|| exception.get("text"))
            .and_then(Value::as_str)
            .unwrap_or("JavaScript exception");
        return Err(format!("evaluate failed: {}", truncate(description, 500)));
    }
    let mut object = response
        .as_object_mut()
        .and_then(|map| map.remove("result"))
        .ok_or_else(|| "evaluate returned no result".to_string())?;
    if object.get("subtype").and_then(Value::as_str) == Some("promise") {
        return Err(
            "evaluate returned a Promise; wrap async work in a pollable state variable".into(),
        );
    }
    let object_id = object
        .get("objectId")
        .and_then(Value::as_str)
        .map(str::to_string);
    let value = if let Some(oid) = object_id {
        let serializer = format!(
            "function() {{ const s = JSON.stringify(this); if (s === undefined) return {{ kind: 'null' }}; if (new TextEncoder().encode(s).length > {MAX_RESULT}) return {{ kind: 'too_large' }}; return {{ kind: 'json', text: s }}; }}"
        );
        let serialized = checked_call(
            cdp,
            "Runtime.callFunctionOn",
            json!({
                "objectId": oid,
                "objectGroup": group,
                "functionDeclaration": serializer,
                "returnByValue": true,
                "awaitPromise": false,
                "generatePreview": false
            }),
            session,
            deadline,
            cancel,
        );
        let mut serialized = match serialized {
            Ok(resp) => resp,
            Err(err) => {
                if err.contains("timed out") {
                    let _ = cdp.recovery_call(
                        "Runtime.terminateExecution",
                        json!({}),
                        Some(session),
                        Instant::now() + Duration::from_secs(2),
                    );
                }
                return Err(err);
            }
        };
        if let Some(exception) = serialized.get("exceptionDetails") {
            let description = exception
                .pointer("/exception/description")
                .or_else(|| exception.get("text"))
                .and_then(Value::as_str)
                .unwrap_or("value could not be serialized");
            return Err(format!("evaluate failed: {}", truncate(description, 500)));
        }
        let payload = serialized
            .as_object_mut()
            .and_then(|map| map.remove("result"))
            .and_then(|mut result| result.as_object_mut()?.remove("value"))
            .unwrap_or(Value::Null);
        match payload.get("kind").and_then(Value::as_str) {
            Some("too_large") => return Err("evaluate result exceeds 100,000 bytes".into()),
            Some("null") => Value::Null,
            Some("json") => {
                let text = payload
                    .get("text")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "evaluate serializer returned invalid json payload".to_string())?;
                if text.len() > MAX_RESULT {
                    return Err("evaluate result exceeds 100,000 bytes".into());
                }
                serde_json::from_str(text)
                    .map_err(|e| format!("evaluate failed to decode serialized JSON: {e}"))?
            }
            _ => payload,
        }
    } else {
        object
            .as_object_mut()
            .and_then(|map| map.remove("value"))
            .unwrap_or(Value::Null)
    };
    if serde_json::to_writer(BoundedCount(0), &value).is_err() {
        return Err("evaluate result exceeds 100,000 bytes".into());
    }
    Ok(value)
}

fn truncate(s: &str, max: usize) -> &str {
    if s.len() <= max {
        return s;
    }
    let mut cut = max;
    while !s.is_char_boundary(cut) {
        cut -= 1;
    }
    &s[..cut]
}

fn ax_nodes(
    cdp: &mut Cdp,
    session: &str,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<Vec<Value>, String> {
    let mut response = checked_call(
        cdp,
        "Accessibility.getFullAXTree",
        json!({}),
        session,
        deadline,
        cancel,
    )?;
    response
        .as_object_mut()
        .and_then(|map| map.remove("nodes"))
        .and_then(|value| match value {
            Value::Array(nodes) => Some(nodes),
            _ => None,
        })
        .ok_or_else(|| "browser returned no accessibility tree".into())
}

fn ax_value<'a>(node: &'a Value, property: &str) -> &'a str {
    node.get(property)
        .and_then(|value| value.get("value"))
        .and_then(Value::as_str)
        .unwrap_or("")
}

fn ax_ignored(node: &Value) -> bool {
    node.get("ignored").and_then(Value::as_bool) == Some(true)
}

struct SnapshotLimits {
    max_nodes: Option<u16>,
    max_chars: Option<u32>,
    depth: Option<u8>,
}

fn snapshot(
    cdp: &mut Cdp,
    session: &str,
    refs: &mut BTreeMap<String, RefRecord>,
    limits: SnapshotLimits,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<ActionOutput, String> {
    refs.clear();
    let node_limit = usize::from(limits.max_nodes.unwrap_or(1500));
    let char_limit = limits.max_chars.unwrap_or(40_000) as usize;
    let depth_limit = usize::from(limits.depth.unwrap_or(12));
    if node_limit == 0
        || node_limit > 5000
        || char_limit == 0
        || char_limit > 100_000
        || depth_limit > 32
    {
        return Err("snapshot limits must be nodes 1..5000, chars 1..100000, depth 0..32".into());
    }
    let loader = loader_id(cdp, session, deadline, cancel)?;
    let nodes = ax_nodes(cdp, session, deadline, cancel)?;
    let mut by_id = HashMap::new();
    let mut children = HashSet::new();
    for (index, node) in nodes.iter().enumerate() {
        if let Some(id) = node.get("nodeId").and_then(Value::as_str) {
            by_id.insert(id.to_string(), index);
        }
        if let Some(ids) = node.get("childIds").and_then(Value::as_array) {
            for id in ids.iter().filter_map(Value::as_str) {
                children.insert(id.to_string());
            }
        }
    }
    let mut roots = Vec::new();
    for (index, node) in nodes.iter().enumerate() {
        let id = node.get("nodeId").and_then(Value::as_str).unwrap_or("");
        if !children.contains(id) {
            roots.push(index);
        }
    }
    if roots.is_empty() && !nodes.is_empty() {
        roots.push(0);
    }
    let mut stack: Vec<(usize, usize)> = roots.into_iter().rev().map(|index| (index, 0)).collect();
    let mut text = String::new();
    let mut emitted = 0;
    let mut truncated = false;
    let mut visited = HashSet::new();
    while let Some((index, level)) = stack.pop() {
        if cancel.load(Ordering::Relaxed) {
            return Err("action cancelled".into());
        }
        if !visited.insert(index) {
            continue;
        }
        if level > depth_limit {
            truncated = true;
            continue;
        }
        let node = &nodes[index];
        let ignored = ax_ignored(node);
        let next_level = if ignored { level } else { level + 1 };
        if !ignored {
            if emitted >= node_limit {
                truncated = true;
                break;
            }
            let role = ax_value(node, "role");
            let name = ax_value(node, "name");
            let mut line = format!("{}- ", "  ".repeat(level));
            let backend_id = node.get("backendDOMNodeId").and_then(Value::as_u64);
            let token = backend_id.filter(|id| *id != 0).map(|_| loop {
                let candidate = format!("r_{:032x}", rand::random::<u128>());
                if !refs.contains_key(&candidate) {
                    break candidate;
                }
            });
            if let Some(token) = &token {
                line.push_str(&format!("[ref={token}] "));
            }
            line.push_str(role);
            if !name.is_empty() {
                line.push(' ');
                line.push_str(&serde_json::to_string(truncate(name, 500)).unwrap_or_default());
            }
            line.push('\n');
            if text.len() + line.len() > char_limit {
                truncated = true;
                break;
            }
            if let (Some(id), Some(token)) = (backend_id, token) {
                refs.insert(
                    token,
                    RefRecord {
                        backend_node_id: id,
                        loader_id: loader.clone(),
                    },
                );
            }
            text.push_str(&line);
            emitted += 1;
        }
        if let Some(ids) = node.get("childIds").and_then(Value::as_array) {
            for id in ids.iter().rev().filter_map(Value::as_str) {
                if let Some(&child_index) = by_id.get(id) {
                    stack.push((child_index, next_level));
                }
            }
        }
    }
    Ok(ActionOutput::value(
        json!({"text": text, "truncated": truncated}),
    ))
}

fn role_backend(
    cdp: &mut Cdp,
    session: &str,
    target: &RoleTarget,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<Option<u64>, String> {
    if target.role.is_empty() || target.role.len() > 100 || target.name.len() > 500 {
        return Err("role target has an invalid role or name length".into());
    }
    let nodes = ax_nodes(cdp, session, deadline, cancel)?;
    let mut found = None;
    for node in &nodes {
        if ax_ignored(node) || !ax_value(node, "role").eq_ignore_ascii_case(&target.role) {
            continue;
        }
        let name = ax_value(node, "name");
        let matches = if target.exact {
            name == target.name
        } else {
            name.to_lowercase().contains(&target.name.to_lowercase())
        };
        if !matches {
            continue;
        }
        let Some(id) = node.get("backendDOMNodeId").and_then(Value::as_u64) else {
            continue;
        };
        if found.is_some() {
            return Err("role target matches multiple accessible elements".into());
        }
        found = Some(id);
    }
    Ok(found)
}

fn target_backend(
    cdp: &mut Cdp,
    session: &str,
    target: &Target,
    refs: &BTreeMap<String, RefRecord>,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<Option<u64>, String> {
    match target {
        Target::Ref(RefTarget { r#ref }) => {
            let record = refs
                .get(r#ref)
                .ok_or_else(|| "unknown or expired snapshot ref".to_string())?;
            if record.loader_id != loader_id(cdp, session, deadline, cancel)? {
                return Err("stale snapshot ref after navigation".into());
            }
            Ok(Some(record.backend_node_id))
        }
        Target::Role(role) => role_backend(cdp, session, role, deadline, cancel),
    }
}

fn inspect_node(
    cdp: &mut Cdp,
    session: &str,
    backend_id: u64,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<Value, String> {
    let resolved = checked_call(
        cdp,
        "DOM.resolveNode",
        json!({"backendNodeId": backend_id}),
        session,
        deadline,
        cancel,
    )
    .map_err(|error| {
        if error.contains("No node with given id") || error.contains("Could not find node") {
            "target node is detached".to_string()
        } else {
            error
        }
    })?;
    let object_id = resolved
        .pointer("/object/objectId")
        .and_then(Value::as_str)
        .ok_or_else(|| "target node is detached".to_string())?;
    let inspected = checked_call(
        cdp,
        "Runtime.callFunctionOn",
        json!({
            "objectId": object_id,
            "functionDeclaration": "function() { if (!(this instanceof Element) || !this.isConnected || this.ownerDocument !== document || this.ownerDocument.defaultView !== top) return {connected:false}; const r=this.getBoundingClientRect(); const s=getComputedStyle(this); const x=r.left+r.width/2,y=r.top+r.height/2; const hit=document.elementFromPoint(x,y); return {connected:true,visible:r.width>0&&r.height>0&&s.display!=='none'&&s.visibility!=='hidden'&&s.visibility!=='collapse'&&Number(s.opacity)>0&&x>=0&&y>=0&&x<innerWidth&&y<innerHeight,enabled:!this.matches(':disabled')&&this.getAttribute('aria-disabled')!=='true',editable:this.matches('input:not([readonly]),textarea:not([readonly])')||this.isContentEditable,x,y,hit:!!hit&&(hit===this||this.contains(hit))}; }",
            "returnByValue": true,
            "awaitPromise": false
        }),
        session,
        deadline,
        cancel,
    )?;
    if inspected.get("exceptionDetails").is_some() {
        return Err("target node cannot be inspected in the main document".into());
    }
    inspected
        .pointer("/result/value")
        .cloned()
        .ok_or_else(|| "target inspection returned no value".into())
}

fn upload_basename(path: &str) -> Result<&str, String> {
    if !path.starts_with('/') || path.contains('\0') {
        return Err("upload path must be absolute".into());
    }
    let name = path.rsplit('/').next().unwrap_or("");
    let bytes = name.as_bytes();
    if !(1..=180).contains(&bytes.len())
        || name == "."
        || name == ".."
        || bytes
            .iter()
            .any(|byte| *byte < 0x20 || *byte == 0x7f || *byte == b'/')
    {
        return Err("upload filename is empty, too long, or contains a control character".into());
    }
    Ok(name)
}

struct UploadFile {
    path: String,
    size: u64,
}

fn open_upload(path: &str) -> Result<UploadFile, String> {
    upload_basename(path)?;
    let file = File::options()
        .read(true)
        .custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW | libc::O_CLOEXEC)
        .open(path)
        .map_err(|error| {
            if error.raw_os_error() == Some(libc::ELOOP) {
                "upload path is a symlink".to_string()
            } else {
                format!("upload path cannot be opened: {error}")
            }
        })?;
    let metadata = file
        .metadata()
        .map_err(|error| format!("upload path cannot be inspected: {error}"))?;
    let mode = metadata.mode();
    if mode & u32::from(libc::S_IFMT) != u32::from(libc::S_IFREG) {
        return Err("upload path is not a regular file".into());
    }
    if metadata.size() == 0 || metadata.size() > MAX_UPLOAD_BYTES {
        return Err("upload file must be 1 byte through 25 MiB".into());
    }
    let descriptor = file.as_raw_fd();
    let verified = verified_descriptor_path(path, descriptor, &metadata)?;
    drop(file);
    Ok(UploadFile {
        path: verified,
        size: metadata.size(),
    })
}

fn verified_descriptor_path(
    path: &str,
    descriptor: i32,
    opened: &std::fs::Metadata,
) -> Result<String, String> {
    let linked = descriptor_path(descriptor)?;
    if linked.as_os_str().is_empty() || linked.to_string_lossy().ends_with(" (deleted)") {
        return Err("upload path changed while it was opened".into());
    }
    let confirmed = std::fs::metadata(&linked)
        .map_err(|error| format!("upload descriptor cannot be verified: {error}"))?;
    if confirmed.dev() != opened.dev()
        || confirmed.ino() != opened.ino()
        || confirmed.mode() & u32::from(libc::S_IFMT) != u32::from(libc::S_IFREG)
    {
        return Err("upload path changed while it was opened".into());
    }
    let canonical = std::fs::canonicalize(path)
        .map_err(|error| format!("upload path cannot be verified: {error}"))?;
    if canonical != linked {
        return Err("upload path changed while it was opened".into());
    }
    canonical
        .into_os_string()
        .into_string()
        .map_err(|_| "upload path is not valid UTF-8".to_string())
}

fn descriptor_path(descriptor: i32) -> Result<std::path::PathBuf, String> {
    #[cfg(target_os = "linux")]
    {
        std::fs::read_link(format!("/proc/self/fd/{descriptor}"))
            .map_err(|error| format!("upload descriptor cannot be verified: {error}"))
    }
    #[cfg(target_os = "macos")]
    {
        let mut buffer = [0u8; 4096];
        let result = unsafe { libc::fcntl(descriptor, libc::F_GETPATH, buffer.as_mut_ptr()) };
        if result != 0 {
            return Err(format!(
                "upload descriptor cannot be verified: {}",
                std::io::Error::last_os_error()
            ));
        }
        let length = buffer
            .iter()
            .position(|byte| *byte == 0)
            .unwrap_or(buffer.len());
        let text = std::str::from_utf8(&buffer[..length])
            .map_err(|_| "upload path is not valid UTF-8".to_string())?;
        Ok(std::path::PathBuf::from(text))
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    {
        let _ = descriptor;
        Err("upload descriptor verification is unsupported on this platform".into())
    }
}

fn upload_files(paths: &[String]) -> Result<Vec<String>, String> {
    if !(1..=4).contains(&paths.len()) {
        return Err("upload accepts 1 through 4 files".into());
    }
    let mut opened = Vec::with_capacity(paths.len());
    let mut total = 0u64;
    let mut names = HashSet::new();
    for path in paths {
        let file = open_upload(path)?;
        total = total.saturating_add(file.size);
        if total > MAX_UPLOAD_BYTES {
            return Err("upload exceeds 25 MiB in total".into());
        }
        if !names.insert(upload_basename(&file.path)?.to_owned()) {
            return Err("upload filenames must be unique".into());
        }
        opened.push(file.path);
    }
    Ok(opened)
}

fn query_selector(
    cdp: &mut Cdp,
    session: &str,
    selector: &str,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<u64, String> {
    if !(1..=256).contains(&selector.len()) {
        return Err("upload selector must be 1 through 256 characters".into());
    }
    let document = checked_call(
        cdp,
        "DOM.getDocument",
        json!({"depth":0,"pierce":false}),
        session,
        deadline,
        cancel,
    )?;
    let root = document
        .pointer("/root/nodeId")
        .and_then(Value::as_u64)
        .ok_or("page document is unavailable")?;
    let found = checked_call(
        cdp,
        "DOM.querySelectorAll",
        json!({"nodeId": root, "selector": selector}),
        session,
        deadline,
        cancel,
    )
    .map_err(|error| format!("upload selector is invalid: {}", truncate(&error, 300)))?;
    let nodes = found
        .get("nodeIds")
        .and_then(Value::as_array)
        .ok_or("upload selector returned no nodes")?;
    let ids: Vec<u64> = nodes
        .iter()
        .filter_map(Value::as_u64)
        .filter(|id| *id != 0)
        .collect();
    if ids.len() != 1 {
        return Err("upload selector must match exactly one node".into());
    }
    let described = checked_call(
        cdp,
        "DOM.describeNode",
        json!({"nodeId": ids[0]}),
        session,
        deadline,
        cancel,
    )?;
    described
        .pointer("/node/backendNodeId")
        .and_then(Value::as_u64)
        .filter(|id| *id != 0)
        .ok_or_else(|| "upload target is detached".into())
}

fn upload_target(
    cdp: &mut Cdp,
    session: &str,
    target: &UploadTarget,
    file_count: usize,
    refs: &BTreeMap<String, RefRecord>,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<u64, String> {
    let backend = match target {
        UploadTarget::Known(target) => {
            target_backend(cdp, session, target, refs, deadline, cancel)?
                .ok_or_else(|| "target has no accessible match".to_string())?
        }
        UploadTarget::Selector(SelectorTarget { selector }) => {
            query_selector(cdp, session, selector, deadline, cancel)?
        }
    };
    let resolved = checked_call(
        cdp,
        "DOM.resolveNode",
        json!({"backendNodeId": backend}),
        session,
        deadline,
        cancel,
    )
    .map_err(|error| {
        if error.contains("No node with given id") || error.contains("Could not find node") {
            "target node is detached".to_string()
        } else {
            error
        }
    })?;
    let object_id = resolved
        .pointer("/object/objectId")
        .and_then(Value::as_str)
        .ok_or("target node is detached")?;
    let inspected = checked_call(
        cdp,
        "Runtime.callFunctionOn",
        json!({
            "objectId": object_id,
            "functionDeclaration": "function(count) { if (!(this instanceof HTMLInputElement) || this.type !== 'file' || !this.isConnected || this.ownerDocument !== document || this.ownerDocument.defaultView !== top) return {accepted:false}; return {accepted:true, enabled:!this.disabled && this.getAttribute('aria-disabled') !== 'true', multiple:this.multiple, count}; }",
            "arguments": [{"value": file_count}],
            "returnByValue": true,
            "awaitPromise": false
        }),
        session,
        deadline,
        cancel,
    )?;
    if inspected.get("exceptionDetails").is_some() {
        return Err("upload target cannot be inspected in the main document".into());
    }
    let state = inspected
        .pointer("/result/value")
        .cloned()
        .ok_or("upload target inspection returned no value")?;
    if state.get("accepted").and_then(Value::as_bool) != Some(true) {
        return Err("upload target is not a connected file input in the top document".into());
    }
    if state.get("enabled").and_then(Value::as_bool) != Some(true) {
        return Err("upload target is disabled".into());
    }
    if file_count != 1 && state.get("multiple").and_then(Value::as_bool) != Some(true) {
        return Err("upload target accepts only one file".into());
    }
    Ok(backend)
}

fn upload(
    cdp: &mut Cdp,
    session: &str,
    target: &UploadTarget,
    files: &[String],
    refs: &BTreeMap<String, RefRecord>,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<ActionOutput, String> {
    let verified = upload_files(files)?;
    let backend = upload_target(cdp, session, target, verified.len(), refs, deadline, cancel)?;
    checked_call(
        cdp,
        "DOM.setFileInputFiles",
        json!({"files": verified, "backendNodeId": backend}),
        session,
        deadline,
        cancel,
    )?;
    Ok(ActionOutput::value(
        json!({"ok": true, "count": verified.len()}),
    ))
}

fn live_target(
    cdp: &mut Cdp,
    session: &str,
    target: &Target,
    refs: &BTreeMap<String, RefRecord>,
    editable: bool,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<(f64, f64), String> {
    let id = target_backend(cdp, session, target, refs, deadline, cancel)?
        .ok_or_else(|| "target has no accessible match".to_string())?;
    let mut state = inspect_node(cdp, session, id, deadline, cancel)?;
    if state.get("connected").and_then(Value::as_bool) != Some(true) {
        return Err("target is detached or in an unsupported frame".into());
    }
    if state.get("visible").and_then(Value::as_bool) != Some(true) {
        checked_call(
            cdp,
            "DOM.scrollIntoViewIfNeeded",
            json!({"backendNodeId":id}),
            session,
            deadline,
            cancel,
        )?;
        state = inspect_node(cdp, session, id, deadline, cancel)?;
    }
    if state.get("visible").and_then(Value::as_bool) != Some(true) {
        return Err("target is not visible".into());
    }
    if state.get("enabled").and_then(Value::as_bool) != Some(true) {
        return Err("target is disabled".into());
    }
    if editable && state.get("editable").and_then(Value::as_bool) != Some(true) {
        return Err("target is not editable".into());
    }
    if state.get("hit").and_then(Value::as_bool) != Some(true) {
        return Err("target is obscured".into());
    }
    let x = state
        .get("x")
        .and_then(Value::as_f64)
        .ok_or("target has no x coordinate")?;
    let y = state
        .get("y")
        .and_then(Value::as_f64)
        .ok_or("target has no y coordinate")?;
    Ok((x, y))
}

fn mouse_click(
    cdp: &mut Cdp,
    session: &str,
    x: f64,
    y: f64,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<(), String> {
    checked_call(
        cdp,
        "Input.dispatchMouseEvent",
        json!({"type":"mouseMoved","x":x,"y":y}),
        session,
        deadline,
        cancel,
    )?;
    checked_call(
        cdp,
        "Input.dispatchMouseEvent",
        json!({"type":"mousePressed","x":x,"y":y,"button":"left","clickCount":1}),
        session,
        deadline,
        cancel,
    )?;
    checked_call(
        cdp,
        "Input.dispatchMouseEvent",
        json!({"type":"mouseReleased","x":x,"y":y,"button":"left","clickCount":1}),
        session,
        deadline,
        cancel,
    )?;
    Ok(())
}

fn key_parts(key: &str) -> Result<(String, u8, i32, Option<String>), String> {
    let mut modifiers = 0;
    let mut parts = key.split('+').peekable();
    let mut key_name = None;
    while let Some(part) = parts.next() {
        if parts.peek().is_none() {
            key_name = Some(part);
            break;
        }
        let bit = match part {
            "Alt" => 1,
            "Control" => 2,
            "Meta" => 4,
            "Shift" => 8,
            _ => return Err("unsupported key modifier".into()),
        };
        if modifiers & bit != 0 {
            return Err("duplicate key modifier".into());
        }
        modifiers |= bit;
    }
    let name = key_name.ok_or_else(|| "empty key".to_string())?;
    let (code, text) = match name {
        "Enter" => (13, Some("\r".to_string())),
        "Tab" => (9, Some("\t".to_string())),
        "Escape" => (27, None),
        "Backspace" => (8, None),
        "Delete" => (46, None),
        "ArrowLeft" => (37, None),
        "ArrowUp" => (38, None),
        "ArrowRight" => (39, None),
        "ArrowDown" => (40, None),
        "Home" => (36, None),
        "End" => (35, None),
        "PageUp" => (33, None),
        "PageDown" => (34, None),
        "Space" => (32, Some(" ".to_string())),
        _ if name.chars().count() == 1 => {
            let ch = name.chars().next().unwrap();
            (ch.to_ascii_uppercase() as i32, Some(name.to_string()))
        }
        _ => return Err("unsupported key".into()),
    };
    let text = if modifiers & (2 | 4) == 0 { text } else { None };
    Ok((
        if name == "Space" {
            " ".into()
        } else {
            name.into()
        },
        modifiers,
        code,
        text,
    ))
}

fn dispatch_key(
    cdp: &mut Cdp,
    session: &str,
    key: &str,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<(), String> {
    let (name, modifiers, code, text) = key_parts(key)?;
    let kind = if text.is_some() {
        "keyDown"
    } else {
        "rawKeyDown"
    };
    checked_call(
        cdp,
        "Input.dispatchKeyEvent",
        json!({"type":kind,"key":name,"text":text.clone().unwrap_or_default(),"modifiers":modifiers,"windowsVirtualKeyCode":code,"nativeVirtualKeyCode":code}),
        session,
        deadline,
        cancel,
    )?;
    checked_call(
        cdp,
        "Input.dispatchKeyEvent",
        json!({"type":"keyUp","key":name,"modifiers":modifiers,"windowsVirtualKeyCode":code,"nativeVirtualKeyCode":code}),
        session,
        deadline,
        cancel,
    )?;
    Ok(())
}

fn target_state(
    cdp: &mut Cdp,
    session: &str,
    target: &Target,
    refs: &BTreeMap<String, RefRecord>,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<(bool, bool), String> {
    let Some(id) = target_backend(cdp, session, target, refs, deadline, cancel)? else {
        return Ok((false, false));
    };
    let state = match inspect_node(cdp, session, id, deadline, cancel) {
        Ok(value) => value,
        Err(error) if error == "target node is detached" => return Ok((false, false)),
        Err(error) => return Err(error),
    };
    let attached = state.get("connected").and_then(Value::as_bool) == Some(true);
    let visible = attached && state.get("visible").and_then(Value::as_bool) == Some(true);
    Ok((attached, visible))
}

fn wait_target(
    cdp: &mut Cdp,
    session: &str,
    target: &Target,
    state: WaitState,
    refs: &BTreeMap<String, RefRecord>,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<ActionOutput, String> {
    loop {
        let (attached, visible) = target_state(cdp, session, target, refs, deadline, cancel)?;
        let ready = match state {
            WaitState::Visible => visible,
            WaitState::Hidden => !visible,
            WaitState::Attached => attached,
            WaitState::Detached => !attached,
        };
        if ready {
            return Ok(ActionOutput::value(json!({"state": state})));
        }
        if cancel.load(Ordering::Relaxed) {
            return Err("action cancelled".into());
        }
        if Instant::now() >= deadline {
            return Err("wait timed out".into());
        }
        thread::sleep(
            Duration::from_millis(50).min(deadline.saturating_duration_since(Instant::now())),
        );
    }
}

fn metrics(
    cdp: &mut Cdp,
    session: &str,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<Value, String> {
    checked_call(
        cdp,
        "Page.getLayoutMetrics",
        json!({}),
        session,
        deadline,
        cancel,
    )
}

fn metric_dimension(metrics: &Value, field: &str, full_page: bool) -> Result<u32, String> {
    let paths = if full_page {
        vec![
            format!("/cssContentSize/{field}"),
            format!("/contentSize/{field}"),
        ]
    } else {
        let name = if field == "width" {
            "clientWidth"
        } else {
            "clientHeight"
        };
        vec![
            format!("/cssVisualViewport/{name}"),
            format!("/visualViewport/{name}"),
            format!("/cssLayoutViewport/{name}"),
        ]
    };
    let number = paths
        .iter()
        .find_map(|path| metrics.pointer(path).and_then(Value::as_f64))
        .ok_or_else(|| format!("browser omitted screenshot {field}"))?;
    if !number.is_finite() || number <= 0.0 || number > 16_777_216.0 {
        return Err("invalid screenshot dimensions".into());
    }
    Ok(number.ceil() as u32)
}

fn screenshot(
    cdp: &mut Cdp,
    session: &str,
    full_page: bool,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<ActionOutput, String> {
    let capture_deadline = deadline.min(Instant::now() + Duration::from_secs(10));
    let layout = metrics(cdp, session, capture_deadline, cancel)?;
    let width = metric_dimension(&layout, "width", full_page)?;
    let height = metric_dimension(&layout, "height", full_page)?;
    if u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err("screenshot exceeds 16 megapixels".into());
    }
    let mut params = json!({"format":"png","captureBeyondViewport":full_page,"fromSurface":true});
    if full_page {
        params["clip"] = json!({"x":0,"y":0,"width":width,"height":height,"scale":1});
    }
    // Headed X11/Xvnc browsers freeze compositor frames for background tabs until activated.
    let _ = checked_call(
        cdp,
        "Page.bringToFront",
        json!({}),
        session,
        capture_deadline,
        cancel,
    );
    let response = checked_call(
        cdp,
        "Page.captureScreenshot",
        params,
        session,
        capture_deadline,
        cancel,
    )
    .map_err(|error| format!("background screenshot unavailable: {error}"))?;
    let encoded = response
        .get("data")
        .and_then(Value::as_str)
        .ok_or_else(|| "browser returned no screenshot data".to_string())?;
    if encoded.len() > (MAX_SCREENSHOT * 4 / 3 + 4) {
        return Err("screenshot exceeds 16 MiB".into());
    }
    let png = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|_| "browser returned invalid screenshot data".to_string())?;
    if png.len() > MAX_SCREENSHOT
        || png.len() < 24
        || !png.starts_with(b"\x89PNG\r\n\x1a\n")
        || &png[12..16] != b"IHDR"
    {
        return Err("browser returned an oversized or invalid PNG screenshot".into());
    }
    let png_width = u32::from_be_bytes(png[16..20].try_into().unwrap());
    let png_height = u32::from_be_bytes(png[20..24].try_into().unwrap());
    if png_width == 0
        || png_height == 0
        || u64::from(png_width) * u64::from(png_height) > MAX_PIXELS
    {
        return Err("screenshot exceeds 16 megapixels".into());
    }
    Ok(ActionOutput {
        result: json!({"mime":"image/png","bytes":png.len(),"width":png_width,"height":png_height,"full_page":full_page}),
        screenshot: Some(png),
    })
}

pub fn execute(
    cdp: &mut Cdp,
    session: &str,
    action: &Action,
    refs: &mut BTreeMap<String, RefRecord>,
    viewport: &mut Option<Viewport>,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<ActionOutput, String> {
    match action {
        Action::Assistance { request } => {
            user_action(cdp, session, request, refs, viewport, deadline, cancel)
        }
        Action::Navigate { url } => {
            refs.clear();
            validate_url(url)?;
            let response = checked_call(
                cdp,
                "Page.navigate",
                json!({"url":url}),
                session,
                deadline,
                cancel,
            )?;
            if let Some(error) = response.get("errorText").and_then(Value::as_str) {
                return Err(format!("navigation failed: {}", truncate(error, 500)));
            }
            let expected_loader = response
                .get("loaderId")
                .and_then(Value::as_str)
                .map(str::to_owned);
            loop {
                if let Ok(current_loader) = loader_id(cdp, session, deadline, cancel) {
                    if expected_loader
                        .as_ref()
                        .is_none_or(|id| id == &current_loader)
                    {
                        if let Ok(value) = evaluate_internal(
                            cdp,
                            session,
                            "({readyState:document.readyState,url:location.href,domContentLoadedEnd:performance.getEntriesByType('navigation')[0]?.domContentLoadedEventEnd??0})",
                            deadline,
                            cancel,
                        ) {
                            let ready = value
                                .get("readyState")
                                .and_then(Value::as_str)
                                .unwrap_or("");
                            let dom_content_loaded = value.get("domContentLoadedEnd").and_then(Value::as_f64).unwrap_or(0.0) > 0.0;
                            if expected_loader.is_none() || ready == "complete" || dom_content_loaded {
                                return Ok(ActionOutput::value(
                                    json!({"url":value.get("url").cloned().unwrap_or(Value::Null)}),
                                ));
                            }
                        }
                    }
                }
                if cancel.load(Ordering::Relaxed) {
                    return Err("action cancelled".into());
                }
                if Instant::now() >= deadline {
                    return Err("navigation timed out".into());
                }
                thread::sleep(
                    Duration::from_millis(50)
                        .min(deadline.saturating_duration_since(Instant::now())),
                );
            }
        }
        Action::Snapshot {
            max_nodes,
            max_chars,
            depth,
        } => snapshot(
            cdp,
            session,
            refs,
            SnapshotLimits {
                max_nodes: *max_nodes,
                max_chars: *max_chars,
                depth: *depth,
            },
            deadline,
            cancel,
        ),
        Action::Evaluate { expression } => Ok(ActionOutput::value(
            json!({"value":evaluate_internal(cdp, session, expression, deadline, cancel)?}),
        )),
        Action::Click { target } => {
            let (x, y) = live_target(cdp, session, target, refs, false, deadline, cancel)?;
            mouse_click(cdp, session, x, y, deadline, cancel)?;
            Ok(ActionOutput::value(json!({"ok":true})))
        }
        Action::Fill { target, text } => {
            if text.len() > MAX_TEXT {
                return Err("fill text exceeds 64 KiB".into());
            }
            let (x, y) = live_target(cdp, session, target, refs, true, deadline, cancel)?;
            mouse_click(cdp, session, x, y, deadline, cancel)?;
            dispatch_key(cdp, session, "Control+a", deadline, cancel)?;
            if text.is_empty() {
                dispatch_key(cdp, session, "Backspace", deadline, cancel)?;
            } else {
                checked_call(
                    cdp,
                    "Input.insertText",
                    json!({"text":text}),
                    session,
                    deadline,
                    cancel,
                )?;
            }
            Ok(ActionOutput::value(json!({"ok":true})))
        }
        Action::Key { key } => {
            dispatch_key(cdp, session, key, deadline, cancel)?;
            Ok(ActionOutput::value(json!({"ok":true})))
        }
        Action::Wait { target, state } => wait_target(
            cdp,
            session,
            target,
            state.unwrap_or(WaitState::Visible),
            refs,
            deadline,
            cancel,
        ),
        Action::Scroll { x, y } => {
            let layout = metrics(cdp, session, deadline, cancel)?;
            let cx = metric_dimension(&layout, "width", false)? / 2;
            let cy = metric_dimension(&layout, "height", false)? / 2;
            checked_call(
                cdp,
                "Input.dispatchMouseEvent",
                json!({"type":"mouseWheel","x":cx,"y":cy,"deltaX":x,"deltaY":y}),
                session,
                deadline,
                cancel,
            )?;
            Ok(ActionOutput::value(json!({"ok":true})))
        }
        Action::Viewport { width, height } => {
            if !(320..=4096).contains(width) || !(320..=4096).contains(height) {
                return Err("viewport width and height must be 320..4096".into());
            }
            checked_call(
                cdp,
                "Emulation.setDeviceMetricsOverride",
                json!({"width":width,"height":height,"deviceScaleFactor":1,"mobile":false}),
                session,
                deadline,
                cancel,
            )?;
            *viewport = Some(Viewport {
                width: *width,
                height: *height,
            });
            Ok(ActionOutput::value(json!({"width":width,"height":height})))
        }
        Action::Screenshot { full_page } => {
            screenshot(cdp, session, full_page.unwrap_or(false), deadline, cancel)
        }
        Action::Upload { target, files } => {
            upload(cdp, session, target, files, refs, deadline, cancel)
        }
        Action::Download {
            url,
            dest_dir,
            max_bytes,
            allowed_hosts,
        } => download(
            cdp,
            url,
            dest_dir,
            *max_bytes,
            allowed_hosts.as_deref(),
            deadline,
            cancel,
        ),
    }
}

fn extract_url_host(url: &str, reject_non_default_port: bool) -> Result<(&str, String), String> {
    let (scheme, rest) = if let Some(r) = url.strip_prefix("https://") {
        ("https", r)
    } else if let Some(r) = url.strip_prefix("http://") {
        ("http", r)
    } else {
        return Err("download requires an http or https URL".into());
    };
    if url.chars().any(char::is_whitespace) || url.chars().any(char::is_control) {
        return Err("download URL contains invalid whitespace or control characters".into());
    }
    let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
    if authority.is_empty() || authority.contains('@') {
        return Err("download URL authority is invalid".into());
    }
    let (host_raw, port_opt) = match authority.split_once(':') {
        Some((h, p)) => (h, Some(p)),
        None => (authority, None),
    };
    if reject_non_default_port {
        if let Some(p) = port_opt {
            if !(scheme == "https" && p == "443") {
                return Err("download URL with non-default port is not allowed".into());
            }
        }
    }
    let host = host_raw.to_ascii_lowercase();
    if host.is_empty() {
        return Err("download URL has no host".into());
    }
    Ok((scheme, host))
}

fn url_allowed_by_hosts(url: &str, allowed_hosts: Option<&[String]>) -> Result<(), String> {
    let has_allowlist = allowed_hosts.is_some_and(|l| !l.is_empty());
    let (scheme, host) = extract_url_host(url, has_allowlist)?;
    let Some(list) = allowed_hosts else {
        return Ok(());
    };
    if list.is_empty() {
        return Ok(());
    }
    if scheme != "https" {
        return Err("download redirect/target requires https when allowed_hosts is set".into());
    }
    for entry in list {
        let norm = entry.trim().to_ascii_lowercase();
        if norm.is_empty() {
            continue;
        }
        if let Some(suffix) = norm.strip_prefix('.') {
            if host.ends_with(&format!(".{suffix}")) && host.len() > suffix.len() + 1 {
                return Ok(());
            }
        } else if host == norm {
            return Ok(());
        }
    }
    Err(format!("download target host {host} is not in allowed_hosts"))
}

fn open_dest_dir_nofollow(dest_dir: &str) -> Result<(std::os::fd::OwnedFd, std::path::PathBuf), String> {
    use std::ffi::CString;
    use std::os::fd::{FromRawFd, OwnedFd};
    use std::path::{Component, Path};
    if dest_dir.is_empty() || dest_dir.contains('\0') {
        return Err("download dest_dir must be non-empty".into());
    }
    let path = Path::new(dest_dir);
    if !path.is_absolute() {
        return Err("download dest_dir must be an absolute path".into());
    }
    for comp in path.components() {
        if matches!(comp, Component::ParentDir) {
            return Err("download dest_dir must not contain '..'".into());
        }
    }
    let cpath = CString::new(dest_dir).map_err(|_| "download dest_dir contains NUL".to_string())?;
    let fd = unsafe {
        libc::open(
            cpath.as_ptr(),
            libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
        )
    };
    if fd < 0 {
        return Err(format!(
            "download dest_dir open failed (must be real directory, not symlink): {}",
            io::Error::last_os_error()
        ));
    }
    let owned = unsafe { OwnedFd::from_raw_fd(fd) };
    let mut st: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe { libc::fstat(owned.as_raw_fd(), &mut st) } != 0 {
        return Err(format!(
            "download dest_dir fstat failed: {}",
            io::Error::last_os_error()
        ));
    }
    let euid = unsafe { libc::geteuid() };
    if st.st_uid != euid {
        return Err("download dest_dir must be owned by current user".into());
    }
    if (st.st_mode & 0o022) != 0 {
        return Err("download dest_dir must not be group- or world-writable".into());
    }
    let canonical = std::fs::read_link(format!("/proc/self/fd/{}", owned.as_raw_fd()))
        .unwrap_or_else(|_| path.to_path_buf());
    Ok((owned, canonical))
}

fn sanitize_download_filename(raw: &str) -> String {
    let base = raw.rsplit(['/', '\\']).next().unwrap_or("").trim();
    let mut out = String::with_capacity(base.len().min(180));
    for ch in base.chars() {
        if ch.is_control()
            || matches!(
                ch,
                '\u{202A}'..='\u{202E}'
                    | '\u{2066}'..='\u{2069}'
                    | '\u{200E}'
                    | '\u{200F}'
                    | '\u{061C}'
                    | ':'
                    | '/'
                    | '\\'
                    | '\0'
            )
        {
            continue;
        }
        out.push(ch);
        if out.len() >= 160 {
            break;
        }
    }
    let trimmed = out.trim().trim_start_matches('.');
    if trimmed.is_empty() || trimmed == "." || trimmed == ".." {
        "download.bin".to_string()
    } else {
        trimmed.to_string()
    }
}

fn parse_content_disposition_filename(header: &str) -> Option<String> {
    for part in header.split(';') {
        let trimmed = part.trim();
        if let Some(rest) = trimmed
            .strip_prefix("filename*=")
            .or_else(|| trimmed.strip_prefix("FILENAME*="))
        {
            let val = rest.trim().trim_matches('"');
            let encoded = val
                .split_once("''")
                .map(|(_, v)| v)
                .unwrap_or(val);
            if let Some(decoded) = percent_decode_utf8(encoded) {
                if !decoded.trim().is_empty() {
                    return Some(decoded);
                }
            }
        }
    }
    for part in header.split(';') {
        let trimmed = part.trim();
        if let Some(rest) = trimmed
            .strip_prefix("filename=")
            .or_else(|| trimmed.strip_prefix("FILENAME="))
        {
            let val = rest.trim().trim_matches('"').trim();
            if !val.is_empty() {
                return Some(val.to_string());
            }
        }
    }
    None
}

fn percent_decode_utf8(input: &str) -> Option<String> {
    let bytes = input.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hi = (bytes[i + 1] as char).to_digit(16)?;
            let lo = (bytes[i + 2] as char).to_digit(16)?;
            out.push(((hi << 4) | lo) as u8);
            i += 3;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8(out).ok()
}

fn write_file_excl_at(
    dir_fd: i32,
    safe_name: &str,
    bytes: &[u8],
) -> Result<String, String> {
    use std::ffi::CString;
    use std::os::fd::FromRawFd;
    let (stem, ext) = match safe_name.rfind('.') {
        Some(idx) if idx > 0 => (&safe_name[..idx], &safe_name[idx..]),
        _ => (safe_name, ""),
    };
    for attempt in 0..8 {
        let candidate = if attempt == 0 {
            safe_name.to_owned()
        } else {
            let suffix: u32 = rand::random();
            format!("{stem}-{suffix:08x}{ext}")
        };
        let cname = CString::new(candidate.as_str())
            .map_err(|_| "download filename contains NUL".to_string())?;
        let fd = unsafe {
            libc::openat(
                dir_fd,
                cname.as_ptr(),
                libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                0o600 as libc::c_uint,
            )
        };
        if fd < 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::AlreadyExists {
                continue;
            }
            return Err(format!("failed to create download file: {err}"));
        }
        let mut file = unsafe { File::from_raw_fd(fd) };
        if let Err(err) = file.write_all(bytes) {
            let _ = unsafe { libc::unlinkat(dir_fd, cname.as_ptr(), 0) };
            return Err(format!("failed to write downloaded bytes: {err}"));
        }
        return Ok(candidate);
    }
    Err("could not allocate unique filename in dest_dir".into())
}

fn response_header<'a>(headers: &'a [Value], want: &str) -> Option<&'a str> {
    headers.iter().find_map(|h| {
        let name = h["name"].as_str()?;
        if name.eq_ignore_ascii_case(want) {
            h["value"].as_str()
        } else {
            None
        }
    })
}

fn download(
    cdp: &mut Cdp,
    url: &str,
    dest_dir: &str,
    max_bytes: Option<u64>,
    allowed_hosts: Option<&[String]>,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<ActionOutput, String> {
    url_allowed_by_hosts(url, allowed_hosts)?;
    let (dir_fd, canonical_dest) = open_dest_dir_nofollow(dest_dir)?;
    let limit = max_bytes.unwrap_or(MAX_DOWNLOAD_BYTES);
    if limit == 0 || limit > MAX_DOWNLOAD_BYTES {
        return Err(format!(
            "download max_bytes must be between 1 and {MAX_DOWNLOAD_BYTES}"
        ));
    }

    let mut temp_target_id: Option<String> = None;

    let result = (|| -> Result<ActionOutput, String> {
        let created = cdp.call(
            "Target.createTarget",
            json!({ "url": "about:blank" }),
            None,
            deadline,
            cancel,
        )?;
        let tid = created["targetId"]
            .as_str()
            .ok_or_else(|| "Target.createTarget did not return targetId".to_string())?
            .to_owned();
        temp_target_id = Some(tid.clone());

        let dl_session = cdp.attach(&tid, deadline, cancel)?;
        cdp.set_event_capture(true);
        cdp.call(
            "Fetch.enable",
            json!({
                "patterns": [
                    { "urlPattern": "*", "requestStage": "Request" },
                    { "urlPattern": "*", "requestStage": "Response" }
                ]
            }),
            Some(&dl_session),
            deadline,
            cancel,
        )?;
        let _ = cdp.call("Page.enable", json!({}), Some(&dl_session), deadline, cancel);
        let nav_id = cdp.send_async(
            "Page.navigate",
            json!({ "url": url }),
            Some(&dl_session),
            deadline,
            cancel,
        )?;

        let mut redirects: u8 = 0;
        while let Some(ev) = cdp.next_event(deadline, cancel)? {
            if ev.get("id").and_then(Value::as_u64) == Some(nav_id) {
                if !ev["error"].is_null() {
                    let detail = ev["error"]["message"].as_str().unwrap_or("navigate rejected");
                    return Err(format!("download navigation rejected: {detail}"));
                }
                if let Some(err_text) = ev["result"]["errorText"].as_str() {
                    if !err_text.is_empty() && err_text != "net::ERR_ABORTED" {
                        return Err(format!("download navigation failed: {err_text}"));
                    }
                }
                continue;
            }
            if ev["sessionId"].as_str() != Some(dl_session.as_str()) {
                continue;
            }
            let method = ev["method"].as_str().unwrap_or("");
            if method == "Page.frameStoppedLoading" || method == "Page.loadEventFired" {
                return Err("download navigation finished without file response".into());
            }
            if method != "Fetch.requestPaused" {
                continue;
            }
            let params = &ev["params"];
            let req_id = params["requestId"].as_str().unwrap_or("");
            if req_id.is_empty() {
                continue;
            }
            if let Some(err_reason) = params.get("responseErrorReason").and_then(Value::as_str) {
                let _ = cdp.call(
                    "Fetch.failRequest",
                    json!({ "requestId": req_id, "errorReason": "Aborted" }),
                    Some(&dl_session),
                    deadline,
                    cancel,
                );
                return Err(format!("download network error: {err_reason}"));
            }
            let req_url = params["request"]["url"].as_str().unwrap_or("");
            let has_response = params.get("responseStatusCode").and_then(Value::as_i64);
            if has_response.is_none() {
                if let Err(reason) = url_allowed_by_hosts(req_url, allowed_hosts) {
                    let _ = cdp.call(
                        "Fetch.failRequest",
                        json!({ "requestId": req_id, "errorReason": "BlockedByClient" }),
                        Some(&dl_session),
                        deadline,
                        cancel,
                    );
                    return Err(reason);
                }
                cdp.call(
                    "Fetch.continueRequest",
                    json!({ "requestId": req_id }),
                    Some(&dl_session),
                    deadline,
                    cancel,
                )?;
                continue;
            }

            let status = has_response.unwrap_or(0);
            let headers = params["responseHeaders"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or(&[]);
            if (300..400).contains(&status) {
                redirects = redirects.saturating_add(1);
                if redirects > 10 {
                    let _ = cdp.call(
                        "Fetch.failRequest",
                        json!({ "requestId": req_id, "errorReason": "TooManyRedirects" }),
                        Some(&dl_session),
                        deadline,
                        cancel,
                    );
                    return Err("download exceeded redirect limit".into());
                }
                if let Some(loc) = response_header(headers, "location") {
                    if loc.starts_with("http://") || loc.starts_with("https://") {
                        if let Err(reason) = url_allowed_by_hosts(loc, allowed_hosts) {
                            let _ = cdp.call(
                                "Fetch.failRequest",
                                json!({ "requestId": req_id, "errorReason": "BlockedByClient" }),
                                Some(&dl_session),
                                deadline,
                                cancel,
                            );
                            return Err(reason);
                        }
                    }
                }
                cdp.call(
                    "Fetch.continueResponse",
                    json!({ "requestId": req_id }),
                    Some(&dl_session),
                    deadline,
                    cancel,
                )?;
                continue;
            }

            if !(200..300).contains(&status) {
                let _ = cdp.call(
                    "Fetch.failRequest",
                    json!({ "requestId": req_id, "errorReason": "Aborted" }),
                    Some(&dl_session),
                    deadline,
                    cancel,
                );
                return Err(format!("download failed with HTTP {status}"));
            }

            let suggested = response_header(headers, "content-disposition")
                .and_then(parse_content_disposition_filename)
                .unwrap_or_default();
            let content_type = response_header(headers, "content-type")
                .unwrap_or("")
                .split(';')
                .next()
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            let has_attachment_disp = response_header(headers, "content-disposition")
                .is_some_and(|v| v.to_ascii_lowercase().contains("attachment"));
            let suggested_is_html = {
                let low = suggested.to_ascii_lowercase();
                low.ends_with(".html") || low.ends_with(".htm")
            };
            if content_type == "text/html" && !has_attachment_disp && !suggested_is_html {
                let _ = cdp.call(
                    "Fetch.failRequest",
                    json!({ "requestId": req_id, "errorReason": "Aborted" }),
                    Some(&dl_session),
                    deadline,
                    cancel,
                );
                return Err("download returned an unexpected inline HTML page".into());
            }

            if let Some(cl) = response_header(headers, "content-length") {
                if let Ok(len) = cl.trim().parse::<u64>() {
                    if len > limit {
                        let _ = cdp.call(
                            "Fetch.failRequest",
                            json!({ "requestId": req_id, "errorReason": "Aborted" }),
                            Some(&dl_session),
                            deadline,
                            cancel,
                        );
                        return Err(format!("download exceeded max_bytes limit ({len} > {limit})"));
                    }
                }
            }

            let stream_resp = cdp.call(
                "Fetch.takeResponseBodyAsStream",
                json!({ "requestId": req_id }),
                Some(&dl_session),
                deadline,
                cancel,
            )?;
            let stream_handle = stream_resp["stream"]
                .as_str()
                .ok_or_else(|| "Fetch.takeResponseBodyAsStream did not return stream handle".to_string())?
                .to_owned();

            let mut bytes: Vec<u8> = Vec::new();
            let stream_res = (|| -> Result<(), String> {
                loop {
                    let chunk = cdp.call(
                        "IO.read",
                        json!({ "handle": stream_handle, "size": 65536 }),
                        Some(&dl_session),
                        deadline,
                        cancel,
                    )?;
                    let data = chunk["data"].as_str().unwrap_or("");
                    if !data.is_empty() {
                        let decoded = if chunk["base64Encoded"].as_bool().unwrap_or(false) {
                            base64::engine::general_purpose::STANDARD
                                .decode(data)
                                .map_err(|e| format!("failed to decode stream chunk: {e}"))?
                        } else {
                            data.as_bytes().to_vec()
                        };
                        if (bytes.len() as u64).saturating_add(decoded.len() as u64) > limit {
                            return Err(format!("downloaded file exceeded max_bytes limit ({limit})"));
                        }
                        bytes.extend_from_slice(&decoded);
                    }
                    if chunk["eof"].as_bool().unwrap_or(false) {
                        break;
                    }
                }
                Ok(())
            })();
            let _ = cdp.call(
                "IO.close",
                json!({ "handle": stream_handle }),
                Some(&dl_session),
                deadline,
                cancel,
            );
            let _ = cdp.call(
                "Fetch.failRequest",
                json!({ "requestId": req_id, "errorReason": "Aborted" }),
                Some(&dl_session),
                deadline,
                cancel,
            );
            stream_res?;

            let actual_bytes = bytes.len() as u64;
            if actual_bytes == 0 {
                return Err("downloaded file is empty".into());
            }

            let raw_name = if !suggested.trim().is_empty() {
                suggested.clone()
            } else {
                default_filename_for_mime(&content_type).to_owned()
            };
            let safe_name = sanitize_download_filename(&raw_name);
            let final_name = write_file_excl_at(dir_fd.as_raw_fd(), &safe_name, &bytes)?;
            let final_path = canonical_dest.join(&final_name);

            return Ok(ActionOutput::value(json!({
                "path": final_path.to_string_lossy(),
                "filename": final_name,
                "suggested_filename": suggested,
                "content_type": content_type,
                "bytes": actual_bytes
            })));
        }

        Err("download timed out before response".into())
    })();

    cdp.set_event_capture(false);
    let cleanup_deadline = Instant::now() + Duration::from_secs(5);
    if let Some(tid) = temp_target_id {
        let _ = cdp.recovery_call(
            "Target.closeTarget",
            json!({ "targetId": tid }),
            None,
            cleanup_deadline,
        );
    }
    result
}

fn default_filename_for_mime(mime: &str) -> &'static str {
    match mime {
        "application/pdf" => "download.pdf",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document" => "download.docx",
        "application/vnd.openxmlformats-officedocument.presentationml.presentation" => "download.pptx",
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" => "download.xlsx",
        "text/csv" => "download.csv",
        "text/plain" => "download.txt",
        "text/html" => "download.html",
        "image/png" => "download.png",
        "image/jpeg" => "download.jpg",
        "application/zip" => "download.zip",
        _ => "download.bin",
    }
}

fn user_action(
    cdp: &mut Cdp,
    session: &str,
    request: &crate::assistance::UserAction,
    refs: &mut BTreeMap<String, RefRecord>,
    viewport: &mut Option<Viewport>,
    deadline: Instant,
    cancel: &AtomicBool,
) -> Result<ActionOutput, String> {
    use crate::assistance::UserAction;
    let document = loader_id(cdp, session, deadline, cancel)?;
    let location = evaluate_internal(cdp, session, "({origin:location.origin,url:location.href,title:document.title,width:innerWidth,height:innerHeight})", deadline, cancel)?;
    if let Some((expected_document, expected_origin)) = request.binding() {
        if expected_document != document || location["origin"].as_str() != Some(expected_origin) {
            return Err("The page changed. Refresh the screenshot before entering input.".into());
        }
    }
    match request {
        UserAction::Frame => {
            snapshot(
                cdp,
                session,
                refs,
                SnapshotLimits {
                    max_nodes: Some(1500),
                    max_chars: Some(40_000),
                    depth: Some(20),
                },
                deadline,
                cancel,
            )?;
            let mut controls = Vec::new();
            for node in ax_nodes(cdp, session, deadline, cancel)? {
                let role = ax_value(&node, "role");
                let field = matches!(role, "textbox" | "searchbox" | "combobox" | "spinbutton");
                if ax_ignored(&node)
                    || (!field && !matches!(role, "button" | "link" | "checkbox" | "radio"))
                {
                    continue;
                }
                let Some(backend) = node.get("backendDOMNodeId").and_then(Value::as_u64) else {
                    continue;
                };
                let Some((reference, _)) = refs
                    .iter()
                    .find(|(_, record)| record.backend_node_id == backend)
                else {
                    continue;
                };
                let Ok(inspected) = inspect_node(cdp, session, backend, deadline, cancel) else {
                    continue;
                };
                if inspected["visible"] != true
                    || inspected["enabled"] != true
                    || inspected["hit"] != true
                {
                    continue;
                }
                controls.push(json!({"reference": reference, "label": truncate(ax_value(&node, "name"), 200), "role":role, "field":field && inspected["editable"] == true,"x":inspected["x"],"y":inspected["y"]}));
                if controls.len() == 60 {
                    break;
                }
            }
            let mut output = screenshot(cdp, session, false, deadline, cancel)?;
            if loader_id(cdp, session, deadline, cancel)? != document {
                return Err("The page changed during capture. Refresh the screenshot.".into());
            }
            output.result["document"] = json!(document);
            output.result["location"] = location;
            output.result["controls"] = json!(controls);
            Ok(output)
        }
        UserAction::Click { x, y, .. } => {
            let width = location["width"].as_f64().unwrap_or(0.0);
            let height = location["height"].as_f64().unwrap_or(0.0);
            if !x.is_finite()
                || !y.is_finite()
                || *x < 0.0
                || *y < 0.0
                || *x >= width
                || *y >= height
            {
                return Err("Click lies outside the browser viewport".into());
            }
            mouse_click(cdp, session, *x, *y, deadline, cancel)?;
            Ok(ActionOutput::value(json!({"ok":true})))
        }
        UserAction::Fill {
            reference, text, ..
        } => execute(
            cdp,
            session,
            &Action::Fill {
                target: Target::Ref(RefTarget {
                    r#ref: reference.clone(),
                }),
                text: text.clone(),
            },
            refs,
            viewport,
            deadline,
            cancel,
        ),
        UserAction::Press { reference, .. } => execute(
            cdp,
            session,
            &Action::Click {
                target: Target::Ref(RefTarget {
                    r#ref: reference.clone(),
                }),
            },
            refs,
            viewport,
            deadline,
            cancel,
        ),
        UserAction::Text { text, .. } => {
            if text.len() > MAX_TEXT {
                return Err("Input exceeds 64 KiB".into());
            }
            checked_call(
                cdp,
                "Input.insertText",
                json!({"text":text}),
                session,
                deadline,
                cancel,
            )?;
            Ok(ActionOutput::value(json!({"ok":true})))
        }
        UserAction::Key { key, .. } => execute(
            cdp,
            session,
            &Action::Key { key: key.clone() },
            refs,
            viewport,
            deadline,
            cancel,
        ),
        UserAction::Scroll { y, .. } => execute(
            cdp,
            session,
            &Action::Scroll { x: 0, y: *y },
            refs,
            viewport,
            deadline,
            cancel,
        ),
    }
}
