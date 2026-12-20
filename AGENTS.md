# NixOS & nix-darwin Flake

Multi-machine NixOS, nix-darwin, and Home Manager flake driven by `machines.toml`.

## Agent skills

### Issue tracker

Private local markdown files under `.scratch/` (gitignored; never stage or commit). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five canonical roles (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Multi-context vocabulary via root `GLOSSARY-MAP.md` (`system/`, `home/desktop/`, `home/cli/`) and system-wide ADRs in `docs/adr/`. See `docs/agents/domain.md` before changing architecture or terminology.

## Repo invariants

- **Hosts**: `machines.toml` is the single source of truth for host metadata, platforms, profiles, and flags. Gate platform/profile differences via `pkgs.stdenv.hostPlatform.system` or `specialArgs` (`isWorkstation`, `isVm`, `isServer`, `isDarwinHost`, `isWorkMachine`, `personalOnly`, `useNoctalia`, `useDms`, `appearance`).
- **Unstable packages**: take `unstable-pkgs` from module arguments (`flake.nix` instantiates one shared set per host). Never call `import inputs.nixpkgs-unstable` inside a module.
- **Flake inputs**: pin transitive nixpkgs dependencies with `inputs.nixpkgs.follows = "nixpkgs"`, sync a clean `main` checkout with `origin/main` first via `nix run .#flake-bump -- <name>` (or `git fetch origin && git merge --ff-only origin/main` before `nix flake update <name>`), and keep `flake.lock` intact.
- **Package scope**: add user apps/dotfiles under `home/` (`home.packages`) and system-wide tools/services under `system/` (`environment.systemPackages`). Use `.override` / `.overrideAttrs` before adding an overlay; inside overlays use `final` for dependencies and `prev` for the modified package.
- **Automation language**: write all new automation, CLIs, and deterministic helper scripts in **Go** (see `docs/adr/0012-go-for-automation-scripts.md`). `checks.<system>.nix-hygiene` blocks new `.py` files outside the shrinking legacy baseline (`pkgs/nix-hygiene/legacy-python-baseline.txt`).
- **Secrets**: encrypt with **sops-nix** (`secrets/*.yaml`, age keys in `.sops.yaml`) and pass decrypted runtime paths (`config.sops.secrets.<name>.path` → `/run/secrets/`). Never inline plaintext secrets in Nix expressions.
- **Stage new flake files immediately**: Nix flakes evaluate only the Git index. Run `git add <path>` right after creating any new file the flake reads (modules, packages, patches, scripts, assets) before running checks or rebuilds — no need to commit. **Exception**: never stage `/.scratch/` (gitignored local tickets).
- **Temporary worktrees & review clones**: create linked worktrees inside `.worktrees/` (gitignored) or throwaway clones in `/tmp` — never as sibling `~/projects/personal/nix-*` directories — and clean up with `worktree-clean` when done.
- **Operational runbooks**: consult `docs/*.md` when modifying `maui`, `workstation` KVM guests (`workstation-worker`, `workstation-k8s-vm`), Polkit GUI elevation, `noctalia-nix-rebuild`, agent browsers, or Shared Vault recovery.

## Quality checks

1. **Inner edit loop (~1.1s + targeted check)**: run `nix build --builders '' --no-link .#checks.<system>.fast` (`nixfmt`, `statix`, `deadnix`, `nix-hygiene`) plus only the unit test or single-host eval for the files touched, or use `nix run .#check -- fast` / `nix run .#check -- pi-ext [file.test.ts]`.
2. **Pre-push / cross-host gate**: `git-pre-push-guard` runs `nix run .#nix-flake-check` on each distinct commit a push publishes, in a clean checkout of that commit, when the commit contains `flake.nix`. Run `nix build --builders '' --no-link .#checks.<system>.fast` and `nix run .#nix-flake-check` yourself before pushing or after shared-module / `flake.nix` changes to see the result first (and `nix build .#nixosConfigurations.<host>.config.system.build.toplevel` when verifying a full closure). The helper adds the public SSH host keys to the store and fetches/verifies the pinned Fulcrum Desktop archive via signed-in `gh` access, falling back to `git` over the `github-work` SSH alias when `gh` cannot access the Fulcrum repository.

## Activation

After requested changes that require Nix activation, automatically start or join the desktop rebuild flow using [`.agents/skills/nix-apply/SKILL.md`](.agents/skills/nix-apply/SKILL.md) (standing authorization — do not re-ask). Let the native GUI authentication dialog collect credentials, then verify `/run/current-system` and live services before reporting changes as applied.

## Post-task retro

After every non-trivial task (multi-file change, debugging/incident, new workflow, or any task that hit rework — skip for trivial edits and pure Q&A), close with a compact retro (or run `/retro` for deep sessions) clearly separated from work already executed:

- Label unexecuted proposals under **Suggested follow-ups (not executed)** so done work and proposals are never conflated.
- Prefix each entry with one primary-benefit flag: `[Time]` (less waiting/manual work), `[Cost]` (lower spend/resource use), or `[Other]` (correctness/reliability; also use `[Other]` for `None`).
- Cover **Determinism** (`pkgs/nix-hygiene`, Nix assertions, Go CLIs), **Automation & cost** (repeated lookups, waits, context bloat), and concrete **Guardrail** proposals — for each proposal, state the concrete benefit and ask explicitly whether the user wants it implemented (or write `[Other] None` when nothing warrants one).
