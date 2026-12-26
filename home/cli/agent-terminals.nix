{
  lib,
  pkgs,
  hostName,
  personalOnly,
  isServer ? false,
  ...
}:

let
  instructions = builtins.readFile ./agent-host-instructions.md;
  alwaysLoadedInstructions = ''
    # Terminal host

    Run `agent-host-context` before identifying or controlling the terminal host (`HC_TERMINAL_ID` detects herdr-core). Read the `terminal-host` / `herdr-core` skills before controlling spaces, tabs, or panes (naming rules and `hc-close-session` live there). Make persistent changes in Nix source.

    Run Wayland compositor/session UX development in a separate Wayland session; leave the user's active session running.
  '';
  herdrCore = pkgs.callPackage ../../pkgs/herdr-core.nix { };
  hcBin = "${herdrCore}/bin/hc";
  hcFocus = pkgs.writeShellApplication {
    name = "hc-focus";
    runtimeInputs = [ pkgs.jq ];
    text = ''
      if [[ $# -ne 1 || -z "$1" ]]; then
        echo "Usage: hc-focus <terminal-id>" >&2
        exit 2
      fi
      term_id="$1"
      space_info="$(herdr-app ls 2>/dev/null | jq -r --arg t "$term_id" '
        first(.spaces[] | select(any(.tabs[]?.terminals[]?; .terminal == $t)) | "\(.id)\t\(.active)") // empty
      ')" || true
      if [[ -n "$space_info" ]]; then
        IFS=$'\t' read -r space_id is_active <<< "$space_info"
        if [[ -n "$space_id" && "$is_active" != "true" ]]; then
          herdr-app "do" space.select --id "$space_id" >/dev/null
        fi
      fi
      exec herdr-app "do" pane.focus --terminal "$term_id"
    '';
  };
  context = pkgs.callPackage ../../pkgs/agent-host-context.nix { };
  skillRoots = [
    ".agents/skills"
    ".cursor/skills"
  ];
  skills = {
    terminal-host = pkgs.writeTextDir "SKILL.md" ''
      ---
      name: terminal-host
      description: Identify the current terminal host or diagnose missing Herdr Desktop/core context. Use before choosing host control commands.
      ---

      ${instructions}
    '';
    herdr-core = pkgs.writeTextDir "SKILL.md" ''
      ---
      name: herdr-core
      description: Control herdr-core terminals or the Herdr Desktop window when requested. Detect the current terminal with HC_TERMINAL_ID, not HERDR_ENV or TERM_PROGRAM.
      ---

      # Herdr Desktop and core

      Run `agent-host-context` in the current shell tool. A nonempty
      `HC_TERMINAL_ID` identifies your core terminal; `HC_TERMINAL_SOCKET`
      identifies its owner. Preserve this environment when invoking `hc`.
      If context is missing, establish the intended core with the user before
      controlling a default session.

      Run `hc --skill` for the installed CLI's current manual. For Desktop
      spaces, tabs, layouts, or mods, also run `herdr-app --skill`.
      Use `hc` for core terminals and `herdr-app` for the window.

      Codex launches inside core need `--no-daemon`; the Nix launcher adds it.
      Core status uses OSC 7501 from the terminal program. Legacy Herdr socket
      hooks do not provide core status. A program may have no status report.
      Follow the task's delegation scope when using the manual's agent examples.
      To close finished sibling sessions cleanly (Desktop tab + lingering `keep:true` core terminals, refusing own `HC_TERMINAL_ID`), use `hc-close-session <term-id...>` or `hc-close-session --tab <tab-id>`.
      Only clean up terminals you created for this task.
      When focusing a pane for interactive user action (credentials, confirmation, manual check), use `hc-focus <term-id>` so a non-active Herdr space is selected before focusing the pane.

      ## Naming & layout rules

      - **Lead tab per space:** each space has one `lead` tab (`herdr.role=lead`,
        first tab by default). Open child agents on separate worker tabs in the
        same space with up to 4 splits per tab, never inside `lead`.
      - **Spaces (`herdr-app do space.new --name`):** use `<repo>` for a main
        checkout, `<repo> · <worktree-or-branch>` for a linked worktree, and
        disambiguate with `· <topic>` if a space for that repo already exists.
      - **Tabs (`herdr-app do tab.new --name`):** use lowercase dash-separated
        words at most 20 characters long (e.g. `auth-review`, `fast-startup`;
        append `-2`, `-3`, … on conflict); never leave `"1"`, opaque IDs
        (`t2w1`), or bare harness names when creating a task tab.
      - **Terminals & splits (`hc run --name`, `hc label`):** pass a kebab-case
        `--name <topic-or-task>-<role>` (e.g. `t020-impl`, `auth-review`,
        `nix-check`) to `hc run`. For splits created via `pane.split` /
        `terminal.open` / `terminal.keep`, set `hc label <t> herdr.name=<role>`
        so pane headers and agent lists display the role.
      - Preserve user-named spaces, tabs, and explicit `herdr.name` labels.
    '';
  };
in
{
  home.packages = [
    context
    herdrCore
    hcFocus
    (pkgs.callPackage ../../pkgs/hc-close-session.nix { })
  ];
  home.file = lib.mkMerge [
    (lib.listToAttrs (
      lib.concatMap (
        root:
        lib.mapAttrsToList (name: source: {
          name = "${root}/${name}";
          value = { inherit source; };
        }) skills
      ) skillRoots
    ))
    {
      ".codex/AGENTS.md".text = lib.mkAfter alwaysLoadedInstructions;
      ".pi/agent/AGENTS.md".text = lib.mkAfter alwaysLoadedInstructions;
      # OMP task subagents read RULES.md (not AGENTS.md), so append Wayland/terminal rules there.
      ".omp/agent/RULES.md".text = lib.mkAfter alwaysLoadedInstructions;
    }
  ];

  # The workstation core already owns its live terminals and desktop spaces.
  # Register it after the SSH alias and pinned host key are available.
  home.activation.herdrWorkstation = lib.mkIf (hostName == "prl-dev-vm" && !personalOnly) (
    lib.hm.dag.entryAfter [ "materializeSshConfig" ] ''
      if ! "${hcBin}" machine ls --json 2>/dev/null \
        | "${lib.getExe pkgs.jq}" -e 'any(.machines[]?; .name == "workstation" or .target == "workstation")' >/dev/null; then
        $DRY_RUN_CMD "${pkgs.coreutils}/bin/timeout" 15 "${hcBin}" machine add workstation --name workstation </dev/null || true
      fi
    ''
  );

  xdg.configFile = lib.mkIf (!isServer) {
    "herdr-core/config.toml" = {
      force = true;
      source = (pkgs.formats.toml { }).generate "herdr-core-config.toml" {
        shell = [ (lib.getExe pkgs.fish) ];
      };
    };
  };
}
