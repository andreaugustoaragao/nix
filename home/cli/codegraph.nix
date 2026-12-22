{
  config,
  lib,
  pkgs,
  ...
}:
let
  codegraph = pkgs.callPackage ../../pkgs/codegraph.nix { };
  command = lib.getExe codegraph;
  args = [
    "serve"
    "--mcp"
    "--no-telemetry"
  ];
  mkServerEntry =
    client:
    if client == "codex" then
      {
        inherit command args;
        startup_timeout_sec = 20;
        tool_timeout_sec = 120;
      }
    else if client == "pi" then
      {
        inherit command args;
        timeout = 120;
      }
    else if client == "omp" then
      {
        type = "stdio";
        inherit command args;
        timeout = 120000;
      }
    else
      {
        inherit command args;
      };

  mcpManifest = pkgs.writeText "codegraph-mcp-registrations.json" (
    builtins.toJSON {
      version = 1;
      name = "codegraph";
      clients =
        map
          (client: {
            inherit (client) kind target;
            desired = mkServerEntry client.kind;
          })
          [
            {
              kind = "codex";
              target = "${config.home.homeDirectory}/.codex/config.toml";
            }
            {
              kind = "cursor";
              target = "${config.home.homeDirectory}/.cursor/mcp.json";
            }
            {
              kind = "pi";
              target = "${config.home.homeDirectory}/.pi/agent/mcp.json";
            }
            {
              kind = "omp";
              target = "${config.home.homeDirectory}/.omp/agent/mcp.json";
            }
          ];
    }
  );

  python = pkgs.python3.withPackages (ps: [
    ps.tomlkit
    ps.json5
  ]);
  stateDir = "${config.xdg.stateHome}/codegraph/registrations";
  hmStamp = lib.getExe (pkgs.callPackage ../../pkgs/hm-activation-stamp.nix { });
  configureCmd = "${lib.getExe python} ${./shared-vault-configure.py} --manifest ${mcpManifest} --state-directory ${lib.escapeShellArg stateDir}";
  stampFlags = tag: ''
    ${hmStamp} \
      --stamp ${lib.escapeShellArg "${config.xdg.stateHome}/hm-stamps/codegraph-mcp-settled.sha256"} \
      --id ${lib.escapeShellArg configureCmd} ${
        lib.optionalString (tag == "prepare") "--prepare-only"
      } \
      --store ${mcpManifest} \
      --file ${lib.escapeShellArg stateDir} \
      --file ${lib.escapeShellArg "${stateDir}/lock"} \
      --file ${lib.escapeShellArg "${config.home.homeDirectory}/.codex/config.toml"} \
      --file ${lib.escapeShellArg "${config.home.homeDirectory}/.cursor/mcp.json"} \
      --file ${lib.escapeShellArg "${config.home.homeDirectory}/.pi/agent/mcp.json"} \
      --file ${lib.escapeShellArg "${config.home.homeDirectory}/.omp/agent/mcp.json"} \
      --file ${lib.escapeShellArg "${stateDir}/codex.json"} \
      --file ${lib.escapeShellArg "${stateDir}/cursor.json"} \
      --file ${lib.escapeShellArg "${stateDir}/pi.json"} \
      --file ${lib.escapeShellArg "${stateDir}/omp.json"} \
      --file ${lib.escapeShellArg "${stateDir}/activation.json"} \
      -- ${configureCmd} --${tag}
  '';
in
{
  home.packages = [ codegraph ];

  home.activation.codegraphMcpPrepare =
    lib.hm.dag.entryBetween [ "linkGeneration" ] [ "writeBoundary" ]
      ''
        run ${stampFlags "prepare"}
      '';

  home.activation.codegraphMcp = lib.hm.dag.entryAfter [ "linkGeneration" "vaultV2Clients" ] ''
    run ${stampFlags "apply"}
  '';
}
