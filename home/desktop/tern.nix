{
  config,
  lib,
  pkgs,
  appearance,
  hostName,
  ...
}:
let
  inherit (pkgs.stdenv.hostPlatform) isDarwin;
  parallels = hostName == "prl-dev-vm";
  # Stable Tern falls back to software Vulkan on Parallels' OpenGL 4.0 GPU.
  ternPkg = pkgs.callPackage ../../pkgs/tern.nix (lib.optionalAttrs parallels { rasterThreads = 2; });
  homeDir = config.home.homeDirectory;
  srcApp = "${ternPkg}/Applications/Tern.app";
  destApp = "${homeDir}/Applications/Tern.app";
  stampFile = "${homeDir}/Applications/.tern-store-path";
  ternLauncher = pkgs.writeShellApplication {
    name = "tern";
    text = ''
      exec "${destApp}/Contents/MacOS/tern" "$@"
    '';
  };
  jsonFormat = pkgs.formats.json { };
  # Tern reads `<config>/settings.json` (`~/.config/tern` on Linux,
  # `~/Library/Application Support/Tern` on macOS) and keeps device-local
  # view state separately in `state.json`.
  themeDark = "${appearance.name}-dark";
  themeLight = "${appearance.name}-light";
  ternTheme =
    mode:
    let
      c = appearance.${mode};
      isDark = mode == "dark";
    in
    {
      name = "${appearance.name}-${mode}";
      colors = {
        accent = c.green;
        border = c.overlay0;
        borderAccent = c.green;
        borderMuted = c.surface2;
        success = c.green;
        error = c.red;
        warning = c.yellow;
        muted = c.subtext0;
        dim = c.overlay0;
        inherit (c) text;
        thinkingText = c.subtext0;
        selectedBg = c.surface1;
        userMessageBg = c.surface0;
        userMessageText = c.text;
        customMessageBg = c.mantle;
        customMessageText = c.text;
        customMessageLabel = c.mauve;
        toolPendingBg = c.mantle;
        toolSuccessBg = c.mantle;
        toolErrorBg = c.surface0;
        toolTitle = c.text;
        toolOutput = c.subtext1;
        statusLineBg = c.crust;
        mdHeading = c.yellow;
        mdLink = c.blue;
        mdLinkUrl = c.teal;
        mdCode = c.green;
        mdCodeBlock = c.text;
        mdCodeBlockBorder = c.surface2;
        mdQuote = c.subtext0;
        mdQuoteBorder = c.teal;
        mdHr = c.surface2;
        mdListBullet = c.peach;
        toolDiffAdded = c.green;
        toolDiffRemoved = c.red;
        toolDiffContext = c.subtext0;
        syntaxComment = c.overlay0;
        syntaxKeyword = c.red;
        syntaxFunction = c.green;
        syntaxVariable = c.text;
        syntaxString = c.green;
        syntaxNumber = c.mauve;
        syntaxType = c.yellow;
        syntaxOperator = c.teal;
        syntaxPunctuation = c.subtext1;
        thinkingOff = c.surface2;
        thinkingMinimal = c.overlay0;
        thinkingLow = c.blue;
        thinkingMedium = c.teal;
        thinkingHigh = c.yellow;
        thinkingXhigh = c.peach;
        thinkingMax = c.red;
        bashMode = c.green;
        pythonMode = c.yellow;
        btwMode = c.blue;
        statusLineSep = c.surface2;
        statusLineModel = c.mauve;
        statusLinePath = c.teal;
        statusLineGitClean = c.green;
        statusLineGitDirty = c.yellow;
        statusLineContext = c.blue;
        statusLineSpend = c.sapphire;
        statusLineStaged = c.green;
        statusLineDirty = c.peach;
        statusLineUntracked = c.sky;
        statusLineOutput = c.subtext1;
        statusLineCost = c.yellow;
        statusLineSubagents = c.peach;
      };
      export = {
        pageBg = c.base;
        cardBg = c.surface0;
        infoBg = c.mantle;
      };
      terminal = {
        background = c.base;
        foreground = c.text;
        chrome = c.mantle;
        widget = c.surface0;
        cursor = c.text;
        ansi = [
          (if isDark then c.surface0 else c.text)
          c.maroon
          c.green
          c.yellow
          c.sapphire
          c.lavender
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
      };
    };
  ternThemeFiles = lib.genAttrs [ "dark" "light" ] (
    mode: jsonFormat.generate "tern-theme-${mode}-base.json" (ternTheme mode)
  );
  # Match Herdr's main-floating layout (home/desktop/herdr/layouts/main-floating.json):
  # deep-teal backdrop behind floating split cards with 11px corner radius.
  ternCssTheme =
    mode:
    let
      base = "${appearance.name}-${mode}-base";
      c = appearance.${mode};
      isDark = mode == "dark";
      pillBg = if isDark then c.base else "#fffdf5";
      pillHoverBg = if isDark then c.surface0 else c.base;
      pillBorder = c.surface2;
      pillHoverBorder = c.overlay0;
      pillShadow = if isDark then "0 1px 3px rgba(0, 0, 0, 0.32)" else "0 1px 3px rgba(0, 0, 0, 0.24)";
    in
    pkgs.writeText "tern-theme-${mode}.css" ''
      @import "${base}";

      :root {
        --tn-card-r: 11px;
      }

      #panel {
        background: #2b3a3e;
      }

      /* Solid high-contrast HUD pills against the teal floating backdrop. */
      #widgetbar {
        padding-top: 3px;
        padding-bottom: 3px;
      }

      #widgetbar .wg {
        background: ${pillBg};
        backdrop-filter: none;
        border: 1px solid ${pillBorder};
        box-shadow: ${pillShadow};
        padding: 4px 12px;
        gap: 7px;
        font-size: 13px;
        color: ${c.text};
        --t1: ${c.text};
        --t2: ${c.subtext1};
        --t3: ${c.subtext0};
        --glass-t1: ${c.text};
        --glass-t2: ${c.subtext1};
        --glass-t3: ${c.subtext0};
      }
      #widgetbar .wg:hover {
        background: ${pillHoverBg};
        border-color: ${pillHoverBorder};
      }
    '';
  ternCssThemeFiles = lib.genAttrs [ "dark" "light" ] ternCssTheme;
  ternSettings = {
    font_size = 22;
    font_family = appearance.fonts.mono;
    code_font = appearance.fonts.mono;
    ui_font = appearance.fonts.sans;
    opacity = 90;
    density = "islands";
    pane_gap = 10;
    edge_gap = 10;
    start_folder = "~/projects";
    new_tabs = "Home";
    theme_dark = themeDark;
    theme_light = themeLight;
    widget_look = "pills";
    widgets = [
      { id = "cwd"; }
      { id = "git"; }
      {
        id = "hud/context";
        style = "ring";
      }
      {
        id = "hud/cache";
        style = "bar";
      }
      {
        id = "hud/throughput";
        style = "graph";
      }
      {
        id = "hud/session";
        style = "text";
      }
    ]
    ++ lib.optionals (!isDarwin) [
      {
        id = "tyler-vault/status";
        style = "text";
      }
    ];
  }
  // lib.optionalAttrs parallels {
    # A blinking caret alone repaints the Retina window even at an idle prompt.
    cursor.blink = false;
    reduce_motion = "on";
    frame_rate = "30";
  };
  ternSettingsFile = jsonFormat.generate "tern-settings.json" ternSettings;
  outlinePlugin = {
    source = ./tern/plugins/outline;
    recursive = true;
  };
  hudPlugin = {
    source = ./tern/plugins/hud;
    recursive = true;
  };
  tylerVaultPlugin = {
    source = ./tern/plugins/tyler-vault;
    recursive = true;
  };
  agentInteractPlugin = {
    source = ./tern/plugins/agent-interact;
    recursive = true;
  };
  # Dedicated authorized_keys file for `tern remote serve --user` (separate
  # from NixOS /etc/ssh/authorized_keys.d so SSH hardening stays untouched).
  ternAuthorizedKeys = pkgs.writeText "tern-authorized-keys" ''
    ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPCvBFaUNrcd/DyYp4gQa1vbLBQf/G0CiIrTPO8Eb3Cn tern-iphone
    ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB857YNkLQGE8/3dZKjjz3Wr7Twl277/wt+RSQXvAbzY tern-ipad
  '';
