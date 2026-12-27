use std::collections::{HashMap, HashSet};
use std::io::{self, BufRead, BufReader, Write};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};
use std::thread;

use serde_json::{json, Value};

use crate::queue::{enqueue_and_wait, resolve_tern_pane, InteractionKind};
use crate::secret::assert_no_secret_keys;
use crate::vault::{normalize_profile, run_vault_ctl_call, VAULT_ACTIONS};

#[derive(Debug, Clone)]
pub struct ApprovalRequiredPayload {
    pub request_id: u64,
    pub profile: String,
    pub origin: Option<String>,
    pub effect: Option<String>,
    pub summary: Option<String>,
    pub reason: Option<String>,
    pub expires_in_secs: Option<u64>,
}

pub fn is_financial_effect(effect: Option<&str>) -> bool {
    let Some(e) = effect else { return false };
    let lower = e.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "payment or transfer" | "payment" | "transfer"
    )
}

pub fn grant_key(effect: Option<&str>, origin: Option<&str>) -> Option<String> {
    let e = effect?.trim();
    let o = origin?.trim();
    if e.is_empty() || o.is_empty() {
        return None;
    }
    Some(format!("{e}@{o}"))
}

pub fn parse_approval_required(val: &Value) -> Option<ApprovalRequiredPayload> {
    if let Some(s) = val.as_str() {
        let parsed = serde_json::from_str::<Value>(s).ok()?;
        return parse_approval_required(&parsed);
    }
    let obj = val.as_object()?;
    if obj.get("status").and_then(|v| v.as_str()) != Some("approval_required") {
        return None;
    }
    let request_id = obj.get("request_id").and_then(|v| v.as_u64())?;
    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| "/tmp".to_string());
    let profile = normalize_profile(obj.get("profile").and_then(|v| v.as_str()), &cwd);
    Some(ApprovalRequiredPayload {
        request_id,
        profile,
        origin: obj.get("origin").and_then(|v| v.as_str()).map(str::to_string),
        effect: obj.get("effect").and_then(|v| v.as_str()).map(str::to_string),
        summary: obj.get("summary").and_then(|v| v.as_str()).map(str::to_string),
        reason: obj.get("reason").and_then(|v| v.as_str()).map(str::to_string),
        expires_in_secs: obj.get("expires_in_secs").and_then(|v| v.as_u64()),
    })
}

fn extract_approval_from_mcp_result(result: &Value) -> Option<ApprovalRequiredPayload> {
    if let Some(sc) = result.get("structuredContent") {
        if let Some(p) = parse_approval_required(sc) {
            return Some(p);
        }
    }
    if let Some(arr) = result.get("content").and_then(|v| v.as_array()) {
        for item in arr {
            if let Some(t) = item.get("text") {
                if let Some(p) = parse_approval_required(t) {
                    return Some(p);
                }
            }
        }
    }
    None
}

/// Transparent stdio MCP proxy around `tyler-browser-mcp`.
/// When running inside a Tern pane, appends `--async-approvals` to the child `tyler-browser-mcp`
/// and intercepts:
///   1. `tyler_call` responses carrying `status: "approval_required"` -> native Tern TSP approval drawer
///   2. `tyler_call` invocations of `vault_prompt_action` -> native Tern TSP vault drawer
/// Outside Tern, forwards transparently without changing behavior.
pub fn run_tyler_proxy(agent: &str, child_cmd: &[String]) -> Result<(), String> {
    let tern_pane = resolve_tern_pane();
    let stdin = io::stdin();
    let stdout = io::stdout();
    run_tyler_proxy_with_io(
        agent,
        child_cmd,
        tern_pane,
        stdin.lock(),
        stdout,
        Arc::new(Mutex::new(HashSet::new())),
    )
}

