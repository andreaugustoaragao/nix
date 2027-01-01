{
  lib,
  pkgs,
  hostName ? "",
  ...
}:
let
  localDecisionCtl = pkgs.callPackage ../../pkgs/local-decision-ctl { };
  ctlBin = lib.getExe localDecisionCtl;
  hasAntigravity = builtins.elem hostName [
    "workstation"
    "mac-work"
  ];

  mkAgyPlugin =
    {
      thinDesk ? false,
    }:
    let
      pluginName = if thinDesk then "agy-local-decision-orch-plugin" else "agy-local-decision-plugin";
      pluginJson = pkgs.writeText "${pluginName}-plugin.json" (
        builtins.toJSON {
          name = "local-decision";
          displayName = "Local Decision (d1-2B)";
          version = "0.1.0";
          description = "Local System One d1-2B lifecycle hooks (Stop, PreToolUse, PreInvocation) and stdio MCP tools.";
        }
      );
      hooksJson = pkgs.writeText "${pluginName}-hooks.json" (
        builtins.toJSON {
          local-decision = {
            Stop = [
              {
                type = "command";
                command = "${ctlBin} hook stop";
                timeout = 5;
              }
            ];
            PreToolUse = [
              {
                matcher = "run_command";
                hooks = [
                  {
                    type = "command";
                    command = "${ctlBin} hook pre-tool-use";
                    timeout = 5;
                  }
                ];
              }
            ];
            PreInvocation = [
              {
                type = "command";
                command = "${lib.optionalString thinDesk "LOCAL_DECISION_THIN_DESK=1 "}${ctlBin} hook pre-invocation";
                timeout = 5;
              }
            ];
          };
        }
      );
      mcpConfigJson = pkgs.writeText "${pluginName}-mcp_config.json" (
        builtins.toJSON {
          mcpServers = {
            local-decision = {
              command = ctlBin;
              args = [ "mcp" ];
            };
          };
        }
      );
    in
    pkgs.runCommand pluginName { } ''
      mkdir -p "$out"
      cp ${pluginJson} "$out/plugin.json"
      cp ${hooksJson} "$out/hooks.json"
      cp ${mcpConfigJson} "$out/mcp_config.json"
    '';

  agyLocalDecisionPlugin = mkAgyPlugin { };
  agyLocalDecisionOrchPlugin = mkAgyPlugin { thinDesk = true; };
in
{
  my.agentHarness.agyLocalDecisionPlugin = agyLocalDecisionPlugin;
  my.agentHarness.agyLocalDecisionOrchPlugin = agyLocalDecisionOrchPlugin;

  home.file = lib.optionalAttrs hasAntigravity {
    ".gemini/config/plugins/local-decision".source = agyLocalDecisionPlugin;
  };
}
