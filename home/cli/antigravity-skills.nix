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
  workOnlySkills = [
    "avaya-infinity-video"
    "chat-send"
    "email-send"
    "gws"
  ];
  # ~/.gemini/config/skills.json exclusions apply inside T3 Code (agy acp with
  # isolated GEMINI_HOME); standalone agy 1.6.2 auto-discovers ~/.agents/skills
  # natively and does not enforce these exclusions.
  rootExcludes = lib.sort builtins.lessThan (
    [ "aragao-mode" ] ++ lib.optionals (!isWorkMachine) config.my.agentHarness.workOnlySkills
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
  options.my.agentHarness = {
    workOnlySkills = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = workOnlySkills;
      readOnly = true;
      description = "Work-only skills installed under ~/.agents/skills that personal Antigravity in T3 Code (agy acp) excludes on non-work hosts via ~/.gemini/config/skills.json.";
    };
    agySkillsConfig = lib.mkOption {
      type = lib.types.nullOr (pkgs.formats.json { }).type;
      readOnly = true;
      description = "Declarative ~/.gemini/config/skills.json payload for Antigravity inside T3 Code (agy acp with isolated GEMINI_HOME; standalone agy 1.6.2 auto-discovers ~/.agents/skills natively). Null when Antigravity is not installed.";
    };
  };

  config = {
    my.agentHarness.agySkillsConfig = if hasAntigravity then agySkillsConfig else null;

    home.file = lib.mkIf hasAntigravity {
      ".gemini/config/skills.json".text = builtins.toJSON agySkillsConfig + "\n";
    };
  };
}
