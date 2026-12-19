{
  lib,
  pkgs,
  unstable-pkgs,
  ...
}:

let
  explicitSkill = import ./explicit-skill.nix { inherit lib pkgs; };
  graphify = unstable-pkgs.callPackage ../../pkgs/graphify.nix { };
  graphifySkill = explicitSkill.build {
    name = "graphify";
    src = ./graphify;
  };
in
{
  home.packages = [ graphify ];

  home.file = explicitSkill.files "graphify" graphifySkill { };
}
