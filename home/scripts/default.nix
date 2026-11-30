{
  pkgs,
  inputs,
  isWorkMachine,
  lib,
  personalOnly,
  hostName,
  ...
}:

let
  # Shared with home/desktop/lockscreen.nix so the swayidle timeout and
  # the Mod+Ctrl+S keybinding both resolve to the same store path.
  screensaver = import ./_screensaver.nix { inherit pkgs inputs isWorkMachine; };

  lockscreen = pkgs.writeShellScript "lockscreen" ''
    #!/usr/bin/env bash
    pkill -f '[s]creensaver-effect' 2>/dev/null || true
    pkill -x swayidle 2>/dev/null
    rm -f "$HOME/.cache/screensaver-active"
    swaylock -f
  '';

  # Wrap the bare writeShellScript derivations into $out/bin/ packages
  # so they land on ~/.nix-profile/bin/ — niri's spawn PATH includes
  # the home-manager profile but NOT ~/.local/bin, so a keybind like
  # `spawn "screensaver"` only resolves when the script is on a
  # profile bin path.
  screensaverBin = pkgs.runCommand "screensaver-bin" { } ''
    mkdir -p $out/bin
    ln -s ${screensaver} $out/bin/screensaver
  '';
  lockscreenBin = pkgs.runCommand "lockscreen-bin" { } ''
    mkdir -p $out/bin
    ln -s ${lockscreen} $out/bin/lockscreen
  '';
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

  # Screensaver — terminal-based animated branding display.
  # On non-DMS hosts (hp-laptop) this is wired into swayidle timeouts.
  # On DMS hosts (workstation) it's available as a manual keybinding.
  home.packages = [
    screensaverBin
    lockscreenBin
  ];
}
