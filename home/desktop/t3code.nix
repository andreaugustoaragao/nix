{
  config,
  lib,
  pkgs,
  hostName,
  appearance,
  isDarwinHost ? false,
  isWorkMachine ? false,
  ...
}:
let
  isDarwin = isDarwinHost;
  enabled = hostName == "workstation" || hostName == "prl-dev-vm" || hostName == "mac-work";
  runServer = hostName == "workstation" || hostName == "prl-dev-vm";
  serverHost = if hostName == "workstation" then "192.168.10.75" else "0.0.0.0";
  homeDir = config.home.homeDirectory;
  projectsBaseDir = if isWorkMachine then "${homeDir}/projects/work" else "${homeDir}/projects";
  serviceWorkingDir = if isWorkMachine then "%h/projects/work" else "%h/projects";
  t3code = pkgs.callPackage ../../pkgs/t3code.nix { };
  t3NotifyGrokbot = pkgs.callPackage ../../pkgs/t3-notify-grokbot { };
  darwinAppName = "T3 Code (Beta).app";
  darwinSrcApp = "${t3code.desktop}/Applications/${darwinAppName}";
  darwinDestApp = "${homeDir}/Applications/${darwinAppName}";
  darwinStampFile = "${homeDir}/Applications/.t3code-store-path";
  t3codeDesktopLauncher = pkgs.writeShellApplication {
    name = "t3code-desktop";
    text = ''
      export T3CODE_CLOUDFLARED_PATH="''${T3CODE_CLOUDFLARED_PATH:-${lib.getExe pkgs.cloudflared}}"
      export T3CODE_TELEMETRY_ENABLED="''${T3CODE_TELEMETRY_ENABLED:-false}"
      export T3CODE_TELEMETRY_TIER="''${T3CODE_TELEMETRY_TIER:-off}"
      export DO_NOT_TRACK="''${DO_NOT_TRACK:-1}"
      exec "${darwinDestApp}/Contents/MacOS/T3 Code (Beta)" "$@"
    '';
  };

  ompEnabled = config.my.agentHarness.omp.enable or false;
  grokEnabled = config.my.agentHarness.grokBuild.enable or false;
  hasLocalLlm = config.services.piModels.providers ? llama-cpp;
  localDecisionUrl = config.home.sessionVariables.LOCAL_DECISION_URL or null;
  antigravityEnabled = !isWorkMachine && hostName == "workstation";
  orchestratorSkills = [
    "orchestrate-work"
  ]
  ++ lib.optional (!isWorkMachine) "orchestrate-personal";

  personalOrchestratorPrompt = ./t3code/orchestrator-personal.md;
  workOrchestratorPrompt = ./t3code/orchestrator-work.md;

  makeOrchestratorSkill =
    {
      name,
      description,
      promptFile,
    }:
    pkgs.writeText "${name}-SKILL.md" ''
      ---
      name: ${name}
      description: ${description}
      ---

      ${builtins.readFile promptFile}
    '';

  personalOrchestratorSkill = makeOrchestratorSkill {
    name = "orchestrate-personal";
    description = "Activate T3 Code Personal Orchestrator mode (Antigravity Neon/Helium/Carbon/Opus, plus Pi Local llama-cpp/local-default and OMP google-ai-ultra/gemini-4-neon).";
    promptFile = personalOrchestratorPrompt;
  };

  workOrchestratorSkill = makeOrchestratorSkill {
    name = "orchestrate-work";
    description = "Activate T3 Code Work Orchestrator mode (OMP litellm/*, Cursor Agent / Grok Build, and Pi litellm/*).";
    promptFile = workOrchestratorPrompt;
  };

  # T3-Code-only skill directory loaded exclusively via T3 Code provider
  # launchArgs (never installed into ~/.pi, ~/.omp, ~/.gemini, or ~/.agents).
  # Work machines expose only `orchestrate-work`; personal+work hosts expose both.
  t3OrchestratorSkillsDir = pkgs.runCommand "t3code-orchestrator-skills" { } (
    ''
      mkdir -p "$out/orchestrate-work"
      cp ${workOrchestratorSkill} "$out/orchestrate-work/SKILL.md"
    ''
    + lib.optionalString (!isWorkMachine) ''
      mkdir -p "$out/orchestrate-personal"
      cp ${personalOrchestratorSkill} "$out/orchestrate-personal/SKILL.md"
    ''
  );

  # Dedicated always-on Antigravity plugin installed ONLY inside T3 Code's
  # isolated profile dir for `orchestrator-personal`.
  agyPersonalOrchestratorPlugin = pkgs.runCommand "t3code-agy-personal-orchestrator-plugin" { } ''
    mkdir -p "$out/rules" "$out/skills/orchestrate-personal"
    cat > "$out/plugin.json" <<'EOF'
    {
      "name": "t3-personal-orchestrator",
      "displayName": "T3 Personal Orchestrator",
      "version": "1.0.0",
      "description": "Always-on personal orchestration rules for T3 Code's Personal Orchestrator Antigravity instance."
    }
    EOF
    cp ${personalOrchestratorPrompt} "$out/rules/AGENTS.md"
    cp ${personalOrchestratorSkill} "$out/skills/orchestrate-personal/SKILL.md"
  '';

  # Skills-only Antigravity plugin installed ONLY inside T3 Code's default
  # `antigravity` profile dir so regular threads stay unchanged unless the user
  # explicitly invokes `/orchestrate-personal`.
  agyOrchestratorSkillsPlugin = pkgs.runCommand "t3code-agy-orchestrator-skills-plugin" { } ''
    mkdir -p "$out/skills/orchestrate-personal"
    cat > "$out/plugin.json" <<'EOF'
    {
      "name": "t3-orchestrator-skills",
      "displayName": "T3 Orchestrator Skills",
      "version": "1.0.0",
      "description": "On-demand T3 Code personal orchestration skill."
    }
    EOF
    cp ${personalOrchestratorSkill} "$out/skills/orchestrate-personal/SKILL.md"
  '';

  agyDefaultProfileHash = builtins.hashString "sha256" "antigravity";
  agyPersonalOrchProfileHash = builtins.hashString "sha256" "orchestrator-personal";

  piLocalDir = "${homeDir}/.t3/userdata/providers/pi-local";
  piLocalAgentDir = "${piLocalDir}/agent";
  piLocalThinkingLevel =
    config.services.piModels.modelThinkingLevels."llama-cpp/local-default" or "low";
  piLocalModelsJson =
    if hasLocalLlm then
      pkgs.writeText "t3code-pi-local-models.json" (
        builtins.toJSON {
          providers = {
            "llama-cpp" = config.services.piModels.providers.llama-cpp;
          };
        }
      )
    else
      null;
  piLocalSettingsJson = pkgs.writeText "t3code-pi-local-settings.json" (
    builtins.toJSON {
      quietStartup = true;
      defaultProvider = "llama-cpp";
      defaultModel = "local-default";
      defaultThinkingLevel = piLocalThinkingLevel;
      enabledModels = [ "llama-cpp/local-default" ];
      defaultProjectTrust = "always";
      modelThinkingLevels = {
        "llama-cpp/local-default" = piLocalThinkingLevel;
      };
      defaultTools = [ "+tool_search" ];
    }
  );

  providerInstances = {
    pi = {
      driver = "pi";
      enabled = true;
      config = {
        launchArgs = "--skill ${t3OrchestratorSkillsDir}";
      };
    };
    codex = {
      driver = "codex";
      enabled = true;
    };
  }
  // lib.optionalAttrs hasLocalLlm {
    # Dedicated local-only Pi instance isolated via `--agent-dir` so its model
    # registry contains ONLY `llama-cpp/local-default` (no `litellm/*`, no
    # cloud `auth.json`, and no `orchestrator` extension registering `pi/orchestrator`).
    pi-local = {
      driver = "pi";
      displayName = "Pi (Local)";
      enabled = true;
      config = {
        launchArgs = "--agent-dir ${piLocalAgentDir} --model llama-cpp/local-default --models llama-cpp/local-default --skill ${t3OrchestratorSkillsDir}";
      };
    };
  }
  // lib.optionalAttrs ompEnabled {
    omp = {
      driver = "pi";
      displayName = "OMP";
      enabled = true;
      config = {
        binaryPath = "${homeDir}/.local/bin/omp";
        launchArgs = "--skill ${t3OrchestratorSkillsDir}";
      };
    };
    orchestrator-work = {
      driver = "pi";
      displayName = "Work Orchestrator";
      accentColor = appearance.dark.blue;
      enabled = true;
      config = {
        binaryPath = "${homeDir}/.local/bin/omp";
        launchArgs = "--append-system-prompt ${workOrchestratorPrompt} --skill ${t3OrchestratorSkillsDir}";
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
    orchestrator-personal = {
      driver = "antigravity";
      displayName = "Personal Orchestrator";
      accentColor = appearance.dark.green;
      enabled = true;
    };
  };

  systemThemeId = "${appearance.name}-system";
  themeId = if appearance.isGruvbox then "gruvbox-custom" else systemThemeId;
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
    threadGroupsEnabled = true;
    backgroundCompactionEnabled = true;
    addProjectBaseDirectory = projectsBaseDir;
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
    boringSidebarEnabled = false;
    boringSidebarMultilineRows = false;
    sidebarThreadGroupTint = true;
    proactivePanelsEnabled = true;
    sharedPanelWidth = true;
    broadcastMode = true;
    inAppNotificationsEnabled = false;
    persistComposerContextStrip = false;
    labsWarningAccepted = true;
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

  managedThemeJson = pkgs.writeText "t3code-theme-${systemThemeId}.json" (
    builtins.toJSON managedTheme
  );
  gruvboxCustomThemeJson =
    pkgs.runCommand "t3code-theme-gruvbox-custom.json"
      {
        nativeBuildInputs = [ pkgs.jq ];
      }
      ''
        set -euo pipefail
        export LC_ALL=C
        shopt -s nullglob
        css_dir=${./t3code/gruvbox-custom/css}
        palette_file=${./t3code/gruvbox-custom/palette.json}

        css_files=("$css_dir"/*.css)
        if [[ ''${#css_files[@]} -eq 0 ]]; then
          echo "error: no CSS files found in $css_dir" >&2
          exit 1
        fi

        combined_css="$(
          for f in "''${css_files[@]}"; do
            printf '/* --- %s --- */\n' "$(basename "$f")"
            cat "$f"
            printf '\n'
          done
        )"

        css_bytes="$(printf '%s' "$combined_css" | wc -c | tr -d ' ')"
        if (( css_bytes >= 100000 )); then
          echo "error: combined CSS is ''${css_bytes} bytes (limit is < 100000)" >&2
          exit 1
        fi

        jq --arg css "$combined_css" '. + { css: $css }' "$palette_file" > "$out"

        out_bytes="$(wc -c < "$out" | tr -d ' ')"
        if (( out_bytes >= 100000 )); then
          echo "error: gruvbox-custom.json is ''${out_bytes} bytes (limit is < 100000)" >&2
          exit 1
        fi

        jq -e '.name and .appearance and .colors and .variants.light and (.css | type == "string")' "$out" >/dev/null
      '';

  podIconsDir = ./t3code/pods;
  podIconNames = [
    "cofre"
    "folio"
    "gridshot"
    "hq"
    "ltp"
    "mimikoban"
    "network"
    "nix"
    "t3code-custom"
    "tyler"
    "vereda"
    "vitals"
  ];
  projectIconsDir = ./t3code/projects;
  projectIconNames = [
    "cofre"
    "folio"
    "gridshot"
    "mimidoku"
    "mimikoban"
    "tyler"
    "vereda"
    "vitals"
  ];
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
  options.my.t3code = {
    enable = lib.mkOption {
      type = lib.types.bool;
      readOnly = true;
      description = "Whether T3 Code is managed on this host.";
    };
    runServer = lib.mkOption {
      type = lib.types.bool;
      readOnly = true;
      description = "Whether this host runs a persistent t3 serve daemon.";
    };
    version = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      readOnly = true;
      description = "Pinned T3 Code package version.";
    };
    themeId = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      readOnly = true;
      description = "Declarative T3 Code theme identifier.";
    };
    theme = lib.mkOption {
      type = lib.types.attrs;
      readOnly = true;
      description = "Declarative T3 Code theme definition.";
    };
    customThemeFile = lib.mkOption {
      type = lib.types.nullOr lib.types.package;
      readOnly = true;
      description = "Built gruvbox-custom.json theme derivation when appearance.isGruvbox is enabled.";
    };
    settings = lib.mkOption {
      type = lib.types.attrs;
      readOnly = true;
      description = "Declarative T3 Code settings.json payload.";
    };
    clientSettings = lib.mkOption {
      type = lib.types.attrs;
      readOnly = true;
      description = "Declarative T3 Code client-settings.json payload.";
    };
    desktopSettings = lib.mkOption {
      type = lib.types.attrs;
      readOnly = true;
      description = "Declarative T3 Code desktop-settings.json payload.";
    };
    serverPort = lib.mkOption {
      type = lib.types.int;
      readOnly = true;
      description = "TCP port for persistent t3 serve daemons.";
    };
    orchestratorSkills = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      readOnly = true;
      description = "T3-Code-scoped orchestrator slash skills loaded on this host.";
    };
  };

  config = lib.mkMerge [
    {
      my.t3code = {
        enable = enabled;
        runServer = enabled && runServer;
        version = if enabled then t3code.version else null;
        themeId = if enabled then themeId else null;
        theme = if enabled then managedTheme else { };
        customThemeFile = if enabled && appearance.isGruvbox then gruvboxCustomThemeJson else null;
        settings = if enabled then managedSettings else { };
        clientSettings = if enabled then managedClientSettings else { };
        desktopSettings = if enabled then managedDesktopSettings else { };
        serverPort = 3773;
        orchestratorSkills = if enabled then orchestratorSkills else [ ];
      };
    }
    (lib.mkIf enabled (
      {
        home.packages =
          (
            if isDarwin then
              [
                t3code.cli
                t3codeDesktopLauncher
              ]
            else
              [ t3code ]
          )
          ++ lib.optional (!isWorkMachine && runServer) t3NotifyGrokbot;

        home.file = lib.optionalAttrs (!isWorkMachine && runServer) {
          ".local/bin/t3-notify-grokbot" = {
            source = lib.getExe t3NotifyGrokbot;
            force = true;
          };
        };

        # Sync T3 Code (Beta).app to a stable real bundle under ~/Applications on
        # macOS so LaunchServices, Spotlight, and macOS permissions attach to one
        # path across Nix rebuilds (mirrors home/desktop/tern.nix).
        home.activation.installT3CodeApp = lib.mkIf isDarwin (
          lib.hm.dag.entryAfter [ "writeBoundary" ] ''
            run mkdir -p "${homeDir}/Applications"
            desired_stamp="${t3code.desktop}"
            if [ ! -d "${darwinDestApp}" ] || [ ! -f "${darwinStampFile}" ] || [ "$(cat "${darwinStampFile}")" != "$desired_stamp" ]; then
              if [ -e "${darwinDestApp}" ]; then
                run chmod -R u+w "${darwinDestApp}"
              fi
              run rm -rf "${darwinDestApp}"
              run /usr/bin/ditto "${darwinSrcApp}" "${darwinDestApp}"
              run chmod -R u+w "${darwinDestApp}"
              if [ -z "''${DRY_RUN:-}" ]; then
                printf '%s\n' "$desired_stamp" > "${darwinStampFile}"
              fi
            fi
          ''
        );

        # Merge Nix-managed T3 Code settings into ~/.t3/userdata/*.json while
        # preserving runtime UI state (favorites, onboarding, window bounds).
        home.activation.configureT3Code = lib.hm.dag.entryAfter [ "writeBoundary" ] (
          ''
            userdata_dir="${homeDir}/.t3/userdata"
            mkdir -p "$userdata_dir" "$userdata_dir/themes" ${lib.escapeShellArg projectsBaseDir}

              # T3 Code's theme loader ignores symlinks, so install the Nix-derived
              # theme as a regular read-only file replaced on every switch.
              theme_target="$userdata_dir/themes/${systemThemeId}.json"
              if [[ -L "$theme_target" ]]; then
                rm -f "$theme_target"
              fi
              install -m 0444 ${lib.escapeShellArg managedThemeJson} "$theme_target.tmp.$$"
              mv -f "$theme_target.tmp.$$" "$theme_target"

              settings_target="$userdata_dir/settings.json"
              if [[ -f "$settings_target" ]]; then
                existing_settings="$(cat "$settings_target")"
              else
                existing_settings='{}'
              fi
              printf '%s' "$existing_settings" \
                | ${pkgs.jq}/bin/jq -s \
                    --slurpfile managed ${lib.escapeShellArg managedSettingsJson} '
                    .[0] as $cur
                    | $managed[0] as $m
                    | ($cur + ($m | del(.providerInstances)))
                    | .providerInstances = (
                        (
                          ($cur.providerInstances // {})
                          | del(
                              .pi,
                              .codex,
                              .["pi-local"],
                              .omp,
                              .["orchestrator-work"],
                              .cursor,
                              .antigravity,
                              .["orchestrator-personal"]
                            )
                        )
                        + $m.providerInstances
                      )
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
                    .[0] + $managed[0]
                  ' \
                > "$client_target.tmp"
              mv "$client_target.tmp" "$client_target"
              chmod 0600 "$client_target"

              desktop_target="$userdata_dir/desktop-settings.json"
              if [[ -f "$desktop_target" ]]; then
                existing_desktop="$(cat "$desktop_target")"
              else
                existing_desktop='{}'
              fi
              printf '%s' "$existing_desktop" \
                | ${pkgs.jq}/bin/jq -s --slurpfile managed ${lib.escapeShellArg managedDesktopSettingsJson} '
                    .[0] + $managed[0]
                  ' \
                > "$desktop_target.tmp"
              mv "$desktop_target.tmp" "$desktop_target"
              chmod 0600 "$desktop_target"
          ''
          + lib.optionalString appearance.isGruvbox ''
            custom_theme_target="$userdata_dir/themes/gruvbox-custom.json"
            if [[ -L "$custom_theme_target" ]]; then
              rm -f "$custom_theme_target"
            fi
            install -m 0444 ${lib.escapeShellArg gruvboxCustomThemeJson} "$custom_theme_target.tmp.$$"
            mv -f "$custom_theme_target.tmp.$$" "$custom_theme_target"
          ''
          + lib.optionalString (!isWorkMachine) ''
            pods_dir="$userdata_dir/icons/pods"
            mkdir -p "$pods_dir"
            ${lib.concatMapStringsSep "\n" (name: ''
              pod_target="$pods_dir/${name}.svg"
              if [[ -L "$pod_target" ]]; then
                rm -f "$pod_target"
              fi
              install -m 0644 ${lib.escapeShellArg "${podIconsDir}/${name}.svg"} "$pod_target.tmp.$$"
              mv -f "$pod_target.tmp.$$" "$pod_target"
            '') podIconNames}

            projects_dir="$userdata_dir/icons/projects"
            mkdir -p "$projects_dir"
            ${lib.concatMapStringsSep "\n" (name: ''
              project_target="$projects_dir/${name}.svg"
              if [[ -L "$project_target" ]]; then
                rm -f "$project_target"
              fi
              install -m 0644 ${lib.escapeShellArg "${projectIconsDir}/${name}.svg"} "$project_target.tmp.$$"
              mv -f "$project_target.tmp.$$" "$project_target"
            '') projectIconNames}
          ''
          + lib.optionalString runServer (
            if hasLocalLlm then
              ''
                # Materialize isolated agent dir for `pi-local` containing ONLY the
                # local `llama-cpp` provider (no cloud `models.json`, `auth.json`,
                # `mcp.json`, or `orchestrator` extension).
                pi_local_agent=${lib.escapeShellArg piLocalAgentDir}
                pi_shared_agent="${homeDir}/.pi/agent"
                mkdir -p "$pi_local_agent" "$pi_local_agent/sessions"
                chmod 0700 "$pi_local_agent" "$pi_local_agent/sessions"

                install -m 0600 ${lib.escapeShellArg piLocalModelsJson} "$pi_local_agent/models.json.tmp.$$"
                mv -f "$pi_local_agent/models.json.tmp.$$" "$pi_local_agent/models.json"
                install -m 0600 ${lib.escapeShellArg piLocalSettingsJson} "$pi_local_agent/settings.json.tmp.$$"
                mv -f "$pi_local_agent/settings.json.tmp.$$" "$pi_local_agent/settings.json"

                # Never expose cloud auth, work MCP servers, or cached cloud models to pi-local.
                rm -f "$pi_local_agent/auth.json" "$pi_local_agent/mcp.json" "$pi_local_agent/mcp-auth.json" "$pi_local_agent/models-store.json"

                for shared_entry in AGENTS.md agents docs node_modules skills themes webcache; do
                  dst="$pi_local_agent/$shared_entry"
                  if [[ -e "$pi_shared_agent/$shared_entry" ]]; then
                    if [[ -d "$dst" && ! -L "$dst" ]]; then
                      chmod -R u+w "$dst" 2>/dev/null || true
                      rm -rf "$dst"
                    fi
                    ln -sfnT "$pi_shared_agent/$shared_entry" "$dst"
                  elif [[ -L "$dst" ]]; then
                    rm -f "$dst"
                  fi
                done

                if [[ -d "$pi_shared_agent/extensions" ]]; then
                  (
                    set -euo pipefail
                    shopt -s nullglob
                    ext_target="$pi_local_agent/extensions"
                    ext_tmp="$pi_local_agent/.extensions.tmp.$$"
                    ext_backup="$pi_local_agent/.extensions.bak.$$"
                    cleanup_ext() {
                      if [[ -d "$ext_tmp" && ! -L "$ext_tmp" ]]; then
                        chmod -R u+w "$ext_tmp" 2>/dev/null || true
                      fi
                      rm -rf "$ext_tmp"
                      if [[ ( -e "$ext_backup" || -L "$ext_backup" ) && ! -e "$ext_target" && ! -L "$ext_target" ]]; then
                        mv -T "$ext_backup" "$ext_target" || true
                      fi
                    }
                    trap cleanup_ext EXIT

                    for stale_ext in "$pi_local_agent/.extensions.tmp."* "$pi_local_agent/.extensions.bak."*; do
                      if [[ -d "$stale_ext" && ! -L "$stale_ext" ]]; then
                        chmod -R u+w "$stale_ext" 2>/dev/null || true
                      fi
                      rm -rf "$stale_ext"
                    done
                    if [[ -d "$ext_tmp" && ! -L "$ext_tmp" ]]; then
                      chmod -R u+w "$ext_tmp" 2>/dev/null || true
                    fi
                    if [[ -d "$ext_backup" && ! -L "$ext_backup" ]]; then
                      chmod -R u+w "$ext_backup" 2>/dev/null || true
                    fi
                    rm -rf "$ext_tmp" "$ext_backup"
                    mkdir -p "$ext_tmp"
                    for ext_path in "$pi_shared_agent/extensions"/*; do
                      ext_name="$(basename "$ext_path")"
                      if [[ "$ext_name" == "orchestrator" ]]; then
                        continue
                      fi
                      ln -sfnT "$ext_path" "$ext_tmp/$ext_name"
                    done

                    if [[ -e "$ext_target" || -L "$ext_target" ]]; then
                      mv -T "$ext_target" "$ext_backup"
                      if ! mv -T "$ext_tmp" "$ext_target"; then
                        mv -T "$ext_backup" "$ext_target"
                        exit 1
                      fi
                      if [[ -d "$ext_backup" && ! -L "$ext_backup" ]]; then
                        chmod -R u+w "$ext_backup" 2>/dev/null || true
                      fi
                      rm -rf "$ext_backup"
                    else
                      mv -T "$ext_tmp" "$ext_target"
                    fi
                  )
                else
                  if [[ -d "$pi_local_agent/extensions" && ! -L "$pi_local_agent/extensions" ]]; then
                    chmod -R u+w "$pi_local_agent/extensions" 2>/dev/null || true
                  fi
                  rm -rf "$pi_local_agent/extensions"
                fi
              ''
            else
              ''
                if [[ -d ${lib.escapeShellArg piLocalDir} && ! -L ${lib.escapeShellArg piLocalDir} ]]; then
                  chmod -R u+w ${lib.escapeShellArg piLocalDir} 2>/dev/null || true
                fi
                rm -rf ${lib.escapeShellArg piLocalDir}
              ''
          )
          + lib.optionalString (runServer && antigravityEnabled) ''
            install_t3_agy_plugin() {
              local profile_hash="$1"
              local plugin_name="$2"
              local plugin_src="$3"
              local plugins_dir="$userdata_dir/providers/antigravity/$profile_hash/config/plugins"
              local target_dir="$plugins_dir/$plugin_name"
              local tmp_dir="$plugins_dir/.$plugin_name.tmp.$$"
              local backup_dir="$plugins_dir/.$plugin_name.bak.$$"

              mkdir -p "$plugins_dir"
              (
                set -euo pipefail
                shopt -s nullglob
                cleanup_plugin() {
                  if [[ -d "$tmp_dir" && ! -L "$tmp_dir" ]]; then
                    chmod -R u+w "$tmp_dir" 2>/dev/null || true
                  fi
                  rm -rf "$tmp_dir"
                  if [[ ( -e "$backup_dir" || -L "$backup_dir" ) && ! -e "$target_dir" && ! -L "$target_dir" ]]; then
                    mv -T "$backup_dir" "$target_dir" || true
                  fi
                }
                trap cleanup_plugin EXIT

                for stale_dir in "$plugins_dir/.$plugin_name.tmp."* "$plugins_dir/.$plugin_name.bak."*; do
                  if [[ -d "$stale_dir" && ! -L "$stale_dir" ]]; then
                    chmod -R u+w "$stale_dir" 2>/dev/null || true
                  fi
                  rm -rf "$stale_dir"
                done
                if [[ -d "$tmp_dir" && ! -L "$tmp_dir" ]]; then
                  chmod -R u+w "$tmp_dir" 2>/dev/null || true
                fi
                if [[ -d "$backup_dir" && ! -L "$backup_dir" ]]; then
                  chmod -R u+w "$backup_dir" 2>/dev/null || true
                fi
                rm -rf "$tmp_dir" "$backup_dir"

                cp -rL "$plugin_src" "$tmp_dir"
                chmod -R u+w "$tmp_dir"

                if [[ -e "$target_dir" || -L "$target_dir" ]]; then
                  mv -T "$target_dir" "$backup_dir"
                  if ! mv -T "$tmp_dir" "$target_dir"; then
                    mv -T "$backup_dir" "$target_dir"
                    exit 1
                  fi
                  if [[ -d "$backup_dir" && ! -L "$backup_dir" ]]; then
                    chmod -R u+w "$backup_dir" 2>/dev/null || true
                  fi
                  rm -rf "$backup_dir"
                else
                  mv -T "$tmp_dir" "$target_dir"
                fi
              )
            }

            install_t3_agy_plugin \
              ${lib.escapeShellArg agyDefaultProfileHash} \
              "t3-orchestrator-skills" \
              ${lib.escapeShellArg agyOrchestratorSkillsPlugin}
            install_t3_agy_plugin \
              ${lib.escapeShellArg agyPersonalOrchProfileHash} \
              "t3-personal-orchestrator" \
              ${lib.escapeShellArg agyPersonalOrchestratorPlugin}
            install_t3_agy_plugin \
              ${lib.escapeShellArg agyDefaultProfileHash} \
              "local-decision" \
              ${lib.escapeShellArg config.my.agentHarness.agyLocalDecisionPlugin}
            install_t3_agy_plugin \
              ${lib.escapeShellArg agyPersonalOrchProfileHash} \
              "local-decision" \
              ${lib.escapeShellArg config.my.agentHarness.agyLocalDecisionOrchPlugin}
            install_t3_agy_plugin \
              ${lib.escapeShellArg agyDefaultProfileHash} \
              "tyler-vault-guard" \
              ${lib.escapeShellArg config.my.agentHarness.agyTylerVaultPlugin}
            install_t3_agy_plugin \
              ${lib.escapeShellArg agyPersonalOrchProfileHash} \
              "tyler-vault-guard" \
              ${lib.escapeShellArg config.my.agentHarness.agyTylerVaultPlugin}
          ''
        );
      }
      // lib.optionalAttrs (!isDarwin) {
        systemd.user.services.t3code = lib.mkIf runServer {
          Unit = {
            Description =
              if hostName == "workstation" then
                "T3 Code server (LAN/WireGuard)"
              else
                "T3 Code server (Parallels/WireGuard)";
            After = [ "network-online.target" ];
            Wants = [ "network-online.target" ];
          };
          Service = {
            Type = "simple";
            WorkingDirectory = serviceWorkingDir;
            Environment = [
              "T3CODE_HOME=${homeDir}/.t3"
              "PATH=${homeDir}/.local/bin:/etc/profiles/per-user/${config.home.username}/bin:/run/current-system/sw/bin"
            ]
            ++ lib.optional (localDecisionUrl != null) "LOCAL_DECISION_URL=${localDecisionUrl}";
            ExecStart = "${t3code}/bin/t3 serve --host ${serverHost} --port 3773";
            KillMode = "mixed";
            OOMPolicy = "continue";
            Restart = "always";
            RestartSec = 5;
          };
          Install = {
            WantedBy = [ "default.target" ];
          };
        };
      }
    ))
  ];
}
