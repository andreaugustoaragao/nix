{
  lib,
  isWorkMachine,
  hostName,
  homeDir,
  appearance,
  ompEnabled,
  grokEnabled,
  hasLocalLlm,
  antigravityEnabled,
  t3OrchestratorSkillsDir,
  workOrchestratorPrompt,
  piLocalAgentDir,
}:
let
  localLlmLabel =
    if hostName == "workstation" then "Pi (Local · Muse 30B)" else "Pi (Local · Qwen 35B)";
  localLlmBackend =
    if hostName == "workstation" then
      "Local llama.cpp (127.0.0.1:8080, Muse 30B)"
    else
      "Local llama.cpp (mac-work.local:8080, Qwen 35B)";
  poolName = if isWorkMachine then "work" else "personal";

  # Ordered single source of truth for T3 Code providerInstances per host:
  # orchestrator first, then harnesses, then local models.
  personalSpecs =
    lib.optionals antigravityEnabled [
      {
        id = "orchestrator-personal";
        group = "orchestrator";
        driver = "antigravity";
        enabled = true;
        displayName = "Personal Orchestrator (Antigravity)";
        accentColor = appearance.dark.green;
        backend = "Google AI / Antigravity";
        command = "antigravity (built-in)";
        configDir = "~/.t3/userdata/providers/antigravity/<hash>";
        envVars = [ "LOCAL_DECISION_URL" ];
      }
      {
        id = "antigravity";
        group = "harness";
        driver = "antigravity";
        enabled = true;
        displayName = "Antigravity (Google AI)";
        backend = "Google AI / Antigravity";
        command = "antigravity (built-in)";
        configDir = "~/.t3/userdata/providers/antigravity/<hash>";
        envVars = [ "LOCAL_DECISION_URL" ];
      }
    ]
    ++ lib.optional ompEnabled {
      id = "omp";
      group = "harness";
      driver = "pi";
      enabled = true;
      displayName = "OMP (Google AI Ultra)";
      backend = "Google AI Ultra (OMP)";
      command = "~/.local/bin/omp";
      configDir = "~/.omp/agent";
      envVars = [ "LOCAL_DECISION_URL" ];
      config = {
        binaryPath = "${homeDir}/.local/bin/omp";
        launchArgs = "--skill ${t3OrchestratorSkillsDir}";
      };
    }
    ++ lib.optional grokEnabled {
      id = "cursor";
      group = "harness";
      driver = "cursor";
      enabled = true;
      displayName = "Grok Build (Personal)";
      backend = "Grok Build (personal account only; host-local ~/.grok)";
      command = "~/.local/bin/grok";
      configDir = "~/.grok";
      envVars = [ "CURSOR_API_KEY" ];
      config = {
        binaryPath = "${homeDir}/.local/bin/grok";
      };
    }
    ++ [
      {
        id = "claudeAgent";
        group = "harness";
        driver = "claudeAgent";
        enabled = true;
        displayName = "Claude";
        backend = "Claude Agent CLI (claude not on PATH; kept enabled per Decision 3)";
        command = "claude";
        configDir = "~/.claude";
        envVars = [ ];
      }
      {
        id = "pi";
        group = "harness";
        driver = "pi";
        enabled = false;
        displayName = "Pi (LiteLLM)";
        backend = "Corporate LiteLLM (disabled on workstation per Decision 1)";
        command = "~/.local/bin/pi";
        configDir = "~/.pi/agent";
        envVars = [ ];
      }
      {
        id = "codex";
        group = "harness";
        driver = "codex";
        enabled = false;
        displayName = "Codex (Disabled)";
        backend = "Disabled on workstation (corporate Codex restricted to prl-dev-vm)";
        command = "~/.local/bin/codex";
        configDir = "~/.codex";
        envVars = [ ];
      }
    ]
    ++ lib.optional hasLocalLlm {
      id = "pi-local";
      group = "local";
      driver = "pi";
      enabled = true;
      displayName = localLlmLabel;
      backend = localLlmBackend;
      command = "~/.local/bin/pi";
      configDir = "~/.t3/userdata/providers/pi-local/agent";
      envVars = [ ];
      config = {
        launchArgs = "--agent-dir ${piLocalAgentDir} --model llama-cpp/local-default --models llama-cpp/local-default --skill ${t3OrchestratorSkillsDir}";
      };
    };

  workSpecs =
    lib.optional ompEnabled {
      id = "orchestrator-work";
      group = "orchestrator";
      driver = "pi";
      enabled = true;
      displayName = "Work Orchestrator (OMP · LiteLLM)";
      accentColor = appearance.dark.blue;
      backend = "Corporate LiteLLM (OMP)";
      command = "~/.local/bin/omp";
      configDir = "~/.omp/agent";
      envVars = [ "LOCAL_DECISION_URL" ];
      config = {
        binaryPath = "${homeDir}/.local/bin/omp";
        launchArgs = "--append-system-prompt ${workOrchestratorPrompt} --skill ${t3OrchestratorSkillsDir}";
      };
    }
    ++ lib.optional ompEnabled {
      id = "omp";
      group = "harness";
      driver = "pi";
      enabled = true;
      displayName = "OMP (LiteLLM)";
      backend = "Corporate LiteLLM (OMP)";
      command = "~/.local/bin/omp";
      configDir = "~/.omp/agent";
      envVars = [ "LOCAL_DECISION_URL" ];
      config = {
        binaryPath = "${homeDir}/.local/bin/omp";
        launchArgs = "--skill ${t3OrchestratorSkillsDir}";
      };
    }
    ++ [
      {
        id = "pi";
        group = "harness";
        driver = "pi";
        enabled = true;
        displayName = "Pi (LiteLLM)";
        backend = "Corporate LiteLLM (Pi)";
        command = "~/.local/bin/pi";
        configDir = "~/.pi/agent";
        envVars = [ "LITELLM_API_KEY" ];
        config = {
          launchArgs = "--skill ${t3OrchestratorSkillsDir}";
        };
      }
      {
        id = "codex";
        group = "harness";
        driver = "codex";
        enabled = true;
        displayName = "Codex (Corporate OpenAI)";
        backend = "Corporate OpenAI Direct (avaya.com / ent26, gpt-6.2-sol)";
        command = "~/.local/bin/codex";
        configDir = "~/.codex";
        envVars = [ ];
      }
    ]
    ++ lib.optional grokEnabled {
      id = "cursor";
      group = "harness";
      driver = "cursor";
      enabled = true;
      displayName = "Grok Build (Corporate)";
      backend = "Grok Build (corporate account only; host-local ~/.grok)";
      command = "~/.local/bin/grok";
      configDir = "~/.grok";
      envVars = [ "CURSOR_API_KEY" ];
      config = {
        binaryPath = "${homeDir}/.local/bin/grok";
      };
    }
    ++ [
      {
        id = "claudeAgent";
        group = "harness";
        driver = "claudeAgent";
        enabled = true;
        displayName = "Claude";
        backend = "Claude Agent CLI (claude not on PATH; kept enabled per Decision 3)";
        command = "claude";
        configDir = "~/.claude";
        envVars = [ ];
      }
    ]
    ++ lib.optional hasLocalLlm {
      id = "pi-local";
      group = "local";
      driver = "pi";
      enabled = true;
      displayName = localLlmLabel;
      backend = localLlmBackend;
      command = "~/.local/bin/pi";
      configDir = "~/.t3/userdata/providers/pi-local/agent";
      envVars = [ ];
      config = {
        launchArgs = "--agent-dir ${piLocalAgentDir} --model llama-cpp/local-default --models llama-cpp/local-default --skill ${t3OrchestratorSkillsDir}";
      };
    };

  specs = if isWorkMachine then workSpecs else personalSpecs;

  toEntry = s: {
    inherit (s) id;
    value = {
      inherit (s) driver enabled displayName;
    }
    // lib.optionalAttrs (s ? accentColor) {
      inherit (s) accentColor;
    }
    // lib.optionalAttrs (s ? config) {
      inherit (s) config;
    };
  };

  providerEntries = map toEntry specs;
  providerInstances = builtins.listToAttrs (
    map (e: {
      name = e.id;
      inherit (e) value;
    }) providerEntries
  );
  managedIds = [
    "pi"
    "codex"
    "pi-local"
    "omp"
    "orchestrator-work"
    "cursor"
    "claudeAgent"
    "antigravity"
    "orchestrator-personal"
  ];

  formatEnvVars = vars: if vars == [ ] then "none" else lib.concatStringsSep ", " vars;

  rows = lib.imap1 (
    idx: s:
    "| ${toString idx} | `${s.group}` | `${s.id}` | ${s.displayName} | `${
      if s.enabled then "true" else "false"
    }` | ${s.backend} | `${s.command}` | `${s.configDir}` | ${formatEnvVars s.envVars} |"
  ) specs;

  claudeNote =
    if isWorkMachine then
      "- `claudeAgent` is enabled per Decision 3 (`claude` is not installed on `PATH`); corporate Codex uses `~/.codex/auth.json` (`avaya.com` / `ent26`) directly."
    else
      "- `claudeAgent` is enabled per Decision 3 (`claude` is not installed on `PATH`); corporate Codex is strictly forbidden on `workstation` (restricted to `prl-dev-vm`).";

  grokNote = "- `Grok Build` (`cursor`) uses host-local state only (`~/.grok`; no cross-host credential sharing): `prl-dev-vm` is restricted to the corporate account (`avaya.com`) only, and `workstation` is restricted to a personal account only (never sign in with a corporate account on `workstation`).";

  providersMarkdown = lib.concatStringsSep "\n" (
    [
      "# T3 Code Providers — `${hostName}`"
      ""
      "Generated declaratively from `home/desktop/t3code-providers.nix` (pool: `${poolName}`). Do not edit by hand."
      ""
      "| Order | Group | ID | Display Name | Enabled | Backend | Command | Config Dir | Env Refs |"
      "| --- | --- | --- | --- | --- | --- | --- | --- | --- |"
    ]
    ++ rows
    ++ [
      ""
      "## Notes"
      ""
      "- JSON keys in `~/.t3/userdata/settings.json` follow the order above (orchestrator, harnesses, local). In T3 Code `0.1.18`, the Settings UI groups rows by built-in driver order while keeping key order within each driver."
      claudeNote
      grokNote
      ""
    ]
  );
in
{
  inherit
    providerEntries
    providerInstances
    managedIds
    providersMarkdown
    ;
}
