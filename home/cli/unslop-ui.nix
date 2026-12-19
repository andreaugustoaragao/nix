{
  lib,
  pkgs,
  ...
}:

let
  explicitSkill = import ./explicit-skill.nix { inherit lib pkgs; };
  upstream = pkgs.fetchFromGitHub {
    owner = "felipebasurto";
    repo = "unslop-ui";
    rev = "78cf65d311da128c7f0a9ea25f62731056834251";
    hash = "sha256-Pe32ZvpzDOWJ7QNjqHrjDSCrsIbxGk3HGFnNGDXpc5Y=";
  };

  unslopUiSkill = explicitSkill.build {
    name = "unslop-ui";
    drvName = "unslop-ui-skill-1.0.2";
    src = "${upstream}/skills/unslop-ui";
    extraInstall = ''cp ${upstream}/LICENSE "$out/LICENSE"'';
  };
in
{
  # Explicit-only across OMP, Codex, Pi (.agents/skills) and Cursor (.cursor/skills).
  home.file = explicitSkill.files "unslop-ui" unslopUiSkill { };
}
