{
  lib,
  pkgs,
  ...
}:

let
  explicitSkill = import ./explicit-skill.nix { inherit lib pkgs; };
  graphify = pkgs.callPackage ../../pkgs/graphify.nix { };
  graphifySkill = explicitSkill.build {
    name = "graphify";
    src = ./graphify;
  };
in
{
  home.packages = [ graphify ];

  home.file = explicitSkill.files "graphify" graphifySkill { };
}
