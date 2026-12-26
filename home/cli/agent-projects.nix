{
  config,
  lib,
  ...
}:

let
  instructions = ''
    # Project locations

    Create new personal repos under `${config.home.homeDirectory}/projects/personal` and work repos under `${config.home.homeDirectory}/projects/work` (ask if unclear). Put temporary worktrees inside the repo's gitignored `.worktrees/` (remove with `worktree-clean`) and throwaway review clones in `/tmp`. Keep `${config.home.homeDirectory}` clean.
  '';
in
{
  home.file = {
    ".codex/AGENTS.md".text = lib.mkAfter instructions;
    ".pi/agent/AGENTS.md".text = lib.mkAfter instructions;
    # OMP task subagents read RULES.md (not AGENTS.md), so append safety invariants there.
    ".omp/agent/RULES.md".text = lib.mkAfter instructions;
  };

}
