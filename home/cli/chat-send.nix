{
  lib,
  pkgs,
  inputs,
  ...
}:

let
  skill = inputs.google-ws-tools.skills.chat-send;
  browserTask = pkgs.callPackage ../../pkgs/browser-task.nix (
    lib.optionalAttrs (inputs ? browser-task) {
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
{
  home.packages = [
    chatSendPkg
  ];
  home.file = lib.genAttrs (map (root: "${root}/chat-send") roots) (_: {
    source = skill;
  });
}
