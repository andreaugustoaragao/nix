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

- **Hosts**: `machines.toml` is the single source of truth for host metadata, platforms, profiles, and flags. Gate platform/profile differences via `pkgs.stdenv.hostPlatform.system` or `specialArgs` (`isWorkstation`, `isVm`, `isServer`, `isDarwinHost`, `isWorkMachine`, `personalOnly`, `useNoctalia`, `appearance`).
- **Unstable packages**: take `unstable-pkgs` from module arguments (`flake.nix` instantiates one shared set per host). Never call `import inputs.nixpkgs-unstable` inside a module.
- **Flake inputs**: pin transitive nixpkgs dependencies with `inputs.nixpkgs.follows = "nixpkgs"`, sync a clean `main` checkout with `origin/main` first via `nix run .#flake-bump -- <name>` (or `git fetch origin && git merge --ff-only origin/main` before `nix flake update <name>`), and keep `flake.lock` intact.
- **Package scope**: add user apps/dotfiles under `home/` (`home.packages`) and system-wide tools/services under `system/` (`environment.systemPackages`). Use `.override` / `.overrideAttrs` before adding an overlay; inside overlays use `final` for dependencies and `prev` for the modified package.
- **Automation language**: write all new automation, CLIs, and deterministic helper scripts in **Go** (see `docs/adr/0012-go-for-automation-scripts.md`); enforced by `nix-hygiene` `[no-new-python-scripts]` (no new `.py` files or inline Python heredocs outside the shrinking baseline).
- **Secrets**: encrypt with **sops-nix** (`secrets/*.yaml`, age keys in `.sops.yaml`) and pass decrypted runtime paths (`config.sops.secrets.<name>.path` → `/run/secrets/`). Never inline plaintext secrets in Nix expressions.
- **Stage new flake files immediately**: Nix flakes evaluate only the Git index. Run `git add <path>` right after creating any new file the flake reads (modules, packages, patches, scripts, assets) before running checks or rebuilds — no need to commit. **Exception**: never stage `/.scratch/` (gitignored local tickets).
- **Temporary worktrees & review clones**: keep linked worktrees inside `.worktrees/` (gitignored) and clean up with `worktree-clean` (see global Project locations instructions).
- **Operational runbooks**: consult `docs/*.md` when modifying `maui`, `workstation` KVM guests (`workstation-worker`, `workstation-k8s-vm`), Polkit GUI elevation, agent browsers, or Shared Vault recovery.

## Rule enforcement table

When corrected, fix the mistake and add a row here. If the rule was already listed with `judgment`, promote it to a higher level (architecture, type/check, or test) in the same change. Drop a row once its mistake can no longer happen.

| Rule | Enforcement |
| --- | --- |
| Single host metadata source (`machines.toml`) & `pkgs.stdenv.hostPlatform.system` | `nix-hygiene` `[no-deprecated-pkgs-system]`; `flake.nix` reads `machines.toml` |
| Take `unstable-pkgs` as module arg (never `import inputs.nixpkgs-unstable`) | `nix-hygiene` `[no-local-unstable-import]` |
| Pin transitive `inputs.nixpkgs.follows = "nixpkgs"` | `nix-hygiene` `[flake-nixpkgs-follows]` |
| Write new automation/helpers in Go (no new `.py` or inline Python heredocs) | `nix-hygiene` `[no-new-python-scripts]` + shrinking `legacy-python-baseline.txt` |
| Use `pkgs.writeShellApplication` (no new `writeShellScriptBin`, zero new ShellCheck issues) | `nix-hygiene` `[no-new-write-shell-script-bin]` + ShellCheck ratchet |
| Encrypt secrets with sops-nix; no plaintext private keys | `nix-hygiene` `[sops-encrypted-secrets]`, `[no-plaintext-private-key]` |
| No impure Nix (`<nixpkgs>`, `builtins.getEnv`, `builtins.currentSystem`) | `nix-hygiene` `[no-impure-nix]` |
| No placeholder Nix hashes (`sha256-AAA...=`, `0{52}`, `lib.fakeHash`) in `.nix` or `*hash*`/`*source*.json` | `nix-hygiene` `[no-placeholder-hash]` |
| Pi TS sources/tests auto-discovered; single/dir extensions registered in `home/cli/pi.nix` | Architecture (`home/cli/tsconfig.json` `include`, `managedDirExtensions`, `flake.nix` `pi-extensions` auto-discovery) + `nix-hygiene` `[pi-extension-registry]`, `[pi-extension-managed-sources]` |
| Every test file (`.test.py`, `.test.ts`, non-`pkgs/` `_test.go`) wired into CI/flake check | `nix-hygiene` `[wired-test-files]` (supports reasoned expiring header) |
| Every `pkgs/<dir>` Go package with `*_test.go` wired into `flake.nix` `packages`/`checks` | `nix-hygiene` `[wired-go-pkg-tests]` |
| No `state.json` reads/decodes in Noctalia Luau plugins; bounded large-transcript render | `nix-hygiene` `[no-noctalia-luau-state-json-decode]` + `checks.<system>.noctalia-toolbar` |
| `vault-v2` `schedulerStart` exported env vars covered by `workIntakeEnvAllowlist` | Nix assertion in `home/services/vault-v2.nix` + `nix-hygiene` `[vault-v2-work-intake-env-allowlist]` |
| No unguarded Linux-only `flake.nix` pkg/check refs breaking Darwin eval | `nix-hygiene` `[flake-cross-system-refs]` + `nix run .#check -- cross-eval` (`checks.{aarch64-darwin,aarch64-linux,x86_64-linux}`) |
| Nested `go.mod` in `buildGoModule` sets `subPackages` | `nix-hygiene` `[go-module-nested-subpackages]` |
| Stable profile paths for `xdph` `custom_picker_binary`; no `sudo nixos-rebuild`, `hyprctl keyword`, `--vo=wlshm`, `systemd.user` `ManagedOOMMemoryPressure*`, or cross-channel `*-unwrapped` | `nix-hygiene` `[xdph-stable-picker-path]`, `[no-sudo-nixos-rebuild]`, `[no-deprecated-hyprctl-keyword]`, `[no-mpv-vo-wlshm]`, `[no-user-managed-oom-pressure]`, `[no-cross-channel-unwrapped]` |
| Work host corporate/Netskope TLS parity & `server-no-private-ssh` | `checks.<system>.work-tls-parity` (in `fast`), `checks.x86_64-linux.server-no-private-ssh` |
| `/.scratch/` and `.worktrees/` stay gitignored; doc/skill relative links resolve | `nix-hygiene` `[scratch-gitignored]`, `[worktrees-gitignored]`, `[domain-doc-links]` |
| Rule table stays accurate and skills/docs do not recommend forbidden patterns | `nix-hygiene` `[rule-table-consistency]`, `[instruction-conflicts]`; `rule-conflict-check` skill |
| Stage new flake files immediately before checks/rebuilds | `repo-check` preflight (`git ls-files --others`) |
| Pre-push cross-host flake check & clean commit verification | `.githooks/pre-push` (`git-pre-push-guard`) + `.githooks/pre-commit` (`checks.<system>.fast` + TLA+ area checks) |
| Package scope (`home/` vs `system/`), `.override` before overlay, consult `docs/*.md` runbooks | `judgment` |

