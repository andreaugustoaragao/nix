mod elevate;
mod gpg;
mod mcp;
mod outline;
mod proxy;
mod queue;
mod secret;
mod supervisor;
mod ui;
mod vault;

use std::path::PathBuf;

use serde_json::json;

fn print_help() {
    println!(
        "tern-interact-tsp — Tern TSP drawer, MCP bridge, Tyler proxy, and multi-agent Outline sync\n\
         \n\
         USAGE:\n\
           tern-interact-tsp ui --request <id>               Open native TSP drawer for a queued request\n\
           tern-interact-tsp ui --demo <approval|otp|elevate> Render plain preview of drawer UI\n\
           tern-interact-tsp mcp [--agent <codex|agy|cursor>] Run stdio MCP server (tyler_vault, elevate, gpg_unlock)\n\
           tern-interact-tsp tyler-proxy [--agent <name>] -- <cmd> [args...]\n\
                                                             Wrap tyler-browser-mcp with Tern TSP approvals & vault prompts\n\
           tern-interact-tsp stdio-supervisor [--require-nix-store] [--watch <path>...] -- <cmd> [args...]\n\
                                                             Zero-drop stdio MCP supervisor with SIGHUP/path hot-reload\n\
           tern-interact-tsp watch-queue [--timeout-ms <ms>] Long-poll for pending interaction requests (JSON)\n\
           tern-interact-tsp outline-sync --agent <codex|agy|cursor> --pane <id> [--cwd <dir>] [--session <id>]\n\
                                                             Write v1 Outline snapshot for pi-outline/outline.panel\n\
           tern-interact-tsp bind-pane --agent <codex|agy|cursor> --pane <id> --session <id> [--cwd <dir>]\n\
                                                             Record pane-to-session binding for outline-sync"
    );
}

fn flag_value(args: &[String], name: &str) -> Option<String> {
    let mut i = 0;
    while i < args.len() {
        if args[i] == name {
            return args.get(i + 1).cloned();
        }
        if let Some(rest) = args[i].strip_prefix(&format!("{name}=")) {
            return Some(rest.to_string());
        }
        i += 1;
    }
    None
}

struct StdioSupervisorArgs {
    watch_paths: Vec<PathBuf>,
    child_cmd: Vec<String>,
    require_nix_store: bool,
}

fn parse_stdio_supervisor_args(rest: &[String]) -> Result<StdioSupervisorArgs, String> {
    let sep = rest
        .iter()
        .position(|a| a == "--")
        .ok_or_else(|| "stdio-supervisor requires `-- <cmd> [args...]`".to_string())?;
    let opts = &rest[..sep];
    let child_cmd = rest[sep + 1..].to_vec();
    if child_cmd.is_empty() {
        return Err("stdio-supervisor requires a child command after `--`".to_string());
    }
    let mut watch_paths = Vec::new();
    let mut require_nix_store = false;
    let mut i = 0;
    while i < opts.len() {
        if opts[i] == "--require-nix-store" {
            require_nix_store = true;
            i += 1;
        } else if opts[i] == "--watch" {
            let val = opts
                .get(i + 1)
                .filter(|s| !s.trim().is_empty())
                .ok_or_else(|| "stdio-supervisor --watch requires a non-empty <path>".to_string())?;
            if val.starts_with('-') {
                return Err(format!(
                    "stdio-supervisor --watch path cannot start with `-` (got `{val}`; use `--watch={val}` if intentional)"
                ));
            }
            watch_paths.push(PathBuf::from(val));
            i += 2;
        } else if let Some(val) = opts[i].strip_prefix("--watch=") {
            if val.trim().is_empty() {
                return Err("stdio-supervisor --watch requires a non-empty <path>".to_string());
            }
            watch_paths.push(PathBuf::from(val));
            i += 1;
        } else {
            return Err(format!("Unknown stdio-supervisor option: {}", opts[i]));
        }
    }
    Ok(StdioSupervisorArgs {
        watch_paths,
        child_cmd,
        require_nix_store,
    })
}

