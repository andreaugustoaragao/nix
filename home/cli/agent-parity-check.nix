{
  pkgs,
  vmHome,
  workstationHome,
  workerHome,
  darwinHome,
}:
let
  inherit (pkgs) lib;
  explicitSkill = import ./explicit-skill.nix { inherit lib pkgs; };
  antigravityParity = import ./antigravity-skills-parity.nix {
    inherit
      pkgs
      vmHome
      workstationHome
      workerHome
      darwinHome
      ;
  };
  homes = [
    vmHome
    workstationHome
    workerHome
  ];
  skills = builtins.attrNames (
    lib.filterAttrs (_: kind: kind == "directory") (builtins.readDir ./portable-skills)
  );
  inherit (explicitSkill) roots;
  # Tool-routing skills that agents should discover and load automatically.
  # Every other skill under ~/.agents/skills and ~/.cursor/skills must be
  # explicit-only (disable-model-invocation: true, allow_implicit_invocation: false).
  ambientSkills = [
    "chat-send"
    "email-send"
    "gws"
    "herdr-core"
    "rex"
    "terminal-host"
    "tyler-browser"
    "vault-companion"
    "yt-summarize"
  ];
  # Realize the skill-metadata check against the home matching this build platform
  # so `checks.<system>.agent-desktop-parity` runs locally without a cross-arch builder
  # (cross-host skill parity is already proven by the assertions below).
  nativeSkillHome =
    if pkgs.stdenv.hostPlatform.system == "x86_64-linux" then
      workstationHome
    else if pkgs.stdenv.hostPlatform.system == "aarch64-linux" then
      vmHome
    else
      darwinHome;
  nativeSkillEntries = lib.mapAttrsToList (path: file: "${path}=${file.source}") (
    lib.filterAttrs (
      path: _: lib.any (root: lib.hasPrefix "${root}/" path) roots
    ) nativeSkillHome.home.file
  );
  hasPackage = home: pname: findPackage home pname != null;
  hasMcpNixosOnce =
    home:
    (lib.count (p: (p.name or "") == "mcp-nixos" || (p.pname or "") == "mcp-nixos") home.home.packages)
    == 1;
  darwinCodex = codexTemplate darwinHome;
  hasTylerText = text: builtins.match ".*([Tt]yler|tyler_help|tyler_vault).*" text != null;
  hasPiRsText = text: builtins.match ".*pi-rs.*" text != null;
  hasPortableSkills =
    home:
    lib.all (
      name:
      let
        sources = map (root: home.home.file."${root}/${name}".source or null) roots;
        source = builtins.head sources;
      in
      source != null && lib.all (other: other == source) sources
    ) skills;
  normalize =
    value:
    lib.concatStrings (
      lib.filter builtins.isString (builtins.split "/nix/store/[a-z0-9]{32}-" (builtins.toJSON value))
    );
  same = project: lib.all (home: normalize (project home) == normalize (project vmHome)) homes;
  workHomes = [
    vmHome
    workerHome
  ];
  sameWork =
    project: lib.all (home: normalize (project home) == normalize (project vmHome)) workHomes;
  managedFiles =
    home:
    lib.mapAttrs (_: file: { inherit (file) source text executable; }) (
      lib.filterAttrs (
        path: _:
        !(builtins.elem path [
          ".agents/skills/vault-companion"
          ".cursor/skills/vault-companion"
          ".agents/skills/avaya-infinity-video"
          ".cursor/skills/avaya-infinity-video"
          ".pi/agent/extensions/orchestrator"
        ])
        && lib.any (prefix: lib.hasPrefix prefix path) [
          ".agents/skills/"
          ".cursor/skills/"
          ".pi/agent/agents/"
          ".pi/agent/extensions/"
          ".pi/agent/skills/"
          ".pi/agent/themes/"
          ".codex/AGENTS.md"
          ".pi/agent/AGENTS.md"
          ".omp/agent/themes/"
          ".omp/agent/AGENTS.md"
          ".omp/agent/RULES.md"
          ".omp/agent/rules/"
          ".omp/agent/extensions/gpg-unlock"
          ".omp/agent/extensions/tyler-vault"
        ]
      ) home.home.file
    );
  cloudProviders = home: builtins.removeAttrs home.services.piModels.providers [ "llama-cpp" ];
  codexTemplate =
    home: builtins.fromTOML (builtins.unsafeDiscardStringContext home.my.agentHarness.codexTemplate);
  codex =
    home:
    let
      template = codexTemplate home;
    in
    builtins.removeAttrs template [ "model" ]
    // {
      model_providers = builtins.removeAttrs (template.model_providers or { }) [
        "openai-sops"
        "chatgpt-retry"
        "litellm"
      ];
      mcp_servers = builtins.removeAttrs template.mcp_servers [ "shared_vault" ];
    };
  versions =
    home:
    map (package: { inherit (package) pname version; }) (
      lib.filter (
        package:
        builtins.elem (package.pname or "") [
          "codex"
          "pi"
          "pi-coding-agent"
          "herdr-core"
          "herdr-agent-preview"
          "omp"
        ]
      ) home.home.packages
    );
  findPackage =
    home: pname: lib.findFirst (package: (package.pname or "") == pname) null home.home.packages;
  desktopHomes = [
    vmHome
    workstationHome
  ];
  t3Homes = [
    vmHome
    workstationHome
    darwinHome
  ];
  t3SharedSettings =
    home:
    builtins.removeAttrs home.my.t3code.settings [
      "providerInstances"
      "addProjectBaseDirectory"
    ];
  t3SharedProviders =
    home:
    builtins.removeAttrs home.my.t3code.settings.providerInstances [
      "antigravity"
      "orchestrator-personal"
      "orchestrator-work"
      "pi"
      "codex"
      "omp"
      "pi-local"
      "cursor"
    ];
  hasNoCursorModel =
    cfg:
    !(lib.hasInfix "cursor/" (
      builtins.toJSON {
        inherit (cfg) modelRoles;
        agentModelOverrides = cfg.task.agentModelOverrides or { };
        fallbackChains = cfg.retry.fallbackChains or { };
      }
    ));
  hasNoWorkstationLiteLLMOrWebAI =
    let
      wsOmp = workstationHome.my.agentHarness.ompConfig or { };
      wsOmpText = lib.toLower (builtins.toJSON wsOmp);
      wsT3Providers = lib.toLower (builtins.toJSON workstationHome.my.t3code.settings.providerInstances);
      wsCodexText = lib.toLower workstationHome.my.agentHarness.codexTemplate;
      wsFish = lib.toLower (
        lib.concatStringsSep "\n" [
          (workstationHome.programs.fish.shellInit or "")
          (workstationHome.programs.fish.loginShellInit or "")
          (workstationHome.programs.fish.interactiveShellInit or "")
        ]
      );
      wsZsh = lib.toLower (
        lib.concatStringsSep "\n" [
          (workstationHome.programs.zsh.envExtra or "")
          (workstationHome.programs.zsh.profileExtra or "")
          (workstationHome.programs.zsh.initContent or "")
        ]
      );
      wsBash = lib.toLower (
        lib.concatStringsSep "\n" [
          (workstationHome.programs.bash.initExtra or "")
          (workstationHome.programs.bash.bashrcExtra or "")
        ]
      );
      wsSessionVars = lib.toLower (builtins.toJSON (workstationHome.home.sessionVariables or { }));
      wsReviewTpl = lib.toLower (
        workstationHome.xdg.configFile."herdr-core/templates/dev-review.md".text or ""
      );
      noTok = s: !(lib.hasInfix "litellm" s) && !(lib.hasInfix "webai" s);
    in
    !(workstationHome.services.piModels.providers ? litellm)
    && !(workstationHome.services.piModels.baseUrlSubstitutions ? "@@LITELLM_BASE_URL@@")
    && workstationHome.services.piModels.defaultModel == "llama-cpp/local-default"
    && workstationHome.services.piModels.enabledModels == [ "llama-cpp/local-default" ]
    && !(lib.any (lib.hasPrefix "litellm/") (
      builtins.attrNames workstationHome.services.piModels.modelThinkingLevels
    ))
    && !(workstationHome.home.file ? ".pi/agent/extensions/orchestrator")
    && !(workstationHome.systemd.user.services or { } ? pi-orchestrator-scorecard)
    && !(workstationHome.systemd.user.timers or { } ? pi-orchestrator-scorecard)
    && !(workstationHome.home.file ? ".local/bin/codex-webai")
    && !(workstationHome.my.t3code.settings.providerInstances ? pi)
    && noTok wsOmpText
    && noTok wsT3Providers
    && noTok wsCodexText
    && noTok wsFish
    && noTok wsZsh
    && noTok wsBash
    && noTok wsSessionVars
    && noTok wsReviewTpl;
  hasNoClaudeOrAnthropic =
    home:
    let
      badName = s: lib.hasInfix "claude" (lib.toLower s) || lib.hasInfix "anthropic" (lib.toLower s);
      ompCfg = home.my.agentHarness.ompConfig or { };
      ompText = lib.toLower (
        builtins.toJSON {
          modelRoles = ompCfg.modelRoles or { };
          agentModelOverrides = ompCfg.task.agentModelOverrides or { };
          fallbackChains = ompCfg.retry.fallbackChains or { };
        }
      );
    in
    lib.all (p: !(badName (p.pname or p.name or ""))) home.home.packages
    && lib.all (name: !(badName name)) (builtins.attrNames home.services.piModels.providers)
    && !(lib.hasInfix "anthropic/" ompText)
    && !(lib.hasInfix "claude" ompText);
  t3ServiceContract =
    home:
    let
      svc = home.systemd.user.services.t3code.Service;
    in
    {
      inherit (svc)
        Type
        Environment
        KillMode
        OOMPolicy
        Restart
        RestartSec
        ;
      wantedBy = home.systemd.user.services.t3code.Install.WantedBy;
    };
  sameT3 = project: lib.all (home: normalize (project home) == normalize (project vmHome)) t3Homes;
  grok = home: findPackage home "grok-build-tui";
  grokDesktop = home: findPackage home "grok-build-desktop";
  hasGrok =
    home:
    grok home != null
    && grokDesktop home != null
    && findPackage home "cursor-agent" == null
    && findPackage home "cursor" == null
    && lib.all (name: home.home.file.".local/bin/${name}".source == lib.getExe (grok home)) [
      "grok"
      "agent"
      "cursor-agent"
    ];
