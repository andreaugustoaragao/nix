{
  config,
  pkgs,
  lib,
  hostName,
  inputs,
  unstable-pkgs,
  wallpapers,
  dp1Wallpapers,
  useDms ? false,
  isVm ? false,
  lockScreen ? false,
  ...
}:

let
  readableVm = hostName == "prl-dev-vm";
  # Canonical landscape (dp1) / portrait (dp2) display slots — typed
  # my.displays.* options declared in ./display-options.nix, values
  # resolved per-host in flake.nix. dp2Dimensions anchors desktop
  # widgets (cava) to the dp2 bottom edge.
  inherit (config.my) displays;
  inherit (config.my.displays) dp2Dimensions;
  portraitWallpapers = {
    dark = "${wallpapers}/share/wallpapers/atake-sudden-shower.jpg";
    light = "${wallpapers}/share/wallpapers/kameido-plum-park.jpg";
  };
  wallpapersForMode =
    landscape: portrait:
    lib.recursiveUpdate {
      ${displays.dp1} = landscape;
      ${displays.dp2} = portrait;
    } (lib.optionalAttrs isVm { "Virtual-3" = portrait; });

  # DMS requires a newer Go 1.27 patch release than stable nixpkgs provides.
  dmsPkgs = pkgs // {
    inherit (unstable-pkgs) go_1_27;
  };

  # DMS currently ignores `useFahrenheit` for CPU temperature widgets and
  # process popouts, so patch the packaged QML to keep hardware temps aligned
  # with the rest of the shell's unit setting.
  dmsPackage = (inputs.dms.lib.mkDmsShell dmsPkgs).overrideAttrs (old: {
    postInstall = (old.postInstall or "") + ''
      substituteInPlace $out/share/quickshell/dms/Modules/ProcessList/ProcessSummary.qml \
        --replace-fail 'extraInfo: DgopService.cpuTemperature > 0 ? DgopService.cpuTemperature.toFixed(0) + "°C" : ""' 'extraInfo: DgopService.cpuTemperature > 0 ? ((SettingsData.useFahrenheit ? (DgopService.cpuTemperature * 9 / 5 + 32) : DgopService.cpuTemperature).toFixed(0) + "°" + (SettingsData.useFahrenheit ? "F" : "C")) : ""'

      substituteInPlace $out/share/quickshell/dms/Modules/ProcessList/CpuPane.qml \
        --replace-fail 'Devices.formatTemp(DgopService.cpuTemperature)' '((SettingsData.useFahrenheit ? (DgopService.cpuTemperature * 9 / 5 + 32) : DgopService.cpuTemperature).toFixed(0) + "°" + (SettingsData.useFahrenheit ? "F" : "C"))'

      # DMS writes gsettings color-scheme = "default" for light mode
      # unless the portal already reported "prefer-light" (systemColorScheme
      # == 2). "default" is defined by the freedesktop spec as "no
      # preference" — portal clients (ghostty, etc.) treat it as a fallback
      # to their default (usually dark). Patch to always write "prefer-light"
      # in light mode so ghostty's `theme = dark:...,light:...` flips.
      substituteInPlace $out/share/quickshell/dms/Services/PortalService.qml \
        --replace-fail 'const targetScheme = isLightMode ? (preferLight ? "prefer-light" : "default") : "prefer-dark";' 'const targetScheme = isLightMode ? "prefer-light" : "prefer-dark";'

      # Keep the bar clock in date-before-time order.
      substituteInPlace $out/share/quickshell/dms/Modules/DBar/Widgets/Clock.qml \
        --replace-fail 'dateFirst: root.widgetData?.clockDateOrder === "dateFirst"' 'dateFirst: true'

      ${lib.optionalString isVm ''
        # Niri always keeps a trailing unnamed workspace. Show the six
        # configured persistent workspaces on each VM display in the bar.
        substituteInPlace $out/share/quickshell/dms/Common/WorkspaceModel.js \
          --replace-fail 'const sorted = (onScreen.length > 0 ? onScreen : niriFallback()).slice().sort((a, b) => a.idx - b.idx);' 'const sorted = (onScreen.length > 0 ? onScreen : niriFallback()).filter(ws => ws.name).sort((a, b) => a.idx - b.idx);'

        # Keep the desktop's font scale, but render clipboard history at the
        # unscaled DMS sizes so its rows do not crowd the compact modal.
        substituteInPlace $out/share/quickshell/dms/Modals/Clipboard/ClipboardHeader.qml \
          --replace-fail 'font.pixelSize: Theme.fontSizeMedium' 'font.pixelSize: Math.round(Theme.fontSizeMedium / Theme.fontScale)'
        substituteInPlace $out/share/quickshell/dms/Modals/Clipboard/ClipboardEntry.qml \
          --replace-fail 'font.pixelSize: Theme.fontSizeSmall' 'font.pixelSize: Math.round(Theme.fontSizeSmall / Theme.fontScale)' \
          --replace-fail 'font.pixelSize: Theme.fontSizeMedium' 'font.pixelSize: Math.round(Theme.fontSizeMedium / Theme.fontScale)'
        substituteInPlace $out/share/quickshell/dms/Modals/Clipboard/ClipboardContent.qml \
          --replace-fail 'font.pixelSize: Theme.fontSizeMedium' 'font.pixelSize: Math.round(Theme.fontSizeMedium / Theme.fontScale)'

        # VM traffic uses a virtual Ethernet interface, not Wi-Fi.
        substituteInPlace $out/share/quickshell/dms/Modules/DBar/Widgets/NetworkMonitor.qml \
          --replace-fail 'name: "network_check"' 'name: "lan"'
      ''}
    '';
  });

  # DMS plugin/theme registry — pinned to a specific commit. Themes and
  # plugin specs are mirrored into ~/.config/DankMaterialShell/themes/ so
  # DMS picks them up on startup.
  dms-registry = pkgs.fetchFromGitHub {
    owner = "AvengeMedia";
    repo = "dms-plugin-registry";
    rev = "ffdc299f9da9f5c30599c9c5ea01849d4627d48a";
    sha256 = "1wyw08q7r4d1c9ccm9gnr9j87yj1z8vz6nrw6yf827pw0vvgg7mv";
  };

  # The five themes that should ship with this machine. Each maps the
  # registry directory name → DMS theme id (from theme.json's `id` field).
  themes = {
    "gruvbox-material" = "gruvboxMaterial";
    "kanagawa-wl" = "kanagawaWl";
    "nord" = "nord";
    "peace-and-quiet" = "peaceAndQuiet";
    "rose-pine" = "rosePine";
  };

  # DMS plugins live in their own GitHub repos; the registry is just
  # an index. Pinning each plugin source so the desktop-widget set is
  # reproducible across machines.
  dms-plugins = {
    cavaVisualizer = pkgs.fetchFromGitHub {
      owner = "ernestowgg";
      repo = "cava-visualizer";
      rev = "e4b65a207652bc3204121401fafd5566b8d22c37";
      hash = "sha256-3Cr+PzPkNGWeIrOqucEc/bLh4xndHI/M3k/srBRCdAQ=";
    };
    # In-tree DankBar pill: toggles `record-call` and reflects state
    # changes made from the CLI by polling its session.env state file.
    # Custom bar pill: memory usage in x/y (%) format.
    memoryUsageBar = ./dms-plugins/memory-usage;
    # Custom bar pill: disk usage in x/y (%) format.
    diskUsageBar = ./dms-plugins/disk-usage;
    # Native DMS bar pill + popout: CPU package temps, board fans, GPU, RAM, NVMe.
    thermalMonitor = ./dms-plugins/thermal-monitor;
    # Inline volume slider: drags the default PipeWire sink, wheel-scrolls,
    # icon-click toggles mute. Sits next to the control-center button.
    volumeSlider = ./dms-plugins/volume-slider;
  }
  // lib.optionalAttrs config.my.role.isWork { recordCall = ./dms-plugins/record-call; };
  # `danksearch` is the indexed filesystem search backend DMS's launcher
  # uses. Not in nixpkgs, so we build from upstream against a pinned rev.
  danksearch = pkgs.buildGoModule {
    pname = "danksearch";
    version = "unstable-2026-04-25";
    src = pkgs.fetchFromGitHub {
      owner = "AvengeMedia";
      repo = "danksearch";
      rev = "18591ecaa4b87acb222391f9aedd2fbbef9c087f";
      sha256 = "06gb90cb7xq7sdpfima457l4jbjly7q63pips4mw31wj8nz20b59";
    };
    vendorHash = "sha256-nvAgDX8dS3ZwAGTdPvNK1/XzlY28/QjRSW8cmqhp9io=";
    meta = {
      description = "Indexed filesystem search backend for DankMaterialShell";
      homepage = "https://github.com/AvengeMedia/danksearch";
      mainProgram = "danksearch";
      license = lib.licenses.mit;
    };
  };

  # Desired DMS state. The DMS home-manager module would render these
  # as symlinks into /nix/store, which DMS can't write back to (so
  # mode-driven wallpaper swap, widget drag, and any UI mutation
  # silently fail). Instead we render them to writable copies via
  # home.activation below; DMS owns runtime state, and a rebuild
  # only re-seeds the live file when it is missing or still a
  # symlink to /nix/store. To force a reset to Nix-defined state,
  # delete the live file and rebuild.
  desiredSettings = lib.recursiveUpdate (builtins.fromJSON (builtins.readFile ./dms-settings.json)) {
    # DMS Catppuccin uses Mocha as the dark base and Latte as the light
    # base; this selects the canonical mauve accent.
    currentThemeName = "cat-mauve";
    currentThemeCategory = "catppuccin";
    registryThemeVariants = {
      peaceAndQuiet = "blue";
    };
    syncModeWithPortal = true;
    # Terminals + nvim are pinned to the Catppuccin palette
    # (Mocha dark / Latte light) — see home/desktop/{ghostty,kitty,
    # alacritty,foot}.nix and home/cli/nvim-lazyvim.nix. Disable DMS's
    # mode-aware matugen renders for these so they don't fight us.
    # waybar + fuzzel still go through matugen for wallpaper-derived
    # chrome (see home/desktop/matugen.nix).
    matugenTemplateGhostty = false;
    matugenTemplateKitty = false;
    matugenTemplateFoot = false;
    matugenTemplateAlacritty = false;
    matugenTemplateNeovim = false;
    notificationPopupPosition = -1;
    cursorSettings = {
      niri = {
        hideWhenTyping = true;
      };
    };
    fontFamily = "Inter";
    fontWeight = 600;
    # Output scaling provides the readable application size. Keep shell
    # text at its base size, as on the personal VM, without another 25% boost.
    fontScale = if readableVm then 1.0 else 1.25;
    useFahrenheit = false;
    # VMs (and any host with lockScreen = false) skip DMS locking so the
    # hypervisor's lock screen is the only one you need to dismiss.
    acLockTimeout = if lockScreen then 1200 else 0;
    batteryLockTimeout = if lockScreen then 1200 else 0;
    lockBeforeSuspend = lockScreen;
    loginctlLockIntegration = lockScreen;
    fadeToLockEnabled = lockScreen;
    powerMenuActions =
      lib.filter (a: lockScreen || a != "lock")
        (builtins.fromJSON (builtins.readFile ./dms-settings.json)).powerMenuActions;
    blurEnabled = true;
    desktopClockEnabled = false;
    systemMonitorEnabled = false;
    scrollTitleEnabled = false;
    mediaSize = 0;
    # Positions are in DMS logical pixels (post-scale). Widgets live
    # only on DP-2 (portrait, 1440x2560 logical) — DP-1 is reserved
    # for windows. `config.displayPreferences` is what DMS actually
    # consults to decide visibility (see DesktopWidgetLayer.qml);
    # the `positions` map only carries x/y/width/height per display.
    # Cava strip anchored 40px above the bottom edge of dp2, with 16px
    # side margins. Computed from dp2Dimensions so the rect tracks the
    # connector's actual logical size (1440x2560 on the workstation
    # portrait monitor, 1692x3008 on the Parallels VM at scale 2).
    desktopWidgetInstances =
      let
        cavaMargin = 16;
        cavaHeight = 280;
        cavaBottomGap = 40;
        cavaRect = {
          x = cavaMargin;
          y = dp2Dimensions.height - cavaHeight - cavaBottomGap;
          width = dp2Dimensions.width - 2 * cavaMargin;
          height = cavaHeight;
        };
      in
      [
        {
          id = "dw_cava_primary";
          widgetType = "cavaVisualizer";
          name = "Cava Visualizer";
          enabled = true;
          config = {
            displayPreferences = [ displays.dp2 ];
          };
          positions = {
            ${displays.dp2} = cavaRect;
          };
        }
      ];

    # Per-monitor bars. The default bar (full widget set) is scoped to
    # DP-1; portrait outputs get a slimmed-down version that drops widgets
    # duplicated by the desktop System Monitor (cpu/mem/disk/network), plus
    # desktop-irrelevant ones (battery, idleInhibitor).
    barConfigs =
      let
        baseRaw =
          builtins.elemAt (builtins.fromJSON (builtins.readFile ./dms-settings.json)).barConfigs 0
          // lib.optionalAttrs readableVm {
            # DMS's smallest supported bar is 36 logical pixels. At this
            # height the base font and factor 1 render 11px bar labels,
            # close to the personal VM's compact Noctalia bar.
            innerPadding = 0;
            fontScale = 1.0;
            iconScale = 0.9;
          };
        # VMs have no real temperature sensors, so drop CPU/GPU temp widgets.
        base =
          if isVm then
            baseRaw
            // {
              rightWidgets = builtins.filter (
                w:
                !(config.my.role.isPersonal && w.id == "recordCall")
                && !(builtins.elem w.id [
                  "thermalMonitor"
                  "gpuTemp"
                ])
              ) baseRaw.rightWidgets;
            }
          else
            baseRaw;
        portraitBar = base // {
          id = "dp2";
          name = "Portrait Bar";
          screenPreferences = [ displays.dp2 ];
          showOnLastDisplay = false;
          leftWidgets = [
            "clock"
            "workspaceSwitcher"
          ]
          ++ lib.optional isVm "focusedWindow";
          centerWidgets = [ ];
          rightWidgets = [
            {
              id = "clipboard";
              enabled = true;
            }
            {
              id = "notificationButton";
              enabled = true;
            }
            {
              id = "controlCenterButton";
              enabled = true;
            }
            {
              id = "privacyIndicator";
              enabled = true;
            }
            {
              id = "systemTray";
              enabled = true;
              trayUseInlineExpansion = false;
            }
          ];
          fontScale = if readableVm then 1.0 else 0.85;
          iconScale = 0.9;
        };
      in
      [
        (
          base
          // {
            screenPreferences = [ displays.dp1 ];
          }
        )
        portraitBar
      ]
      ++ lib.optionals isVm [
        (
          portraitBar
          // {
            id = "dp3";
            name = "Third Bar";
            screenPreferences = [ "Virtual-3" ];
          }
        )
      ];
  };

  desiredPluginSettings = {
    recordCall = {
      enabled = config.my.role.isWork;
    };
    memoryUsageBar = {
      enabled = true;
    };
    diskUsageBar = {
      enabled = true;
      mountPath = "/";
    };
    thermalMonitor = {
      enabled = true;
    };
    volumeSlider = {
      enabled = true;
      # Bar pill width in logical pixels. Bump if the slider feels cramped.
      sliderWidth = 160;
    };
  };

  desiredSession = lib.recursiveUpdate (builtins.fromJSON (builtins.readFile ./dms-session.json)) {
    perModeWallpaper = true;
    perMonitorWallpaper = true;
    # Use the same image on both portrait displays in each mode. On VMs,
    # Virtual-3 is leftmost and Virtual-2 is rightmost; the landscape
    # Virtual-1 in the middle keeps its own image.
    wallpaperPath = "${wallpapers}/share/wallpapers/fuji-pagoda-sunset.jpg";
    wallpaperPathDark = "${wallpapers}/share/wallpapers/fuji-pagoda-sunset.jpg";
    wallpaperPathLight = "${wallpapers}/share/wallpapers/blue-jays.png";
    # SessionData.getMonitorWallpaper reads from `monitorWallpapers` (the
    # active per-mode copy), not from monitorWallpapersDark/Light directly.
    # That map is only populated by syncWallpaperForCurrentMode(), which
    # runs on mode *change* — not on first load — so a cold boot in dark
    # mode leaves the map empty and portrait displays fall back to
    # wallpaperPath. Seed it with the dark mapping so the boot state
    # renders correctly without a mode toggle; the first setLightMode(true)
    # of the day overwrites it from monitorWallpapersLight.
    monitorWallpapers = wallpapersForMode dp1Wallpapers.dark portraitWallpapers.dark;
    monitorWallpapersDark = wallpapersForMode dp1Wallpapers.dark portraitWallpapers.dark;
    monitorWallpapersLight = wallpapersForMode dp1Wallpapers.light portraitWallpapers.light;
    monitorWallpaperFillModes = lib.recursiveUpdate {
      ${displays.dp1} = "Fill";
      ${displays.dp2} = "Fit";
    } (lib.optionalAttrs isVm { "Virtual-3" = "Fit"; });
  };

  settingsSource = pkgs.writeText "dms-settings.json" (builtins.toJSON desiredSettings);
  pluginSettingsSource = pkgs.writeText "dms-plugin-settings.json" (
    builtins.toJSON desiredPluginSettings
  );
  sessionSource = pkgs.writeText "dms-session.json" (builtins.toJSON desiredSession);
