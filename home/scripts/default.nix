{
  pkgs,
  unstable-pkgs,
  isWorkMachine,
  appearance ? null,
  lib,
  personalOnly,
  hostName,
  useNoctalia ? false,
  lockScreen ? false,
  weatherLocation ? null,
  ...
}:

let
  # Shared with home/desktop/lockscreen.nix so idle daemons and Mod+Ctrl+S
  # all resolve to the same native Wayland layer-shell screensaver.
  screensaverBundle = import ./_screensaver.nix {
    inherit
      pkgs
      isWorkMachine
      appearance
      weatherLocation
      ;
  };

  noctaliaPkg = unstable-pkgs.callPackage ../../pkgs/noctalia.nix { };

  lockscreen = pkgs.writeShellApplication {
    name = "lockscreen";
    runtimeInputs = [
      screensaverBundle.screensaverStop
    ]
    ++ (
      if useNoctalia then
        [ noctaliaPkg ]
      else
        [
          pkgs.procps
          pkgs.swaylock-effects
        ]
    );
    text =
      if useNoctalia then
        ''
          screensaver-stop
          exec noctalia msg session lock
        ''
      else
        ''
          screensaver-stop
          pkill -x swayidle 2>/dev/null || true
          rm -f "$HOME/.cache/screensaver-active"
          exec swaylock -f
        '';
  };
in
{
  imports = [
    ./browser-app.nix
    ./browser-default.nix
  ]
  ++ lib.optionals (hostName != "prl-dev-vm" && hostName != "workstation") [ ./eww.nix ]
  ++ lib.optionals (!personalOnly && hostName != "workstation") [ ./bw-query.nix ]
  ++ lib.optionals (!personalOnly) [
    ./bookmarks.nix
    ./fulcrum-logs.nix
    ./record-call.nix
  ];

  # Retire the legacy plaintext session cache, including on machines migrating off bw-query.
  home.activation.retireBitwardenSessionCache = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    run ${pkgs.coreutils}/bin/rm -f -- "$HOME/.cache/bw_session"
  '';

  # Native Wayland layer-shell screensaver (FIORAGAO/AVAYA embossed animation
  # + ambient clock & weather). Wired into hypridle on Hyprland and swayidle on
  # Niri; also available via Mod+Ctrl+S.
  home.packages = [
    screensaverBundle.screensaver
    screensaverBundle.screensaverStop
  ]
  ++ lib.optionals lockScreen [ lockscreen ];
}