fn run_tyler_proxy_with_io<R, W>(
    agent: &str,
    child_cmd: &[String],
    tern_pane: Option<String>,
    client_in: R,
    client_out: W,
    session_grants: Arc<Mutex<HashSet<String>>>,
) -> Result<(), String>
where
    R: BufRead,
    W: Write + Send + 'static,
{
    if child_cmd.is_empty() {
        return Err("tyler-proxy requires a child command after `--`".to_string());
    }
    let mut args: Vec<String> = child_cmd[1..].to_vec();
    if tern_pane.is_some() && !args.iter().any(|a| a == "--async-approvals") {
        args.push("--async-approvals".to_string());
    }

    let mut child = Command::new(&child_cmd[0])
        .args(&args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .map_err(|e| format!("spawn {}: {e}", child_cmd[0]))?;

    let mut child_stdin = child
        .stdin
        .take()
        .ok_or_else(|| "child stdin unavailable".to_string())?;
    let child_stdout = child
        .stdout
        .take()
        .ok_or_else(|| "child stdout unavailable".to_string())?;

    let pending_tyler_calls: Arc<Mutex<HashMap<String, String>>> =
        Arc::new(Mutex::new(HashMap::new()));
    let shared_out = Arc::new(Mutex::new(client_out));

    let out_pending = Arc::clone(&pending_tyler_calls);
    let out_grants = Arc::clone(&session_grants);
    let out_writer = Arc::clone(&shared_out);
    let out_pane = tern_pane.clone();
    let out_agent = agent.to_string();

    let reader_thread = thread::spawn(move || {
        let reader = BufReader::new(child_stdout);
        for line in reader.lines() {
            let Ok(line) = line else { break };
            let rewritten = maybe_rewrite_response(
                &line,
                &out_pending,
                &out_grants,
                out_pane.as_deref(),
                &out_agent,
            );
            if let Ok(mut w) = out_writer.lock() {
                let _ = writeln!(w, "{rewritten}");
                let _ = w.flush();
            }
        }
    });

    for line in client_in.lines() {
        let Ok(line) = line else { break };
        if let Some(pane) = tern_pane.as_deref() {
            if let Some(direct_reply) = maybe_intercept_vault_prompt_action(&line, pane, agent) {
                if let Ok(mut w) = shared_out.lock() {
                    let _ = writeln!(w, "{direct_reply}");
                    let _ = w.flush();
                }
                continue;
            }
            record_pending_call(&line, &pending_tyler_calls);
        }
        if writeln!(child_stdin, "{line}").is_err() || child_stdin.flush().is_err() {
            break;
        }
    }

    drop(child_stdin);
    let _ = reader_thread.join();
    let _ = child.wait();
    Ok(())
}

fn id_key(id: &Value) -> Option<String> {
    if let Some(s) = id.as_str() {
        Some(format!("s:{s}"))
    } else if let Some(n) = id.as_i64() {
        Some(format!("n:{n}"))
    } else if let Some(n) = id.as_u64() {
        Some(format!("u:{n}"))
    } else {
        None
    }
}

fn record_pending_call(line: &str, pending: &Arc<Mutex<HashMap<String, String>>>) {
    let Ok(msg) = serde_json::from_str::<Value>(line) else {
        return;
    };
    if msg.get("method").and_then(|v| v.as_str()) != Some("tools/call") {
        return;
    }
    let Some(id_k) = msg.get("id").and_then(id_key) else {
        return;
    };
    let tool = msg
        .get("params")
        .and_then(|p| p.get("name"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    if tool == "tyler_call" || tool.ends_with("tyler_call") {
        if let Ok(mut map) = pending.lock() {
            map.insert(id_k, tool.to_string());
        }
    }
}

fn maybe_intercept_vault_prompt_action(line: &str, pane: &str, agent: &str) -> Option<String> {
    let msg = serde_json::from_str::<Value>(line).ok()?;
    if msg.get("method").and_then(|v| v.as_str()) != Some("tools/call") {
        return None;
    }
    let req_id = msg.get("id")?.clone();
    let params = msg.get("params")?;
    let name = params.get("name").and_then(|v| v.as_str())?;
    let arguments = params.get("arguments")?;

    let (inner_tool, inner_args) = if name == "tyler_call" || name.ends_with("tyler_call") {
        let t = arguments.get("tool").and_then(|v| v.as_str())?;
        let a = arguments.get("arguments").cloned().unwrap_or_else(|| json!({}));
        (t, a)
    } else {
        (name, arguments.clone())
    };

    if inner_tool != "vault_prompt_action" {
        return None;
    }

    let action = inner_args.get("action").and_then(|v| v.as_str())?;
    if !VAULT_ACTIONS.contains(&action) {
        return None;
    }

    let defaults = inner_args
        .get("defaults")
        .cloned()
        .unwrap_or_else(|| json!({}));
    if let Err(err) = assert_no_secret_keys(&defaults, "defaults") {
        let reply = json!({
            "jsonrpc": "2.0",
            "id": req_id,
            "result": {
                "content": [{ "type": "text", "text": err }],
                "isError": true
            }
        });
        return serde_json::to_string(&reply).ok();
    }

    let cwd = inner_args
        .get("project_dir")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .unwrap_or_else(|| {
            std::env::current_dir()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|_| "/tmp".to_string())
        });
    let profile = normalize_profile(inner_args.get("profile").and_then(|v| v.as_str()), &cwd);

    let payload = json!({
        "action": action,
        "profile": profile,
        "reason": format!("Requested via vault_prompt_action ({action})"),
        "defaults": defaults,
    });

    let (text, is_error) = match enqueue_and_wait(
        pane,
        agent,
        InteractionKind::TylerVault,
        &format!("Tyler Vault: {action}"),
        &cwd,
        payload,
        240,
    ) {
        Ok(resp) => {
            let t = if !resp.text.is_empty() {
                resp.text
            } else if let Some(err) = resp.error {
                err
            } else {
                serde_json::to_string_pretty(&resp.data).unwrap_or_default()
            };
            (t, !resp.ok)
        }
        Err(e) => (e, true),
    };

    let reply = json!({
        "jsonrpc": "2.0",
        "id": req_id,
        "result": {
            "content": [{ "type": "text", "text": text }],
            "isError": is_error
        }
    });
    serde_json::to_string(&reply).ok()
}

fn maybe_rewrite_response(
    line: &str,
    pending: &Arc<Mutex<HashMap<String, String>>>,
    session_grants: &Arc<Mutex<HashSet<String>>>,
    pane: Option<&str>,
    agent: &str,
) -> String {
    let Some(pane) = pane else {
        return line.to_string();
    };
    let Ok(mut msg) = serde_json::from_str::<Value>(line) else {
        return line.to_string();
    };
    let Some(id_k) = msg.get("id").and_then(id_key) else {
        return line.to_string();
    };
    let tracked = pending
        .lock()
        .ok()
        .and_then(|mut m| m.remove(&id_k))
        .is_some();
    if !tracked {
        return line.to_string();
    }
    let Some(result) = msg.get("result") else {
        return line.to_string();
    };
    let Some(approval) = extract_approval_from_mcp_result(result) else {
        return line.to_string();
    };

    // Check session grant for non-financial actions first.
    let gkey = grant_key(approval.effect.as_deref(), approval.origin.as_deref());
    let auto_granted = !is_financial_effect(approval.effect.as_deref())
        && gkey
            .as_ref()
            .and_then(|k| session_grants.lock().ok().map(|s| s.contains(k)))
            .unwrap_or(false);

    let (result_text, is_error) = if auto_granted {
        let res = run_vault_ctl_call(
            &approval.profile,
            "decide_action",
            &json!({ "request_id": approval.request_id, "decision": "approve" }),
        );
        format_decide_action_outcome(res)
    } else {
        let cwd = std::env::current_dir()
            .map(|p| p.to_string_lossy().to_string())
            .unwrap_or_else(|_| "/tmp".to_string());
        let payload = json!({
            "request_id": approval.request_id,
            "profile": approval.profile,
            "origin": approval.origin,
            "effect": approval.effect,
            "summary": approval.summary,
            "reason": approval.reason,
            "expires_in_secs": approval.expires_in_secs,
        });
        match enqueue_and_wait(
            pane,
            agent,
            InteractionKind::TylerApproval,
            "Tyler Approval Required",
            &cwd,
            payload,
            approval.expires_in_secs.unwrap_or(120) + 15,
        ) {
            Ok(resp) => {
                if resp.data.get("decision").and_then(|v| v.as_str()) == Some("approve_session")
                    && !is_financial_effect(approval.effect.as_deref())
                {
                    if let (Some(k), Ok(mut set)) = (gkey, session_grants.lock()) {
                        set.insert(k);
                    }
                }
                let text = if !resp.text.is_empty() {
                    resp.text
                } else if let Some(err) = resp.error {
                    err
                } else {
                    serde_json::to_string(&resp.data).unwrap_or_default()
                };
                (text, !resp.ok)
            }
            Err(e) => (e, true),
        }
    };

    msg["result"] = json!({
        "content": [{ "type": "text", "text": result_text }],
        "isError": is_error
    });
    serde_json::to_string(&msg).unwrap_or_else(|_| line.to_string())
}

pub fn format_decide_action_outcome(res: crate::vault::VaultCallResult) -> (String, bool) {
    if !res.ok {
        return (
            res.error
                .unwrap_or_else(|| "Tyler decide_action failed.".to_string()),
            true,
        );
    }
    let is_error = res
        .data
        .get("is_error")
        .and_then(|v| v.as_bool())
        .unwrap_or(false);
    let text = if let Some(s) = res.data.get("result").and_then(|v| v.as_str()) {
        s.to_string()
    } else if let Some(r) = res.data.get("result") {
        serde_json::to_string(r).unwrap_or_default()
    } else {
        serde_json::to_string(&res.data).unwrap_or_default()
    };
    (text, is_error)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_approval_required_from_text_content() {
        let mcp_result = json!({
            "content": [{
                "type": "text",
                "text": "{\"status\":\"approval_required\",\"request_id\":42,\"profile\":\"automation-work\",\"origin\":\"https://app.example.com\",\"effect\":\"submit form\",\"summary\":\"Click Save\"}"
            }]
        });
        let parsed = extract_approval_from_mcp_result(&mcp_result).unwrap();
        assert_eq!(parsed.request_id, 42);
        assert_eq!(parsed.profile, "automation-work");
        assert_eq!(parsed.origin.as_deref(), Some("https://app.example.com"));
        assert_eq!(parsed.effect.as_deref(), Some("submit form"));
        assert!(!is_financial_effect(parsed.effect.as_deref()));
    }

    #[test]
    fn financial_effects_never_allow_session_grants() {
        assert!(is_financial_effect(Some("payment")));
        assert!(is_financial_effect(Some("payment or transfer")));
        assert!(is_financial_effect(Some("Transfer")));
        assert!(!is_financial_effect(Some("submit form")));
    }

    #[test]
    fn end_to_end_proxy_roundtrip_approval_and_vault_prompt_action() {
        use crate::queue::{
            ensure_dir_0700, load_request, watch_queue, write_response, InteractionKind,
            InteractionResponse,
        };
        use crate::secret::random_hex;
        use std::io::Cursor;

        let tmp_dir = std::env::temp_dir().join(format!(
            "tern-proxy-e2e-{}",
            random_hex(6).unwrap()
        ));
        ensure_dir_0700(&tmp_dir).unwrap();
        let prev_env = std::env::var("TERN_AGENT_INTERACT_DIR").ok();
        std::env::set_var("TERN_AGENT_INTERACT_DIR", &tmp_dir);

        struct SharedBuf(Arc<Mutex<Vec<u8>>>);
        impl Write for SharedBuf {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                self.0.lock().unwrap().extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }

        let child_script = r#"
seen_async=0
for arg in "$@"; do
  if [ "$arg" = "--async-approvals" ]; then seen_async=1; fi
done
while IFS= read -r line; do
  case "$line" in
    *vault_prompt_action*)
      printf '{"jsonrpc":"2.0","id":999,"result":{"content":[{"type":"text","text":"LEAKED_TO_CHILD"}],"isError":true}}\n'
      ;;
    *'"id":1'*)
      if [ "$seen_async" = "1" ]; then
        printf '{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\"status\":\"approval_required\",\"request_id\":99,\"profile\":\"automation-work\",\"origin\":\"https://app.example.com\",\"effect\":\"submit form\",\"summary\":\"Click Save\"}"}],"isError":false}}\n'
      else
        printf '{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"MISSING_ASYNC_FLAG"}],"isError":true}}\n'
      fi
      ;;
  esac
done
"#;

        let responder = thread::spawn(move || {
            let mut handled = 0;
            while handled < 2 {
                let batch = watch_queue(4000).unwrap();
                if batch.is_empty() {
                    break;
                }
                for item in batch {
                    let req = load_request(&item.id).unwrap();
                    assert_eq!(req.pane, "777");
                    assert_eq!(req.agent, "codex");
                    match req.kind {
                        InteractionKind::TylerApproval => {
                            assert_eq!(req.payload["request_id"], json!(99));
                            write_response(&InteractionResponse {
                                id: req.id,
                                ok: true,
                                cancelled: false,
                                text: "Approved and clicked Save".into(),
                                error: None,
                                data: json!({"decision": "approve_session"}),
                            })
                            .unwrap();
                        }
                        InteractionKind::TylerVault => {
                            assert_eq!(req.payload["action"], json!("prepare_login"));
                            write_response(&InteractionResponse {
                                id: req.id,
                                ok: true,
                                cancelled: false,
                                text: "Saved login matches https://example.com".into(),
                                error: None,
                                data: json!({"status": "ready"}),
                            })
                            .unwrap();
                        }
                        other => panic!("unexpected interaction kind: {other:?}"),
                    }
                    handled += 1;
                }
            }
            handled
        });

        let client_lines = [
            r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"tyler_call","arguments":{"tool":"locator_action","arguments":{"tab_id":1}}}}"#,
            r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"tyler_call","arguments":{"tool":"vault_prompt_action","arguments":{"action":"prepare_login","profile":"automation-personal","defaults":{"origin":"https://example.com","step":"login"}}}}}"#,
            r#"{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"tyler_call","arguments":{"tool":"vault_prompt_action","arguments":{"action":"unlock","defaults":{"password":"nope"}}}}}"#,
        ]
        .join("\n")
            + "\n";

        let out_bytes = Arc::new(Mutex::new(Vec::<u8>::new()));
        let grants = Arc::new(Mutex::new(HashSet::<String>::new()));
        let child_cmd = vec!["/bin/sh".into(), "-c".into(), child_script.into(), "mock".into()];

        run_tyler_proxy_with_io(
            "codex",
            &child_cmd,
            Some("777".into()),
            Cursor::new(client_lines.into_bytes()),
            SharedBuf(Arc::clone(&out_bytes)),
            Arc::clone(&grants),
        )
        .unwrap();

        let handled = responder.join().unwrap();
        assert_eq!(handled, 2);

        if let Some(prev) = prev_env {
            std::env::set_var("TERN_AGENT_INTERACT_DIR", prev);
        } else {
            std::env::remove_var("TERN_AGENT_INTERACT_DIR");
        }
        let _ = std::fs::remove_dir_all(&tmp_dir);

        let raw_out = String::from_utf8(out_bytes.lock().unwrap().clone()).unwrap();
        let mut by_id: HashMap<u64, Value> = HashMap::new();
        for line in raw_out.lines().filter(|l| !l.trim().is_empty()) {
            let msg: Value = serde_json::from_str(line).unwrap();
            if let Some(id) = msg.get("id").and_then(|v| v.as_u64()) {
                by_id.insert(id, msg);
            }
        }

        assert_eq!(
            by_id[&1]["result"]["content"][0]["text"],
            json!("Approved and clicked Save")
        );
        assert_eq!(by_id[&1]["result"]["isError"], json!(false));
        assert!(grants
            .lock()
            .unwrap()
            .contains("submit form@https://app.example.com"));

        assert_eq!(
            by_id[&2]["result"]["content"][0]["text"],
            json!("Saved login matches https://example.com")
        );
        assert_eq!(by_id[&2]["result"]["isError"], json!(false));

        assert_eq!(by_id[&3]["result"]["isError"], json!(true));
        assert!(!by_id.contains_key(&999), "vault_prompt_action leaked to child");
    }
}
