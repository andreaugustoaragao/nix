{
  lib,
  pkgs,
  inputs,
  ...
}:

let
  skill = inputs.google-ws-tools.skills.gws;
  browserTask = pkgs.callPackage ../../pkgs/browser-task.nix (
    lib.optionalAttrs (inputs ? browser-task) {
      browser-task-unwrapped =
        inputs.browser-task.packages.${pkgs.stdenv.hostPlatform.system}.browser-task;
    }
  );
  gwsPkg = inputs.google-ws-tools.lib.mkGws {
    inherit pkgs;
    browser-task = browserTask;
  };
  roots = [
    ".agents/skills"
    ".cursor/skills"
  ];
in
{
  home.packages = [
    gwsPkg
  ];
  home.file = lib.genAttrs (map (root: "${root}/gws") roots) (_: {
    source = skill;
  });
}
