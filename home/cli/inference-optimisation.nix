{
  lib,
  pkgs,
  ...
}:

let
  explicitSkill = import ./explicit-skill.nix { inherit lib pkgs; };
  upstream = pkgs.fetchFromGitHub {
    owner = "sybil-solutions";
    repo = "inference-optimisation-skill";
    rev = "fda968e7fc1996aa23c67139c755fe541c9d4be0";
    hash = "sha256-TD84WHgM9gCZtOmdSpqFxHKSFrnaUH58Kcxy6qETaAA=";
  };

  inferenceOptimisationSkill = explicitSkill.build {
    name = "inference-optimisation";
    src = "${upstream}/skills/inference-optimisation";
    extraInstall = ''cp ${upstream}/LICENSE "$out/LICENSE"'';
  };
in
{
  # Explicit-only across OMP, Codex, Pi (.agents/skills) and Cursor (.cursor/skills).
  home.file = explicitSkill.files "inference-optimisation" inferenceOptimisationSkill { };
}
