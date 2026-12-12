{
  config,
  lib,
  pkgs,
  inputs,
  isDualWorkstation ? false,
  ...
}:

let
  skill = inputs.google-ws-tools.skills.chat-send;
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
  chatSendPkg = inputs.google-ws-tools.lib.mkChatSend {
    inherit pkgs;
    browser-task = browserTask;
    workerExtension = "${skill}/scripts/worker.ts";
  };
  roots = [
    ".agents/skills"
  ];
in
lib.mkIf config.my.role.isWork {
  home.packages = [
    chatSendPkg
  ];
  home.file = lib.genAttrs (map (root: "${root}/chat-send") roots) (_: {
    source = skill;
  });
}
