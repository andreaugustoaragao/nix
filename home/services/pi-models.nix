{
  config,
  lib,
  pkgs,
  hostName ? "",
  isWorkMachine ? false,
  isBuildWorker ? false,
  ...
}:

let
  cfg = config.services.piModels;
  allowLiteLLM = isWorkMachine || isBuildWorker;

  # Render providers to JSON in the Nix store with placeholders left
  # in place. Substitution into the user-readable file happens at
  # activation time so secret base URLs (corporate gateway hostnames)
  # never enter /nix/store.
  modelsTemplate = pkgs.writeText "pi-models.json.template" (
    builtins.toJSON {
      inherit (cfg)
        providers
        defaultModel
        enabledModels
        modelThinkingLevels
        ;
    }
  );

  # Per-placeholder substitution snippets, mirroring the codex.nix
  # @@LITELLM_BASE_URL@@ pattern. Missing or "placeholder"-valued
  # secret files leave the marker in place so the resulting
  # models.json fails loudly when those models are exercised, rather
  # than silently appearing functional.
  substitutionSnippets = lib.concatStringsSep "\n" (
    lib.mapAttrsToList (placeholder: secretPath: ''
      if [[ -r "${secretPath}" ]]; then
        candidate="$(cat "${secretPath}")"
        if [[ -n "$candidate" && "$candidate" != "placeholder" ]]; then
          rendered="$(printf '%s' "$rendered" | ${pkgs.gnused}/bin/sed "s|${placeholder}|$candidate|g")"
        fi
      fi
    '') cfg.baseUrlSubstitutions
  );
  knownLegacy = pkgs.writeText "pi-models-known-legacy.json" (
    builtins.toJSON (
      {
        llama-cpp =
          map
            (
              profile:
              builtins.hashString "sha256" (
                builtins.toJSON
                  (import ./local-llm.nix {
                    inherit config lib pkgs;
                    inherit (profile) isWorkstation isDarwinHost;
                  }).services.piModels.providers.llama-cpp
              )
            )
            [
              {
                isWorkstation = true;
                isDarwinHost = false;
              }
              {
                isWorkstation = false;
                isDarwinHost = false;
              }
              {
                isWorkstation = false;
                isDarwinHost = true;
              }
            ];
      }
      // lib.optionalAttrs allowLiteLLM {
        litellm = [
          "d28ad4cc92b9ea14d5514c2d320b966ab34fb0559bb0f771eb5f93b176492d03"
          "4d71af80e4b319763a3754e0cb6b490b8c07f9461d7bf6c77b572552ec0f8b80"
          "192a3f810f5d9a74b8313a7827b0d9a357bb9ac9ce0a9d6c028283df9eafee57"
          "e4ff78e5c790ae77cee3dca7be3032094d86497b2c36023fbb4770e1129ead6"
          (builtins.hashString "sha256" (
            builtins.toJSON (import ./litellm.nix { }).services.piModels.providers.litellm
          ))
        ];
      }
    )
  );
