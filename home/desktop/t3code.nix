{
  config,
  lib,
  pkgs,
  hostName,
  appearance,
  ...
}:
let
  enabled = hostName == "workstation" || hostName == "prl-dev-vm";
  homeDir = config.home.homeDirectory;
  t3code = pkgs.callPackage ../../pkgs/t3code.nix { };

  ompEnabled = config.my.agentHarness.omp.enable or false;
  grokEnabled = config.my.agentHarness.grokBuild.enable or false;
  antigravityEnabled = builtins.elem hostName [
    "workstation"
    "mac-work"
  ];

  providerInstances = {
    pi = {
      driver = "pi";
      enabled = true;
    };
    codex = {
      driver = "codex";
      enabled = true;
    };
  }
  // lib.optionalAttrs ompEnabled {
    omp = {
      driver = "pi";
      displayName = "OMP";
      enabled = true;
      config = {
        binaryPath = "${homeDir}/.local/bin/omp";
      };
    };
  }
  // lib.optionalAttrs grokEnabled {
    cursor = {
      driver = "cursor";
      displayName = "Grok Build";
      enabled = true;
      config = {
        binaryPath = "${homeDir}/.local/bin/grok";
      };
    };
  }
  // lib.optionalAttrs antigravityEnabled {
    antigravity = {
      driver = "antigravity";
      enabled = true;
    };
  };

  themeId = "${appearance.name}-system";
  themeDisplayName = if appearance.isGruvbox then "Gruvbox System" else "Catppuccin System";

  themeColorsFor =
    mode:
    let
      p = appearance.${mode};
      isLight = mode == "light";
      accent = if isLight then p.green else p.green;
      accentFg = if isLight then p.base else p.base;
      surface = if isLight then p.mantle else "#32302f";
      surfaceRaised = p.surface0;
      border = p.surface1;
      errorSurface = if isLight then "#f5dcd5" else "#3c2422";
      warningSurface = if isLight then "#f5e8c8" else "#3c3322";
      updateSurface = if isLight then "#e0ebe6" else "#2a3533";
      sidebarRowHover = if isLight then "#f9f5d7" else p.base;
    in
    {
      canvas = p.base;
      chrome = p.mantle;
      toolbar = p.mantle;
      toolbarForeground = p.text;
      toolbarBorder = border;
      toolbarControl = surface;
      toolbarControlForeground = p.text;
      toolbarControlHover = p.surface0;
      surface = if appearance.isGruvbox then surface else p.surface0;
      surfaceRaised = if appearance.isGruvbox then surfaceRaised else p.surface1;
      surfaceOverlay = if appearance.isGruvbox then p.surface0 else p.surface1;
      inherit (p) text;
      textMuted = p.subtext0;
      inherit border;
      input = if isLight then p.surface2 else p.surface1;
      focus = accent;
      inherit accent;
      accentForeground = accentFg;
      secondary = p.surface0;
      secondaryForeground = p.text;
      muted = p.surface0;
      mutedForeground = if isLight then p.subtext0 else p.overlay1;
      placeholder = if isLight then p.overlay1 else p.overlay0;
      secondaryLabel = p.subtext0;
      iconMuted = if isLight then p.overlay2 else p.overlay1;
      error = p.red;
      errorForeground = p.base;
      inherit errorSurface;
      warning = p.yellow;
      warningForeground = p.base;
      inherit warningSurface;
      update = p.blue;
      updateForeground = p.base;
      inherit updateSurface;
      accentSurface = p.surface0;
      accentSurfaceForeground = accent;
      messageSurface = if appearance.isGruvbox then surface else p.surface0;
      messageForeground = p.text;
      messageAction = p.surface0;
      messageActionForeground = p.text;
      messageActionHover = p.surface1;
      codeBackground = p.mantle;
      codeForeground = p.text;
      searchMatchBackground = p.surface1;
      searchMatchForeground = p.text;
      searchMatchActiveBackground = p.yellow;
      searchMatchActiveForeground = p.base;
      sidebar = p.mantle;
      sidebarForeground = p.text;
      sidebarMutedForeground = if isLight then p.subtext0 else p.overlay1;
      sidebarControlSurface = if appearance.isGruvbox then surface else p.surface0;
      sidebarRowHover = if appearance.isGruvbox then sidebarRowHover else p.base;
      sidebarRowActive = p.surface0;
      sidebarRowSelected = p.surface1;
      sidebarBorder = border;
      terminalBackground = p.base;
      terminalForeground = p.text;
      terminalCursor = p.text;
      terminalSelection = p.surface1;
      terminalScrollbar = p.surface1;
      terminalScrollbarHover = p.surface2;
    };

  managedTheme = {
    name = themeDisplayName;
    appearance = "dark";
    canvas = appearance.dark.base;
    accent = appearance.dark.green;
    colors = themeColorsFor "dark";
    variants = {
      light = themeColorsFor "light";
    };
    css = ''
      :root {
        --font-sans: "${appearance.fonts.sans}", system-ui, -apple-system, sans-serif;
        --font-mono: "${appearance.fonts.mono}", "Fira Code", monospace;
      }
    '';
  };

  managedSidebarRowLayout = {
    top = [
      "projectIcon"
      "projectName"
      "spacer"
      "time"
    ];
    middle = [
      "title"
    ];
    bottom = [
      "environment:wide"
      "branch:compact"
      "spacer"
      "terminals"
      "subagents"
      "pullRequest"
      "issues"
      "agents"
    ];
    hidden = [ ];
  };

  managedSettings = {
    providerDisplayNamesMigrated = true;
    idleCompaction = "onReturn";
    telemetryTier = "off";
    enableProviderUpdateChecks = false;
    autoUpdateProviders = false;
    agentFeedback = {
      mode = "off";
    };
    enableAgentBrowserAccess = false;
    enablePreviewTunnel = false;
    requireConnectDeviceApproval = true;
    defaultThreadEnvMode = "worktree";
    newWorktreesStartFromOrigin = true;
    fastWorktreeCheckout = true;
    keepAwakeWhileAgentsWork = true;
    continueThreadsAfterServerUpdate = true;
    storageCleanup = {
      worktreeKeepWhen = "uncommitted-changes";
      worktreeOnMerge = true;
      worktreeOnDelete = true;
      worktreeUnchanged = true;
      worktreeSettledAfterDays = 7;
      browserArtifactsAfterDays = 7;
      logsAfterDays = 14;
    };
    defaultTheme = themeId;
    defaultAppearance = "system";
    defaultSidebarRowLayout = managedSidebarRowLayout;
    inherit providerInstances;
  };

  managedClientSettings = {
    telemetryTier = "off";
    threadDetailsUsageEnabled = true;
    threadDetailsItems = {
      context = true;
      usage = true;
      machineLoad = true;
    };
    threadDetailsOrder = [
      "context"
      "usage"
      "machineLoad"
      "environment"
      "workspace"
      "openIn"
      "scripts"
      "branch"
      "git"
      "repositories"
      "servers"
      "automations"
      "relationships"
      "tasks"
    ];
    openThreadsAtLastUserMessage = true;
    notificationMode = "notifications";
    hostRequestNotificationsEnabled = true;
    sidebarWorkingShelfEnabled = true;
    sidebarRowLayout = managedSidebarRowLayout;
    fontFamilySans = appearance.fonts.sans;
    fontFamilyCode = appearance.fonts.mono;
    fontFamilyTerminal = appearance.fonts.mono;
    fontFamilyComposer = appearance.fonts.sans;
    fontSmoothing = true;
    browserSearchEngine = "duckduckgo";
    confirmQuit = "hold";
    confirmTerminalClose = true;
    confirmThreadDelete = true;
    diffIgnoreWhitespace = true;
    diffLayout = "stacked";
    followUpBehavior = "steer";
    pullRequestLinksOpenInApp = true;
    showSkillsInSlashMenu = true;
    toolCallVisibility = "showAll";
    wordWrap = true;
  };

  managedThemeJson = pkgs.writeText "t3code-theme-${themeId}.json" (builtins.toJSON managedTheme);
  managedSettingsJson = pkgs.writeText "t3code-settings.json" (builtins.toJSON managedSettings);
  managedClientSettingsJson = pkgs.writeText "t3code-client-settings.json" (
    builtins.toJSON managedClientSettings
  );
  managedDesktopSettings = {
    localEnvironmentEnabled = false;
  };
  managedDesktopSettingsJson = pkgs.writeText "t3code-desktop-settings.json" (
    builtins.toJSON managedDesktopSettings
  );
