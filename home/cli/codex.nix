{
  config,
  lib,
  hostName,
  isWorkMachine ? false,
  isBuildWorker ? false,
  osConfig,
  pkgs,
  unstable-pkgs,
  personalOnly,
  appearance,
  ...
}:

let
  # Use current flagship coding model (`gpt-6.2-sol`) directly via `openai`.
  # On work machines (prl-dev-vm, mac-work), `~/.codex/auth.json` holds the
  # corporate OpenAI account (`avaya.com` / `ent26`, NOT LiteLLM). On
  # workstation, Codex is disabled in T3 and must stay logged out.
  defaultModel = "gpt-6.2-sol";
  enableLiteLLM = (isWorkMachine || isBuildWorker) && !personalOnly;
  agents = pkgs.callPackage ../../pkgs/agent-binaries { };
  trustedNixPath = "${config.home.homeDirectory}/projects/personal/nix";
  trustedPersonalFulcrumPath = "${config.home.homeDirectory}/projects/personal/fulcrum";
  trustedWorkFulcrumPath = "${config.home.homeDirectory}/projects/work/fulcrum";
  trustedInfinityPath = "${config.home.homeDirectory}/projects/work/infinity";
  trustedInfinityCorePath = "${config.home.homeDirectory}/projects/work/infinity-core";
  trustedNotesPath = "${config.home.homeDirectory}/projects/work/notes";

  inherit (pkgs.stdenv.hostPlatform) isLinux;

  codeLsp = pkgs.callPackage ../../pkgs/codex-lsp.nix {
    inherit (unstable-pkgs) go gopls;
  };
  # Lifecycle hooks inherit the Codex process environment; they do not
  # receive shell_environment_policy.set in codex-cli 0.153.4. Set the
  # adapter identity only in this launcher, never in home.sessionVariables
  # or shell initialization shared with Cursor and Pi.
  # Let project and user configuration select the sandbox and approval reviewer.
  # Keep hook-trust prompts disabled for the shared repository hooks.
  # Use the immutable package directly to avoid recursing through PATH.
  codexLauncher = pkgs.writeShellScript "codex" ''
    export AGENT_TOOL=codex
    unset NO_COLOR
    if [ -n "''${HC_TERMINAL_ID:-}" ] || [ "''${HERDR_ENV:-}" = 1 ] \
      || [ -n "''${ORCA_PANE_KEY:-}" ] || [ "''${ORCA_STRUCTURED_SESSION:-}" = 1 ]; then
      set -- --no-daemon "$@"
    fi
    exec "${agents.codex}/bin/codex" \
      --dangerously-bypass-hook-trust \
      "$@"
  '';

  # The base URL points at the corporate LiteLLM gateway. The hostname
  # itself encodes the employer DNS, so we keep the literal out of the
  # Nix store and substitute it at activation time from sops. See
  # /run/secrets/litellm_base_url, declared in {system,darwin}/sops.nix.
  baseUrlSecretPath = "/run/secrets/litellm_base_url";

  # Static config body with a placeholder. The placeholder string is
  # deliberately distinctive so the activation sed below can't match
  # legitimate config text by accident.
  configTomlTemplate = ''
    model = "${defaultModel}"
    model_provider = "openai"
    check_for_update_on_startup = false
    model_reasoning_effort = "high"
    # Start in YOLO mode: full access without approval prompts.
    sandbox_mode = "danger-full-access"
    approval_policy = "never"
    approvals_reviewer = "auto_review"

    features.hooks = true

    # Reuse the user's saved MCP OAuth credentials across Codex instances.
    # Keep tokens in Codex's credential store, outside this generated config.
    mcp_oauth_credentials_store = "auto"

    ${lib.optionalString (!personalOnly) ''
      [mcp_servers.atlassian]
      url = "https://mcp.atlassian.com/v2/mcp"
    ''}

    # User-level registration applies to every project. Leaving cwd unset
    # lets each Codex session supply its working directory to the launcher.
    [mcp_servers.lsp]
    command = "${lib.getExe codeLsp}"
    required = true
    startup_timeout_sec = 10
    tool_timeout_sec = 60

    ${lib.optionalString isLinux ''
      # Progressive-disclosure Tyler browser MCP (2 tools: tyler_help + tyler_call).
      # Wrapped with tern-interact-tsp proxy so approvals and vault prompts open in
      # Tern's native TSP drawer below Outline when running inside Tern.
      [mcp_servers.tyler]
      command = "${config.home.homeDirectory}/.local/bin/tyler-browser-mcp-tern"
      args = ["--agent", "codex"]
      startup_timeout_sec = 15
      tool_timeout_sec = 240

      # Native Tern TSP interactive bridge (tyler_vault_status, tyler_vault_action,
      # elevate, gpg_unlock) active only when running inside a Tern pane.
      [mcp_servers.tern_interact]
      command = "${config.home.homeDirectory}/.local/bin/tern-agent-interact-mcp"
      args = ["--agent", "codex"]
      startup_timeout_sec = 10
      tool_timeout_sec = 300
    ''}

    [mcp_servers.nixos]
    command = "${lib.getExe config.my.agentHarness.mcpNixos}"
    startup_timeout_sec = 15
    tool_timeout_sec = 60

    [mcp_servers.context7]
    url = "https://mcp.context7.com/mcp"
    enabled_tools = ["resolve-library-id", "query-docs"]
    startup_timeout_sec = 10
    tool_timeout_sec = 30

    [mcp_servers.openaiDeveloperDocs]
    url = "https://developers.openai.com/mcp"
    enabled_tools = ["search_openai_docs", "fetch_openai_doc"]
    startup_timeout_sec = 10
    tool_timeout_sec = 30

    ${lib.optionalString isBuildWorker ''
      # Existing migrated sessions explicitly select this provider on resume.
      # New sessions keep the native OpenAI default above.
      [model_providers.chatgpt-retry]
      name = "ChatGPT"
      base_url = "https://chatgpt.com/backend-api/codex"
      requires_openai_auth = true
      request_max_retries = 100
      stream_max_retries = 100
    ''}

    ${lib.optionalString enableLiteLLM ''
      [model_providers.litellm]
      name = "LiteLLM"
      base_url = "@@LITELLM_BASE_URL@@"
      wire_api = "responses"
      request_max_retries = 100
      stream_max_retries = 100

      # Desktop launchers do not inherit secrets exported by interactive Fish.
      [model_providers.litellm.auth]
      command = "${pkgs.coreutils}/bin/cat"
      args = ["/run/secrets/litellm_api_key"]
    ''}

    ${lib.optionalString (osConfig ? sops && osConfig.sops.secrets ? open_ai_key) ''
      # Optional direct API access selected with model_provider="openai-sops".
      [model_providers.openai-sops]
      name = "OpenAI (SOPS)"
      base_url = "https://api.openai.com/v1"
      wire_api = "responses"
      request_max_retries = 100
      stream_max_retries = 100

      # Accept a bare key or OPENAI_API_KEY=... without exporting it globally.
      [model_providers.openai-sops.auth]
      command = "${pkgs.gnused}/bin/sed"
      args = ["s/^OPENAI_API_KEY=//", "${osConfig.sops.secrets.open_ai_key.path}"]
    ''}

    [projects."${trustedNixPath}"]
    trust_level = "trusted"

    [projects."${trustedPersonalFulcrumPath}"]
    trust_level = "trusted"

    ${lib.optionalString (!personalOnly) ''
      [projects."${trustedWorkFulcrumPath}"]
      trust_level = "trusted"

      [projects."${trustedInfinityPath}"]
      trust_level = "trusted"

      [projects."${trustedInfinityCorePath}"]
      trust_level = "trusted"

      [projects."${trustedNotesPath}"]
      trust_level = "trusted"
    ''}

    [tui]
    ${lib.optionalString appearance.isGruvbox ''
      # ANSI syntax colors follow the terminal palette in both light and dark mode.
      theme = "ansi"
    ''}
    vim_mode_default = true
    status_line_use_colors = true
    status_line = ["model-with-reasoning", "current-dir", "git-branch", "estimated-thread-cost", "run-state", "permissions", "approval-mode"]
  '';

  # Stage the template into the Nix store so activation has a stable,
  # readable path to copy + substitute from.
  configTomlTemplateFile = pkgs.writeText "codex-config.toml.template" configTomlTemplate;
  configurePython = pkgs.python3.withPackages (ps: [ ps.tomlkit ]);
