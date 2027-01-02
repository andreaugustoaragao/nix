# Home Manager module for Fulcrum Vault v2 & AI Task Scheduler rollout.
#
# Rollout checklist for /home/aragao/projects/personal/nix:
#   1. Remove `./chroma.nix` from `home/services/default.nix` and `CHROMA_BASE_URL` from `home/services/fulcrum.nix`.
#   2. Replace legacy `home/services/shared-vault*.nix` + `home/cli/shared-vault.nix` imports with this module.
#   3. Target harnesses: Fulcrum, Codex, Pi, OMP, Cursor (OpenCode & Claude retired).
#   4. Keep legacy databases (`vault.db`, `automation.db`, `recording-processing.db`, `document-originals/`)
#      outside the Vault Directory as an explicit rollback backup until operator removal.
{
  config,
  osConfig,
  lib,
  pkgs,
  hostName ? "prl-dev-vm",
  ...
}:
let
  cfg = config.my.vaultV2;
  hasLiteLLM =
    (osConfig.sops.secrets or { }) ? litellm_api_key
    && (osConfig.sops.secrets or { }) ? litellm_base_url;
  vaultSocket = "${cfg.runtimeDir}/shared-vault-v2/api.sock";
  schedulerSocket = "${cfg.runtimeDir}/ai-task-scheduler/api.sock";
  activeReleaseDir = "${config.xdg.stateHome}/fulcrum-v2/active-release";
  fulcrumActivate = pkgs.callPackage ../../pkgs/fulcrum-activate.nix { };
  storePathRe = "^/nix/store/[0-9a-df-np-sv-z]{32}-[A-Za-z0-9._+-]+$";
  mkActiveBinWrapper =
    {
      name,
      role,
      defaultPkg,
    }:
    pkgs.writeShellScriptBin name ''
      set -eu
      active_dir=${lib.escapeShellArg activeReleaseDir}
      store_path_re=${lib.escapeShellArg storePathRe}
      pkg=${lib.escapeShellArg "${defaultPkg}"}
      if [ -L "$active_dir/${role}" ]; then
        cand="$(readlink -f "$active_dir/${role}" 2>/dev/null || true)"
        if [[ "$cand" != *$'\n'* && "$cand" =~ $store_path_re ]] \
           && [ -x "$cand/bin/${name}" ]; then
          pkg="$cand"
        fi
      fi
      exec "$pkg/bin/${name}" "$@"
    '';
  vaultStart = pkgs.writeShellScript "shared-vault-v2-start" ''
    set -eu
    active_dir=${lib.escapeShellArg activeReleaseDir}
    store_path_re=${lib.escapeShellArg storePathRe}
    active_vault=${lib.escapeShellArg "${cfg.package}"}
    if [ -L "$active_dir/vault" ]; then
      cand="$(readlink -f "$active_dir/vault" 2>/dev/null || true)"
      if [[ "$cand" != *$'\n'* && "$cand" =~ $store_path_re ]] \
         && [ -x "$cand/bin/shared-vault" ]; then
        active_vault="$cand"
      fi
    fi
    exec "$active_vault/bin/shared-vault" serve --config ${vaultConfig}
  '';

  vaultConfig = pkgs.writeText "shared-vault-v2.json" (
    builtins.toJSON {
      vault_id = cfg.vaultId;
      notes_dir = cfg.notesDir;
      state_dir = "${cfg.stateRoot}/shared-vault-v2";
      socket_path = vaultSocket;
      embedding_cache_dir = cfg.embeddingCacheDir;
      onnxruntime_lib = cfg.onnxruntimeLib;
      embedding_profile = cfg.embeddingProfile;
      watch = true;
    }
  );

  useSqliteWorkIntakeRunner = cfg.useSqliteWorkIntake && cfg.fulcrumRelease != null;

  sqliteWorkIntakeRunner = pkgs.writeShellScript "work-intake-sqlite" ''
    set -eu
    active_dir=${lib.escapeShellArg activeReleaseDir}
    store_path_re=${lib.escapeShellArg storePathRe}
    app_pkg=${lib.escapeShellArg "${cfg.fulcrumRelease}"}
    if [ -L "$active_dir/app" ]; then
      cand="$(readlink -f "$active_dir/app" 2>/dev/null || true)"
      if [[ "$cand" != *$'\n'* && "$cand" =~ $store_path_re ]] \
         && [ -x "$cand/bin/bun" ] \
         && [ -f "$cand/share/vault-services/v2/server/src/work-intake/cli.ts" ]; then
        app_pkg="$cand"
      fi
    fi
    exec "$app_pkg/bin/bun" --no-env-file "$app_pkg/share/vault-services/v2/server/src/work-intake/cli.ts" "$@"
  '';

  workIntakeExecutable =
    if useSqliteWorkIntakeRunner then
      "${sqliteWorkIntakeRunner}"
    else if cfg.workIntakePackage != null then
      "${cfg.workIntakePackage}/bin/work-intake"
    else
      null;

  workIntakeEnvAllowlist = [
    "PATH"
    "HOME"
    "XDG_CONFIG_HOME"
    "XDG_DATA_HOME"
    "XDG_STATE_HOME"
    "FULCRUM_V2_STATE_DIR"
    "VAULT_CHECKPOINT_POKE_PATH"
    "FULCRUM_SYNTHESIS_API_KEY"
    "FULCRUM_SYNTHESIS_BASE_URL"
    "FULCRUM_SYNTHESIS_MODEL"
    "FULCRUM_SYNTHESIS_CONCURRENCY"
    "FULCRUM_LOCAL_LLM_BASE_URL"
    "FULCRUM_LOCAL_LLM_API_KEY"
    "OPENAI_API_KEY"
    "OPENAI_BASE_URL"
    "FULCRUM_GWS_CLI"
    "FULCRUM_CALL_RECORDER_CLI"
    "FULCRUM_WORKSPACE_BRIDGE_CONFIG"
    "GWS_BRIDGE_CONFIG"
    "FULCRUM_BROWSER_TASK_SOCKET"
    "WORK_INTAKE_REPO_ROOT"
    "WORK_INTAKE_NIX_PIN_CMD"
  ];

  schedulerInternalTokens = [
    "FULCRUM_SCHEDULER_TOKEN"
    "FULCRUM_SELF_IMPROVEMENT_TRIGGER_TOKEN"
    "FULCRUM_WORK_INTAKE_REPORT_TOKEN"
  ];

  # Externally inherited or secret-backed vars required by work-intake even if
  # not set via `export ...=` in schedulerStartText on every host configuration.
  requiredWorkIntakeEnvVars = [
    "FULCRUM_V2_STATE_DIR"
    "FULCRUM_SYNTHESIS_API_KEY"
    "FULCRUM_SYNTHESIS_BASE_URL"
    "FULCRUM_LOCAL_LLM_BASE_URL"
    "FULCRUM_LOCAL_LLM_API_KEY"
    "GWS_BRIDGE_CONFIG"
    "FULCRUM_BROWSER_TASK_SOCKET"
  ];

  exportedSchedulerEnvVars = lib.unique (
    builtins.concatMap (
      line:
      let
        m = builtins.match "^[[:space:]]*export[[:space:]]+([A-Z0-9_]+)=.*$" line;
      in
      lib.optional (m != null) (builtins.head m)
    ) (lib.splitString "\n" schedulerStartText)
  );

  missingAllowlistedSchedulerVars = builtins.filter (
    v: !(builtins.elem v schedulerInternalTokens) && !(builtins.elem v workIntakeEnvAllowlist)
  ) exportedSchedulerEnvVars;

  schedulerStart = pkgs.writeShellScript "ai-task-scheduler-start" schedulerStartText;

  mkSchedulerConfig =
    includeSelfImprovement:
    pkgs.writeText "ai-task-scheduler${lib.optionalString includeSelfImprovement "-self-improvement"}.toml" ''
      state_dir = "${cfg.stateRoot}/ai-task-scheduler"
      socket_path = "${schedulerSocket}"
      concurrency = 2
      use_systemd = true
      systemd_run_bin = "${pkgs.systemd}/bin/systemd-run"
      systemctl_bin = "${pkgs.systemd}/bin/systemctl"
      bwrap_bin = "${pkgs.bubblewrap}/bin/bwrap"

      [[profiles]]
      id = "vault-enrich-l0"
      description = "Deterministic zero-LLM companion extraction catch-up"
      runner_kind = "vault_enrich_l0"
      executable = "${cfg.package}/bin/vault-extract"
      allowed_roots = ["${cfg.notesDir}"]
      working_dir = "${cfg.notesDir}"
      allow_network = false
      unattended = true
      timeout_sec = 120
      memory_max_mb = 768
      vault_socket = "${vaultSocket}"
      extractor_bin = "${cfg.package}/bin/vault-extract"

      [[profiles]]
      id = "codex-vault"
      description = "Codex agent confined to Vault Directory"
      runner_kind = "codex"
      executable = "${cfg.codexExecutable}"
      allowed_roots = ["${cfg.notesDir}"]
      working_dir = "${cfg.notesDir}"
      allow_network = true
      unattended = true
      timeout_sec = 900
      memory_max_mb = 2048

      [[profiles]]
      id = "pi-vault"
      description = "Pi agent confined to Vault Directory"
      runner_kind = "pi"
      executable = "${cfg.piExecutable}"
      allowed_roots = ["${cfg.notesDir}"]
      working_dir = "${cfg.notesDir}"
      allow_network = true
      unattended = true
      timeout_sec = 900
      memory_max_mb = 2048

      [[profiles]]
      id = "fulcrum-persona"
      description = "Fulcrum v2 persona turn over private Unix callback socket"
      runner_kind = "fulcrum_persona"
      allowed_roots = ["${cfg.notesDir}"]
      working_dir = "${cfg.notesDir}"
      allow_network = false
      unattended = true
      timeout_sec = 900
      memory_max_mb = 512
      fulcrum_endpoint = "unix://${cfg.runtimeDir}/fulcrum-v2/callback.sock"
      fulcrum_token_env = "FULCRUM_SCHEDULER_TOKEN"
      ${lib.optionalString includeSelfImprovement ''

        [[profiles]]
        id = "self-improvement"
        description = "Fulcrum v2 weekly self-improvement reflection over private Unix callback socket"
        runner_kind = "self_improvement"
        allowed_roots = ["${cfg.notesDir}"]
        working_dir = "${cfg.notesDir}"
        allow_network = false
        unattended = true
        timeout_sec = 900
        memory_max_mb = 512
        fulcrum_endpoint = "unix://${cfg.runtimeDir}/fulcrum-v2/callback.sock"
        fulcrum_token_env = "FULCRUM_SELF_IMPROVEMENT_TRIGGER_TOKEN"
      ''}
      ${lib.optionalString (workIntakeExecutable != null) ''
        [[profiles]]
        id = "work-intake"
        description = "${
          if useSqliteWorkIntakeRunner then
            "Fulcrum Work Intake SQLite runner (gws + call-recorder)"
          else
            "External Fulcrum Work Intake host Intake Runner"
        }"
        runner_kind = "work_intake"
        executable = "${workIntakeExecutable}"
        allowed_roots = ["${cfg.notesDir}"]
        working_dir = "${cfg.notesDir}"
        allow_network = true
        unattended = ${if cfg.enableUnattendedWorkIntake then "true" else "false"}
        timeout_sec = 3600
        memory_max_mb = 1024
        intake_state_dir = "${cfg.stateRoot}/work-intake"
        action_locks_dir = "${cfg.stateRoot}/app/action-locks"
        extra_args = ["run"]
        fulcrum_endpoint = "unix://${cfg.runtimeDir}/fulcrum-v2/callback.sock"
        fulcrum_token_env = "FULCRUM_WORK_INTAKE_REPORT_TOKEN"
        env_allowlist = ${builtins.toJSON workIntakeEnvAllowlist}
      ''}
    '';
  schedulerConfigBase = mkSchedulerConfig false;
  schedulerConfigWithSelfImprovement = mkSchedulerConfig true;

  schedulerStartText = ''
    set -eu
    app_state=${lib.escapeShellArg "${cfg.stateRoot}/app"}
    action_locks="$app_state/action-locks"
    intake_state=${lib.escapeShellArg "${cfg.stateRoot}/work-intake"}
    mkdir -p "$app_state" "$action_locks" "$intake_state"
    chmod 700 "$app_state" "$action_locks" "$intake_state"
    if [ -z "''${FULCRUM_BROWSER_TASK_SOCKET:-}" ]; then
      export FULCRUM_BROWSER_TASK_SOCKET="${cfg.runtimeDir}/browser-task/broker.sock"
    fi
    if [ -z "''${FULCRUM_LOCAL_LLM_BASE_URL:-}" ]; then
      export FULCRUM_LOCAL_LLM_BASE_URL=${
        lib.escapeShellArg (
          if hostName == "workstation" then "http://127.0.0.1:8080/v1" else "http://10.211.55.2:8080/v1"
        )
      }
    fi
    key_file="$app_state/scheduler-dispatch.key"
    if [ ! -f "$key_file" ]; then
      (umask 077 && ${pkgs.openssl}/bin/openssl rand -hex 32 > "$key_file.tmp")
      mv -n "$key_file.tmp" "$key_file" || rm -f "$key_file.tmp"
    fi
    chmod 600 "$key_file"
    report_key_file="$app_state/work-intake-report.key"
    if [ ! -f "$report_key_file" ]; then
      (umask 077 && ${pkgs.openssl}/bin/openssl rand -hex 32 > "$report_key_file.tmp")
      mv -n "$report_key_file.tmp" "$report_key_file" || rm -f "$report_key_file.tmp"
    fi
    chmod 600 "$report_key_file"
    export FULCRUM_V2_STATE_DIR="$app_state"
    export FULCRUM_SCHEDULER_TOKEN="$(cat "$key_file")"
    export FULCRUM_WORK_INTAKE_REPORT_TOKEN="$(cat "$report_key_file")"
    ${lib.optionalString (cfg.workIntakePackage != null && hasLiteLLM) ''
      api_key_secret=${osConfig.sops.secrets.litellm_api_key.path}
      base_url_secret=${osConfig.sops.secrets.litellm_base_url.path}
      if [ ! -r "$api_key_secret" ]; then
        echo "Fatal: $api_key_secret not readable" >&2
        exit 1
      fi
      if [ ! -r "$base_url_secret" ]; then
        echo "Fatal: $base_url_secret not readable" >&2
        exit 1
      fi
      api_key=$(cat "$api_key_secret")
      base_url=$(cat "$base_url_secret")
      if [ -z "$api_key" ] || [ "$api_key" = "placeholder" ]; then
        echo "Fatal: LiteLLM API key is empty or placeholder-valued" >&2
        exit 1
      fi
      if [ -z "$base_url" ] || [ "$base_url" = "placeholder" ]; then
        echo "Fatal: LiteLLM base URL is empty or placeholder-valued" >&2
        exit 1
      fi
      export FULCRUM_SYNTHESIS_API_KEY="$api_key"
      export FULCRUM_SYNTHESIS_BASE_URL="$base_url"
      unset api_key base_url
    ''}
    ${lib.optionalString (cfg.workIntakePackage != null) ''
      repo_root=${lib.escapeShellArg "${config.home.homeDirectory}/projects/work/fulcrum"}
      if [ -d "$repo_root" ]; then
        export WORK_INTAKE_REPO_ROOT="$repo_root"
      fi
    ''}
    active_dir=${lib.escapeShellArg activeReleaseDir}
    store_path_re=${lib.escapeShellArg storePathRe}
    active_vault=${lib.escapeShellArg "${cfg.package}"}
    if [ -L "$active_dir/vault" ]; then
      vcand="$(readlink -f "$active_dir/vault" 2>/dev/null || true)"
      if [[ "$vcand" != *$'\n'* && "$vcand" =~ $store_path_re ]] \
         && [ -x "$vcand/bin/ai-task-scheduler" ] \
         && [ -x "$vcand/bin/vault-extract" ]; then
        active_vault="$vcand"
      fi
    fi
    scheduler_bin="$active_vault/bin/.ai-task-scheduler-wrapped"
    if [ ! -f "$scheduler_bin" ]; then
      scheduler_bin="$active_vault/bin/ai-task-scheduler"
    fi
    if ${pkgs.gnugrep}/bin/grep -a -q 'self_improvement' "$scheduler_bin"; then
      si_key_file="$app_state/self-improvement-trigger.key"
      if [ ! -f "$si_key_file" ]; then
        (umask 077 && ${pkgs.openssl}/bin/openssl rand -hex 32 > "$si_key_file.tmp")
        mv -n "$si_key_file.tmp" "$si_key_file" || rm -f "$si_key_file.tmp"
      fi
      chmod 600 "$si_key_file"
      export FULCRUM_SELF_IMPROVEMENT_TRIGGER_TOKEN="$(cat "$si_key_file")"
      base_cfg=${schedulerConfigWithSelfImprovement}
    else
      unset FULCRUM_SELF_IMPROVEMENT_TRIGGER_TOKEN
      base_cfg=${schedulerConfigBase}
    fi
    runtime_dir="$XDG_RUNTIME_DIR/ai-task-scheduler"
    runtime_cfg="$runtime_dir/scheduler.toml"
    mkdir -p "$runtime_dir"
    chmod 700 "$runtime_dir"
    tmp_cfg="$(umask 077 && ${pkgs.coreutils}/bin/mktemp "$runtime_dir/scheduler.toml.XXXXXX")"
    trap 'rm -f "$tmp_cfg"' EXIT
    cat "$base_cfg" > "$tmp_cfg"
    if [ "$active_vault" != ${lib.escapeShellArg "${cfg.package}"} ]; then
      tmp_next="$(umask 077 && ${pkgs.coreutils}/bin/mktemp "$runtime_dir/scheduler.toml.XXXXXX")"
      ${pkgs.gawk}/bin/awk -v old=${lib.escapeShellArg "${cfg.package}"} -v rep="$active_vault" '{
        out = ""
        s = $0
        while ((i = index(s, old)) > 0) {
          out = out substr(s, 1, i - 1) rep
          s = substr(s, i + length(old))
        }
        print out s
      }' "$tmp_cfg" > "$tmp_next"
      mv -f "$tmp_next" "$tmp_cfg"
    fi
    ${lib.optionalString (cfg.workIntakePackage != null) ''
      active_wi=${lib.escapeShellArg "${cfg.workIntakePackage}"}
      if [ -L "$active_dir/work-intake" ]; then
        wcand="$(readlink -f "$active_dir/work-intake" 2>/dev/null || true)"
        if [[ "$wcand" != *$'\n'* && "$wcand" =~ $store_path_re ]] \
           && [ -x "$wcand/bin/work-intake" ]; then
          active_wi="$wcand"
        fi
      fi
      if [ "$active_wi" != ${lib.escapeShellArg "${cfg.workIntakePackage}"} ]; then
        tmp_next="$(umask 077 && ${pkgs.coreutils}/bin/mktemp "$runtime_dir/scheduler.toml.XXXXXX")"
        ${pkgs.gawk}/bin/awk -v old=${lib.escapeShellArg "${cfg.workIntakePackage}"} -v rep="$active_wi" '{
          out = ""
          s = $0
          while ((i = index(s, old)) > 0) {
            out = out substr(s, 1, i - 1) rep
            s = substr(s, i + length(old))
          }
          print out s
        }' "$tmp_cfg" > "$tmp_next"
        mv -f "$tmp_next" "$tmp_cfg"
      fi
    ''}
    mv -f "$tmp_cfg" "$runtime_cfg"
    trap - EXIT
    exec "$active_vault/bin/ai-task-scheduler" serve --config "$runtime_cfg"
  '';

