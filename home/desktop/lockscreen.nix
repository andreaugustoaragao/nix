{
  pkgs,
  unstable-pkgs,
  appearance,
  inputs,
  isWorkMachine,
  isWorkstation ? false,
  lib,
  lockScreen ? false,
  useNoctalia ? false,
  ...
}:

let
  # Same derivation as home/scripts/default.nix installs to
  # ~/.local/bin/screensaver — referenced here by store path so swayidle
  # doesn't depend on the user PATH inside its systemd unit.
  screensaver = import ../scripts/_screensaver.nix { inherit pkgs inputs isWorkMachine; };

  # Lock wrapper: the animation is a foreground TTY app, so it stays running
  # under swaylock unless killed first. (The screensaver script's EXIT
  # trap nukes it on key-press, but the timeout-driven lock can fire
  # while the screensaver is up.)
  screensaverLock = pkgs.writeShellScript "screensaver-lock" ''
    #!/usr/bin/env bash
    ${pkgs.procps}/bin/pkill -f '[s]creensaver-effect' 2>/dev/null || true
    exec ${pkgs.swaylock-effects}/bin/swaylock -f
  '';

  wantLock = lockScreen && !useNoctalia;

  # Toggle monitor DPMS power on workstation after 90 min idle (overnight energy
  # savings). Resolves the active Hyprland/Niri socket because swayidle runs
  # with a minimal systemd user environment.
  displayPower = pkgs.writeShellApplication {
    name = "workstation-display-power";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.findutils
      pkgs.gnused
      pkgs.hyprland
      pkgs.systemd
      unstable-pkgs.niri
    ];
    text = ''
      set -euo pipefail
      mode="''${1:-}"
      case "$mode" in
        on|off) ;;
        *) echo "usage: workstation-display-power on|off" >&2; exit 2 ;;
      esac

      runtime_dir="''${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
      if [ -z "''${HYPRLAND_INSTANCE_SIGNATURE:-}" ] || [ ! -S "$runtime_dir/hypr/$HYPRLAND_INSTANCE_SIGNATURE/.socket.sock" ]; then
        live_sig="$(systemctl --user show-environment 2>/dev/null | sed -n 's/^HYPRLAND_INSTANCE_SIGNATURE=//p' || true)"
        if [ -n "$live_sig" ] && [ -S "$runtime_dir/hypr/$live_sig/.socket.sock" ]; then
          export HYPRLAND_INSTANCE_SIGNATURE="$live_sig"
        elif [ -d "$runtime_dir/hypr" ]; then
          newest_sock="$(find "$runtime_dir/hypr" -maxdepth 2 -name .socket.sock -printf '%T@ %h\n' 2>/dev/null | sort -rn | head -n 1 | cut -d' ' -f2- || true)"
          if [ -n "$newest_sock" ]; then
            export HYPRLAND_INSTANCE_SIGNATURE="''${newest_sock##*/}"
          fi
        fi
      fi

      if [ -n "''${HYPRLAND_INSTANCE_SIGNATURE:-}" ] && [ -S "$runtime_dir/hypr/$HYPRLAND_INSTANCE_SIGNATURE/.socket.sock" ]; then
        exec hyprctl dispatch dpms "$mode"
      fi

      if [ -z "''${NIRI_SOCKET:-}" ]; then
        live_niri="$(systemctl --user show-environment 2>/dev/null | sed -n 's/^NIRI_SOCKET=//p' || true)"
        if [ -n "$live_niri" ]; then
          export NIRI_SOCKET="$live_niri"
        fi
      fi

      if [ -n "''${NIRI_SOCKET:-}" ] && [ -S "$NIRI_SOCKET" ]; then
        if [ "$mode" = "off" ]; then
          exec niri msg action power-off-monitors
        else
          exec niri msg action power-on-monitors
        fi
      fi
    '';
  };
in

{
  # swayidle drives the 15-minute screensaver on every desktop host.
  # On hosts with lockScreen=true && !useDms it also drives swaylock at
  # 25 minutes (10 minutes after the screensaver appears) and on
  # before-sleep / lock events. DMS-managed hosts let DMS own the lock
  # screen; servers and Darwin never import this module.
  home.packages = [ pkgs.swayidle ] ++ lib.optionals wantLock [ pkgs.swaylock-effects ];

  # Swaylock configuration with Catppuccin Mocha theme
  xdg.configFile."swaylock/config" = lib.mkIf wantLock {
    text = appearance.render ''
      # Catppuccin-themed lock screen with screenshot background
      screenshots
      clock
      font=${appearance.fonts.mono}
      font-size=14

      # Visual effects (screenshot + blur for modern look)
      effect-blur=7x5
      effect-vignette=0.5:0.5
      fade-in=0.2

      # Ring colors (Catppuccin Mocha palette)
      ring-color=585b70
      key-hl-color=89b4fa
      line-color=1e1e2e

      # Inside colors
      inside-color=1e1e2e88
      inside-clear-color=89b4fa88
      inside-ver-color=a6e3a188
      inside-wrong-color=f38ba8aa

      # Text colors
      text-color=cdd6f4
      text-clear-color=1e1e2e
      text-ver-color=1e1e2e
      text-wrong-color=cdd6f4

      # Ring verification/wrong colors
      ring-clear-color=89b4fa
      ring-ver-color=a6e3a1
      ring-wrong-color=f38ba8

      # Separator color
      separator-color=00000000

      # Show failed attempts
      show-failed-attempts

      # Grace period
      grace=2
      grace-no-mouse
      grace-no-touch
    '';
  };

  # Swayidle: screensaver at 15 min. On lockScreen=true && !useDms hosts
  # also locks at 25 min (10-min gap after the screensaver appears) and
  # on before-sleep / lock events. On workstation, power off displays after
  # 90 minutes idle to save energy overnight.
  services.swayidle = {
    enable = true;
    timeouts = [
      {
        timeout = 900; # 15 minutes
        command = "${screensaver} &";
      }
    ]
    ++ lib.optionals wantLock [
      {
        timeout = 1500; # 25 minutes
        command = "${screensaverLock}";
      }
    ]
    ++ lib.optionals isWorkstation [
      {
        timeout = 5400; # 90 minutes
        command = "${lib.getExe displayPower} off";
        resumeCommand = "${lib.getExe displayPower} on";
      }
    ];
    events =
      lib.optionalAttrs wantLock {
        before-sleep = "${pkgs.swaylock-effects}/bin/swaylock -f";
        lock = "${pkgs.swaylock-effects}/bin/swaylock -f";
      }
      // lib.optionalAttrs isWorkstation {
        after-resume = "${lib.getExe displayPower} on";
      };
  };

  # Surfaced for window-manager keybindings that want to invoke the lock
  # without hardcoding the swaylock path. Only meaningful where swaylock
  # is the lock implementation.
  home.sessionVariables = lib.mkIf wantLock {
    LOCK_COMMAND = "${pkgs.swaylock-effects}/bin/swaylock -f";
  };
}
