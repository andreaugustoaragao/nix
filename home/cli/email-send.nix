{
  config,
  lib,
  pkgs,
  inputs,
  isDualWorkstation ? false,
  ...
}:

let
  skill = inputs.google-ws-tools.skills.email-send;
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
  emailSendPkg = inputs.google-ws-tools.lib.mkEmailSend {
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
    emailSendPkg
  ];
  home.file = lib.genAttrs (map (root: "${root}/email-send") roots) (_: {
    source = skill;
  });
}
