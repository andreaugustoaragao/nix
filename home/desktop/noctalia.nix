{
  config,
  lib,
  pkgs,
  unstable-pkgs,
  wallpapers,
  appearance,
  hostName,
  isVm,
  isDualWorkstation ? false,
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
      engine_file="''${XDG_STATE_HOME:-$HOME/.local/state}/record-call/engine"
      if [ -f "$engine_file" ] && [ "$(tr -d '[:space:]' < "$engine_file")" = "v2" ] && command -v record-call-v2 >/dev/null 2>&1; then
        exec record-call-v2 "$@"
      fi
      exec record-call "$@"
    '';
  };
  showRebuild = !isDualWorkstation || config.my.role.isPersonal;
  settings = import ./noctalia-settings.nix {
    inherit
      lib
      pkgs
      wallpapers
      lockScreen
      appearance
      ;
    isPersonalContext = config.my.role.isPersonal;
    inherit showRebuild;
    inherit (config.home) homeDirectory;
    inherit (config.my) displays;
    showTemperatures = !isVm;
    showLargeReadouts = builtins.elem hostName [
      "workstation"
      "prl-dev-vm"
    ];
    landscapeWidth = if hostName == "prl-dev-vm" then 1645.0 else 3072.0;
    landscapeHeight = if hostName == "prl-dev-vm" then 1032.0 else 1728.0;
    allowEmptyPassword = config.my.noctalia.allowEmptyPassword;
  };
  rawConfig = (pkgs.formats.toml { }).generate "config.toml" settings;
  validatedConfig = pkgs.runCommand "noctalia-config.toml" { } ''
    ${lib.getExe package} config validate ${rawConfig}
    cp ${rawConfig} $out
  '';
in
{
  options.my.noctalia.allowEmptyPassword = lib.mkOption {
    type = lib.types.bool;
    default = false;
    description = "Whether Noctalia lockscreen permits empty passwords (always false in hardened hosts).";
  };

  # Manage Noctalia directly here instead of importing `package.src + "/nix/home-module.nix"`
  # (an IFD that forces realizing Linux fetchFromGitHub derivations during `nix flake check --no-build`
  # on Darwin hosts). Preserves build-time `noctalia config validate` and the exact upstream unit.
  config = lib.optionalAttrs useNoctalia {
    xdg.configFile."noctalia/config.toml".source = validatedConfig;

    home.packages = [
      package
      recorder
    ]
    ++ lib.optional showRebuild rebuild;
    systemd.user.services.noctalia = {
      Unit = {
        Description = "Noctalia - A lightweight Wayland shell and bar";
        Documentation = "https://docs.noctalia.dev/noctalia/";
        PartOf = [ config.wayland.systemd.target ];
        ConditionEnvironment = "WAYLAND_DISPLAY";
        Conflicts = [
          "dms.service"
          "wl-mako.service"
          "wl-waybar.service"
          "wl-swayosd.service"
          "wl-hyprpaper.service"
          "wl-eww.service"
        ];
        After = [
          config.wayland.systemd.target
          "dms.service"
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
            lib.makeBinPath (
              [
                package
                recorder
                pkgs.wireplumber
                pkgs.glib
                pkgs.darkman
              ]
              ++ lib.optional showRebuild rebuild
            )
          }:%h/.nix-profile/bin:/etc/profiles/per-user/%u/bin:/run/wrappers/bin:/run/current-system/sw/bin"
        ];
      };
      Install.WantedBy = [ config.wayland.systemd.target ];
    };
  };
}