in
assert lib.assertMsg (lib.all hasPortableSkills homes)
  "Every development host and worker must mirror the same portable skill sources into both discovery roots.";
assert lib.assertMsg (same managedFiles)
  "VM, workstation and worker must have identical managed skills, instructions and Pi extensions.";
assert lib.assertMsg
  (lib.all (
    home:
    let
      hasCompanion =
        builtins.hasAttr ".agents/skills/vault-companion" home.home.file
        && builtins.hasAttr ".cursor/skills/vault-companion" home.home.file;
      hasAnyCompanion =
        builtins.hasAttr ".agents/skills/vault-companion" home.home.file
        || builtins.hasAttr ".cursor/skills/vault-companion" home.home.file;
    in
    if (home.my.vaultV2.enable or false) then hasCompanion else !hasAnyCompanion
  ) homes)
  "vault-companion must be installed under both .agents/skills and .cursor/skills iff my.vaultV2.enable.";
assert lib.assertMsg (same versions)
  "VM, workstation and worker must pin identical shared agent and Herdr core versions.";
assert lib.assertMsg (
  lib.all hasGrok desktopHomes
  && (grok vmHome).version == (grok workstationHome).version
  && (grokDesktop vmHome).version == (grokDesktop workstationHome).version
  && findPackage workerHome "cursor-agent" != null
  && grok workerHome == null
) "Both desktop hosts use the same Grok Build release, and the worker uses Cursor CLI.";
assert lib.assertMsg (lib.all (
  home: (codexTemplate home).model_provider == "openai"
) homes) "Every host must default to the native OpenAI Codex provider.";
assert lib.assertMsg
  (
    (codexTemplate vmHome).model == "gpt-6.2-sol"
    && (codexTemplate workstationHome).model == "gpt-6.2-sol"
    && (codexTemplate darwinHome).model == "gpt-6.2-sol"
    && !((codexTemplate workstationHome).model_providers or { } ? openai-sops)
    && ((codexTemplate vmHome).model_providers ? openai-sops)
    && (codexTemplate vmHome).model_provider == "openai"
    && (codexTemplate darwinHome).model_provider == "openai"
  )
  "All desktop hosts use Codex model gpt-6.2-sol; only work hosts retain openai-sops and corporate OpenAI direct.";
