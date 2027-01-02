{
  config,
  lib,
  pkgs,
  hostName,
  unstable-pkgs,
  osConfig ? { },
  isServer ? false,
  isCloudAgent ? false,
  ...
}:
let
  caBundle = osConfig.security.pki.caBundle or "${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt";
  mcpNixos = pkgs.writeShellApplication {
    name = "mcp-nixos";
    text = ''
      if [ "''${NIX_SSL_CERT_FILE+x}" != x ]; then
        export NIX_SSL_CERT_FILE=${lib.escapeShellArg (toString caBundle)}
      fi
      exec ${lib.getExe pkgs.mcp-nixos} "$@"
    '';
  };
in
{
  imports = [
    ./codex.nix
    ./pi.nix
    ./omp.nix
    ./cursor.nix
    ./tyler-browser.nix
    ./local-decision-agy.nix
    ./vault-v2-clients.nix
    ./herdr.nix
    ./herdr-preview.nix
    ./rex.nix
    ./agent-terminals.nix
    ./agent-projects.nix
    ./herdr-helpers.nix
    ./pstack.nix
    ./antigravity-skills.nix
    ./portable-skills.nix
    ./pocock.nix
    ./graphify.nix
    ./codegraph.nix
    ./unslop-ui.nix
    ./inference-optimisation.nix
    ./modern-web-guidance.nix
    ./avaya-infinity-video.nix
  ];
  config = {
    my.vaultV2Clients.configureScript = lib.mkDefault ./shared-vault-configure.py;
    my.agentHarness.mcpNixos = mcpNixos;
    home.packages = [
      mcpNixos
    ]
    ++ lib.optional config.my.agentHarness.antigravityEnable unstable-pkgs.antigravity-cli
    ++ lib.optional (hostName == "workstation") unstable-pkgs.muse-code;
  };
  options.my.agentHarness = {
    mcpNixos = lib.mkOption {
      type = lib.types.package;
      readOnly = true;
      description = "Shared mcp-nixos launcher with the host CA bundle as its default.";
    };
    antigravityEnable = lib.mkOption {
      type = lib.types.bool;
      default = builtins.elem hostName [
        "workstation"
        "mac-work"
      ];
      description = "Install Antigravity CLI, T3 Code skills exclusions, and local-decision Antigravity plugin.";
    };
    grokBuild.enable = lib.mkEnableOption "the Grok Build terminal agent" // {
      default = builtins.elem hostName [
        "workstation"
        "prl-dev-vm"
      ];
    };
    omp.enable = lib.mkOption {
      type = lib.types.bool;
      default = !isServer || isCloudAgent;
      description = "Install and configure OMP (Oh My Pi) and its Herdr review template.";
    };
    pstackPackage = lib.mkOption {
      type = lib.types.package;
      readOnly = true;
      description = "Packaged pstack bundle for Cursor CLI --plugin-dir loading.";
    };
    codexTemplate = lib.mkOption {
      type = lib.types.lines;
      readOnly = true;
      description = "Actual generated Codex template used by compatibility checks.";
    };
    cursorHooks = lib.mkOption {
      inherit (pkgs.formats.json { }) type;
      readOnly = true;
      description = "Actual managed Cursor hooks used by compatibility checks.";
    };
    cursorMcp = lib.mkOption {
      inherit (pkgs.formats.json { }) type;
      readOnly = true;
      description = "Managed Cursor/Grok MCP server map used by parity checks.";
    };
    ompMcp = lib.mkOption {
      inherit (pkgs.formats.json { }) type;
      readOnly = true;
      description = "Managed OMP MCP server map used by parity checks.";
    };
    ompSkillCustomDirs = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      readOnly = true;
      description = "Managed OMP skills.customDirectories list used by cross-harness parity checks.";
    };
    ompConfig = lib.mkOption {
      type = lib.types.attrs;
      readOnly = true;
      description = "Managed OMP config mapping used by cross-harness parity checks.";
    };
    agyLocalDecisionPlugin = lib.mkOption {
      type = lib.types.package;
      readOnly = true;
      description = "Antigravity plugin bundling local-decision hooks and stdio MCP tools.";
    };
    agyLocalDecisionOrchPlugin = lib.mkOption {
      type = lib.types.package;
      readOnly = true;
      description = "Antigravity plugin for T3 Personal Orchestrator with thin-desk PreInvocation hints.";
    };
    agyTylerVaultPlugin = lib.mkOption {
      type = lib.types.nullOr lib.types.package;
      readOnly = true;
      description = "Antigravity plugin bundling Tyler Vault secret guard hooks and browser/Agent Vault routing rules (Linux only).";
    };
  };
}
