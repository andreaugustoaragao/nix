{
  lib,
  pkgs,
  ...
}:

let
  python = pkgs.python3.withPackages (ps: [ ps.pyyaml ]);
  upstream = pkgs.fetchFromGitHub {
    owner = "felipebasurto";
    repo = "unslop-ui";
    rev = "78cf65d311da128c7f0a9ea25f62731056834251";
    hash = "sha256-Pe32ZvpzDOWJ7QNjqHrjDSCrsIbxGk3HGFnNGDXpc5Y=";
  };

  unslopUiSkill = pkgs.runCommand "unslop-ui-skill-1.0.2" { } ''
    cp -r ${upstream}/skills/unslop-ui "$out"
    chmod -R u+w "$out"
    cp ${upstream}/LICENSE "$out/LICENSE"
    ${lib.getExe python} ${./make-explicit-skill.py} "$out"
  '';
in
{
  # Explicit-only across OMP, Codex, Pi (.agents/skills) and Cursor (.cursor/skills).
  home.file = {
    ".agents/skills/unslop-ui".source = unslopUiSkill;
    ".cursor/skills/unslop-ui".source = unslopUiSkill;
  };
}
