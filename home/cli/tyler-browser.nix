# Cross-agent progressive-disclosure wiring for Tyler browser automation,
# deterministic Luau E2E testing (`tyler-test`), and real-browser load testing
# (`tyler-load`).
#
# Exposes a compact 2-tool MCP server (`tyler_help` + `tyler_call`, ~450 tokens)
# via `tyler-browser-mcp` (`tyler-mcp --compact --desktop --auto-spawn
# --background`) plus a cross-agent progressive-disclosure `tyler-browser` skill
# under `~/.agents/skills/tyler-browser` and `~/.cursor/skills/tyler-browser`.
{
  config,
  inputs,
  lib,
  pkgs,
  hostName ? "",
  useTyler ? false,
  ...
}:
let
  inherit (pkgs.stdenv.hostPlatform) isLinux;
  enablePairing = isLinux && useTyler;
  tylerPkg = inputs.tyler.packages.${pkgs.stdenv.hostPlatform.system}.tyler;
  tylerOAuthLogin = pkgs.callPackage ../../pkgs/tyler-oauth-login.nix { };
  piElevateAskpass = if isLinux then pkgs.callPackage ../../pkgs/pi-elevate { } else null;
  ternInteractTsp =
    if isLinux then
      pkgs.callPackage ../../pkgs/tern-interact-tsp/package.nix {
        inherit piElevateAskpass;
        tylerVaultCtlBin = "${tylerPkg}/bin/tyler-vault-ctl";
        mobileApproveUrl = if hostName == "workstation" then "https://tyler-approve.faragao.net" else null;
      }
    else
      null;
  tylerTaskWindow =
    if isLinux && useTyler then import ../desktop/tyler-task-window.nix { inherit pkgs; } else null;

  # Stable PATH launcher used across Codex, OMP, Grok Build, Cursor, Pi, and
  # Antigravity CLI. Uses `--compact` progressive disclosure (2 tools, ~450
  # tokens), project-specific `--desktop`, silent `--background` (auto-falls
  # back to `--headless` when WAYLAND_DISPLAY is unset), and on-demand spawn.
  # Wrapped in a single `stdio-supervisor` watching `~/.local/state/tyler-mcp/targets/tyler-mcp`.
  tylerBrowserMcp =
    if isLinux then
      pkgs.writeShellApplication {
        name = "tyler-browser-mcp";
        runtimeInputs = lib.optional (tylerTaskWindow != null) tylerTaskWindow;
        text = ''
          tyler_mcp_target="''${HOME}/.local/state/tyler-mcp/targets/tyler-mcp"
          if [[ ! -x "$tyler_mcp_target" ]]; then
            echo "tyler-browser-mcp: missing executable target: $tyler_mcp_target" >&2
            exit 1
          fi
          exec ${lib.getExe ternInteractTsp} stdio-supervisor \
            --require-nix-store \
            --watch "$tyler_mcp_target" \
            -- \
            "$tyler_mcp_target" \
            --compact \
            ${if useTyler then "--desktop" else "--profile=automation"} \
            --auto-spawn \
            --background \
            "$@"
        '';
      }
    else
      null;

  # Wrapper around `tyler-mcp` for extension-less agents (Codex, Cursor,
  # Antigravity) that transparently intercepts `approval_required` and
  # `vault_prompt_action` into Tern's native TSP drawer when running in Tern.
  # Uses a SINGLE outer `stdio-supervisor` watching all targets and invoking
  # `targets/tyler-mcp` directly inside `tyler-proxy` (no nested supervision).
  #
  # Reload caveat (L7): `stdio-supervisor` waits up to its 2s graceful shutdown
  # timeout before terminating an idle/draining child; triggering a reload while
  # an interactive Tern TSP approval/vault drawer is mid-prompt can drop that
  # in-flight drawer session after drain/shutdown timeout (the agent can retry
  # once reloaded).
  tylerBrowserMcpTern =
    if isLinux then
      pkgs.writeShellApplication {
        name = "tyler-browser-mcp-tern";
        runtimeInputs = lib.optional (tylerTaskWindow != null) tylerTaskWindow;
        text = ''
          agent="agent"
          if [[ $# -ge 2 && "$1" == "--agent" ]]; then
            agent="$2"
            shift 2
          fi
          tern_target="''${HOME}/.local/state/tyler-mcp/targets/tern-interact-tsp"
          if [[ ! -x "$tern_target" ]]; then
            echo "tyler-browser-mcp-tern: missing executable target: $tern_target" >&2
            exit 1
          fi
          tyler_mcp_target="''${HOME}/.local/state/tyler-mcp/targets/tyler-mcp"
          if [[ ! -x "$tyler_mcp_target" ]]; then
            echo "tyler-browser-mcp-tern: missing executable target: $tyler_mcp_target" >&2
            exit 1
          fi
          tyler_vault_ctl_target="''${HOME}/.local/state/tyler-mcp/targets/tyler-vault-ctl"
          if [[ ! -x "$tyler_vault_ctl_target" ]]; then
            echo "tyler-browser-mcp-tern: missing executable target: $tyler_vault_ctl_target" >&2
            exit 1
          fi
          exec ${lib.getExe ternInteractTsp} stdio-supervisor \
            --require-nix-store \
            --watch "$tern_target" \
            --watch "$tyler_mcp_target" \
            --watch "$tyler_vault_ctl_target" \
            -- \
            "$tern_target" tyler-proxy --agent "$agent" -- \
            "$tyler_mcp_target" \
            --compact \
            ${if useTyler then "--desktop" else "--profile=automation"} \
            --auto-spawn \
            --background \
            "$@"
        '';
      }
    else
      null;

  # Companion MCP server exposing `tyler_vault_status`, `tyler_vault_action`,
  # `elevate`, and `gpg_unlock` via Tern's native TSP drawer for Codex, Cursor,
  # and Antigravity (OMP and Pi use their built-in native TUI extensions).
  # See reload caveat (L7) above: reloading while a Tern TSP drawer is open can
  # drop that in-flight drawer prompt once the 2s graceful shutdown timeout elapses.
  ternAgentInteractMcp =
    if isLinux then
      pkgs.writeShellApplication {
        name = "tern-agent-interact-mcp";
        text = ''
          tern_target="''${HOME}/.local/state/tyler-mcp/targets/tern-interact-tsp"
          if [[ ! -x "$tern_target" ]]; then
            echo "tern-agent-interact-mcp: missing executable target: $tern_target" >&2
            exit 1
          fi
          tyler_vault_ctl_target="''${HOME}/.local/state/tyler-mcp/targets/tyler-vault-ctl"
          if [[ ! -x "$tyler_vault_ctl_target" ]]; then
            echo "tern-agent-interact-mcp: missing executable target: $tyler_vault_ctl_target" >&2
            exit 1
          fi
          exec ${lib.getExe ternInteractTsp} stdio-supervisor \
            --require-nix-store \
            --watch "$tern_target" \
            --watch "$tyler_vault_ctl_target" \
            -- \
            "$tern_target" mcp "$@"
        '';
      }
    else
      null;

  # Keep the registered connection separate from the general browser tools.
  # Only the registration ID appears in the individual client's configuration.
  vaultMcp =
    if isLinux then
      pkgs.writeShellApplication {
        name = "tyler-vault-mcp";
        runtimeInputs = lib.optional (tylerTaskWindow != null) tylerTaskWindow;
        text = ''
          if [[ $# == 1 && "$1" =~ ^[A-Za-z0-9_-]{43}$ ]]; then
            profile="automation-personal"
            reg="$1"
          elif [[ $# == 3 && "$1" == "--profile" && ("$2" == "automation-personal" || "$2" == "automation-work") && "$3" =~ ^[A-Za-z0-9_-]{43}$ ]]; then
            profile="$2"
            reg="$3"
          else
            echo "Pair this client with tyler-vault-pair first." >&2
            exit 2
          fi
          tyler_mcp_target="''${HOME}/.local/state/tyler-mcp/targets/tyler-mcp"
          if [[ ! -x "$tyler_mcp_target" ]]; then
            echo "tyler-vault-mcp: missing executable target: $tyler_mcp_target" >&2
            exit 1
          fi
          exec ${lib.getExe ternInteractTsp} stdio-supervisor \
            --require-nix-store \
            --watch "$tyler_mcp_target" \
            -- \
            "$tyler_mcp_target" --profile "$profile" \
            --registration "$reg" --auto-spawn --background
        '';
      }
    else
      null;

  # Pure Bash + /proc hot-reload helper (ADR-0012 compliant; no pgrep -f, no Python).
  tylerMcpReload =
    if isLinux then
      pkgs.writeShellApplication {
        name = "tyler-mcp-reload";
        runtimeInputs = [ pkgs.coreutils ];
        text = ''
          my_uid="$(id -u)"

          usage() {
            cat <<'EOF'
          Usage: tyler-mcp-reload [--dry-run] [--mcp | --thread <uuid>]

            --mcp             Send SIGHUP to all UID-owned tern-interact-tsp stdio-supervisor processes (default)
            --thread <uuid>   Send SIGTERM to the single UID-owned T3 ACP server child matching acp-server-t3-<uuid>.log
            --dry-run         Print matching PID(s) and signal without sending any signal
          EOF
          }

          mode=""
          thread_id=""
          dry_run=0

          while (( $# > 0 )); do
            case "$1" in
              --mcp)
                if [[ -n "$mode" && "$mode" != "mcp" ]]; then
                  echo "tyler-mcp-reload: --mcp and --thread are mutually exclusive" >&2
                  exit 2
                fi
                mode="mcp"
                shift
                ;;
              --dry-run)
                dry_run=1
                shift
                ;;
              -h|--help)
                usage
                exit 0
                ;;
              --thread=*)
                if [[ -n "$mode" ]]; then
                  echo "tyler-mcp-reload: --thread cannot be combined with another mode flag" >&2
                  exit 2
                fi
                mode="thread"
                thread_id="''${1#--thread=}"
                shift
                ;;
              --thread)
                if [[ -n "$mode" ]]; then
                  echo "tyler-mcp-reload: --thread cannot be combined with another mode flag" >&2
                  exit 2
                fi
                if (( $# < 2 )); then
                  echo "tyler-mcp-reload: --thread requires a valid <uuid>" >&2
                  exit 2
                fi
                mode="thread"
                thread_id="$2"
                shift 2
                ;;
              *)
                echo "tyler-mcp-reload: unknown flag: $1" >&2
                usage >&2
                exit 2
                ;;
            esac
          done

          if [[ -z "$mode" ]]; then
            mode="mcp"
          fi

          proc_uid=""
          proc_ppid=""
          read_proc_status() {
            local pid="$1"
            local key val
            proc_uid=""
            proc_ppid=""
            [[ -r "/proc/''${pid}/status" ]] || return 1
            while IFS=$' \t' read -r key val _; do
              case "$key" in
                Uid:) proc_uid="$val" ;;
                PPid:) proc_ppid="$val" ;;
              esac
              if [[ -n "$proc_uid" && -n "$proc_ppid" ]]; then
                return 0
              fi
            done < "/proc/''${pid}/status" 2>/dev/null || return 1
            [[ -n "$proc_uid" && -n "$proc_ppid" ]]
          }

          argv=()
          read_proc_cmdline() {
            local pid="$1"
            argv=()
            [[ -r "/proc/''${pid}/cmdline" ]] || return 1
            mapfile -d "" -t argv < "/proc/''${pid}/cmdline" 2>/dev/null || return 1
            (( ''${#argv[@]} > 0 ))
          }

          proc_starttime=""
          read_proc_starttime() {
            local pid="$1"
            local stat_line rest
            local -a fields
            proc_starttime=""
            [[ -r "/proc/''${pid}/stat" ]] || return 1
            IFS= read -r stat_line < "/proc/''${pid}/stat" 2>/dev/null || return 1
            [[ "$stat_line" == *") "* ]] || return 1
            rest="''${stat_line##*) }"
            read -r -a fields <<< "$rest"
            (( ''${#fields[@]} > 19 )) || return 1
            [[ "''${fields[19]}" =~ ^[0-9]+$ ]] || return 1
            proc_starttime="''${fields[19]}"
          }

          is_supervisor_cmdline() {
            (( ''${#argv[@]} >= 2 )) && [[ "''${argv[0]##*/}" == "tern-interact-tsp" && "''${argv[1]}" == "stdio-supervisor" ]]
          }

          matches_thread_log() {
            local expected_log="$1"
            local arg
            for arg in "''${argv[@]}"; do
              if [[ "''${arg##*/}" == "$expected_log" ]]; then
                return 0
              fi
            done
            return 1
          }

          if [[ "$mode" == "mcp" ]]; then
            matched_pids=()
            matched_starts=()
            for proc_dir in /proc/[0-9]*; do
              pid="''${proc_dir#/proc/}"
              [[ "$pid" == "$$" ]] && continue
              read_proc_status "$pid" || continue
              [[ "$proc_uid" == "$my_uid" ]] || continue
              read_proc_starttime "$pid" || continue
              st="$proc_starttime"
              read_proc_cmdline "$pid" || continue
              if is_supervisor_cmdline; then
                matched_pids+=("$pid")
                matched_starts+=("$st")
              fi
            done

            signaled=0
            for idx in "''${!matched_pids[@]}"; do
              pid="''${matched_pids[$idx]}"
              expected_start="''${matched_starts[$idx]}"
              # Re-verify UID, starttime, and cmdline right before signaling to avoid PID-reuse races.
              read_proc_status "$pid" || continue
              [[ "$proc_uid" == "$my_uid" ]] || continue
              read_proc_starttime "$pid" || continue
              [[ "$proc_starttime" == "$expected_start" ]] || continue
              read_proc_cmdline "$pid" || continue
              is_supervisor_cmdline || continue
              if (( dry_run == 1 )); then
                printf 'tyler-mcp-reload: [dry-run] would send SIGHUP to PID %s\n' "$pid"
                signaled=$((signaled + 1))
              elif kill -HUP "$pid" 2>/dev/null; then
                signaled=$((signaled + 1))
              fi
            done
            if (( dry_run == 1 )); then
              printf 'tyler-mcp-reload: [dry-run] matched %d stdio-supervisor process(es)\n' "$signaled"
            else
              printf 'tyler-mcp-reload: sent SIGHUP to %d stdio-supervisor process(es)\n' "$signaled"
            fi
            exit 0
          fi

          uuid_re='^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$'
          if [[ -z "$thread_id" || ! "$thread_id" =~ $uuid_re ]]; then
            echo "tyler-mcp-reload: invalid thread ID: ''${thread_id:-<empty>} (expected UUID ''${uuid_re})" >&2
            exit 2
          fi

          target_log="acp-server-t3-''${thread_id}.log"
          matches=()
          match_starts=()

          for proc_dir in /proc/[0-9]*; do
            pid="''${proc_dir#/proc/}"
            [[ "$pid" == "$$" ]] && continue
            read_proc_status "$pid" || continue
            [[ "$proc_uid" == "$my_uid" ]] || continue
            ppid="$proc_ppid"
            read_proc_starttime "$pid" || continue
            st="$proc_starttime"
            read_proc_cmdline "$pid" || continue

            matches_thread_log "$target_log" || continue

            read_proc_status "$ppid" || continue
            [[ "$proc_uid" == "$my_uid" ]] || continue
            read_proc_cmdline "$ppid" || continue

            parent_matched=0
            for parg in "''${argv[@]}"; do
              if [[ "$parg" == *"__process-launcher"* ]]; then
                parent_matched=1
                break
              fi
            done
            (( parent_matched == 1 )) || continue

            matches+=("$pid")
            match_starts+=("$st")
          done

          if (( ''${#matches[@]} == 0 )); then
            echo "tyler-mcp-reload: no matching ACP thread process found for ''${thread_id}" >&2
            exit 1
          fi
          if (( ''${#matches[@]} > 1 )); then
            echo "tyler-mcp-reload: refusing ambiguous match (''${#matches[@]} processes: ''${matches[*]}) for ''${thread_id}" >&2
            exit 1
          fi

          target_pid="''${matches[0]}"
          target_start="''${match_starts[0]}"

          # Re-verify UID, starttime, and exact cmdline basename right before SIGTERM.
          if ! read_proc_status "$target_pid" || [[ "$proc_uid" != "$my_uid" ]] \
            || ! read_proc_starttime "$target_pid" || [[ "$proc_starttime" != "$target_start" ]] \
            || ! read_proc_cmdline "$target_pid" || ! matches_thread_log "$target_log"; then
            echo "tyler-mcp-reload: refusing to signal PID ''${target_pid}; process identity changed during verification" >&2
            exit 1
          fi

          if (( dry_run == 1 )); then
            printf 'tyler-mcp-reload: [dry-run] would send SIGTERM to PID %s for thread %s\n' "$target_pid" "$thread_id"
            exit 0
          fi

          kill -TERM "$target_pid"
          printf 'tyler-mcp-reload: sent SIGTERM to PID %s for thread %s\n' "$target_pid" "$thread_id"
        '';
      }
    else
      null;

  vaultConfigure = pkgs.writeShellApplication {
    name = "tyler-vault-configure";
    text = ''
      exec ${lib.getExe python} ${./shared-vault-configure.py} "$@"
    '';
  };
  vaultPair = pkgs.callPackage ../../pkgs/tyler-vault-pair.nix {
    runtimePath = [
      vaultConfigure
      pkgs.zenity
    ];
  };

  vaultHookGuard = pkgs.callPackage ../../pkgs/tyler-vault-hook-guard.nix { };

  agyTylerVaultPlugin =
    if isLinux then
      pkgs.runCommand "agy-tyler-vault-guard-plugin" { } ''
        mkdir -p "$out/rules"
        cat > "$out/plugin.json" <<'EOF'
        {
          "name": "tyler-vault-guard",
          "displayName": "Tyler Vault Guard",
          "version": "0.2.0",
          "description": "PreToolUse hook blocking secret fields in Tyler Agent Vault MCP tool arguments, plus Tyler browser and Agent Vault routing rules."
        }
        EOF
        cp ${pkgs.writeText "tyler-browser-rules.md" (import ./browser-instructions.nix)} "$out/rules/AGENTS.md"
        cat > "$out/hooks.json" <<EOF
        {
          "tyler-vault-secret-guard": {
            "PreToolUse": [
              {
                "matcher": "call_mcp_tool|tyler_call|vault_.*",
                "hooks": [
                  {
                    "type": "command",
                    "command": "${lib.getExe vaultHookGuard}",
                    "timeout": 5
                  }
                ]
              }
            ]
          },
          "tern-outline-bind": {
            "SessionStart": [
              {
                "hooks": [
                  {
                    "type": "command",
                    "command": "/bin/sh -c '${lib.getExe ternInteractTsp} bind-pane --agent agy --stdin 2>/dev/null || true'",
                    "timeout": 3
                  }
                ]
              }
            ],
            "UserPromptSubmit": [
              {
                "hooks": [
                  {
                    "type": "command",
                    "command": "/bin/sh -c '${lib.getExe ternInteractTsp} bind-pane --agent agy --stdin 2>/dev/null || true'",
                    "timeout": 3
                  }
                ]
              }
            ]
          }
        }
        EOF
      ''
    else
      null;

  tomlFormat = pkgs.formats.toml { };
  minimalAutomationConfig = tomlFormat.generate "tyler-automation-config.toml" {
    agent = {
      enabled = true;
      mcp_enabled = true;
      mcp_allow_ephemeral_tabs = true;
      mcp_allow_authoring = false;
      ephemeral_tab_idle_ttl_secs = 120;
      idle_shutdown_secs = 300;
    };
  };

  skillSource = builtins.path {
    name = "tyler-browser-skill";
    path = ./tyler-browser;
  };

  piTylerVaultExtension =
    if isLinux then
      pkgs.runCommand "pi-tyler-vault-extension" { } ''
        cp -r ${./pi-extensions/tyler-vault} "$out"
        chmod -R u+w "$out"
        cp ${./tyler-vault-ext/vault-core.ts} "$out/vault-core.ts"
        chmod u+w "$out/vault-core.ts"
        substituteInPlace "$out/index.ts" "$out/overlay.ts" "$out/approval.ts" \
          --replace-fail "../../tyler-vault-ext/vault-core.ts" "./vault-core.ts"
        substituteInPlace "$out/vault-core.ts" \
          --replace-fail "__TYLER_VAULT_CTL_BIN__" "${tylerPkg}/bin/tyler-vault-ctl"
      ''
    else
      null;

  ompTylerVaultExtension =
    if isLinux then
      pkgs.runCommand "omp-tyler-vault-extension" { } ''
        cp -r ${./omp-extensions/tyler-vault} "$out"
        chmod -R u+w "$out"
        cp ${./tyler-vault-ext/vault-core.ts} "$out/vault-core.ts"
        chmod u+w "$out/vault-core.ts"
        substituteInPlace "$out/index.ts" "$out/controller.ts" "$out/approval.ts" \
          --replace-fail "../../tyler-vault-ext/vault-core.ts" "./vault-core.ts"
        substituteInPlace "$out/vault-core.ts" \
          --replace-fail "__TYLER_VAULT_CTL_BIN__" "${tylerPkg}/bin/tyler-vault-ctl"
      ''
    else
      null;

  python = pkgs.python3.withPackages (ps: [
    ps.tomlkit
    ps.json5
  ]);

  mcpCommand = if isLinux then "${config.home.homeDirectory}/.local/bin/tyler-browser-mcp" else "";
  mcpTernProxyCommand =
    if isLinux then "${config.home.homeDirectory}/.local/bin/tyler-browser-mcp-tern" else "";
  mcpInteractCommand =
    if isLinux then "${config.home.homeDirectory}/.local/bin/tern-agent-interact-mcp" else "";
  mcpManifest = pkgs.writeText "tyler-browser-mcp-registrations.json" (
    builtins.toJSON {
      version = 1;
      name = "tyler";
      clients =
        map
          (client: {
            inherit (client) kind target;
            desired =
              if isLinux then
                (
                  if client.kind == "pi" then
                    {
                      command = mcpCommand;
                      args = [ "--async-approvals" ];
                      timeout = 180;
                    }
                  else
                    {
                      command = mcpTernProxyCommand;
                      args = [
                        "--agent"
                        (if client.kind == "antigravity" then "agy" else client.kind)
                      ];
                    }
                )
              else
                null;
          })
          [
            {
              kind = "cursor";
              target = "${config.home.homeDirectory}/.cursor/mcp.json";
            }
            {
              kind = "pi";
              target = "${config.home.homeDirectory}/.pi/agent/mcp.json";
            }
            {
              kind = "antigravity";
              target = "${config.home.homeDirectory}/.gemini/config/mcp_config.json";
            }
          ];
    }
  );
  interactMcpManifest = pkgs.writeText "tern-interact-mcp-registrations.json" (
    builtins.toJSON {
      version = 1;
      name = "tern_interact";
      clients =
        map
          (client: {
            inherit (client) kind target;
            desired =
              if isLinux then
                {
                  command = mcpInteractCommand;
                  args = [
                    "--agent"
                    (if client.kind == "antigravity" then "agy" else client.kind)
                  ];
                }
              else
                null;
          })
          [
            {
              kind = "cursor";
              target = "${config.home.homeDirectory}/.cursor/mcp.json";
            }
            {
              kind = "antigravity";
              target = "${config.home.homeDirectory}/.gemini/config/mcp_config.json";
            }
          ];
    }
  );
  interactStateDir = "${config.xdg.stateHome}/tern-interact/registrations";
  interactConfigureCmd = "${lib.getExe python} ${./shared-vault-configure.py} --manifest ${interactMcpManifest} --state-directory ${lib.escapeShellArg interactStateDir}";
  interactStampFlags = tag: ''
    ${hmStamp} \
      --stamp ${lib.escapeShellArg "${config.xdg.stateHome}/hm-stamps/tern-interact-mcp-settled.sha256"} \
      --id ${lib.escapeShellArg interactConfigureCmd} ${
        lib.optionalString (tag == "prepare") "--prepare-only"
      } \
      --store ${interactMcpManifest} \
      --file ${lib.escapeShellArg interactStateDir} \
      --file ${lib.escapeShellArg "${interactStateDir}/lock"} \
      --file ${lib.escapeShellArg "${config.home.homeDirectory}/.cursor/mcp.json"} \
      --file ${lib.escapeShellArg "${config.home.homeDirectory}/.gemini/config/mcp_config.json"} \
      --file ${lib.escapeShellArg "${interactStateDir}/cursor.json"} \
      --file ${lib.escapeShellArg "${interactStateDir}/antigravity.json"} \
      --file ${lib.escapeShellArg "${interactStateDir}/activation.json"} \
      -- ${interactConfigureCmd} --${tag}
  '';
  ternCodexHooksJson =
    if isLinux then
      pkgs.writeText "tern-codex-hooks.json" (
        builtins.toJSON {
          SessionStart = {
            hooks = [
              {
                type = "command";
                command = "/bin/sh -c '${lib.getExe ternInteractTsp} bind-pane --agent codex --stdin 2>/dev/null || true'";
                timeout = 3;
                statusMessage = "Binding Codex session to Tern Outline";
              }
            ];
          };
          UserPromptSubmit = {
            hooks = [
              {
                type = "command";
                command = "/bin/sh -c '${lib.getExe ternInteractTsp} bind-pane --agent codex --stdin 2>/dev/null || true'";
                timeout = 3;
                statusMessage = "Syncing Codex session binding for Tern Outline";
              }
            ];
          };
        }
      )
    else
      null;
  reconcileTernCodexHooks =
    if isLinux then
      pkgs.writeShellScript "tern-codex-hooks" ''
        set -eu
        target="$1"
        mkdir -p "$(dirname "$target")"

        if [ -e "$target" ]; then
          if ! ${lib.getExe pkgs.jq} -e 'type == "object" and ((has("hooks") | not) or (.hooks | type == "object"))' "$target" >/dev/null 2>&1; then
            echo "Preserving invalid Codex hooks file: $target" >&2
            exit 0
          fi
          existing="$(cat "$target")"
        else
          existing='{}'
        fi

        updated="$(
          printf '%s' "$existing" | ${lib.getExe pkgs.jq} --slurpfile tern "${ternCodexHooksJson}" '
            def strip_tern:
              map(
                .hooks |= (
                  if type == "array" then
                    map(select(((.command // "") | contains("bind-pane --agent codex")) | not))
                  else
                    .
                  end
                )
                | select(((.hooks | type) != "array") or ((.hooks | length) > 0))
              );
            .hooks = ((.hooks // {})
              | .SessionStart = (((.SessionStart // []) | strip_tern) + [$tern[0].SessionStart])
              | .UserPromptSubmit = (((.UserPromptSubmit // []) | strip_tern) + [$tern[0].UserPromptSubmit]))
          '
        )"

        if [ -e "$target" ] && [ "$(cat "$target")" = "$updated" ]; then
          exit 0
        fi

        tmp="$(mktemp "$target.XXXXXX")"
        trap 'rm -f "$tmp"' EXIT
        printf '%s\n' "$updated" > "$tmp"
        chmod 0600 "$tmp"
        mv "$tmp" "$target"
      ''
    else
      null;
  codexHooksPath = "${config.home.homeDirectory}/.codex/hooks.json";
  stateDir = "${config.xdg.stateHome}/tyler-browser/registrations";
  hmStamp = lib.getExe (pkgs.callPackage ../../pkgs/hm-activation-stamp.nix { });
  stampFlags = tag: ''
    ${hmStamp} \
      --stamp ${lib.escapeShellArg "${config.xdg.stateHome}/hm-stamps/tyler-mcp-settled.sha256"} \
      --id ${lib.escapeShellArg configureCmd} ${
        lib.optionalString (tag == "prepare") "--prepare-only"
      } \
      --store ${mcpManifest} \
      --file ${lib.escapeShellArg stateDir} \
      --file ${lib.escapeShellArg "${stateDir}/lock"} \
      --file ${lib.escapeShellArg "${config.home.homeDirectory}/.cursor/mcp.json"} \
      --file ${lib.escapeShellArg "${config.home.homeDirectory}/.pi/agent/mcp.json"} \
      --file ${lib.escapeShellArg "${config.home.homeDirectory}/.gemini/config/mcp_config.json"} \
      --file ${lib.escapeShellArg "${stateDir}/cursor.json"} \
      --file ${lib.escapeShellArg "${stateDir}/pi.json"} \
      --file ${lib.escapeShellArg "${stateDir}/antigravity.json"} \
      --file ${lib.escapeShellArg "${stateDir}/activation.json"} \
      -- ${configureCmd} --${tag}
  '';
  configureCmd = "${lib.getExe python} ${./shared-vault-configure.py} --manifest ${mcpManifest} --state-directory ${lib.escapeShellArg stateDir}";
in
{
  my.agentHarness.agyTylerVaultPlugin = agyTylerVaultPlugin;

  home.packages =
    lib.optionals isLinux [
      tylerPkg
      tylerBrowserMcp
      tylerBrowserMcpTern
      ternAgentInteractMcp
      ternInteractTsp
      tylerMcpReload
      tylerOAuthLogin
      pkgs.qrencode
    ]
    ++ lib.optionals enablePairing [ vaultPair ];

  home.file =
    lib.optionalAttrs isLinux {
      ".agents/skills/tyler-browser" = {
        source = skillSource;
        force = true;
      };
      ".cursor/skills/tyler-browser" = {
        source = skillSource;
        force = true;
      };
      ".pi/agent/extensions/tyler-vault".source = piTylerVaultExtension;
      ".omp/agent/extensions/tyler-vault".source = ompTylerVaultExtension;
      ".gemini/config/plugins/tyler-vault-guard".source = agyTylerVaultPlugin;
      ".local/state/tyler-mcp/targets/tyler-mcp".source = "${tylerPkg}/bin/tyler-mcp";
      ".local/state/tyler-mcp/targets/tyler-vault-ctl".source = "${tylerPkg}/bin/tyler-vault-ctl";
      ".local/state/tyler-mcp/targets/tern-interact-tsp".source = lib.getExe ternInteractTsp;
      ".local/bin/tyler-browser-mcp".source = "${tylerBrowserMcp}/bin/tyler-browser-mcp";
      ".local/bin/tyler-browser-mcp-tern".source = "${tylerBrowserMcpTern}/bin/tyler-browser-mcp-tern";
      ".local/bin/tern-agent-interact-mcp".source = "${ternAgentInteractMcp}/bin/tern-agent-interact-mcp";
      ".local/bin/tyler-mcp-reload".source = lib.getExe tylerMcpReload;
    }
    // lib.optionalAttrs enablePairing {
      ".local/bin/tyler-vault-mcp".source = lib.getExe vaultMcp;
    };

  # Ensure headless Linux agent workers (where `useTyler = false`) still have
  # `agent.sock` + idle shutdown enabled for on-demand `--profile=automation`.
  xdg.configFile."tyler/config.toml" = lib.mkIf (isLinux && !useTyler) {
    source = lib.mkDefault minimalAutomationConfig;
  };

  home.activation.tylerBrowserMcpPrepare = lib.mkIf isLinux (
    lib.hm.dag.entryBetween [ "linkGeneration" ] [ "writeBoundary" ] ''
      run ${stampFlags "prepare"}
    ''
  );

  home.activation.tylerBrowserMcp = lib.mkIf isLinux (
    lib.hm.dag.entryAfter [ "linkGeneration" "vaultV2Clients" ] ''
      run ${stampFlags "apply"}
    ''
  );

  home.activation.ternInteractMcpPrepare = lib.mkIf isLinux (
    lib.hm.dag.entryBetween [ "linkGeneration" ] [ "writeBoundary" ] ''
      run ${interactStampFlags "prepare"}
    ''
  );

  home.activation.ternInteractMcp = lib.mkIf isLinux (
    lib.hm.dag.entryAfter [ "linkGeneration" "vaultV2Clients" "tylerBrowserMcp" ] ''
      run ${interactStampFlags "apply"}
    ''
  );

  home.activation.ternCodexHooks = lib.mkIf isLinux (
    lib.hm.dag.entryAfter [ "linkGeneration" "codexConfig" "herdrIntegrations" "rexCodexHooks" ] ''
      run ${hmStamp} \
        --stamp ${lib.escapeShellArg "${config.xdg.stateHome}/hm-stamps/tern-codex-hooks.sha256"} \
        --store ${ternCodexHooksJson} \
        --store ${reconcileTernCodexHooks} \
        --file ${lib.escapeShellArg codexHooksPath} \
        -- ${reconcileTernCodexHooks} ${lib.escapeShellArg codexHooksPath}
    ''
  );
}
