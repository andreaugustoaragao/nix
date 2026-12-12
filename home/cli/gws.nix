{
  config,
  lib,
  pkgs,
  inputs,
  isDualWorkstation ? false,
  ...
}:

let
  skill = inputs.google-ws-tools.skills.gws;
  profiles = import ../../pkgs/browser-profiles-role.nix {
    inherit isDualWorkstation;
    inherit (config.my.role) isWork;
  };
  browserTask = pkgs.callPackage ../../pkgs/browser-task.nix (
    {
      profilesData = profiles;
    }
    // lib.optionalAttrs (inputs ? browser-task) {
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
lib.mkIf config.my.role.isWork {
  home.packages = [
    gwsPkg
  ];
  home.file = lib.genAttrs (map (root: "${root}/gws") roots) (_: {
    source = skill;
  });
}
