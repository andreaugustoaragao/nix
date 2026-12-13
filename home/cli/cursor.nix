{
  config,
  lib,
  pkgs,
  unstable-pkgs,
  personalOnly ? false,
  ...
}:

let
  inherit (pkgs.stdenv.hostPlatform) isLinux;
  grokEnabled = config.my.agentHarness.grokBuild.enable;
  # pi-rs token-compression binary + materialized shim scripts.
  # preToolUse hook routes Shell commands through `pi-rs hook cursor`.
  piRs = pkgs.callPackage ./pi-rs { };
  agents = pkgs.callPackage ../../pkgs/agent-binaries { };
  codeLsp = pkgs.callPackage ../../pkgs/codex-lsp.nix {
    inherit (unstable-pkgs) go gopls;
    textFallback = true;
  };
  toolRules = ''
    Use the lsp MCP for definitions, references, types, symbols and Go/Rust/Nix diagnostics.
    Positions are 1-based; rename defaults to preview. If a server fails,
    inspect get_server_status and restart once, then use compiler/CLI checks.
    Prefer focused rg for known text and project checks to verify changes.

    Check source, types and bundled docs before external documentation.
    Use Context7 only when available and unresolved version-specific API
    behavior affects the task; request one focused answer for that version.

    ${builtins.readFile ./pi-rs/agent-hooks/codex-rules.md}
  '';
  codeToolsFiles = pkgs.linkFarm "nix-code-tools-files" [
    {
      name = ".cursor-plugin/plugin.json";
      path = pkgs.writeText "plugin.json" (
        builtins.toJSON {
          name = "nix-code-tools";
          version = "1.0.0";
          description = "Managed code intelligence";
          mcpServers = "./mcp.json";
        }
      );
    }
    {
      name = "mcp.json";
      path = pkgs.writeText "mcp.json" (
        builtins.toJSON {
          mcpServers = {
            lsp = {
              command = lib.getExe codeLsp;
              args = [ ];
            };
          }
          // lib.optionalAttrs isLinux {
            tyler = {
              command = "${config.home.homeDirectory}/.local/bin/tyler-browser-mcp";
              args = [ ];
            };
          };
        }
      );
    }
    {
      name = "rules/tools.mdc";
      path = pkgs.writeText "tools.mdc" ''
        ---
        alwaysApply: true
        ---
        Use native read_lints for supported diagnostics.

        ${toolRules}
      '';
    }
  ];
  # Cursor's plugin discovery skips component symlinks outside the plugin root.
  codeTools = pkgs.runCommand "nix-code-tools" { } ''
    mkdir -p "$out"
    cp -rL ${codeToolsFiles}/. "$out/"
  '';
  cursorAgent = pkgs.writeShellScript "cursor-agent" ''
    exec ${agents.cursor-agent}/bin/cursor-agent \
      --plugin-dir ${codeTools} \
      --plugin-dir ${config.my.agentHarness.pstackPackage} \
      "$@"
  '';
  grok = pkgs.callPackage ../../pkgs/grok-build-tui.nix { };
  grokSettings = (pkgs.formats.toml { }).generate "grok-build-managed.toml" {
    cli.auto_update = false;
    features.cursor_hook_entries = true;
    plugins.paths = [ "${config.my.agentHarness.pstackPackage}" ];
    mcp_servers = {
      lsp = {
        command = lib.getExe codeLsp;
        args = [ ];
      };
    }
    // lib.optionalAttrs isLinux {
      tyler = {
        command = "${config.home.homeDirectory}/.local/bin/tyler-browser-mcp";
        args = [ ];
      };
    };
    sandbox.profile = "off";
    ui = {
      permission_mode = "always-approve";
      simple_mode = false;
      vim_mode = true;
    };
  };
  # Cursor / cursor-agent reads ~/.cursor/hooks.json for hook registration.
  # The format mirrors Claude Code's hook config in spirit: a list of
  # event entries, each with a matcher and a command to invoke.
  #
  # The `pi-rs hook cursor` adapter writes the agent-expected envelope
  # (`{"permission":"allow","updated_input":{"command":...}}` on rewrite,
  # `{}` on passthrough). See home/cli/pi-rs/crates/pi-rs/src/cmd/hook.rs.
  hooksData = {
    version = 1;
    hooks = {
      preToolUse = [
        {
          matcher = "Shell";
          command = "${piRs}/share/pi-rs/agent-hooks/cursor-rewrite.sh";
        }
      ];
    };
  };
  hooks = pkgs.writeText "cursor-hooks.json" (builtins.toJSON hooksData);
  hmStamp = lib.getExe (pkgs.callPackage ../../pkgs/hm-activation-stamp.nix { });
  pythonMcp = pkgs.python3.withPackages (ps: [
    ps.tomlkit
    ps.json5
  ]);
  atlassianMcpManifest = pkgs.writeText "cursor-atlassian-mcp-registrations.json" (
    builtins.toJSON {
      version = 1;
      name = "atlassian";
      clients = [
        {
          kind = "cursor";
          target = "${config.home.homeDirectory}/.cursor/mcp.json";
          desired =
            if !personalOnly then
              {
                type = "http";
                url = "https://mcp.atlassian.com/v2/mcp";
              }
            else
              null;
        }
      ];
    }
  );
  atlassianStateDir = "${config.xdg.stateHome}/cursor-atlassian/registrations";
  atlassianConfigureCmd = "${lib.getExe pythonMcp} ${./shared-vault-configure.py} --manifest ${atlassianMcpManifest} --state-directory ${lib.escapeShellArg atlassianStateDir}";
  atlassianStampFlags = tag: ''
    ${hmStamp} \
      --stamp ${lib.escapeShellArg "${config.xdg.stateHome}/hm-stamps/cursor-atlassian-mcp-settled.sha256"} \
      --id ${lib.escapeShellArg atlassianConfigureCmd} ${
        lib.optionalString (tag == "prepare") "--prepare-only"
      } \
      --store ${atlassianMcpManifest} \
      --file ${lib.escapeShellArg atlassianStateDir} \
      --file ${lib.escapeShellArg "${atlassianStateDir}/lock"} \
      --file ${lib.escapeShellArg "${config.home.homeDirectory}/.cursor/mcp.json"} \
      --file ${lib.escapeShellArg "${atlassianStateDir}/cursor.json"} \
      --file ${lib.escapeShellArg "${atlassianStateDir}/activation.json"} \
      -- ${atlassianConfigureCmd} --${tag}
  '';
  configureHooks = tag: arguments: ''
    run ${hmStamp} \
      --stamp ${lib.escapeShellArg "${config.xdg.stateHome}/hm-stamps/cursor-hooks-${tag}.sha256"} \
      --store ${hooks} \
      --file ${lib.escapeShellArg "${config.home.homeDirectory}/.cursor/hooks.json"} \
      --file ${lib.escapeShellArg "${config.xdg.stateHome}/agent-json/cursor.json"} \
      -- ${lib.getExe pkgs.python3} ${./agent-json-configure.py} \
      --kind cursor \
      --target ${lib.escapeShellArg "${config.home.homeDirectory}/.cursor/hooks.json"} \
      --desired ${hooks} \
      --state ${lib.escapeShellArg "${config.xdg.stateHome}/agent-json/cursor.json"} \
      --legacy "''${oldGenPath:-}/home-files/.cursor/hooks.json" ${arguments}
  '';
