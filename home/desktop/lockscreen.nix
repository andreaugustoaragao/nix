{
  config,
  pkgs,
  unstable-pkgs,
  appearance,
  isWorkMachine,
  isWorkstation ? false,
  lib,
  lockScreen ? false,
  useNoctalia ? false,
  weatherLocation ? null,
  ...
}:

let
  screensaverBundle = import ../scripts/_screensaver.nix {
    inherit
      pkgs
      isWorkMachine
      appearance
      weatherLocation
      ;
  };

  noctaliaPkg = unstable-pkgs.callPackage ../../pkgs/noctalia.nix { };

  wantSwaylock = lockScreen && !useNoctalia;

  lockSession = pkgs.writeShellApplication {
    name = "desktop-lock-session";
    runtimeInputs = [
      screensaverBundle.screensaverStop
    ]
    ++ lib.optionals useNoctalia [ noctaliaPkg ]
    ++ lib.optionals wantSwaylock [ pkgs.swaylock-effects ];
    text = ''
      screensaver-stop
      ${
        if useNoctalia then
          "exec ${lib.getExe noctaliaPkg} msg session lock"
        else
          "exec ${pkgs.swaylock-effects}/bin/swaylock -f"
      }
    '';
  };

  # Toggle monitor DPMS power on workstation after 90 min idle (overnight energy
  # savings). Resolves the active Hyprland/Niri socket because idle daemons run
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
        exec hyprctl dispatch "hl.dsp.dpms({ action = \"$mode\" })"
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
  lockWithNoctalia = lockScreen && useNoctalia;
  loginctl = lib.getExe' pkgs.systemd "loginctl";
  hypridleConflicts = lib.toList (config.systemd.user.services.hypridle.Unit.Conflicts or [ ]);
  swayidleConflicts = lib.toList (config.systemd.user.services.swayidle.Unit.Conflicts or [ ]);
in

{
  # hypridle drives Hyprland sessions; swayidle drives Niri/other Wayland
  # sessions. With Noctalia lockscreen enabled, locking at 15m shows the
  # live screensaver plugin immediately behind the auto-hidden login box;
  # standalone hosts (e.g. prl-dev-vm) run wayland-screensaver directly.
  home.packages = [
    pkgs.hypridle
    pkgs.swayidle
  ]
  ++ lib.optionals wantSwaylock [ pkgs.swaylock-effects ];

  xdg.configFile."swaylock/config" = lib.mkIf wantSwaylock {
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

  services.hypridle = {
    enable = true;
    settings = {
      general = {
        ignore_dbus_inhibit = false;
        before_sleep_cmd =
          if lockScreen then
            "${lib.getExe screensaverBundle.screensaverStop}; ${loginctl} lock-session"
          else
            lib.getExe screensaverBundle.screensaverStop;
      }
      // lib.optionalAttrs lockScreen {
        lock_cmd = lib.getExe lockSession;
        on_lock_cmd = lib.getExe screensaverBundle.screensaverStop;
        on_unlock_cmd = lib.getExe screensaverBundle.screensaverStop;
      }
      // lib.optionalAttrs isWorkstation {
        after_sleep_cmd = "${lib.getExe displayPower} on";
      };

      listener =
        (
          if lockWithNoctalia then
            [
              {
                timeout = 900; # 15 minutes
                on-timeout = "${loginctl} lock-session";
              }
            ]
          else
            [
              {
                timeout = 900; # 15 minutes
                on-timeout = lib.getExe screensaverBundle.screensaverBg;
                on-resume = lib.getExe screensaverBundle.screensaverStop;
              }
            ]
            ++ lib.optionals lockScreen [
              {
                timeout = 1200; # 20 minutes
                on-timeout = "${lib.getExe screensaverBundle.screensaverStop}; ${loginctl} lock-session";
              }
            ]
        )
        ++ lib.optionals isWorkstation [
          {
            timeout = 5400; # 90 minutes
            on-timeout = "${lib.getExe screensaverBundle.screensaverStop}; ${lib.getExe displayPower} off";
            on-resume = "${lib.getExe displayPower} on";
          }
        ];
    };
  };

  # Mutual ConditionEnvironment (HYPRLAND_INSTANCE_SIGNATURE vs
  # !HYPRLAND_INSTANCE_SIGNATURE) already enforces exclusivity. Do not set
  # Conflicts= on sibling WantedBy=graphical-session.target units: systemd
  # resolves Conflicts= before evaluating ConditionEnvironment=, which kills
  # the active daemon when the skipped sibling is queued.
  systemd.user.services.hypridle.Unit = {
    ConditionEnvironment = lib.mkForce [
      "WAYLAND_DISPLAY"
      "HYPRLAND_INSTANCE_SIGNATURE"
    ];
  };

  services.swayidle = {
    enable = true;
    timeouts =
      (
        if lockWithNoctalia then
          [
            {
              timeout = 900; # 15 minutes
              command = "${loginctl} lock-session";
            }
          ]
        else
          [
            {
              timeout = 900; # 15 minutes
              command = lib.getExe screensaverBundle.screensaverBg;
              resumeCommand = lib.getExe screensaverBundle.screensaverStop;
            }
          ]
          ++ lib.optionals lockScreen [
            {
              timeout = 1200; # 20 minutes
              command = lib.getExe lockSession;
            }
          ]
      )
      ++ lib.optionals isWorkstation [
        {
          timeout = 5400; # 90 minutes
          command = "${lib.getExe screensaverBundle.screensaverStop}; ${lib.getExe displayPower} off";
          resumeCommand = "${lib.getExe displayPower} on";
        }
      ];
    events =
      (
        if lockScreen then
          {
            before-sleep = lib.getExe lockSession;
            lock = lib.getExe lockSession;
            unlock = lib.getExe screensaverBundle.screensaverStop;
          }
        else
          {
            before-sleep = lib.getExe screensaverBundle.screensaverStop;
          }
      )
      // lib.optionalAttrs isWorkstation {
        after-resume = "${lib.getExe displayPower} on";
      };
  };

  # See hypridle.service comment: rely on mutual ConditionEnvironment rather
  # than Conflicts= so systemd does not stop hypridle before skipping swayidle.
  systemd.user.services.swayidle.Unit = {
    ConditionEnvironment = lib.mkForce [
      "WAYLAND_DISPLAY"
      "!HYPRLAND_INSTANCE_SIGNATURE"
    ];
  };

  assertions = [
    {
      assertion =
        !(builtins.elem "swayidle.service" hypridleConflicts)
        && !(builtins.elem "hypridle.service" swayidleConflicts);
      message = "home/desktop/lockscreen.nix: hypridle.service and swayidle.service must not declare Conflicts= on each other; systemd evaluates Conflicts= before ConditionEnvironment=, causing mutually-conditioned WantedBy=graphical-session.target units to kill each other.";
    }
  ];

  # Surfaced for window-manager keybindings that want to invoke the lock
  # without hardcoding the swaylock path. Only meaningful where swaylock
  # is the lock implementation.
  home.sessionVariables = lib.mkIf wantSwaylock {
    LOCK_COMMAND = "${pkgs.swaylock-effects}/bin/swaylock -f";
  };
}