assert lib.assertMsg (
  ((codexTemplate workerHome).model_providers.chatgpt-retry or null) == {
    name = "ChatGPT";
    base_url = "https://chatgpt.com/backend-api/codex";
    requires_openai_auth = true;
    request_max_retries = 100;
    stream_max_retries = 100;
  }
  && lib.all (home: !((codexTemplate home).model_providers or { } ? chatgpt-retry)) [
    vmHome
    workstationHome
  ]
) "Only the worker retains the exact legacy Codex provider for migrated session resumes.";
assert lib.assertMsg
  (
    !((codexTemplate workstationHome).model_providers or { } ? litellm)
    && !(workstationHome.home.file ? ".local/bin/codex-webai")
    && (codexTemplate vmHome).model_providers ? litellm
    && (codexTemplate darwinHome).model_providers ? litellm
    && vmHome.home.file ? ".local/bin/codex-webai"
    && darwinHome.home.file ? ".local/bin/codex-webai"
  )
  "Only work hosts (and worker) retain Codex litellm provider and codex-webai; workstation must omit both.";
assert lib.assertMsg (same codex)
  "VM, workstation and worker must share Codex defaults, MCP and hooks.";
assert lib.assertMsg (lib.all (
  home:
  hasMcpNixosOnce home
  && (codexTemplate home).mcp_servers.nixos.command == lib.getExe home.my.agentHarness.mcpNixos
) homes) "All parity hosts must install and use one CA-aware mcp-nixos launcher.";
assert lib.assertMsg
  (
    same (home: home.my.agentHarness.cursorHooks)
    && lib.all (home: home.my.agentHarness.cursorHooks.hooks == { }) (homes ++ [ darwinHome ])
    && lib.all (
      home:
      !(hasPiRsText home.home.file.".codex/AGENTS.md".text)
      && !(hasPiRsText home.home.file.".omp/agent/RULES.md".text)
      && (
        !(home.home.file ? ".grok/rules/nix-code-tools.md")
        || !(hasPiRsText home.home.file.".grok/rules/nix-code-tools.md".text)
      )
    ) (homes ++ [ darwinHome ])
  )
  "pi-rs hooks and instructions must stay scoped strictly to Pi (omitted from Codex, Cursor, Grok Build, and OMP).";
