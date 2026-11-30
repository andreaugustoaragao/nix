{
  inputs,
  lib,
  pkgs,
  ...
}:

let
  skill = builtins.path {
    name = "vaultctl-skill";
    path = ./vaultctl;
  };
  roots = [
    ".agents/skills"
    ".cursor/skills"
  ];
in
{
  home.packages = [ inputs.self.packages.${pkgs.stdenv.hostPlatform.system}.vaultctl ];
  home.file = lib.genAttrs (map (root: "${root}/vaultctl") roots) (_: {
    source = skill;
  });
}