in

{
  my.agentHarness.codexTemplate = configTomlTemplate;

  assertions = lib.optionals (!enableLiteLLM) [
    {
      assertion =
        let
          lower = lib.toLower configTomlTemplate;
        in
        !(lib.hasInfix "litellm" lower) && !(lib.hasInfix "webai" lower);
      message = "Non-work host ${hostName} must not include LiteLLM or WebAI configuration in Codex.";
    }
  ];

  # Codex shells out to `bwrap` for filesystem sandboxing on Linux;
  # without it in PATH it falls back to a bundled copy and prints a
  # warning at every invocation. On macOS codex uses Seatbelt/sandbox-exec
  # directly, so bubblewrap is irrelevant (and unbuildable).
  home.packages = [
    agents.codex
    codeLsp
  ]
  ++ lib.optionals isLinux [
    pkgs.bubblewrap
  ];

  # Schema: https://developers.openai.com/codex/config-reference
  #
  # Command-backed authentication reads the sops key at runtime, keeping it
  # out of the Nix store and available to both CLI and desktop app launches.
  #
  # base_url comes from /run/secrets/litellm_base_url and is
  # substituted into the template by the activation below.
  # Consequence: ~/.codex/config.toml is a regular file (not a
  # /nix/store symlink). That's appropriate since its contents now
  # depend on a runtime-decrypted value.
  # Codex reads this file globally, independently of project instructions.
  home.file.".codex/AGENTS.md".text = ''
    ${(import ./shared-agent-rules.nix).core}
    # Code intelligence

    Use the lsp tools for definitions, references, types, symbol outlines and
    diagnostics in Go, Rust, Nix and TypeScript/JavaScript. Positions are
    1-based. Prefer focused rg queries for known text. Query changed files
    first; use project tests/type checks to confirm fixes. Rename tools
    default to previews. If a server fails, inspect get_server_status and
    restart that server once, then use compiler/CLI diagnostics.

    Use nixos MCP to verify package names, option schemas and availability;
    match the project's channel/version. Use local source and evaluation for
    this repository's module behavior.

    Use Context7 for unresolved library/API behavior after checking available
    source, types or bundled docs. Request the project's version and one
    specific behavior. Skip it for known CLI syntax, repository navigation,
    and changes that do not depend on an uncertain external API. Use
    openaiDeveloperDocs for Codex/OpenAI behavior and configuration.

    ${(import ./shared-agent-rules.nix).codegraph}
    ${lib.optionalString isLinux (import ./browser-instructions.nix)}
  '';

  # The managed launcher preserves terminal context around the pinned binary.
  home.file.".local/bin/codex".source = codexLauncher;

  home.file.".local/bin/codex-webai" = lib.mkIf enableLiteLLM {
    source = pkgs.writeShellScript "codex-webai" ''
      exec "${config.home.homeDirectory}/.local/bin/codex" -c 'model="gpt-6.2-sol"' -c 'model_provider="litellm"' "$@"
    '';
  };

  # Use Codex's saved OpenAI login, independently of optional API-key secrets.
  home.file.".local/bin/codex-openai".source = pkgs.writeShellScript "codex-openai" ''
    exec "${config.home.homeDirectory}/.local/bin/codex" -c 'model_provider="openai"' "$@"
  '';

  home.activation.codexConfig =
    let
      applyCodex = pkgs.writeShellScript "codex-config-apply" ''
        set -eu
        target="${config.home.homeDirectory}/.codex/config.toml"
        mkdir -p "$(dirname "$target")"
        codex_config_tmp="$(mktemp "$target.XXXXXX")"

        base_url=""
        ${lib.optionalString enableLiteLLM ''
          if [[ -f "${baseUrlSecretPath}" ]]; then
            candidate="$(cat "${baseUrlSecretPath}")"
            # The placeholder check mirrors the pattern used by
            # home/cli/gpg.nix for GPG keys on fresh hosts where sops
            # hasn't been provisioned yet.
            if [[ -n "$candidate" && "$candidate" != "placeholder" ]]; then
              base_url="$candidate"
            fi
          fi
        ''}

        if [[ -n "$base_url" ]]; then
          # Substitute via sed -- the placeholder token is distinctive so
          # no false positives on real config syntax.
          ${pkgs.gnused}/bin/sed "s|@@LITELLM_BASE_URL@@|$base_url|g" \
            "${configTomlTemplateFile}" > "$codex_config_tmp"
        else
          # No secret yet: copy the template verbatim so the file still
          # exists and codex can be configured later by hand. The
          # placeholder will cause codex requests to fail loudly, which
          # is the desired behavior on an unprovisioned host.
          cp "${configTomlTemplateFile}" "$codex_config_tmp"
        fi
        ${lib.optionalString (hostName == "prl-dev-vm") ''
          # The installer owns this private fragment; keys stay outside the Nix store.
          if ! ${pkgs.python3}/bin/python3 - "$codex_config_tmp" \
            ${lib.escapeShellArg "${config.xdg.dataHome}/tracker-capture/codex.toml"} \
            ${lib.escapeShellArg "${config.xdg.dataHome}/tracker-capture/connection.json"} <<'PY'
          import os, stat, sys, tomllib
          from pathlib import Path

          target, fragment, marker = map(Path, sys.argv[1:])
          try:
              content = target.read_bytes()
              if fragment.exists() or fragment.is_symlink():
                  descriptor = os.open(fragment, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
                  with os.fdopen(descriptor, "rb") as stream:
                      info = os.fstat(stream.fileno())
                      if not stat.S_ISREG(info.st_mode) or info.st_mode & 0o077 or info.st_uid != os.getuid():
                          raise ValueError("Unsafe Tracker fragment")
                      block = stream.read()
                  settings = tomllib.loads(block.decode())
                  if (set(settings) != {"mcp_servers", "otel"}
                      or not isinstance(settings["mcp_servers"], dict)
                      or set(settings["mcp_servers"]) != {"tracker_capture"}):
                      raise ValueError("Unexpected Tracker settings")
                  content += b"\n" + block
              elif marker.exists() or marker.is_symlink():
                  raise ValueError("Missing installed Tracker fragment")
              tomllib.loads(content.decode())
              target.write_bytes(content)
          except (OSError, ValueError):
              sys.exit("Codex configuration was preserved: Tracker fragment is missing, unsafe, or invalid.")
          PY
          then
            rm -f "$codex_config_tmp"
            exit 1
          fi
        ''}
        # Orca mirrors its managed-home settings back here. Keep runtime-added
        # preferences, projects and hook trust while updating Nix-defined leaves.
        if ! ${lib.getExe configurePython} ${./codex-configure.py} "$target" "$codex_config_tmp"; then
          rm -f "$codex_config_tmp"
          exit 1
        fi
        mv "$codex_config_tmp" "$target"
        chmod 0600 "$target"
      '';
      extraFiles =
        lib.optional enableLiteLLM baseUrlSecretPath
        ++ lib.optionals (hostName == "prl-dev-vm") [
          "${config.xdg.dataHome}/tracker-capture/codex.toml"
          "${config.xdg.dataHome}/tracker-capture/connection.json"
        ];
    in
    lib.hm.dag.entryBetween ([ "configureT3Code" ] ++ lib.optional isLinux "reloadSystemd")
      [ "writeBoundary" ]
      ''
        run ${lib.getExe (pkgs.callPackage ../../pkgs/hm-activation-stamp.nix { })} \
          --stamp ${lib.escapeShellArg "${config.xdg.stateHome}/hm-stamps/codex-config.sha256"} \
          --store ${configTomlTemplateFile} \
          ${lib.concatMapStringsSep " " (path: "--file ${lib.escapeShellArg path}") extraFiles} \
          --file ${lib.escapeShellArg "${config.home.homeDirectory}/.codex/config.toml"} \
          -- ${applyCodex}
      '';
}