assert lib.assertMsg (
  sameWork cloudProviders && sameWork (home: home.services.piModels.defaultModel)
) "VM and worker must share cloud models and defaults.";
assert lib.assertMsg (
  !(workstationHome.home.file ? ".pi/agent/extensions/orchestrator")
  && vmHome.home.file ? ".pi/agent/extensions/orchestrator"
  && workerHome.home.file ? ".pi/agent/extensions/orchestrator"
  && darwinHome.home.file ? ".pi/agent/extensions/orchestrator"
) "Only work hosts (and worker) install the LiteLLM-backed Pi orchestrator extension.";
assert lib.assertMsg hasNoWorkstationLiteLLMOrWebAI
  "workstation must have zero LiteLLM or WebAI configuration across Pi, OMP, Codex, T3 Code, shells, and Herdr templates.";
assert lib.assertMsg (lib.all hasNoClaudeOrAnthropic (
  homes ++ [ darwinHome ]
)) "No host may install Claude/Anthropic packages, Pi providers, or OMP model references.";
assert lib.assertMsg (lib.all
  (
    home:
    let
      inherit (home.services.piModels) defaultModel enabledModels;
    in
    (defaultModel == null || !(lib.hasPrefix "anthropic/" defaultModel))
    && lib.all (scope: !(lib.hasPrefix "anthropic/" scope)) enabledModels
  )
  (homes ++ [ darwinHome ])
) "Pi model scopes and defaults must not reference retired anthropic/* entries.";
assert lib.assertMsg (lib.all
  (
    home:
    home.services.piModels.defaultModel == "pi/orchestrator"
    && home.services.piModels.modelThinkingLevels."pi/orchestrator" == "medium"
    && home.services.piModels.modelThinkingLevels."litellm/gemini-4-neon" == "medium"
    &&
      lib.hasPrefix "${home.my.agentHarness.piManagedExtensions}/"
        home.home.file.".pi/agent/extensions/lsp.ts".source
    &&
      home.home.file.".pi/agent/extensions/lib/lifecycle.ts".source
      == "${home.my.agentHarness.piManagedExtensions}/lib/lifecycle.ts"
  )
  workHomes
) "Full work Pi uses the medium-thinking WebAI default and one co-located lifecycle bundle.";
assert lib.assertMsg (
  normalize vmHome.xdg.configFile."herdr-app/layouts/main-flat.json".source
  == normalize workstationHome.xdg.configFile."herdr-app/layouts/main-flat.json".source
) "Both desktop hosts must install the same custom Herdr layout.";
assert lib.assertMsg (lib.all (
  home:
  let
    piPkg = lib.findFirst (p: (p.pname or p.name or "") == "pi-coding-agent") null home.home.packages;
    piTaskPkg = lib.findFirst (p: (p.name or "") == "pi-task") null home.home.packages;
  in
  piPkg != null
  && piTaskPkg != null
  && (home.home.file.".local/bin/pi".source or null) == "${piPkg}/bin/pi"
  && (home.home.file.".local/bin/pi-task".source or null) == lib.getExe piTaskPkg
) homes) "VM, workstation and worker must expose full pi and wrapped pi-task.";
assert lib.assertMsg (lib.all (
  home:
  let
    ompPkg = lib.findFirst (p: (p.pname or p.name or "") == "omp") null home.home.packages;
  in
  ompPkg != null && (home.home.file.".local/bin/omp".source or null) == lib.getExe ompPkg
) homes) "VM, workstation and worker must install and expose omp.";
assert lib.assertMsg
  (lib.all (
    home:
    builtins.hasAttr ".agents/skills/pocock" home.home.file
    && builtins.hasAttr ".agents/skills/pstack" home.home.file
    && builtins.hasAttr ".agents/skills/rex" home.home.file
    && builtins.hasAttr ".cursor/skills/rex" home.home.file
    && builtins.hasAttr ".agents/skills/graphify" home.home.file
    && builtins.hasAttr ".cursor/skills/graphify" home.home.file
    && builtins.hasAttr ".agents/skills/unslop-ui" home.home.file
    && builtins.hasAttr ".cursor/skills/unslop-ui" home.home.file
    && builtins.hasAttr ".agents/skills/inference-optimisation" home.home.file
    && builtins.hasAttr ".cursor/skills/inference-optimisation" home.home.file
    && builtins.hasAttr ".agents/skills/modern-web-guidance" home.home.file
    && builtins.hasAttr ".cursor/skills/modern-web-guidance" home.home.file
    && (
      lib.findFirst (p: (p.pname or p.name or "") == "modern-web-guidance") null home.home.packages
      != null
    )
    && builtins.hasAttr ".cursor/skills/grill-with-docs" home.home.file
    && builtins.hasAttr ".cursor/skills/pocock-tdd" home.home.file
    && builtins.hasAttr ".cursor/skills/pocock-teach" home.home.file
  ) homes)
  "VM, workstation and worker must install Pocock, pstack, Rex, graphify, unslop-ui, inference-optimisation, and modern-web-guidance skills.";
