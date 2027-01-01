{
  config,
  lib,
  pkgs,
  hostName,
  isWorkMachine ? false,
  ...
}:
let
  hasAntigravity = builtins.elem hostName [
    "workstation"
    "mac-work"
  ];
  homeDir = config.home.homeDirectory;
  rootExcludes = lib.sort builtins.lessThan (
    [ "aragao-mode" ]
    ++ lib.optionals (!isWorkMachine) [
      "avaya-infinity-video"
      "chat-send"
      "email-send"
      "gws"
    ]
  );
  agySkillsConfig = {
    entries = [
      {
        path = "${homeDir}/.agents/skills";
        exclude = rootExcludes;
      }
      {
        path = "${homeDir}/.agents/skills/pocock";
      }
      {
        path = "${homeDir}/.agents/skills/pstack/skills";
        exclude = [ "swarm" ];
      }
    ];
  };
in
{
  options.my.agentHarness.agySkillsConfig = lib.mkOption {
    type = lib.types.nullOr (pkgs.formats.json { }).type;
    readOnly = true;
    description = "Declarative ~/.gemini/config/skills.json payload for Antigravity hosts (null when Antigravity is not installed).";
  };

  config = {
    my.agentHarness.agySkillsConfig = if hasAntigravity then agySkillsConfig else null;

    home.file = lib.mkIf hasAntigravity {
      ".gemini/config/skills.json".text = builtins.toJSON agySkillsConfig + "\n";
    };
  };
}
