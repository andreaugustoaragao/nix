{
  config,
  lib,
  ...
}:

let
  instructions = ''
    # Project locations

    Keep the home directory clean. Always create new personal repositories under
    `${config.home.homeDirectory}/projects/personal` and new work repositories
    under `${config.home.homeDirectory}/projects/work`.

    Never create project directories directly in `${config.home.homeDirectory}`,
    even when the session starts there. Choose the category from the task's
    context; ask if it is unclear whether a new project is personal or work.

    Do **not** create disposable review clones, trial copies, or temporary Git
    worktrees of an existing repo as sibling directories under
    `${config.home.homeDirectory}/projects/{personal,work}`. Put temporary
    worktrees inside the repo's gitignored `.worktrees/` directory (or `/tmp`
    for throwaway scratch/review clones) and remove them when the task ends
    (using `worktree-clean` for Git worktrees).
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
