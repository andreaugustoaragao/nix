{
  config,
  lib,
  pkgs,
  appearance,
  ...
}:
let
  inherit (pkgs.stdenv.hostPlatform) isDarwin;
  ternPkg = pkgs.callPackage ../../pkgs/tern.nix { };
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
    mode: jsonFormat.generate "tern-theme-${mode}.json" (ternTheme mode)
  );
  ternSettings = {
    font_size = 22;
    font_family = appearance.fonts.mono;
    code_font = appearance.fonts.mono;
    ui_font = appearance.fonts.sans;
    opacity = 90;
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

  # Sync Tern.app to a stable real bundle under ~/Applications on macOS so
  # LaunchServices, Spotlight, and macOS permissions attach to one path across
  # Nix rebuilds (mirrors home/cli/gridshot-macos.nix).
  home.activation.installTernApp = lib.mkIf isDarwin (
    lib.hm.dag.entryAfter [ "writeBoundary" ] ''
      run mkdir -p "${homeDir}/Applications"
      desired_stamp="${ternPkg}"
      if [ ! -d "${destApp}" ] || [ ! -f "${stampFile}" ] || [ "$(cat "${stampFile}")" != "$desired_stamp" ]; then
        run rm -rf "${destApp}"
        run /usr/bin/ditto "${srcApp}" "${destApp}"
        if [ -z "''${DRY_RUN:-}" ]; then
          printf '%s\n' "$desired_stamp" > "${stampFile}"
        fi
      fi
    ''
  );

  xdg.configFile = lib.mkIf (!isDarwin) {
    "tern/settings.json".source = ternSettingsFile;
    "tern/themes/${themeDark}.json".source = ternThemeFiles.dark;
    "tern/themes/${themeLight}.json".source = ternThemeFiles.light;
    "tern/plugins/outline" = outlinePlugin;
    "tern/plugins/hud" = hudPlugin;
    "tern/plugins/tyler-vault" = tylerVaultPlugin;
    "tern/plugins/agent-interact" = agentInteractPlugin;
  };

  home.file = lib.mkIf isDarwin {
    "Library/Application Support/Tern/settings.json".source = ternSettingsFile;
    "Library/Application Support/Tern/themes/${themeDark}.json".source = ternThemeFiles.dark;
    "Library/Application Support/Tern/themes/${themeLight}.json".source = ternThemeFiles.light;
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
