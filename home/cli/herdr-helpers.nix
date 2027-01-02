{
  config,
  lib,
  pkgs,
  isWorkMachine ? false,
  isBuildWorker ? false,
  ...
}:

let
  ompEnabled = config.my.agentHarness.omp.enable;
  grokEnabled = config.my.agentHarness.grokBuild.enable;
  agent = if grokEnabled then "grok" else "cursor-agent";
  workerName = if grokEnabled then "herdr-grok" else "herdr-cursor";
  cursorStatus = pkgs.writeShellApplication {
    name = "herdr-cursor-status";
    runtimeInputs = [
      pkgs.jq
      pkgs.coreutils
    ];
    text = builtins.readFile ./herdr-helpers/cursor-status.sh;
  };
  cursorPlugin = pkgs.runCommand "herdr-cursor-status-plugin" { } ''
    mkdir -p "$out/.cursor-plugin" "$out/hooks"
    cat > "$out/.cursor-plugin/plugin.json" <<'EOF'
    ${builtins.toJSON {
      name = "herdr-cursor-status";
      version = "1.0.0";
      description = "Report Cursor worker lifecycle status to Herdr Desktop";
    }}
    EOF
    cat > "$out/hooks/hooks.json" <<'EOF'
    ${builtins.toJSON {
      version = 1;
      hooks = {
        beforeSubmitPrompt = [ { command = lib.getExe cursorStatus; } ];
        stop = [ { command = lib.getExe cursorStatus; } ];
      };
    }}
    EOF
  '';
  cursor = pkgs.writeShellApplication {
    name = workerName;
    runtimeInputs = [
      pkgs.coreutils
      cursorStatus
    ];
    text = ''
      if [[ $# -ne 2 ]]; then
        echo 'Usage: ${workerName} MODEL TASK' >&2
        exit 1
      fi
      if [[ "$1" == auto ]] || ! ${agent} models | cut -d' ' -f1 | grep -Fxq -- "$1"; then
        echo "Unavailable explicit ${agent} worker model: $1" >&2
        exit 1
      fi
      if [[ -z "''${HC_TERMINAL_ID:-}" ]]; then
        echo '${workerName} must be launched in a herdr-core terminal with hc run.' >&2
        exit 1
      fi
      HERDR_COORDINATE_TTY=$(tty)
      export HERDR_COORDINATE_TTY
      HERDR_COORDINATE_STATE_DIR=$(mktemp -d "''${TMPDIR:-/tmp}/herdr-cursor.XXXXXXXX")
      export HERDR_COORDINATE_STATE_DIR
      export HERDR_COORDINATE_APP=${agent}
      trap 'rm -rf -- "$HERDR_COORDINATE_STATE_DIR"' EXIT
      instructions=$(cat ${./herdr-helpers/implementer.md})
      ${agent} ${lib.optionalString (!grokEnabled) "--plugin-dir ${cursorPlugin}"} \
        --model "$1" "$instructions"$'\n\n'"$2"
    '';
  };
  codexName = pkgs.writeShellApplication {
    name = "herdr-codex-name";
    runtimeInputs = [ pkgs.python3 ];
    text = ''
      exec python3 ${./herdr-helpers/codex-name.py} "$@"
    '';
  };
in
{
  home.packages = [
    cursor
    cursorStatus
    codexName
  ]
  ++ lib.optional grokEnabled (
    pkgs.writeShellApplication {
      name = "herdr-cursor";
      text = ''
        exec ${lib.getExe cursor} "$@"
      '';
    }
  );

  home.file.".grok/hooks/herdr-coordinate.json" = lib.mkIf grokEnabled {
    text = builtins.toJSON {
      hooks =
        lib.genAttrs
          [
            "UserPromptSubmit"
            "Stop"
            "StopFailure"
            "SessionEnd"
          ]
          (_: [
            {
              hooks = [
                {
                  type = "command";
                  command = lib.getExe cursorStatus;
                }
              ];
            }
          ]);
    };
  };

  xdg.configFile = lib.optionalAttrs ompEnabled {
    "herdr-core/templates/dev-review.md".text =
      if isWorkMachine || isBuildWorker then
        ''
          ---
          description: Independent read-only code review with OMP (gpt-6.3-astra, xhigh effort, LSP enabled).
          command: omp --model litellm/gpt-6.3-astra --thinking xhigh --tools read,grep,glob,ast_grep,lsp --no-extensions
          ---
          ${builtins.readFile ./herdr-helpers/reviewer.md}
        ''
      else
        ''
          ---
          description: Independent read-only code review with OMP (gemini-4-carbon, high effort, LSP enabled).
          command: omp --model google-ai-ultra/gemini-4-carbon --thinking high --tools read,grep,glob,ast_grep,lsp --no-extensions
          ---
          ${builtins.readFile ./herdr-helpers/reviewer.md}
        '';
  };
}