in
{
  config = lib.mkIf enabled {
    home.packages = [ t3code ];

    systemd.user.services.t3code = lib.mkIf (hostName == "workstation") {
      Unit = {
        Description = "T3 Code server (LAN/WireGuard)";
        After = [ "network-online.target" ];
        Wants = [ "network-online.target" ];
      };
      Service = {
        Type = "simple";
        WorkingDirectory = "%h";
        Environment = [
          "T3CODE_HOME=${homeDir}/.t3"
          "PATH=${homeDir}/.local/bin:/etc/profiles/per-user/${config.home.username}/bin:/run/current-system/sw/bin"
        ];
        ExecStart = "${t3code}/bin/t3 serve --host 192.168.10.75 --port 3773";
        KillMode = "mixed";
        OOMPolicy = "continue";
        Restart = "always";
        RestartSec = 5;
      };
      Install = {
        WantedBy = [ "default.target" ];
      };
    };

    # Merge Nix-managed T3 Code settings into ~/.t3/userdata/*.json while
    # preserving runtime UI state (favorites, onboarding, window bounds).
    home.activation.configureT3Code = lib.hm.dag.entryAfter [ "writeBoundary" ] (
      ''
        userdata_dir="${homeDir}/.t3/userdata"
        mkdir -p "$userdata_dir" "$userdata_dir/themes"

        # T3 Code's theme loader ignores symlinks, so install the Nix-derived
        # theme as a regular read-only file replaced on every switch.
        theme_target="$userdata_dir/themes/${themeId}.json"
        if [[ -L "$theme_target" ]]; then
          rm -f "$theme_target"
        fi
        install -m 0444 ${lib.escapeShellArg managedThemeJson} "$theme_target.tmp"
        mv -f "$theme_target.tmp" "$theme_target"

        settings_target="$userdata_dir/settings.json"
        if [[ -f "$settings_target" ]]; then
          existing_settings="$(cat "$settings_target")"
        else
          existing_settings='{}'
        fi
        printf '%s' "$existing_settings" \
          | ${pkgs.jq}/bin/jq -s --slurpfile managed ${lib.escapeShellArg managedSettingsJson} '
              .[0] as $cur
              | $managed[0] as $m
              | ($cur * $m)
              | .providerInstances = (($cur.providerInstances // {}) * $m.providerInstances)
            ' \
          > "$settings_target.tmp"
        mv "$settings_target.tmp" "$settings_target"
        chmod 0600 "$settings_target"

        client_target="$userdata_dir/client-settings.json"
        if [[ -f "$client_target" ]]; then
          existing_client="$(cat "$client_target")"
        else
          existing_client='{}'
        fi
        printf '%s' "$existing_client" \
          | ${pkgs.jq}/bin/jq -s --slurpfile managed ${lib.escapeShellArg managedClientSettingsJson} '
              .[0] * $managed[0]
            ' \
          > "$client_target.tmp"
        mv "$client_target.tmp" "$client_target"
        chmod 0600 "$client_target"
      ''
      + lib.optionalString (hostName == "workstation") ''
        desktop_target="$userdata_dir/desktop-settings.json"
        if [[ -f "$desktop_target" ]]; then
          existing_desktop="$(cat "$desktop_target")"
        else
          existing_desktop='{}'
        fi
        printf '%s' "$existing_desktop" \
          | ${pkgs.jq}/bin/jq -s --slurpfile managed ${lib.escapeShellArg managedDesktopSettingsJson} '
              .[0] * $managed[0]
            ' \
          > "$desktop_target.tmp"
        mv "$desktop_target.tmp" "$desktop_target"
        chmod 0600 "$desktop_target"
      ''
    );
  };
}
