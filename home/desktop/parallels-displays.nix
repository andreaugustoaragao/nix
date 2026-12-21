{
  pkgs,
  unstable-pkgs,
  ...
}:
let
  layoutSync = pkgs.writeScriptBin "prl-display-layout" ''
    #!${pkgs.python3}/bin/python3
    ${builtins.readFile ./parallels-display-layout.py}
  '';
in
{
  # Parallels' native Wayland display agent requires Mutter. Keep the stock
  # service for native clipboard/DnD helpers, and negotiate displays through
  # XWayland only in Hyprland. -s 1 prevents duplicate integration helpers.
  systemd.user.services.prlcc-xwayland = {
    Unit = {
      Description = "Parallels display negotiation for Hyprland through XWayland";
      After = [ "graphical-session.target" ];
      PartOf = [ "graphical-session.target" ];
      ConditionEnvironment = "HYPRLAND_INSTANCE_SIGNATURE";
    };
    Service = {
      Environment = [
        "XDG_SESSION_TYPE=x11"
        "GDK_BACKEND=x11"
      ];
      UnsetEnvironment = [ "WAYLAND_DISPLAY" ];
      ExecStart = "${unstable-pkgs.prl-tools}/bin/prlcc -r 100 -t 1000 -s 1";
      WorkingDirectory = "${unstable-pkgs.prl-tools}/bin";
      Restart = "on-failure";
      RestartSec = 2;
    };
    Install.WantedBy = [ "graphical-session.target" ];
  };

  systemd.user.services.prl-display-layout = {
    Unit = {
      Description = "Place Wayland outputs using the Parallels host display layout";
      After = [ "graphical-session.target" ];
      PartOf = [ "graphical-session.target" ];
      ConditionEnvironment = "WAYLAND_DISPLAY";
    };
    Service = {
      Environment = [
        "NIRI_BIN=${unstable-pkgs.niri}/bin/niri"
        "HYPRCTL_BIN=${pkgs.hyprland}/bin/hyprctl"
        "TAIL_BIN=${pkgs.coreutils}/bin/tail"
        "UDEVADM_BIN=${pkgs.systemd}/bin/udevadm"
        # Preserve the requested Hyprland scale when external heads connect.
        "PRL_HYPRLAND_SCALE=1.25"
      ];
      ExecStart = "${layoutSync}/bin/prl-display-layout";
      Restart = "on-failure";
      RestartSec = 2;
    };
    Install.WantedBy = [ "graphical-session.target" ];
  };
}
