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
  useNoctalia ? false,
  lockScreen ? false,
  ...
}:
let
  term = import ./default-terminal.nix { inherit isVm; };
  package = unstable-pkgs.callPackage ../../pkgs/noctalia.nix { };
  rebuild = pkgs.callPackage ./noctalia-nix-rebuild.nix {
    inherit hostName;
    logViewer = pkgs.callPackage ../../pkgs/rebuild-log-rune.nix {
      zig = unstable-pkgs.zig_0_17;
    };
    repository = "${config.home.homeDirectory}/projects/personal/nix";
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
      rebuild
    ];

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
              rebuild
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