fn run() -> Result<(), String> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let Some(sub) = args.first().map(String::as_str) else {
        print_help();
        return Ok(());
    };
    let rest = &args[1..];

    match sub {
        "-h" | "--help" | "help" => {
            print_help();
            Ok(())
        }
        "ui" => {
            if let Some(demo) = flag_value(rest, "--demo") {
                print!("{}", ui::render_demo_plain(&demo));
                return Ok(());
            }
            let req_id = flag_value(rest, "--request")
                .ok_or_else(|| "ui requires --request <id>".to_string())?;
            ui::run_ui_for_request(&req_id)
        }
        "mcp" => {
            let agent = flag_value(rest, "--agent")
                .or_else(|| std::env::var("AGENT_TOOL").ok())
                .unwrap_or_else(|| "agent".to_string());
            mcp::run_mcp_server(&agent)
        }
        "tyler-proxy" => {
            let agent = flag_value(rest, "--agent")
                .or_else(|| std::env::var("AGENT_TOOL").ok())
                .unwrap_or_else(|| "agent".to_string());
            let sep = rest
                .iter()
                .position(|a| a == "--")
                .ok_or_else(|| "tyler-proxy requires `-- <cmd> [args...]`".to_string())?;
            proxy::run_tyler_proxy(&agent, &rest[sep + 1..])
        }
        "stdio-supervisor" => {
            let parsed = parse_stdio_supervisor_args(rest)?;
            supervisor::run_stdio_supervisor(
                &parsed.watch_paths,
                &parsed.child_cmd,
                parsed.require_nix_store,
            )
        }
        "watch-queue" => {
            let timeout_ms = flag_value(rest, "--timeout-ms")
                .and_then(|s| s.parse::<u64>().ok())
                .unwrap_or(15_000);
            let pending = queue::watch_queue(timeout_ms)?;
            let out = json!({ "requests": pending });
            println!("{out}");
            Ok(())
        }
        "outline-sync" => {
            let agent = flag_value(rest, "--agent")
                .ok_or_else(|| "outline-sync requires --agent <codex|agy|cursor>".to_string())?;
            let pane = flag_value(rest, "--pane")
                .ok_or_else(|| "outline-sync requires --pane <id>".to_string())?;
            let cwd = flag_value(rest, "--cwd");
            let session = flag_value(rest, "--session");
            let updated = outline::sync_outline(&agent, &pane, cwd.as_deref(), session.as_deref())?;
            println!("{}", json!({ "ok": true, "updated": updated }));
            Ok(())
        }
        "bind-pane" => {
            let agent = flag_value(rest, "--agent")
                .ok_or_else(|| "bind-pane requires --agent <codex|agy|cursor>".to_string())?;
            let pane_opt = flag_value(rest, "--pane");
            if rest.iter().any(|a| a == "--stdin") {
                use std::io::Read;
                let mut raw = String::new();
                let _ = std::io::stdin().read_to_string(&mut raw);
                let _ = outline::bind_pane_from_hook_json(&agent, pane_opt.as_deref(), &raw)?;
                return Ok(());
            }
            let pane = pane_opt
                .or_else(|| std::env::var("TERN_PANE").ok())
                .ok_or_else(|| "bind-pane requires --pane <id> or TERN_PANE".to_string())?;
            let session = flag_value(rest, "--session")
                .ok_or_else(|| "bind-pane requires --session <id>".to_string())?;
            let cwd = flag_value(rest, "--cwd");
            outline::write_pane_binding(&agent, &pane, &session, cwd.as_deref())?;
            Ok(())
        }
        other => Err(format!("Unknown subcommand: {other}. Run with --help.")),
    }
}

fn main() {
    if let Err(err) = run() {
        eprintln!("tern-interact-tsp: {err}");
        std::process::exit(1);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_stdio_supervisor_args_handles_multiple_watch_flags_and_errors() {
        let args: Vec<String> = vec![
            "--watch",
            "/nix/store/a",
            "--watch=/nix/store/b",
            "--",
            "tyler-browser-mcp",
            "--profile",
            "automation-work",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let parsed = parse_stdio_supervisor_args(&args).unwrap();
        assert_eq!(
            parsed.watch_paths,
            vec![PathBuf::from("/nix/store/a"), PathBuf::from("/nix/store/b")]
        );
        assert_eq!(
            parsed.child_cmd,
            vec!["tyler-browser-mcp", "--profile", "automation-work"]
        );
        assert!(!parsed.require_nix_store);

        let strict_args: Vec<String> = vec![
            "--require-nix-store",
            "--watch",
            "/nix/store/a",
            "--",
            "/nix/store/a",
        ]
        .into_iter()
        .map(String::from)
        .collect();
        let strict = parse_stdio_supervisor_args(&strict_args).unwrap();
        assert!(strict.require_nix_store);
        assert_eq!(strict.watch_paths, vec![PathBuf::from("/nix/store/a")]);
        assert_eq!(strict.child_cmd, vec!["/nix/store/a"]);

        assert!(parse_stdio_supervisor_args(&["--watch".into(), "/tmp/x".into()]).is_err());
        assert!(parse_stdio_supervisor_args(&["--".into()]).is_err());
        assert!(parse_stdio_supervisor_args(&["--watch".into(), "--".into(), "cmd".into()]).is_err());
        assert!(parse_stdio_supervisor_args(&["--bogus".into(), "--".into(), "cmd".into()]).is_err());

        // Reject whitespace-only --watch paths
        assert!(parse_stdio_supervisor_args(&["--watch".into(), "   ".into(), "--".into(), "cmd".into()]).is_err());
        assert!(parse_stdio_supervisor_args(&["--watch=".into(), "--".into(), "cmd".into()]).is_err());
        assert!(parse_stdio_supervisor_args(&["--watch= \t ".into(), "--".into(), "cmd".into()]).is_err());

        // Reject --watch arguments starting with `-` unless passed explicitly as `--watch=-foo`
        assert!(parse_stdio_supervisor_args(&["--watch".into(), "-foo".into(), "--".into(), "cmd".into()]).is_err());
        assert!(parse_stdio_supervisor_args(&["--watch".into(), "--other".into(), "--".into(), "cmd".into()]).is_err());
        let dash =
            parse_stdio_supervisor_args(&["--watch=-foo".into(), "--".into(), "cmd".into()]).unwrap();
        assert_eq!(dash.watch_paths, vec![PathBuf::from("-foo")]);
        assert_eq!(dash.child_cmd, vec!["cmd"]);
        assert!(!dash.require_nix_store);
    }
}
