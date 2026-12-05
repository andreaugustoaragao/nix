{
  lib,
  pkgs,
  inputs,
  ...
}:

let
  skill = inputs.google-ws-tools.skills.email-send;
  browserTask = pkgs.callPackage ../../pkgs/browser-task.nix (
    lib.optionalAttrs (inputs ? browser-task) {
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
{
  home.packages = [
    emailSendPkg
  ];
  home.file = lib.genAttrs (map (root: "${root}/email-send") roots) (_: {
    source = skill;
  });
}
