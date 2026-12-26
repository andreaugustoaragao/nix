{
  config,
  lib,
  pkgs,
  unstable-pkgs,
  appearance,
  useNoctalia ? false,
  hostName ? "",
  displays ? {
    dp1 = "DP-4";
    dp2 = "DP-5";
    dp3 = "DP-3";
  },
  ...
}:
let
  enabled = appearance.isGruvbox && useNoctalia;
  python = pkgs.python3.withPackages (ps: [
    ps.tomlkit
    ps.json5
  ]);
  source = builtins.path {
    name = "desktop-appearance";
    path = ./.;
  };
  toolkit = import ./toolkit.nix { inherit lib appearance; };
  landscapeWallpaper = "${../../assets/wallpapers/chiryu-horse-fair.jpg}";
  omareader = pkgs.callPackage ../../pkgs/omareader.nix { };
  omareaderExtension = {
    id = omareader.extensionId;
    crxPath = "${omareader}/share/omareader/omareader.crx";
    inherit (omareader) version;
  };
  paletteFiles = lib.genAttrs [ "dark" "light" ] (
    mode:
    let
      c = appearance.${mode};
      label = if mode == "dark" then "Gruvbox Dark" else "Gruvbox Light";
    in
    {
      gtk3 = pkgs.writeText "gruvbox-gtk3-${mode}.css" toolkit.${mode}.gtk3;
      gtk4 = pkgs.writeText "gruvbox-gtk4-${mode}.css" toolkit.${mode}.gtk4;
      qt = pkgs.writeText "gruvbox-qt-${mode}.conf" toolkit.${mode}.qt;
      gtk2 = pkgs.writeText "gruvbox-gtk2-${mode}.rc" ''
        gtk-theme-name="Gruvbox-${if mode == "dark" then "Dark" else "Light"}"
      '';
      omareaderColors = pkgs.writeText "gruvbox-omareader-${mode}.toml" ''
        mode = "${mode}"
        background = "${c.base}"
        foreground = "${c.text}"
        selection = "${c.surface1}"
        red = "${c.red}"
        orange = "${c.peach}"
        yellow = "${c.yellow}"
        green = "${c.green}"
        cyan = "${c.teal}"
        blue = "${c.blue}"
        magenta = "${c.mauve}"
      '';
      omareaderName = pkgs.writeText "gruvbox-omareader-${mode}.name" "${label}\n";
    }
  );
  json = values: {
    format = "json";
    set = values;
  };
  ini = values: {
    format = "ini";
    set = values;
  };
  qtSettings = version: {
    Appearance = {
      color_scheme_path = "${config.xdg.configHome}/${version}/colors/gruvbox.conf";
      custom_palette = "true";
      style = "Fusion";
      standard_dialogs = "default";
    };
    Fonts = {
      general = ''"${appearance.fonts.sans},10,-1,5,50,0,0,0,0,0"'';
      fixed = ''"${appearance.fonts.mono},11,-1,5,50,0,0,0,0,0"'';
    };
  };
  baseManifest = pkgs.writeText "gruvbox-app-settings.json" (
    builtins.toJSON {
      "@CONFIG@/Cursor/User/settings.json" = json {
        "editor.fontFamily" = "'${appearance.fonts.mono}', monospace";
        "editor.fontLigatures" = true;
        "terminal.integrated.fontFamily" = appearance.fonts.mono;
        "window.autoDetectColorScheme" = true;
        "workbench.colorTheme" = "Gruvbox Dark Medium";
        "workbench.preferredDarkColorTheme" = "Gruvbox Dark Medium";
        "workbench.preferredLightColorTheme" = "Gruvbox Light Medium";
      };
      "${config.home.homeDirectory}/.pi/agent/settings.json" = json {
        theme = "gruvbox-light/gruvbox-dark";
      };
      "@CONFIG@/herdr-app/settings.json" =
        (json {
          zoom = 1.1;
          sounds.enabled = true;
          font = appearance.fonts.mono;
          font_size = 14.5;
          font_ligatures = true;
          ui_font = appearance.fonts.sans;
          minimum_contrast = 1.6;
          pane_scrollbars = true;
          theme = {
            dark = "gruvbox-dark";
            light = "gruvbox-light";
          };
        })
        // {
          remove = [
            "appearance"
            "colors"
          ];
        };
      "@CONFIG@/qt5ct/qt5ct.conf" = ini (qtSettings "qt5ct");
      "@CONFIG@/qt6ct/qt6ct.conf" = ini (qtSettings "qt6ct");
    }
  );
  modeManifests = lib.genAttrs [ "dark" "light" ] (
    mode:
    pkgs.writeText "gruvbox-${mode}-settings.json" (
      builtins.toJSON {
        "@CONFIG@/kdeglobals" = ini toolkit.${mode}.kde;
        "@CONFIG@/gridshot/theme.json" = json {
          inherit mode;
          theme = "gruvbox-${mode}";
        };
      }
    )
  );
  portraitOriginal = {
    dark = ../../assets/wallpapers/atake-sudden-shower.jpg;
    light = ../../assets/wallpapers/kameido-plum-park.jpg;
  };
  wallpaperModes = lib.genAttrs [ "dark" "light" ] (mode: {
    default = landscapeWallpaper;
    monitors = {
      Virtual-1 = landscapeWallpaper;
      Virtual-2 = "${portraitOriginal.${mode}}";
      Virtual-3 = "${portraitOriginal.${mode}}";
    }
    // lib.optionalAttrs (hostName == "workstation") {
      ${displays.dp1} = landscapeWallpaper;
      ${displays.dp2} = "${portraitOriginal.${mode}}";
      ${displays.dp3} = "${portraitOriginal.${mode}}";
    };
  });
  settings = pkgs.writeText "gruvbox-policy.json" (
    builtins.toJSON {
      inherit
        paletteFiles
        baseManifest
        modeManifests
        wallpaperModes
        ;
      noctalia = lib.getExe unstable-pkgs.noctalia;
      gsettings = "${pkgs.glib}/bin/gsettings";
      gsettingsSchemaDir = "${pkgs.gsettings-desktop-schemas}/share/gsettings-schemas/${pkgs.gsettings-desktop-schemas.name}/glib-2.0/schemas";
      config = config.xdg.configHome;
      state = config.xdg.stateHome;
    }
  );
  apply = pkgs.writeShellApplication {
    name = "desktop-colors";
    text = ''
      exec ${lib.getExe python} ${source}/sync.py ${settings} "$@"
    '';
  };
  herdrTheme =
    mode:
    let
      c = appearance.${mode};
      isDark = mode == "dark";
    in
    {
      background = c.base;
      foreground = c.text;
      selection = c.surface1;
      cursor = c.text;
      ansi = [
        (if isDark then c.surface0 else c.text)
        c.red
        c.green
        c.yellow
        c.blue
        c.mauve
        c.teal
        c.subtext1
        c.overlay0
        c.red
        c.green
        c.yellow
        c.blue
        c.mauve
        c.teal
        c.text
      ];
      colors = {
        canvas = if isDark then c.mantle else c.crust;
        chrome = c.mantle;
        surface = c.base;
        popover = if isDark then "#32302f" else c.base;
        raised = c.surface0;
        hover = if isDark then "${c.surface1}66" else "${c.surface2}40";
        selected = if isDark then "${c.surface1}a6" else "${c.surface1}99";
        border = if isDark then c.surface0 else c.surface1;
        input = if isDark then c.surface1 else c.surface2;
        foreground = c.text;
        muted = c.subtext0;
        dim = c.overlay0;
        accent = c.green;
        accent_foreground = c.base;
        solid = c.text;
        solid_foreground = c.base;
        ring = c.green;
        working = c.yellow;
        blocked = c.peach;
        done = c.teal;
        idle = c.surface2;
        unknown = c.overlay0;
      };
    };