assert lib.assertMsg
  (
    lib.all (
      home:
      builtins.hasAttr ".agents/skills/avaya-infinity-video" home.home.file
      && builtins.hasAttr ".cursor/skills/avaya-infinity-video" home.home.file
      &&
        lib.all (cmd: lib.findFirst (p: (p.pname or p.name or "") == cmd) null home.home.packages != null)
          [
            "avaya-infinity-video-mix-audio"
            "avaya-infinity-video-preflight"
            "avaya-infinity-video-render"
            "avaya-infinity-video-render-fast"
          ]
    ) desktopHomes
    && !(builtins.hasAttr ".agents/skills/avaya-infinity-video" workerHome.home.file)
    && !(builtins.hasAttr ".cursor/skills/avaya-infinity-video" workerHome.home.file)
  )
  "Desktop hosts must install avaya-infinity-video with all runtime wrappers; worker omits both skill and runtime.";
assert lib.assertMsg
  (
    !(darwinCodex.mcp_servers ? tyler)
    && !(darwinHome.my.agentHarness.ompMcp ? tyler)
    && !(darwinHome.my.agentHarness.cursorMcp ? tyler)
    && !(darwinHome.home.activation ? tylerBrowserMcp)
    && lib.all (path: !(darwinHome.home.file ? ${path})) [
      ".local/bin/tyler-browser-mcp"
      ".local/bin/tyler-vault-mcp"
      ".agents/skills/tyler-browser"
      ".cursor/skills/tyler-browser"
      ".agents/skills/gws"
      ".cursor/skills/gws"
      ".agents/skills/email-send"
      ".cursor/skills/email-send"
      ".agents/skills/chat-send"
      ".pi/agent/extensions/elevate"
      ".omp/agent/extensions/elevate"
      ".pi/agent/extensions/tyler-vault"
      ".omp/agent/extensions/tyler-vault"
      ".gemini/config/plugins/tyler-vault-guard"
      ".pi/agent/skills/explore-frontend/SKILL.md"
    ]
    && lib.all (pname: !(hasPackage darwinHome pname)) [
      "tyler"
      "tyler-browser-mcp"
      "tyler-vault-pair"
      "pi-elevate-askpass"
    ]
    && !(hasTylerText darwinHome.home.file.".codex/AGENTS.md".text)
    && !(hasTylerText darwinHome.home.file.".pi/agent/AGENTS.md".text)
    && !(hasTylerText darwinHome.home.file.".omp/agent/RULES.md".text)
    && hasPortableSkills darwinHome
    && hasMcpNixosOnce darwinHome
    && darwinCodex.mcp_servers.nixos.command == lib.getExe darwinHome.my.agentHarness.mcpNixos
    && darwinHome.my.agentHarness.ompMcp.nixos.command == lib.getExe darwinHome.my.agentHarness.mcpNixos
    && (darwinHome.home.file ? ".local/bin/omp")
    && (darwinHome.home.file ? ".local/bin/pi")
    && (darwinHome.home.file ? ".local/bin/pi-task")
  )
  "mac-work must omit Linux-only Tyler, elevate, and GWS broker wiring while keeping shared cross-platform skills and launchers.";