in
{
  imports = [ inputs.dms.homeModules.dank-material-shell ];

  programs.dank-material-shell = {
    enable = useDms;
    package = dmsPackage;
    # Run DMS as a systemd user service bound to graphical-session.target
    # (armed by niri-graphical-session.service in system/desktop.nix). The
    # upstream unit adds Restart=on-failure, journal logging, and clean
    # teardown when the target deactivates — none of which a niri/hyprland
    # spawn-at-startup invocation gives us.
    #
    # An earlier iteration disabled this unit on the theory that DMS's
    # PolkitAuthModal needed to inherit niri's logind session-N.scope to
    # register as a polkit auth-agent. That rationale doesn't hold: DMS
    # 1.4.6's PolkitService is a no-op ("Polkit not available" in the
    # quickshell log), hyprpolkitagent already owns the auth-agent slot,
    # and the autologin greetd path runs niri as class=greeter anyway —
    # so DMS would never have inherited a class=user scope on VMs.
    systemd = {
      enable = true;
      target = "graphical-session.target";
    };

    # No VPN widget is configured, so skip pulling glib/networkmanager
    # dependencies just for it.
    enableVPN = false;

    # settings/session intentionally omitted here. The DMS home module
    # would render them as /nix/store symlinks, which DMS can't write
    # to (so mode-driven wallpaper swap silently fails). Instead they
    # are written to writable copies via home.activation.dms-write-state
    # below, with Nix as the authoritative source on every rebuild.
    # See `desiredSettings` and `desiredSession` in the let block.
  };

  # The upstream dms.service unit only sets ExecStart + Restart; the
  # systemd-user PATH is the bare `/.../systemd/bin/` from PAM. DMS
  # shells out to a handful of binaries that all need to be findable:
  #   - `qs`   (quickshell CLI; DMS's Go launcher calls exec.LookPath)
  #   - `cava` (audio visualizer; spawned by the cavaVisualizer widget)
  #   - `wpctl`, `brightnessctl`, `notify-send`, `darkman`, ...
  # Without an augmented PATH, DMS either fails to start or runs with
  # broken widgets. Compose it from quickshell (pulled from
  # nixpkgs-unstable — DMS no longer bundles it as a flake input, same
  # one display-manager.nix pulls in for the greeter), the user's HM
  # profile, /run/wrappers (pkexec et al.), and the system profile.
  systemd.user.services.dms = lib.mkIf useDms {
    Service.Environment = [
      "PATH=${unstable-pkgs.quickshell}/bin:%h/.nix-profile/bin:/etc/profiles/per-user/%u/bin:/run/wrappers/bin:/run/current-system/sw/bin"
    ];
  };

  # Optional DMS feature backends — only installed when DMS is active.
  # cava: required by the cavaVisualizer desktop widget.
  home.packages = lib.optionals useDms [
    danksearch
    pkgs.cava
  ];

  # Mount registry theme directories into DMS's expected location.
  # DMS reads ~/.config/DankMaterialShell/themes/<dir>/theme.json on
  # startup. Each entry below symlinks the whole theme dir from the
  # pinned registry checkout. Plugins are mounted the same way under
  # plugins/<id>/, sourced from each plugin's upstream repo.
  xdg.configFile = lib.mkIf useDms (
    (lib.mapAttrs' (dir: _id: {
      name = "DankMaterialShell/themes/${dir}";
      value.source = "${dms-registry}/themes/${dir}";
    }) themes)
    // (lib.mapAttrs' (id: src: {
      name = "DankMaterialShell/plugins/${id}";
      value = {
        source = src;
        # Plugin assets are authoritative from Nix; replace any stale
        # symlink/dir HM finds at the target. Leftovers happen when the
        # plugin source path changes between generations.
        force = true;
      };
    }) dms-plugins)
  );

  # Render DMS settings/session as writable files (not /nix/store
  # symlinks, which DMS can't write back to and would break runtime
  # mode-driven wallpaper swap). Nix is authoritative: every rebuild
  # overwrites the live file with the Nix-defined content. DMS may
  # mutate the file at runtime (mode toggle writes wallpaperPath,
  # widget drag writes positions), but those mutations are reset on
  # the next rebuild — change config in Nix, not in the DMS UI.
  home.activation.dms-write-state = lib.mkIf useDms (
    lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      install_authoritative() {
        local target="$1"
        local source="$2"
        run mkdir -p "$(dirname "$target")"
        run rm -f "$target"
        run install -m 644 "$source" "$target"
      }
      install_authoritative "$HOME/.config/DankMaterialShell/settings.json" "${settingsSource}"
      install_authoritative "$HOME/.config/DankMaterialShell/plugin_settings.json" "${pluginSettingsSource}"
      install_authoritative "$HOME/.local/state/DankMaterialShell/session.json" "${sessionSource}"
    ''
  );
}
