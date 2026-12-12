{
  lib,
  browser-task-unwrapped,
  symlinkJoin,
  makeWrapper,
  runCommand,
  python3,
  writeText,
  fuzzel,
  libnotify,
  niri,
  hyprland,
  sway-unwrapped,
  stdenv,
  profilesData ? import ./browser-profiles.nix,
}:
let
  profiles = writeText "browser-profiles.json" (builtins.toJSON profilesData);
  desktopArgs = lib.optionals stdenv.hostPlatform.isLinux [
    "--niri"
    (lib.getExe niri)
    "--hyprctl"
    "${hyprland}/bin/hyprctl"
    "--swaymsg"
    "${sway-unwrapped}/bin/swaymsg"
    "--fuzzel"
    (lib.getExe fuzzel)
    "--notify-send"
    (lib.getExe libnotify)
  ];
  testsSrc = browser-task-unwrapped.passthru.testsSrc;
  wrapped = symlinkJoin {
    name = "browser-task-${browser-task-unwrapped.version}";
    paths = [ browser-task-unwrapped ];
    nativeBuildInputs = [ makeWrapper ];
    postBuild = ''
      wrapProgram "$out/bin/browser-task" \
        --add-flags ${
          lib.escapeShellArg (
            lib.escapeShellArgs (
              [
                "--config"
                profiles
                "--runtime-mode"
              ]
              ++ desktopArgs
            )
          )
        }
    '';
    passthru = {
      unwrapped = browser-task-unwrapped;
      tests = {
        protocol = runCommand "check-browser-task-protocol" { } ''
          PYTHONDONTWRITEBYTECODE=1 ${python3}/bin/python3 \
            ${testsSrc}/protocol.py ${lib.getExe wrapped}
          touch "$out"
        '';
        failure-modes = runCommand "check-browser-task-failure-modes" { } ''
          PYTHONDONTWRITEBYTECODE=1 ${python3}/bin/python3 \
            ${testsSrc}/failure_modes.py ${lib.getExe wrapped}
          touch "$out"
        '';
      };
    };
    meta = browser-task-unwrapped.meta // {
      mainProgram = "browser-task";
    };
  };
in
wrapped