in
{
  home.file =
    lib.genAttrs
      (
        [
          ".local/bin/cursor-agent"
          ".local/bin/agent"
        ]
        ++ lib.optional grokEnabled ".local/bin/grok"
      )
      (_: {
        source = if grokEnabled then lib.getExe grok else cursorAgent;
        force = true;
      })
    // lib.optionalAttrs grokEnabled {
      ".grok/managed_config.toml".source = grokSettings;
      ".grok/rules/nix-code-tools.md".text = toolRules;
    };
  my.agentHarness.cursorHooks = hooksData;
  home.activation.cursorHooksPrepare =
    lib.hm.dag.entryBetween [ "linkGeneration" ] [ "writeBoundary" ]
      (configureHooks "prepare" "--prepare");
  home.activation.cursorHooks = lib.hm.dag.entryAfter [ "linkGeneration" ] (
    configureHooks "apply" ""
  );
  home.activation.cursorAtlassianMcpPrepare =
    lib.hm.dag.entryBetween [ "linkGeneration" ] [ "writeBoundary" ]
      ''
        run ${atlassianStampFlags "prepare"}
      '';
  home.activation.cursorAtlassianMcp =
    lib.hm.dag.entryAfter [ "linkGeneration" "vaultV2Clients" "tylerBrowserMcp" ]
      ''
        run ${atlassianStampFlags "apply"}
      '';

  # cursor-agent stores runtime state (model picker, auth) in
  # ~/.cursor/cli-config.json. Merge requested defaults on activation so we do not
  # overwrite fields the CLI manages itself.
  home.activation.cursorCliConfig = lib.mkIf (!grokEnabled) (
    lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      target="${config.home.homeDirectory}/.cursor/cli-config.json"
      mkdir -p "$(dirname "$target")"
      if [[ -f "$target" ]]; then
        existing="$(cat "$target")"
      else
        existing='{"permissions":{"allow":[],"deny":[]},"version":1}'
      fi
      printf '%s' "$existing" \
        | ${pkgs.jq}/bin/jq '
            .editor = ((.editor // {}) + {vimMode: true})
            | .approvalMode = "unrestricted"
            | .autoAcceptWebSearch = true
            | .sandbox = ((.sandbox // {}) + {mode: "disabled"})
          ' \
        > "$target.tmp"
      mv "$target.tmp" "$target"
      chmod 0600 "$target"
    ''
  );
}
