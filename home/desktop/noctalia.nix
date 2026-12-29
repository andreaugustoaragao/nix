{
  config,
  lib,
  pkgs,
  unstable-pkgs,
  wallpapers,
  personalOnly,
  appearance,
  hostName,
  isVm,
  isWorkMachine ? false,
  useNoctalia ? false,
  lockScreen ? false,
  weatherLocation ? {
    autoLocate = false;
    latitude = 39.9403995;
    longitude = -105.0520800;
  },
  ...
}:
let
  term = import ./default-terminal.nix { inherit isVm; };
  package = unstable-pkgs.callPackage ../../pkgs/noctalia.nix { };
  screensaverBundle = import ../scripts/_screensaver.nix {
    inherit
      pkgs
      isWorkMachine
      appearance
      weatherLocation
      ;
  };
  clearStaleLockscreenWidgets = pkgs.writeShellApplication {
    name = "noctalia-clear-stale-lockscreen-widgets";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.gawk
    ];
    text = ''
      set -euo pipefail
      cfg="${config.xdg.stateHome}/noctalia/settings.toml"
      [ -e "$cfg" ] || exit 0
      real_cfg="$(readlink -f "$cfg")"
      [ -f "$real_cfg" ] || exit 0
      # Strip persisted [lockscreen_widgets] overrides so declarative Nix
      # lockscreen screensaver/login_box settings in config.toml remain authoritative.
      if ! awk '
        /^[[:space:]]*\[lockscreen_widgets(\.[^]]+)?\][[:space:]]*(#.*)?$/ { found = 1 }
        END { exit(found ? 0 : 1) }
      ' "$real_cfg"; then
        exit 0
      fi
      tmp="$(mktemp "$(dirname "$real_cfg")/.settings.toml.XXXXXX")"
      trap 'rm -f "$tmp"' EXIT
      awk '
        function bracket_delta(line,    i, n, ch, in_dq, in_sq, esc, delta) {
          n = length(line)
          in_dq = 0; in_sq = 0; esc = 0; delta = 0
          for (i = 1; i <= n; i++) {
            ch = substr(line, i, 1)
            if (in_dq) {
              if (esc) { esc = 0 }
              else if (ch == "\\") { esc = 1 }
              else if (ch == "\"") { in_dq = 0 }
            } else if (in_sq) {
              if (ch == "\047") { in_sq = 0 }
            } else {
              if (ch == "#") { break }
              else if (ch == "\"") { in_dq = 1 }
              else if (ch == "\047") { in_sq = 1 }
              else if (ch == "[") { delta++ }
              else if (ch == "]") { delta-- }
            }
          }
          return delta
        }
        {
          if (arr_depth > 0) {
            arr_depth += bracket_delta($0)
            if (arr_depth < 0) { arr_depth = 0 }
            if (!skip) { print }
            next
          }
          if ($0 ~ /^[[:space:]]*\[lockscreen_widgets([.\]])/) {
            skip = 1
            next
          }
          if ($0 ~ /^[[:space:]]*\[/) {
            skip = 0
          }
          if (skip) {
            arr_depth += bracket_delta($0)
            if (arr_depth < 0) { arr_depth = 0 }
            next
          }
          print
        }
      ' "$real_cfg" > "$tmp"
      chmod --reference="$real_cfg" "$tmp"
      mv -f "$tmp" "$real_cfg"
    '';
  };
  recorder = pkgs.writeShellApplication {
    name = "noctalia-record-call";
    text = ''
      exec record-call "$@"
    '';
  };
  # If noctalia.service restarts while logind reports the session is already
  # locked (e.g. during a Home Manager switch), re-acquire the Wayland session
  # lock immediately instead of waiting for the idle lock timer.
  restoreLock = pkgs.writeShellApplication {
    name = "noctalia-restore-lock";
    runtimeInputs = [
      package
      pkgs.systemd
    ];
    text = ''
      if [ "$(loginctl show-session auto -p LockedHint --value 2>/dev/null || true)" = "yes" ]; then
        noctalia msg session lock || true
      fi
    '';
  };
  settings = import ./noctalia-settings.nix {
    inherit
      lib
      pkgs
      wallpapers
      personalOnly
      lockScreen
      appearance
      weatherLocation
      ;
    inherit (config.home) homeDirectory;
    inherit (config.my) displays;
    showTemperatures = !isVm;
    showLargeReadouts = builtins.elem hostName [
      "workstation"
      "prl-dev-vm"
    ];
    landscapeWidth = if hostName == "prl-dev-vm" then 1645.0 else 3072.0;
    landscapeHeight = if hostName == "prl-dev-vm" then 1032.0 else 1728.0;
    portraitWidth = config.my.displays.dp2Dimensions.width + 0.0;
    portraitHeight = config.my.displays.dp2Dimensions.height + 0.0;
    allowEmptyPassword = hostName == "workstation";
  };
  rawConfig = (pkgs.formats.toml { }).generate "config.toml" settings;
  validatedConfig = pkgs.runCommand "noctalia-config.toml" { } ''
    ${lib.getExe package} config validate ${rawConfig}
    cp ${rawConfig} $out
  '';
in
{
  # Manage Noctalia directly here instead of importing `package.src + "/nix/home-module.nix"`
  # (an IFD that forces realizing Linux fetchFromGitHub derivations during `nix flake check --no-build`
  # on Darwin hosts). Preserves build-time `noctalia config validate` and the exact upstream unit.
  config = lib.optionalAttrs useNoctalia {
    xdg.configFile."noctalia/config.toml".source = validatedConfig;

    home.packages = [
      package
      recorder
    ];

    home.activation.noctaliaClearStaleLockscreenWidgets = lib.mkIf lockScreen (
      lib.hm.dag.entryBefore [ "reloadSystemd" ] ''
        ${lib.getExe clearStaleLockscreenWidgets}
      ''
    );

    systemd.user.services.noctalia-screensaver-stream = lib.mkIf lockScreen {
      Unit = {
        Description = "Headless pixelStream renderer for Noctalia lock screen screensaver";
        PartOf = [ config.wayland.systemd.target ];
        After = [ config.wayland.systemd.target ];
        Before = [ "noctalia.service" ];
      };
      Service = {
        ExecStart = lib.getExe screensaverBundle.screensaverStream;
        Restart = "on-failure";
        RestartSec = 2;
      };
      Install.WantedBy = [ config.wayland.systemd.target ];
    };

    systemd.user.services.noctalia = {
      Unit = {
        Description = "Noctalia - A lightweight Wayland shell and bar";
        Documentation = "https://docs.noctalia.dev/noctalia/";
        PartOf = [ config.wayland.systemd.target ];
        ConditionEnvironment = "WAYLAND_DISPLAY";
        Conflicts = [
          "wl-mako.service"
          "wl-waybar.service"
          "wl-swayosd.service"
          "wl-hyprpaper.service"
          "wl-eww.service"
        ];
        After = [
          config.wayland.systemd.target
        ];
        Before = lib.remove config.wayland.systemd.target [ "graphical-session.target" ];
        X-Restart-Triggers = [ "${config.xdg.configFile."noctalia/config.toml".source}" ];
      };
      Service = {
        Type = "notify";
        ExecStart = lib.getExe package;
        Restart = "on-failure";
        Slice = "session.slice";
        CPUWeight = 1000;
        IOWeight = 1000;
        MemoryMin = "512M";
        MemoryLow = "1G";
        OOMScoreAdjust = 100;
        Environment = [
          "XDG_SESSION_ID=auto"
          "\"TERMINAL=${term.command}\""
          "PATH=${
            lib.makeBinPath [
              package
              recorder
              pkgs.wireplumber
              pkgs.glib
              pkgs.darkman
            ]
          }:%h/.nix-profile/bin:/etc/profiles/per-user/%u/bin:/run/wrappers/bin:/run/current-system/sw/bin"
        ];
      }
      // lib.optionalAttrs lockScreen {
        ExecStartPost = "-${lib.getExe restoreLock}";
      };
      Install.WantedBy = [ config.wayland.systemd.target ];
    };
  };
}