assert lib.assertMsg
  (
    lib.all (home: home.my.t3code.enable) t3Homes
    && !(workerHome.my.t3code.enable or false)
    && findPackage workerHome "t3code" == null
    && lib.all (home: findPackage home "t3code" != null) desktopHomes
    && findPackage darwinHome "t3code-cli" != null
    && (
      lib.findFirst (p: (p.pname or p.name or "") == "t3code-desktop") null darwinHome.home.packages
      != null
    )
    && (darwinHome.home.activation ? installT3CodeApp)
    && sameT3 (home: home.my.t3code.version)
    && sameT3 (home: home.my.t3code.themeId)
    && sameT3 (home: home.my.t3code.theme)
    && workstationHome.my.t3code.themeId == "gruvbox-custom"
    && workstationHome.my.t3code.settings.defaultTheme == "gruvbox-custom"
    && workstationHome.my.t3code.settings.defaultThreadEnvMode == "local"
    && vmHome.my.t3code.settings.defaultThreadEnvMode == "local"
    && darwinHome.my.t3code.settings.defaultThreadEnvMode == "local"
    && workstationHome.my.t3code.settings.threadGroupsEnabled == true
    && workstationHome.my.t3code.settings.backgroundCompactionEnabled == true
    && workstationHome.my.t3code.clientSettings.boringSidebarEnabled == false
    && workstationHome.my.t3code.clientSettings.boringSidebarMultilineRows == false
    && workstationHome.my.t3code.clientSettings.sidebarThreadGroupTint == true
    && workstationHome.my.t3code.clientSettings.sidebarWorkingShelfEnabled == true
    && workstationHome.my.t3code.clientSettings.proactivePanelsEnabled == true
    && workstationHome.my.t3code.clientSettings.sharedPanelWidth == true
    && workstationHome.my.t3code.clientSettings.broadcastMode == true
    && workstationHome.my.t3code.clientSettings.inAppNotificationsEnabled == false
    && workstationHome.my.t3code.clientSettings.persistComposerContextStrip == false
    && workstationHome.my.t3code.clientSettings.labsWarningAccepted == true
    && lib.hasInfix "themes/gruvbox-system.json" (
      builtins.unsafeDiscardStringContext workstationHome.home.activation.configureT3Code.data
    )
    && lib.hasInfix "themes/gruvbox-custom.json" (
      builtins.unsafeDiscardStringContext workstationHome.home.activation.configureT3Code.data
    )
    && lib.hasInfix "icons/pods" (
      builtins.unsafeDiscardStringContext workstationHome.home.activation.configureT3Code.data
    )
    && !(lib.hasInfix "icons/pods" (
      builtins.unsafeDiscardStringContext vmHome.home.activation.configureT3Code.data
    ))
    && !(lib.hasInfix "icons/pods" (
      builtins.unsafeDiscardStringContext darwinHome.home.activation.configureT3Code.data
    ))
    && lib.hasInfix "icons/projects" (
      builtins.unsafeDiscardStringContext workstationHome.home.activation.configureT3Code.data
    )
    &&
      lib.all
        (
          name:
          lib.hasInfix "${name}.svg" (
            builtins.unsafeDiscardStringContext workstationHome.home.activation.configureT3Code.data
          )
        )
        [
          "cofre"
          "folio"
          "gridshot"
          "mimidoku"
          "mimikoban"
          "tyler"
          "vereda"
          "vitals"
        ]
    && !(lib.hasInfix "icons/projects" (
      builtins.unsafeDiscardStringContext vmHome.home.activation.configureT3Code.data
    ))
    && !(lib.hasInfix "icons/projects" (
      builtins.unsafeDiscardStringContext darwinHome.home.activation.configureT3Code.data
    ))
    && lib.hasInfix "\"tyler-vault-guard\"" (
      builtins.unsafeDiscardStringContext workstationHome.home.activation.configureT3Code.data
    )
    && lib.hasInfix "\"t3-question-notify\"" (
      builtins.unsafeDiscardStringContext workstationHome.home.activation.configureT3Code.data
    )
    && !(lib.hasInfix "\"t3-question-notify\"" (
      builtins.unsafeDiscardStringContext vmHome.home.activation.configureT3Code.data
    ))
    && !(lib.hasInfix "\"t3-question-notify\"" (
      builtins.unsafeDiscardStringContext darwinHome.home.activation.configureT3Code.data
    ))
    && sameT3 (home: home.my.t3code.clientSettings)
    && sameT3 (home: home.my.t3code.desktopSettings)
    && vmHome.my.t3code.desktopSettings.localEnvironmentEnabled == false
    && sameT3 t3SharedSettings
    && vmHome.my.t3code.settings.addProjectBaseDirectory == "/home/aragao/projects/work"
    && darwinHome.my.t3code.settings.addProjectBaseDirectory == "/Users/aragao/projects/work"
    && workstationHome.my.t3code.settings.addProjectBaseDirectory == "/home/aragao/projects"
    && vmHome.my.t3code.orchestratorSkills == [ "orchestrate-work" ]
    && darwinHome.my.t3code.orchestratorSkills == [ "orchestrate-work" ]
    && workstationHome.my.t3code.orchestratorSkills == [ "orchestrate-personal" ]
    && normalize (t3SharedProviders vmHome) == normalize (t3SharedProviders workstationHome)
    && (workstationHome.my.t3code.settings.providerInstances ? antigravity)
    && (workstationHome.my.t3code.settings.providerInstances ? orchestrator-personal)
    &&
      workstationHome.my.t3code.settings.providerInstances.orchestrator-personal.displayName
      == "Personal Orchestrator (Antigravity)"
    &&
      workstationHome.my.t3code.settings.providerInstances.antigravity.displayName
      == "Antigravity (Google AI)"
    && workstationHome.my.t3code.settings.providerInstances.omp.displayName == "OMP (Google AI Ultra)"
    &&
      workstationHome.my.t3code.settings.providerInstances.pi-local.displayName == "Pi (Local · Muse 30B)"
    && !(workstationHome.my.t3code.settings.providerInstances ? orchestrator-work)
    && !(workstationHome.my.t3code.settings.providerInstances ? pi)
    && workstationHome.my.t3code.settings.providerInstances.codex.enabled == false
    && workstationHome.my.t3code.settings.providerInstances.codex.displayName == "Codex (Disabled)"
    && workstationHome.my.t3code.settings.providerInstances.cursor.enabled == true
    &&
      workstationHome.my.t3code.settings.providerInstances.cursor.displayName == "Grok Build (Personal)"
    && workstationHome.my.t3code.settings.providerInstances.claudeAgent.enabled == false
    && !(vmHome.my.t3code.settings.providerInstances ? antigravity)
    && !(vmHome.my.t3code.settings.providerInstances ? orchestrator-personal)
    && (vmHome.my.t3code.settings.providerInstances ? orchestrator-work)
    &&
      vmHome.my.t3code.settings.providerInstances.orchestrator-work.displayName
      == "Work Orchestrator (OMP · LiteLLM)"
    && vmHome.my.t3code.settings.providerInstances.omp.displayName == "OMP (LiteLLM)"
    && vmHome.my.t3code.settings.providerInstances.pi.displayName == "Pi (LiteLLM)"
    && vmHome.my.t3code.settings.providerInstances.codex.displayName == "Codex (Corporate OpenAI)"
    && vmHome.my.t3code.settings.providerInstances.pi-local.displayName == "Pi (Local · Qwen 35B)"
    && vmHome.my.t3code.settings.providerInstances.pi.enabled == true
    && vmHome.my.t3code.settings.providerInstances.codex.enabled == true
    && vmHome.my.t3code.settings.providerInstances.cursor.enabled == true
    && vmHome.my.t3code.settings.providerInstances.cursor.displayName == "Grok Build (Corporate)"
    && vmHome.my.t3code.settings.providerInstances.claudeAgent.enabled == false
    && !(darwinHome.my.t3code.settings.providerInstances ? antigravity)
    && !(darwinHome.my.t3code.settings.providerInstances ? orchestrator-personal)
    && (darwinHome.my.t3code.settings.providerInstances ? orchestrator-work)
    && darwinHome.my.t3code.settings.providerInstances.omp.displayName == "OMP (LiteLLM)"
    && darwinHome.my.t3code.settings.providerInstances.codex.displayName == "Codex (Corporate OpenAI)"
    && darwinHome.my.t3code.settings.providerInstances.pi.enabled == true
    && darwinHome.my.t3code.settings.providerInstances.codex.enabled == true
    && !(darwinHome.my.t3code.settings.providerInstances ? cursor)
    && darwinHome.my.t3code.settings.providerInstances.claudeAgent.enabled == false
    && (workstationHome.systemd.user.paths or { } ? t3code-provider-drift)
    && (workstationHome.systemd.user.services or { } ? t3code-provider-drift)
    &&
      workstationHome.systemd.user.paths.t3code-provider-drift.Path.PathChanged == [
        "%h/.t3/userdata/settings.json"
        "%h/.codex/auth.json"
        "%h/.codex/config.toml"
        "%h/.pi/agent/models.json"
        "%h/.pi/agent/settings.json"
        "%h/.omp/agent/models.yml"
        "%h/.omp/agent/models.yaml"
        "%h/.omp/agent/config.yml"
        "%h/.omp/agent/config.yaml"
        "%h/.grok/auth.json"
      ]
    && (vmHome.systemd.user.paths or { } ? t3code-provider-drift)
    && (vmHome.systemd.user.services or { } ? t3code-provider-drift)
    &&
      vmHome.systemd.user.paths.t3code-provider-drift.Path.PathChanged == [
        "%h/.t3/userdata/settings.json"
        "%h/.grok/auth.json"
      ]
    && !(darwinHome.systemd.user.paths or { } ? t3code-provider-drift)
    &&
      builtins.readFile ../../docs/t3code/workstation-PROVIDERS.md
      == workstationHome.my.t3code.providersMarkdown
    && builtins.readFile ../../docs/t3code/prl-dev-vm-PROVIDERS.md == vmHome.my.t3code.providersMarkdown
    &&
      workstationHome.my.agentHarness.ompConfig.modelRoles.default == "google-ai-ultra/gemini-4-neon:high"
    && vmHome.my.agentHarness.ompConfig.modelRoles.default == "litellm/gemini-4-neon:high"
    && darwinHome.my.agentHarness.ompConfig.modelRoles.default == "litellm/gemini-4-neon:high"
    && hasNoCursorModel workstationHome.my.agentHarness.ompConfig
    && hasNoCursorModel vmHome.my.agentHarness.ompConfig
    && hasNoCursorModel darwinHome.my.agentHarness.ompConfig
    && vmHome.my.t3code.runServer
    && workstationHome.my.t3code.runServer
    && !darwinHome.my.t3code.runServer
    && !(darwinHome.systemd.user.services or { } ? t3code)
    && t3ServiceContract vmHome == t3ServiceContract workstationHome
    && vmHome.systemd.user.services.t3code.Service.WorkingDirectory == "%h/projects/work"
    && workstationHome.systemd.user.services.t3code.Service.WorkingDirectory == "%h/projects"
    && builtins.length vmHome.systemd.user.services.t3code.Service.ExecStart == 1
    && lib.hasSuffix "/bin/t3 serve --host 0.0.0.0 --port 3773" (
      builtins.head vmHome.systemd.user.services.t3code.Service.ExecStart
    )
    && builtins.length workstationHome.systemd.user.services.t3code.Service.ExecStart == 1
    && lib.hasSuffix "/bin/t3 serve --host 192.168.10.75 --port 3773" (
      builtins.head workstationHome.systemd.user.services.t3code.Service.ExecStart
    )
  )
  "T3 Code version, Gruvbox theme, client/desktop/server settings, shared provider instances, and service contract must stay in parity across prl-dev-vm, workstation, and mac-work.";
assert lib.assertMsg
  (lib.all (name: vmHome.home.file ? ".agents/skills/${name}") vmHome.my.agentHarness.workOnlySkills)
  "prl-dev-vm must install every skill declared in my.agentHarness.workOnlySkills under ~/.agents/skills.";
assert antigravityParity.assertValid;
pkgs.runCommand "check-agent-harness-parity" { } ''
  ${explicitSkill.checkCmd} \
    ${
      lib.concatMapStringsSep " \\\n    " (
        name: "--allow-ambient ${lib.escapeShellArg name}"
      ) ambientSkills
    } \
    ${lib.concatMapStringsSep " \\\n    " lib.escapeShellArg nativeSkillEntries}
  ${antigravityParity.checkScript}
  test -s ${lib.escapeShellArg (toString nativeSkillHome.my.t3code.customThemeFile)}
  for script in \
    ${builtins.head workstationHome.systemd.user.services.fulcrum.Service.ExecStart} \
    ${builtins.head workstationHome.systemd.user.services.ai-task-scheduler.Service.ExecStart}; do
    if grep -qiE 'litellm|LITELLM_' "$script"; then
      echo "workstation service script still references LiteLLM: $script" >&2
      exit 1
    fi
  done
  touch "$out"
''