in
{
  home.packages = if isDarwin then [ ternLauncher ] else [ ternPkg ];

  # The standalone installer leaves higher-priority launchers in both paths.
  xdg.dataFile = lib.mkIf parallels (
    lib.genAttrs
      [
        "applications/so.stencil.tern.desktop"
        "applications/so.stencil.tern.open.desktop"
        "applications/so.stencil.tern.url.desktop"
      ]
      (name: {
        source = "${ternPkg}/share/${name}";
      })
  );

  # Sync Tern.app to a stable real bundle under ~/Applications on macOS so
  # LaunchServices, Spotlight, and macOS permissions attach to one path across
  # Nix rebuilds (mirrors home/cli/gridshot-macos.nix).
  home.activation.installTernApp = lib.mkIf isDarwin (
    lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      run mkdir -p "${homeDir}/Applications"
      desired_stamp="${ternPkg}"
      if [ ! -d "${destApp}" ] || [ ! -f "${stampFile}" ] || [ "$(cat "${stampFile}")" != "$desired_stamp" ]; then
        if [ -e "${destApp}" ]; then
          run chmod -R u+w "${destApp}"
        fi
        run rm -rf "${destApp}"
        run /usr/bin/ditto "${srcApp}" "${destApp}"
        run chmod -R u+w "${destApp}"
        if [ -z "''${DRY_RUN:-}" ]; then
          printf '%s\n' "$desired_stamp" > "${stampFile}"
        fi
      fi
    ''
  );

  xdg.configFile = lib.mkIf (!isDarwin) {
    "tern/settings.json".source = ternSettingsFile;
    "tern/themes/${themeDark}-base.json".source = ternThemeFiles.dark;
    "tern/themes/${themeLight}-base.json".source = ternThemeFiles.light;
    "tern/themes/${themeDark}.css".source = ternCssThemeFiles.dark;
    "tern/themes/${themeLight}.css".source = ternCssThemeFiles.light;
    "tern/plugins/outline" = outlinePlugin;
    "tern/plugins/hud" = hudPlugin;
    "tern/plugins/tyler-vault" = tylerVaultPlugin;
    "tern/plugins/agent-interact" = agentInteractPlugin;
  };

  home.file =
    lib.optionalAttrs parallels {
      ".local/bin/tern".source = lib.getExe ternPkg;
    }
    // lib.optionalAttrs isDarwin {
      "Library/Application Support/Tern/settings.json".source = ternSettingsFile;
      "Library/Application Support/Tern/themes/${themeDark}-base.json".source = ternThemeFiles.dark;
      "Library/Application Support/Tern/themes/${themeLight}-base.json".source = ternThemeFiles.light;
      "Library/Application Support/Tern/themes/${themeDark}.css".source = ternCssThemeFiles.dark;
      "Library/Application Support/Tern/themes/${themeLight}.css".source = ternCssThemeFiles.light;
      "Library/Application Support/Tern/plugins/outline" = outlinePlugin;
      "Library/Application Support/Tern/plugins/hud" = hudPlugin;
    };

  systemd.user.services.tern-remote = lib.mkIf (!isDarwin) {
    Unit = {
      Description = "Tern remote session service (WireGuard/LAN only)";
      After = [ "network-online.target" ];
      Wants = [ "network-online.target" ];
    };
    Service = {
      ExecStart = "${ternPkg}/bin/tern remote serve --user --no-stun --no-portmap --relay none --authorized-keys ${ternAuthorizedKeys}";
      Restart = "on-failure";
      RestartSec = 5;
    };
    Install = {
      WantedBy = [ "default.target" ];
    };
  };
}