## Quality checks

1. **Inner edit loop (~1.1s + targeted check)**: run `nix build --builders '' --no-link .#checks.<system>.fast` (`nixfmt`, `statix`, `deadnix`, `nix-hygiene`) plus only the unit test or single-host eval for the files touched, or use `nix run .#check -- fast` / `nix run .#check -- pi-ext [file.test.ts]`.
2. **Pre-push / cross-host gate**: `git-pre-push-guard` runs `nix run .#nix-flake-check` on each distinct commit a push publishes, in a clean checkout of that commit, when the commit contains `flake.nix`. Run `nix build --builders '' --no-link .#checks.<system>.fast` and `nix run .#nix-flake-check` yourself before pushing, and run `nix run .#check -- cross-eval` after `flake.nix` or shared-module changes to verify every active host/system (`aarch64-darwin`, `aarch64-linux`, `x86_64-linux`) evaluates cleanly (and `nix build .#nixosConfigurations.<host>.config.system.build.toplevel` when verifying a full closure). The helper adds the public SSH host keys to the store and fetches/verifies the pinned Fulcrum Desktop archive via signed-in `gh` access, falling back to `git` over the `github-work` SSH alias when `gh` cannot access the Fulcrum repository.

## Activation

After requested changes that require Nix activation, automatically start or join the desktop rebuild flow using [`.agents/skills/nix-apply/SKILL.md`](.agents/skills/nix-apply/SKILL.md) (standing authorization — do not re-ask). Use the interactive auth prompt (in-session masked PAM modal via `elevate` on Linux Pi/OMP, or native SecurityAgent dialog via `darwin-nix-rebuild` on macOS), then verify `/run/current-system` and live services before reporting changes as applied. **Exception**: lock-only `nix-update` refreshes leave the current generation running unless activation was also requested.

## Post-task retro

After every non-trivial task (multi-file change, debugging/incident, new workflow, or any task that hit rework — skip for trivial edits and pure Q&A), close with a compact retro (or run `/retro` for deep sessions) clearly separated from work already executed:

- Label unexecuted proposals under **Suggested follow-ups (not executed)** so done work and proposals are never conflated.
- Prefix each entry with one primary-benefit flag: `[Time]` (less waiting/manual work), `[Cost]` (lower spend/resource use), or `[Other]` (correctness/reliability; also use `[Other]` for `None`).
- Cover **Determinism** (`pkgs/nix-hygiene`, Nix assertions, Go CLIs), **Automation & cost** (repeated lookups, waits, context bloat), and concrete **Guardrail** proposals — for each proposal, state the concrete benefit and ask explicitly whether the user wants it implemented (or write `[Other] None` when nothing warrants one).