in
{
  # Aggregator for ~/.pi/agent/models.json. Contributing modules
  # (services/litellm.nix, services/local-llm.nix, ...) append entries
  # under `services.piModels.providers`; this module renders the merged
  # set to disk with placeholder substitution for secret base URLs.
  options.services.piModels = {
    providers = lib.mkOption {
      type = lib.types.attrsOf lib.types.attrs;
      default = { };
      description = ''
        Pi provider entries materialized into ~/.pi/agent/models.json.
        Keyed by provider name; values pass through to pi as JSON.
        See pi-coding-agent/docs/models.md for the schema.

        Each provider must be defined by exactly one contributing
        module — the option type is shallow-merging.
      '';
    };

    enabledModels = lib.mkOption {
      type = lib.types.listOf lib.types.str;
      default = [ ];
      description = ''
        Seed list for ~/.pi/agent/settings.json -> enabledModels.
        Drives pi's Ctrl+P / Shift+Ctrl+P cycle (the "scoped models"
        selector). Written only on activations that find the field
        unset in settings.json. When this list contains litellm/*, activation
        keeps the full WebAI scope enabled and preserves other provider scopes.
        Retired `anthropic/*` entries are stripped when absent from this list;
        otherwise subsequent edits via pi's /scoped-models UI survive rebuilds.

        Use qualified `provider/id` patterns to be unambiguous when
        the same model id exists on multiple providers.
      '';
    };

    defaultModel = lib.mkOption {
      type = lib.types.nullOr (lib.types.strMatching "[^/]+/[^/]+");
      default = null;
      description = ''
        Qualified provider/model selected by plain pi. Null leaves pi's
        existing default untouched.
      '';
    };

    modelThinkingLevels = lib.mkOption {
      type = lib.types.attrsOf (
        lib.types.enum [
          "off"
          "minimal"
          "low"
          "medium"
          "high"
          "xhigh"
        ]
      );
      default = { };
      description = "Managed per-model thinking levels for Pi settings.";
    };

    baseUrlSubstitutions = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      description = ''
        Map of @@PLACEHOLDER@@ -> /run/secrets/<file> paths used to
        keep secret base URLs (corporate gateway hostnames) out of
        /nix/store. Substituted into the rendered models.json at
        activation time. Mirrors the @@LITELLM_BASE_URL@@ pattern
        in home/cli/codex.nix.
      '';
    };
  };

  # Activation runs after writeBoundary so any prior /nix/store
  # symlink at ~/.pi/agent/models.json (from the old direct-write in
  # local-llm.nix) is already gone by the time we materialize the new
  # regular file.
  config.assertions = lib.optionals (!allowLiteLLM) [
    {
      assertion =
        !(cfg.providers ? litellm)
        && !(lib.any (s: lib.hasPrefix "litellm/" s) cfg.enabledModels)
        && (cfg.defaultModel == null || !(lib.hasPrefix "litellm/" cfg.defaultModel))
        && !(lib.any (lib.hasPrefix "litellm/") (builtins.attrNames cfg.modelThinkingLevels))
        && !(cfg.baseUrlSubstitutions ? "@@LITELLM_BASE_URL@@");
      message = "Non-work host ${hostName} must not configure LiteLLM provider, models, scopes, thinking levels, or base URL substitution in Pi.";
    }
  ];

  config.home.activation.piModels =
    let
      applyPiModels = pkgs.writeShellScript "pi-models-apply" ''
        set -eu
        target_models="${config.home.homeDirectory}/.pi/agent/models.json"
        target_settings="${config.home.homeDirectory}/.pi/agent/settings.json"
        desired_tmp="$(mktemp)"
        trap 'rm -f "$desired_tmp"' EXIT
        chmod 0600 "$desired_tmp"
        rendered="$(cat ${modelsTemplate})"
        ${substitutionSnippets}
        printf '%s' "$rendered" > "$desired_tmp"
        ${pkgs.python3}/bin/python3 ${./pi-models-configure.py} \
          --desired "$desired_tmp" \
          --models-file "$target_models" \
          --settings-file "$target_settings" \
          --receipt-file "${config.xdg.stateHome}/pi-models/managed-state.json" \
          --known-legacy ${knownLegacy} \
          ${lib.optionalString allowLiteLLM "--litellm-base-url-secret /run/secrets/litellm_base_url"} \
          ${lib.optionalString (!allowLiteLLM) "--forbid-provider litellm"}
        rm -f "$desired_tmp"
        trap - EXIT
      '';
      secretFiles = lib.unique (
        lib.optional allowLiteLLM "/run/secrets/litellm_base_url" ++ lib.attrValues cfg.baseUrlSubstitutions
      );
      secretFlags = lib.concatMapStringsSep " " (p: "--file ${lib.escapeShellArg p}") secretFiles;
    in
    lib.hm.dag.entryBetween
      (
        [
          "ompModels"
          "configureT3Code"
        ]
        ++ lib.optional pkgs.stdenv.hostPlatform.isLinux "reloadSystemd"
      )
      [ "writeBoundary" ]
      ''
        run ${lib.getExe (pkgs.callPackage ../../pkgs/hm-activation-stamp.nix { })} \
          --stamp ${lib.escapeShellArg "${config.xdg.stateHome}/hm-stamps/pi-models.sha256"} \
          --store ${./pi-models-configure.py} \
          --store ${modelsTemplate} \
          --store ${knownLegacy} \
          ${secretFlags} \
          --file ${lib.escapeShellArg "${config.home.homeDirectory}/.pi/agent/models.json"} \
          --file ${lib.escapeShellArg "${config.home.homeDirectory}/.pi/agent/settings.json"} \
          --file ${lib.escapeShellArg "${config.xdg.stateHome}/pi-models/managed-state.json"} \
          -- ${applyPiModels}
      '';
}