in
{
  config = lib.mkIf enabled {
    home.packages = [ apply ];
    programs.brave = {
      extensions = [ omareaderExtension ];
      nativeMessagingHosts = [ omareader ];
    };
    programs.chromium = {
      extensions = [ omareaderExtension ];
      nativeMessagingHosts = [ omareader ];
    };
    home.file.".cursor/extensions/jdinhlife.gruvbox".source =
      "${pkgs.vscode-extensions.jdinhlife.gruvbox}/share/vscode/extensions/jdinhlife.gruvbox";
    xdg.configFile = lib.mkMerge (
      (map
        (mode: {
          "herdr-app/themes/gruvbox-${mode}.json".text = builtins.toJSON (herdrTheme mode);
        })
        [
          "dark"
          "light"
        ]
      )
      ++ [
        {
          "google-chrome/External Extensions/${omareader.extensionId}.json".text = builtins.toJSON {
            external_crx = omareaderExtension.crxPath;
            external_version = omareaderExtension.version;
          };
          "google-chrome/NativeMessagingHosts/${omareader.hostName}.json".source =
            "${omareader}/etc/chromium/native-messaging-hosts/${omareader.hostName}.json";
        }
      ]
    );
    home.activation = {
      retireGruvboxTrial = lib.hm.dag.entryBefore [ "checkLinkTargets" ] ''
        if [[ -e ${lib.escapeShellArg "${config.xdg.stateHome}/gruvbox-trial/snapshot.json"} ]]; then
          run ${lib.getExe python} ${./configure.py} prepare --config ${lib.escapeShellArg config.xdg.configHome} --state ${lib.escapeShellArg config.xdg.stateHome}
        fi
      '';
      gruvboxAppearance = lib.hm.dag.entryAfter [ "linkGeneration" "dconfSettings" ] ''
        run ${lib.getExe (pkgs.callPackage ../../pkgs/hm-activation-stamp.nix { })} \
          --stamp ${lib.escapeShellArg "${config.xdg.stateHome}/hm-stamps/gruvbox-appearance.sha256"} \
          --require-unset DBUS_SESSION_BUS_ADDRESS \
          --require-unset WAYLAND_DISPLAY \
          --store ${settings} \
          --file ${lib.escapeShellArg "${config.xdg.configHome}/Cursor/User/settings.json"} \
          --file ${lib.escapeShellArg "${config.home.homeDirectory}/.pi/agent/settings.json"} \
          --file ${lib.escapeShellArg "${config.xdg.configHome}/herdr-app/settings.json"} \
          --file ${lib.escapeShellArg "${config.xdg.configHome}/qt5ct/qt5ct.conf"} \
          --file ${lib.escapeShellArg "${config.xdg.configHome}/qt6ct/qt6ct.conf"} \
          --file ${lib.escapeShellArg "${config.xdg.configHome}/kdeglobals"} \
          --file ${lib.escapeShellArg "${config.xdg.configHome}/gridshot/theme.json"} \
          --file ${lib.escapeShellArg "${config.xdg.stateHome}/noctalia/settings.toml"} \
          --file ${lib.escapeShellArg "${config.xdg.stateHome}/gruvbox-mode"} \
          --file ${lib.escapeShellArg "${config.xdg.configHome}/gtk-3.0/gruvbox.css"} \
          --file ${lib.escapeShellArg "${config.xdg.configHome}/gtk-4.0/gruvbox.css"} \
          --file ${lib.escapeShellArg "${config.xdg.configHome}/gtk-2.0/gruvbox.rc"} \
          --file ${lib.escapeShellArg "${config.xdg.configHome}/qt5ct/colors/gruvbox.conf"} \
          --file ${lib.escapeShellArg "${config.xdg.configHome}/qt6ct/colors/gruvbox.conf"} \
          --file ${lib.escapeShellArg "${config.xdg.stateHome}/omareader/current/theme/colors.toml"} \
          --file ${lib.escapeShellArg "${config.xdg.stateHome}/omareader/current/theme.name"} \
          -- ${lib.getExe apply} activate
      '';
    };
    services.darkman = {
      darkModeScripts.gruvbox = "${lib.getExe apply} dark";
      lightModeScripts.gruvbox = "${lib.getExe apply} light";
    };
    systemd.user.services.noctalia.Service = {
      # Prepare the persisted theme and wallpapers before the shell opens them.
      # No post-start IPC: Noctalia's simple service can precede socket readiness.
      ExecStartPre = [ "${lib.getExe apply} prepare" ];
    };
  };
}