in
{
  options.my.vaultV2 = {
    enable = lib.mkEnableOption "Fulcrum Vault v2 read-only overlay, Local Extractor, and standalone AI Task Scheduler";
    package = lib.mkOption {
      type = lib.types.package;
      description = "Built fulcrum-vault-v2 package providing shared-vault, vault-extract, and ai-task-scheduler.";
    };
    workIntakePackage = lib.mkOption {
      type = lib.types.nullOr lib.types.package;
      default = null;
      description = "Packaged external Work Intake CLI (ADR-0006).";
    };
    useSqliteWorkIntake = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Use the slim Bun/SQLite Work Intake runner backed by gws + call-recorder when fulcrumRelease is set.";
    };
    enableUnattendedWorkIntake = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Allow unattended scheduled Work Intake / Call Processing runs on this host (ADR-0024: primary writer host only).";
    };
    fulcrumRelease = lib.mkOption {
      type = lib.types.nullOr lib.types.package;
      default = null;
      description = "Certified immutable Fulcrum v2 application Nix package (share/vault-services + bin/bun).";
    };
    vaultId = lib.mkOption {
      type = lib.types.str;
      default = "work-notes";
    };
    notesDir = lib.mkOption {
      type = lib.types.str;
      default = "${config.home.homeDirectory}/projects/work/notes";
    };
    stateRoot = lib.mkOption {
      type = lib.types.str;
      default = "${config.xdg.dataHome}/fulcrum-v2";
    };
    runtimeDir = lib.mkOption {
      type = lib.types.str;
      default = "/run/user/1000";
    };
    onnxruntimeLib = lib.mkOption {
      type = lib.types.str;
      default = "${pkgs.onnxruntime}/lib/libonnxruntime.so";
    };
    embeddingProfile = lib.mkOption {
      type = lib.types.str;
      default = "minilm-fp32-v1";
    };
    embeddingCacheDir = lib.mkOption {
      type = lib.types.str;
      default = "${config.xdg.cacheHome}/fulcrum/embeddings";
      description = "Directory containing the embedding model and tokenizer in the Shared Vault cache layout.";
    };
    codexExecutable = lib.mkOption {
      type = lib.types.str;
      default = "${config.home.homeDirectory}/.local/bin/codex";
    };
    piExecutable = lib.mkOption {
      type = lib.types.str;
      default = "${config.home.homeDirectory}/.local/bin/pi";
    };
    companionSkillSource = lib.mkOption {
      type = lib.types.nullOr lib.types.path;
      default = null;
      description = "Path to config/user-skills/skills/vault-companion for ~/.agents/skills and ~/.cursor/skills.";
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion =
          workIntakeExecutable == null
          || builtins.all (k: builtins.elem k workIntakeEnvAllowlist) requiredWorkIntakeEnvVars;
        message = "my.vaultV2: work-intake env_allowlist is missing required runtime keys.";
      }
      {
        assertion = workIntakeExecutable == null || missingAllowlistedSchedulerVars == [ ];
        message = "my.vaultV2: schedulerStart exports env var(s) missing from `workIntakeEnvAllowlist` (or `schedulerInternalTokens`): ${lib.concatStringsSep ", " missingAllowlistedSchedulerVars}.";
      }
    ];
    home.packages = [
      fulcrumActivate
      (mkActiveBinWrapper {
        name = "shared-vault";
        role = "vault";
        defaultPkg = cfg.package;
      })
      (mkActiveBinWrapper {
        name = "vault-extract";
        role = "vault";
        defaultPkg = cfg.package;
      })
      (mkActiveBinWrapper {
        name = "ai-task-scheduler";
        role = "vault";
        defaultPkg = cfg.package;
      })
    ]
    ++ lib.optionals useSqliteWorkIntakeRunner [
      (pkgs.writeShellApplication {
        name = "work-intake-cli";
        text = ''
          export FULCRUM_WORK_INTAKE_STATE_DIR="''${FULCRUM_WORK_INTAKE_STATE_DIR:-${cfg.stateRoot}/work-intake}"
          export FULCRUM_V2_STATE_DIR="''${FULCRUM_V2_STATE_DIR:-${cfg.stateRoot}/app}"
          export FULCRUM_SCHEDULER_STATE_DIR="''${FULCRUM_SCHEDULER_STATE_DIR:-${cfg.stateRoot}/ai-task-scheduler}"
          exec ${lib.escapeShellArg sqliteWorkIntakeRunner} "$@"
        '';
      })
    ]
    ++ lib.optionals (cfg.workIntakePackage != null) [
      (mkActiveBinWrapper {
        name = "work-intake";
        role = "work-intake";
        defaultPkg = cfg.workIntakePackage;
      })
    ];
    xdg.configFile."shared-vault/v2-connection.json".text = builtins.toJSON {
      version = 2;
      inherit (cfg) vaultId;
      socketPath = vaultSocket;
    };

    xdg.configFile."ai-task-scheduler/connection.json".text = builtins.toJSON {
      version = 1;
      socketPath = schedulerSocket;
    };

    home.file = lib.mkIf (cfg.companionSkillSource != null) {
      ".agents/skills/vault-companion".source = cfg.companionSkillSource;
      ".cursor/skills/vault-companion".source = cfg.companionSkillSource;
    };

    systemd.user.services.shared-vault-v2 = {
      Unit = {
        Description = "Shared Vault v2 — Read-only rebuildable filesystem overlay";
        Before = [ "fulcrum.service" ];
      };
      Service = {
        Type = "exec";
        ExecStart = "${vaultStart}";
        RuntimeDirectory = "shared-vault-v2";
        RuntimeDirectoryMode = "0700";
        UMask = "0077";
        Restart = "on-failure";
        RestartSec = 5;
        KillMode = "control-group";
      };
      Install.WantedBy = [ "default.target" ];
    };

    systemd.user.services.ai-task-scheduler = {
      Unit = {
        Description = "AI Task Scheduler — Standalone Capability-Profile task runner";
        After = [
          "network-online.target"
          "shared-vault-v2.service"
        ];
        Wants = [ "network-online.target" ];
      };
      Service = {
        Type = "exec";
        ExecStart = "${schedulerStart}";
        RuntimeDirectory = "ai-task-scheduler";
        RuntimeDirectoryMode = "0700";
        UMask = "0077";
        Restart = "on-failure";
        RestartSec = 10;
        KillMode = "control-group";
      };
      Install.WantedBy = [ "default.target" ];
    };
  };
}
