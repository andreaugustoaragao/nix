{
  config,
  lib,
  pkgs,
  personalOnly ? false,
  isWorkMachine ? false,
  isBuildWorker ? false,
  hostName ? "",
  appearance,
  ...
}:
let
  inherit (pkgs.stdenv.hostPlatform) isLinux;
  allowLiteLLM = isWorkMachine || isBuildWorker;
  usePersonalOmpModels = !isWorkMachine && hostName == "workstation";
  hasLocalDecision = builtins.elem hostName [
    "workstation"
    "mac-work"
    "prl-dev-vm"
  ];
  enabled = config.my.agentHarness.omp.enable;
  omp = pkgs.callPackage ../../pkgs/omp.nix { };
  piElevateAskpass = pkgs.callPackage ../../pkgs/pi-elevate { };
  piOutlineTsp = pkgs.callPackage ../../pkgs/pi-outline-tsp/package.nix { };
  ompElevateExtension = pkgs.runCommand "omp-elevate-extension" { } ''
    cp -r ${./omp-extensions/elevate} "$out"
    chmod -R u+w "$out"
    cp ${./pi-extensions/elevate/runner.ts} "$out/runner.ts"
    chmod u+w "$out/runner.ts"
    substituteInPlace "$out/runner.ts" \
      --replace-fail __PI_ELEVATE_ASKPASS__ "${lib.getExe piElevateAskpass}"
  '';
  ompGpgUnlockExtension = pkgs.runCommand "omp-gpg-unlock-extension" { } ''
    cp -r ${./omp-extensions/gpg-unlock} "$out"
    chmod -R u+w "$out"
    cp ${./pi-extensions/gpg-unlock/runner.ts} "$out/runner.ts"
    chmod u+w "$out/runner.ts"
    substituteInPlace "$out/runner.ts" \
      --replace-fail __PI_GPG_BIN__ "${pkgs.gnupg}/bin/gpg" \
      --replace-fail __PI_GPG_CONNECT_AGENT_BIN__ "${pkgs.gnupg}/bin/gpg-connect-agent" \
      --replace-fail __PI_GIT_BIN__ "${lib.getExe pkgs.git}"
  '';
  ompOutlineExtension = pkgs.runCommand "omp-outline-extension" { } ''
    cp -r ${./omp-extensions/outline} "$out"
    chmod -R u+w "$out"
    cp ${./outline-ext/model.ts} "$out/model.ts"
    cp ${./outline-ext/host.ts} "$out/host.ts"
    chmod u+w "$out/model.ts" "$out/host.ts"
    substituteInPlace "$out/controller.ts" "$out/overlay.tsx" "$out/runtime.ts" "$out/index.ts" \
      --replace-fail "../../outline-ext/model.ts" "./model.ts"
    substituteInPlace "$out/runtime.ts" "$out/index.ts" \
      --replace-fail "../../outline-ext/host.ts" "./host.ts"
  '';
  ompOrchestratorExtension = pkgs.runCommand "omp-orchestrator-extension" { } ''
    cp -r ${./omp-extensions/orchestrator} "$out"
    chmod -R u+w "$out"
    rm -f "$out"/*.test.ts
    for f in protocol.ts evidence.ts policy.ts check-read.ts check-deployment.ts; do
      cp "${./pi-extensions/orchestrator}/$f" "$out/$f"
      chmod u+w "$out/$f"
    done
    substituteInPlace "$out/protocol.ts" \
      --replace-fail 'import type { ToolAnnotations } from "@earendil-works/pi-coding-agent";' \
      'export interface ToolAnnotations { readOnlyHint?: boolean; destructiveHint?: boolean; idempotentHint?: boolean; openWorldHint?: boolean; }'
    substituteInPlace "$out/index.ts" "$out/ui.ts" \
      --replace-fail "../../pi-extensions/orchestrator/" "./"
  '';
  python = pkgs.python3.withPackages (ps: [ ps.pyyaml ]);

  gruvboxTheme =
    mode:
    let
      c = appearance.${mode};
    in
    {
      name = "gruvbox-${mode}";
      colors = {
        accent = c.yellow;
        border = c.overlay0;
        borderAccent = c.yellow;
        borderMuted = c.surface2;
        success = c.green;
        error = c.red;
        warning = c.peach;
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
          (if mode == "dark" then c.surface0 else c.text)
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

  desiredConfig = {
    modelRoles =
      if usePersonalOmpModels then
        {
          default = "google-ai-ultra/gemini-4-neon:high";
          plan = "google-ai-ultra/gemini-4-carbon:high";
          vision = "google-ai-ultra/gemini-4-neon:medium";
          smol = "google-ai-ultra/gemini-helium:medium";
          task = "google-ai-ultra/gemini-helium:auto";
          commit = "google-ai-ultra/gemini-3.5-flash-lite:low";
          widget = "google-ai-ultra/gemini-3.5-flash-lite:low";
          slow = "google-ai-ultra/gemini-4-carbon:xhigh";
          advisor = "google-ai-ultra/gemini-helium:medium";
          judge =
            if hasLocalDecision then "local-decision/d1-2b" else "google-ai-ultra/gemini-3.5-flash-lite:low";
          tiny = "google-ai-ultra/gemini-3.5-flash-lite:low";
          web = "web/searxng";
          pstack_code = "google-ai-ultra/gemini-4-neon:high";
          pstack_explore = "google-ai-ultra/gemini-helium:high";
          pstack_gemini = "google-ai-ultra/gemini-4-neon:xhigh";
        }
      else
        {
          default = "litellm/gemini-4-neon:high";
          plan = "litellm/gemini-4-carbon:high";
          vision = "litellm/gemini-4-neon:medium";
          smol = "litellm/gemini-helium:medium";
          task = "litellm/gemini-helium:auto";
          commit = "litellm/gpt-6-luna:low";
          widget = "litellm/gpt-6-luna:low";
          slow = "litellm/gpt-6.3-astra:xhigh";
          advisor = "litellm/gemini-helium:medium";
          judge = if hasLocalDecision then "local-decision/d1-2b" else "litellm/gpt-6.1-terra:low";
          tiny = "litellm/gpt-6-luna:low";
          web = "web/searxng";
          pstack_code = "litellm/gpt-6.2-sol:high";
          pstack_explore = "litellm/gemini-helium:high";
          pstack_gemini = "litellm/gemini-4-neon:xhigh";
        };
    cycleOrder = [
      "smol"
      "default"
      "advisor"
      "slow"
    ];
    defaultThinkingLevel = "high";
    symbolPreset = "nerd";
    statusLine = {
      preset = "custom";
      separator = "powerline-thin";
      compactThinkingLevel = true;
      leftSegments = [
        "model"
        "mode"
        "path"
        "git"
        "pr"
        "subagents"
      ];
      rightSegments = [
        "session_name"
        "cache_hit"
        "cache"
        "token_rate"
        "token_in"
        "token_out"
        "time_spent"
        "cost"
        "context_pct"
      ];
      segmentOptions = {
        model = {
          showThinkingLevel = true;
        };
        path = {
          abbreviate = true;
          maxLength = 40;
        };
        git = {
          showBranch = true;
          showStaged = true;
          showUnstaged = true;
          showUntracked = true;
        };
      };
    };
    display.subagentLivePreview = true;
    tui = {
      vimMode = true;
      autoGraph = if hasLocalDecision then "smart" else "auto";
    };
    features.unexpectedStopDetection = if hasLocalDecision then "smart" else "mechanical";
    find.enabled = if hasLocalDecision then "on" else "auto";
    prewalk.enabled = hasLocalDecision;
    title.refreshAfterPrompts = 10;
    skills.customDirectories = [
      "${config.home.homeDirectory}/.agents/skills/pocock"
      "${config.home.homeDirectory}/.agents/skills/pstack/skills"
    ];
    startup.checkUpdate = false;
    startup.quiet = true;
    dev.autoqaConsent = "granted";
    edit.mode = "hashline";
    bash.enabled = true;
    memory.backend = "off";
    astGrep.enabled = true;
    github.enabled = true;
    lsp.diagnosticsOnEdit = true;
    lsp.requestTimeout = 30;
    checkpoint.enabled = true;
    bashInterceptor.enabled = true;
    bash.gitGuard = true;
    advisor = {
      enabled = false;
      reviewMode = "agent-end";
      continueSeverity = "blocker";
    };
    toolInterceptor = {
      enabled = true;
      rules = lib.optionals hasLocalDecision [
        {
          tools = [ "bash" ];
          pattern = "(?:secrets/[^\\s]+\\.ya?ml|\\.ssh/id_|\\.gnupg/)";
          question = "Does this bash command read, modify, or exfiltrate plaintext secret files or private keys directly (not merely checking filenames, git status, or sops encryption status)?";
          threshold = 0.7;
          message = "Blocked: direct shell access to secret files or private keys is disallowed; use sops or the vault helper instead.";
        }
      ];
    };
    ttsr = {
      enabled = true;
      judge = if hasLocalDecision then "on" else "auto";
      repeatMode = "after-gap";
      repeatGap = 8;
    };
    task.perCallModel = "on";
    task.autoParallel = if hasLocalDecision then "suggest" else "off";
    task.isolation.enabled = true;
    task.agentModelOverrides =
      if usePersonalOmpModels then
        {
          sonic = "google-ai-ultra/gemini-helium:medium";
          reviewer = "google-ai-ultra/gemini-4-carbon:high,google-ai-ultra/gemini-4-neon:high";
        }
      else
        {
          sonic = "litellm/gemini-helium:medium";
          reviewer = "litellm/gpt-6.3-astra:high,litellm/gemini-4-carbon:high";
        };
    retry.fallbackChains =
      if usePersonalOmpModels then
        {
          default = [
            "google-ai-ultra/gemini-4-neon:high"
            "google-ai-ultra/gemini-4-carbon:high"
            "google-ai-ultra/gemini-helium:high"
          ];
          plan = [
            "google-ai-ultra/gemini-4-carbon:high"
            "google-ai-ultra/gemini-4-neon:xhigh"
          ];
          slow = [
            "google-ai-ultra/gemini-4-carbon:xhigh"
            "google-ai-ultra/gemini-4-neon:xhigh"
          ];
          advisor = [
            "google-ai-ultra/gemini-helium:medium"
            "google-ai-ultra/gemini-3.5-flash-lite:low"
          ];
          task = [
            "google-ai-ultra/gemini-helium:auto"
            "google-ai-ultra/gemini-3.5-flash-lite:auto"
          ];
          smol = [
            "google-ai-ultra/gemini-helium:medium"
            "google-ai-ultra/gemini-3.5-flash-lite:medium"
          ];
          vision = [
            "google-ai-ultra/gemini-4-neon:medium"
            "google-ai-ultra/gemini-helium:medium"
          ];
          judge = [
            "google-ai-ultra/gemini-3.5-flash-lite:low"
            "google-ai-ultra/gemini-helium:low"
          ];
          tiny = [
            "google-ai-ultra/gemini-3.5-flash-lite:low"
            "google-ai-ultra/gemini-helium:low"
            "local/lfm2.5-230m"
          ];
          web = [
            "web/exa"
            "web/perplexity"
            "web/parallel"
            "web/duckduckgo"
          ];
        }
      else
        {
          default = [
            "litellm/gemini-4-neon:high"
            "litellm/gpt-6.2-sol:high"
            "litellm/gemini-helium:high"
          ];
          plan = [
            "litellm/gemini-4-carbon:high"
            "litellm/gpt-6.3-astra:xhigh"
            "litellm/gemini-4-neon:xhigh"
          ];
          slow = [
            "litellm/gpt-6.3-astra:xhigh"
            "litellm/gemini-4-neon:xhigh"
            "litellm/gemini-4-carbon:high"
          ];
          advisor = [
            "litellm/gemini-helium:medium"
            "litellm/gpt-6.2-sol:medium"
            "litellm/gpt-6.1-terra:low"
          ];
          "litellm/gpt-6.3-astra:high" = [
            "litellm/gemini-4-carbon:high"
            "litellm/gpt-6.2-sol:high"
          ];
          task = [
            "litellm/gpt-6.2-sol:auto"
            "litellm/gemini-helium:auto"
          ];
          smol = [
            "litellm/gemini-helium:medium"
            "litellm/gpt-6-luna:low"
          ];
          vision = [
            "litellm/gemini-4-neon:medium"
            "litellm/gpt-6.1-terra:medium"
          ];
          judge = [
            "litellm/gpt-6.1-terra:low"
            "litellm/gpt-6-luna:low"
          ];
          tiny = [
            "litellm/gpt-6-luna:low"
            "litellm/gemini-helium:low"
            "local/lfm2.5-230m"
          ];
          web = [
            "web/exa"
            "web/perplexity"
            "web/parallel"
            "web/duckduckgo"
          ];
        };
  }
  // lib.optionalAttrs appearance.isGruvbox {
    theme = {
      dark = "gruvbox-dark";
      light = "gruvbox-light";
    };
  };

  desiredMcp = {
    nixos = {
      type = "stdio";
      command = lib.getExe config.my.agentHarness.mcpNixos;
      args = [ ];
    };
    context7 = {
      type = "http";
      url = "https://mcp.context7.com/mcp";
    };
  }
  // lib.optionalAttrs isLinux {
    tyler = {
      type = "stdio";
      command = "${config.home.homeDirectory}/.local/bin/tyler-browser-mcp";
      args = [ "--async-approvals" ];
    };
  }
  // lib.optionalAttrs (!personalOnly) {
    atlassian = {
      type = "http";
      url = "https://mcp.atlassian.com/v2/mcp";
    };
  };

  desiredConfigFile = pkgs.writeText "omp-config.desired.json" (builtins.toJSON desiredConfig);
  desiredMcpFile = pkgs.writeText "omp-mcp.desired.json" (builtins.toJSON desiredMcp);
  extraProviders = lib.optionalAttrs hasLocalDecision {
    local-decision = {
      api = "typesafe";
      apiKey = "local";
      baseUrl = "http://127.0.0.1:8090";
      models = [
        {
          id = "d1-2b";
          name = "LiquidAI d1-2B Local (TypeSafe API)";
          api = "typesafe";
          kind = "judge";
          input = [
            "text"
            "image"
          ];
          imageInputDecoder = "stb";
          reasoning = false;
          supportsTools = false;
          contextWindow = 16384;
          cost = {
            input = 0;
            output = 0;
            cacheRead = 0;
            cacheWrite = 0;
          };
        }
      ];
    };
  };
  extraProvidersFile = pkgs.writeText "omp-extra-providers.desired.json" (
    builtins.toJSON extraProviders
  );
in
{
  my.agentHarness.ompMcp = if enabled then desiredMcp else { };
  my.agentHarness.ompSkillCustomDirs =
    if enabled then desiredConfig.skills.customDirectories else [ ];
  my.agentHarness.ompConfig = if enabled then desiredConfig else { };

  assertions = lib.optionals (enabled && !allowLiteLLM) [
    {
      assertion =
        let
          cfgJson = lib.toLower (builtins.toJSON desiredConfig);
        in
        !(lib.hasInfix "litellm/" cfgJson) && !(lib.hasInfix "webai" cfgJson);
      message = "Non-work host ${hostName} must not configure LiteLLM or WebAI models in OMP.";
    }
  ];

  home.packages = lib.optionals enabled (
    [
      omp
      piOutlineTsp
    ]
    ++ lib.optional isLinux piElevateAskpass
  );

  home.file = lib.mkIf enabled (
    {
      ".local/bin/omp".source = lib.getExe omp;
      # Task subagents also receive RULES.md, but not AGENTS.md.
      ".omp/agent/RULES.md".text =
        let
          sharedRules = import ./shared-agent-rules.nix;
        in
        ''
          ${sharedRules.core}
          - Prefer OMP's native tools (`read` for files/directories/static URLs/`ssh://`, `glob`, `grep`, `edit`, `write`, `web_search`) and `bash` Tool Commands (`lsp`, `ast_grep`, `ast_edit`, `github`) over external duplicates.

          ${sharedRules.codegraph}
        ''
        + lib.optionalString isLinux (import ./browser-instructions.nix);
      ".omp/agent/extensions/gpg-unlock".source = ompGpgUnlockExtension;
      ".omp/agent/extensions/tern-hud".source = ./omp-extensions/tern-hud;
      ".omp/agent/extensions/outline".source = ompOutlineExtension;
      ".omp/agent/extensions/orchestrator".source = ompOrchestratorExtension;
      ".omp/agent/rules".source = ./omp-rules;
      ".omp/agent/lsp.json".text = builtins.toJSON {
        servers.typescript-native.command = "${pkgs.typescript}/bin/tsc";
      };
    }
    // lib.optionalAttrs isLinux {
      ".omp/agent/extensions/elevate".source = ompElevateExtension;
    }
    // lib.optionalAttrs appearance.isGruvbox {
      ".omp/agent/themes/gruvbox-dark.json".text = builtins.toJSON (gruvboxTheme "dark");
      ".omp/agent/themes/gruvbox-light.json".text = builtins.toJSON (gruvboxTheme "light");
    }
  );

  home.activation = lib.mkIf enabled {
    ompModels =
      lib.hm.dag.entryBetween ([ "configureT3Code" ] ++ lib.optional isLinux "reloadSystemd")
        [ "piModels" ]
        ''
          models_dir="${config.home.homeDirectory}/.omp/agent"
          if [[ ! -e "$models_dir/models.yaml" && ! -L "$models_dir/models.yaml" ]]; then
            run ${lib.getExe (pkgs.callPackage ../../pkgs/hm-activation-stamp.nix { })} \
              --stamp ${lib.escapeShellArg "${config.xdg.stateHome}/hm-stamps/omp-models.sha256"} \
              --store ${./omp-configure.py} \
              --store ${extraProvidersFile} \
              --file ${lib.escapeShellArg "${config.home.homeDirectory}/.pi/agent/models.json"} \
              --file ${lib.escapeShellArg "${config.home.homeDirectory}/.omp/agent/models.yml"} \
              --file ${lib.escapeShellArg "${config.xdg.stateHome}/omp/models-managed-state.json"} \
              -- ${lib.getExe python} ${./omp-configure.py} \
              --pi-models-file ${lib.escapeShellArg "${config.home.homeDirectory}/.pi/agent/models.json"} \
              --omp-models-file ${lib.escapeShellArg "${config.home.homeDirectory}/.omp/agent/models.yml"} \
              --models-receipt-file ${lib.escapeShellArg "${config.xdg.stateHome}/omp/models-managed-state.json"} \
              --extra-providers-file ${extraProvidersFile} \
              ${lib.optionalString (!allowLiteLLM) "--forbid-provider litellm"}
          ${lib.optionalString (!allowLiteLLM) ''
            elif [[ -f "$models_dir/models.yaml" ]]; then
              run ${lib.getExe python} ${./omp-configure.py} \
                --purge-models-file "$models_dir/models.yaml" \
                --forbid-provider litellm
          ''}
          fi
        '';

    ompConfig =
      lib.hm.dag.entryBetween ([ "configureT3Code" ] ++ lib.optional isLinux "reloadSystemd")
        [ "writeBoundary" ]
        ''
          run ${lib.getExe (pkgs.callPackage ../../pkgs/hm-activation-stamp.nix { })} \
            --stamp ${lib.escapeShellArg "${config.xdg.stateHome}/hm-stamps/omp-config.sha256"} \
            --store ${desiredConfigFile} \
            --store ${desiredMcpFile} \
            --file ${lib.escapeShellArg "${config.home.homeDirectory}/.omp/agent/config.yml"} \
            --file ${lib.escapeShellArg "${config.home.homeDirectory}/.omp/agent/mcp.json"} \
            --file ${lib.escapeShellArg "${config.xdg.stateHome}/omp/managed-state.json"} \
            -- ${lib.getExe python} ${./omp-configure.py} \
            --desired-config ${desiredConfigFile} \
            --desired-mcp ${desiredMcpFile} \
            --config-file ${lib.escapeShellArg "${config.home.homeDirectory}/.omp/agent/config.yml"} \
            --mcp-file ${lib.escapeShellArg "${config.home.homeDirectory}/.omp/agent/mcp.json"} \
            --receipt-file ${lib.escapeShellArg "${config.xdg.stateHome}/omp/managed-state.json"}
        '';
  };
}
