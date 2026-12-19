{
  config,
  lib,
  pkgs,
  ...
}:

let
  rexEnabled = config.programs ? rex && config.programs.rex.enable;

  rexSkill = pkgs.writeTextDir "SKILL.md" ''
    ---
    name: rex
    description: Use the rex CLI to manage Rex sessions, open tabs, arrange panes, run commands, inspect terminal output, and control connected Rex apps.
    metadata:
      rex-stub: "2"
    ---
    <!-- Installed by "rex skill setup". Remove it with "rex skill remove". -->

    Run `rex __internal skill --feature-session-naming=false` and follow the guide it prints. The guide comes from
    the installed Rex CLI, so it describes the commands available in that version.

    If the command fails, the installed Rex version predates the guide. Start with
    `rex whoami --json`, then use `rex --help` and `rex COMMAND --help`.
  '';

  rexHooksJson = pkgs.writeText "rex-codex-hooks.json" (
    builtins.toJSON {
      SessionStart = {
        hooks = [
          {
            type = "command";
            command = "/bin/sh -c 'rex __internal session-start --agent codex --feature-session-naming=false 2>/dev/null || true'";
            timeout = 5;
            statusMessage = "Loading Rex terminal context";
          }
        ];
      };
      UserPromptSubmit = {
        hooks = [
          {
            type = "command";
            command = "/bin/sh -c 'rex __internal prompt-submit --agent codex 2>/dev/null || true'";
            timeout = 5;
            statusMessage = "Checking which Rex app is in use";
          }
        ];
      };
    }
  );

  reconcileCodexHooks = pkgs.writeShellScript "rex-codex-hooks" ''
    set -eu
    target="$1"
    mkdir -p "$(dirname "$target")"

    if [ -e "$target" ]; then
      if ! ${lib.getExe pkgs.jq} -e 'type == "object" and ((has("hooks") | not) or (.hooks | type == "object"))' "$target" >/dev/null 2>&1; then
        echo "Preserving invalid Codex hooks file: $target" >&2
        exit 0
      fi
      existing="$(cat "$target")"
    else
      existing='{}'
    fi

    updated="$(
      printf '%s' "$existing" | ${lib.getExe pkgs.jq} --slurpfile rex "${rexHooksJson}" '
        def strip_rex:
          map(
            .hooks |= (
              if type == "array" then
                map(select(((.command // "") | contains("rex __internal ")) | not))
              else
                .
              end
            )
            | select(((.hooks | type) != "array") or ((.hooks | length) > 0))
          );
        .hooks = ((.hooks // {})
          | .SessionStart = (((.SessionStart // []) | strip_rex) + [$rex[0].SessionStart])
          | .UserPromptSubmit = (((.UserPromptSubmit // []) | strip_rex) + [$rex[0].UserPromptSubmit]))
      '
    )"

    if [ -e "$target" ] && [ "$(cat "$target")" = "$updated" ]; then
      exit 0
    fi

    tmp="$(mktemp "$target.XXXXXX")"
    trap 'rm -f "$tmp"' EXIT
    printf '%s\n' "$updated" > "$tmp"
    chmod 0600 "$tmp"
    mv "$tmp" "$target"
  '';

  hmStamp = lib.getExe (pkgs.callPackage ../../pkgs/hm-activation-stamp.nix { });
  codexHooksPath = "${config.home.homeDirectory}/.codex/hooks.json";
in
{
  home.file = {
    ".agents/skills/rex" = {
      source = rexSkill;
      force = true;
    };
    ".cursor/skills/rex" = {
      source = rexSkill;
      force = true;
    };
  };

  home.activation.rexCodexHooks = lib.mkIf rexEnabled (
    lib.hm.dag.entryAfter [ "linkGeneration" "codexConfig" "herdrIntegrations" ] ''
      run ${hmStamp} \
        --stamp ${lib.escapeShellArg "${config.xdg.stateHome}/hm-stamps/rex-codex-hooks.sha256"} \
        --store ${rexHooksJson} \
        --store ${reconcileCodexHooks} \
        --file ${lib.escapeShellArg codexHooksPath} \
        -- ${reconcileCodexHooks} ${lib.escapeShellArg codexHooksPath}
    ''
  );
}
