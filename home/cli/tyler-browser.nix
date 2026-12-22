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
  useTyler ? false,
  ...
}:
let
  inherit (pkgs.stdenv.hostPlatform) isLinux;
  enablePairing = isLinux && useTyler;
  tylerPkg = inputs.tyler.packages.${pkgs.stdenv.hostPlatform.system}.tyler;
  tylerOAuthLogin = pkgs.callPackage ../../pkgs/tyler-oauth-login.nix { };

  # Stable PATH launcher used across Codex, OMP, Grok Build, Cursor, Pi, and
  # Antigravity CLI. Uses `--compact` progressive disclosure (2 tools, ~450
  # tokens), project-specific `--desktop`, silent `--background` (auto-falls
  # back to `--headless` when WAYLAND_DISPLAY is unset), and on-demand spawn.
  tylerBrowserMcp =
    if isLinux then
      pkgs.writeShellApplication {
        name = "tyler-browser-mcp";
        runtimeInputs = lib.optional useTyler (import ../desktop/tyler-task-window.nix { inherit pkgs; });
        text = ''
          exec ${tylerPkg}/bin/tyler-mcp \
            --compact \
            ${if useTyler then "--desktop" else "--profile=automation"} \
            --auto-spawn \
            --background \
            "$@"
        '';
      }
    else
      null;

  # Keep the registered connection separate from the general browser tools.
  # Only the registration ID appears in the individual client's configuration.
  vaultMcp = pkgs.writeShellApplication {
    name = "tyler-vault-mcp";
    runtimeInputs = [ (import ../desktop/tyler-task-window.nix { inherit pkgs; }) ];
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
      exec ${tylerPkg}/bin/tyler-mcp --profile "$profile" \
        --registration "$reg" --auto-spawn --background
    '';
  };

  vaultConfigure = pkgs.writeShellApplication {
    name = "tyler-vault-configure";
    text = ''
      exec ${lib.getExe python} ${./shared-vault-configure.py} "$@"
    '';
  };
  vaultPair = pkgs.buildGoModule {
    pname = "tyler-vault-pair";
    version = "0.1.0";
    src = ../../pkgs/tyler-vault-pair;
    vendorHash = null;
    doCheck = true;
    nativeBuildInputs = [ pkgs.makeWrapper ];
    postFixup = ''
      wrapProgram "$out/bin/tyler-vault-pair" \
        --prefix PATH : ${
          lib.makeBinPath [
            vaultConfigure
            pkgs.zenity
          ]
        }
    '';
    meta.mainProgram = "tyler-vault-pair";
  };

  vaultHookGuard = pkgs.buildGoModule {
    pname = "tyler-vault-hook-guard";
    version = "0.1.0";
    src = ../../pkgs/tyler-vault-hook-guard;
    vendorHash = null;
    doCheck = true;
    meta.mainProgram = "tyler-vault-hook-guard";
  };

  agyTylerVaultPlugin =
    if isLinux then
      pkgs.runCommand "agy-tyler-vault-guard-plugin" { } ''
        mkdir -p "$out"
        cat > "$out/plugin.json" <<'EOF'
        {
          "name": "tyler-vault-guard",
          "displayName": "Tyler Vault Guard",
          "version": "0.1.0",
          "description": "PreToolUse hook blocking secret fields in Tyler Agent Vault MCP tool arguments."
        }
        EOF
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
        substituteInPlace "$out/index.ts" "$out/overlay.ts" \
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
        substituteInPlace "$out/index.ts" "$out/controller.ts" \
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

  mcpCommand = if isLinux then "${tylerBrowserMcp}/bin/tyler-browser-mcp" else "";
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
                      args = [ ];
                      timeout = 180;
                    }
                  else
                    {
                      command = mcpCommand;
                      args = [ ];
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
  home.packages =
    lib.optionals isLinux [
      tylerPkg
      tylerBrowserMcp
      tylerOAuthLogin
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
      ".local/bin/tyler-browser-mcp".source = "${tylerBrowserMcp}/bin/tyler-browser-mcp";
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
}
