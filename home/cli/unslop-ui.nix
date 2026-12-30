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
    rev = "073666a5afcfdf64d9ad890cbc4ed2d7681a3594";
    hash = "sha256-t2g7CmtZA4YyCcyKPZQ/aKMMzrWWXkHLujd2Vxh1Yxo=";
  };

  unslopUiSkill = explicitSkill.build {
    name = "unslop-ui";
    drvName = "unslop-ui-skill-2.0.0";
    src = "${upstream}/skills/unslop-ui";
    extraInstall = ''cp ${upstream}/LICENSE "$out/LICENSE"'';
  };
in
{
  # Explicit-only across OMP, Codex, Pi (.agents/skills) and Cursor (.cursor/skills).
  home.file = explicitSkill.files "unslop-ui" unslopUiSkill { };
}
