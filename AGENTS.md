# NixOS & nix-darwin Flake

Multi-machine NixOS, nix-darwin, and Home Manager flake driven by `machines.toml`.

## Pointers

- **Issues / triage**: `.scratch/` (gitignored; never stage). See `docs/agents/issue-tracker.md` and `docs/agents/triage-labels.md`.
- **Architecture / terminology**: `GLOSSARY-MAP.md` (`system/`, `home/desktop/`, `home/cli/`), `docs/adr/`, and `docs/agents/domain.md`.
- **Runbooks**: read `docs/*.md` before modifying `maui`, `workstation` KVM guests, Polkit GUI elevation, agent browsers, or Shared Vault recovery.
- **Flake input updates**: follow the [nix-update workflow](.agents/skills/nix-update/SKILL.md).

## Authoring invariants

- **Hosts**: `machines.toml` is the single source of truth; gate via `pkgs.stdenv.hostPlatform.system` or `specialArgs` (`isWorkstation`, `isVm`, `isServer`, `isDarwinHost`, `isWorkMachine`, `personalOnly`, `useNoctalia`, `appearance`).
- **Inputs & packages**: pin `inputs.nixpkgs.follows = "nixpkgs"`. Put user apps/dotfiles in `home/`, system-wide tools/services in `system/`. Take `unstable-pkgs` as a module arg. Prefer `.override`/`.overrideAttrs` over overlays (inside overlays: `final` for deps, `prev` for modified).
- **Scripts & secrets**: write new automation in Go (not Python) and shell helpers with `pkgs.writeShellApplication`. Encrypt secrets with sops-nix (`secrets/*.yaml`) and pass `config.sops.secrets.<name>.path`.
- **Git index**: `git add <path>` new flake-read files immediately before checks or rebuilds (never stage `/.scratch/`).

## Quality checks

- **Inner loop (~1.1s)**: `nix build --builders '' --no-link .#checks.<system>.fast` (`nixfmt`, `statix`, `deadnix`, `nix-hygiene`) or `nix run .#check -- fast` / `nix run .#check -- pi-ext [file.test.ts]`, plus targeted tests for touched files.
- **Cross-host / pre-push**: `nix run .#check -- cross-eval` after `flake.nix` or shared-module changes; `nix run .#nix-flake-check` before pushing (`git-pre-push-guard` runs it on commits touching `flake.nix`).

## Activation

After requested Nix changes needing activation (approved `2027-01-01 19:35 MT`, amended `19:37 MT`), run [`.agents/skills/nix-apply/SKILL.md`](.agents/skills/nix-apply/SKILL.md) automatically (Tier 1 implicit authorization) for **`workstation` and `prl-dev-vm` ONLY** whenever activation follows from work Andre started — still requiring an unprivileged build, `tmp.mount` parity check, and live `/run/current-system` + service verification. Lock-only `nix-update` refreshes skip activation unless requested. **All other hosts (`mac-work` / `darwin-nix-rebuild`, `maui`, `tala`, etc.)** require explicit Tier 2 approval from Andre via `[Orchestrator]` → Grok Bot first (record approval timestamp and exact host scope).

## Post-task retro

After non-trivial tasks (skip trivial edits and Q&A), close with a compact retro:
- Separate unexecuted proposals under **Suggested follow-ups (not executed)**.
- Prefix each item with `[Time]`, `[Cost]`, or `[Other]`.
- Cover **Determinism**, **Automation & cost**, and **Guardrails** with concrete benefit + ask whether to implement (or `[Other] None`).

## Rule enforcement table

When corrected, fix the mistake and add its rule here. If a rule already exists but depends on judgment, promote it to architecture, a type or check, or a test in the same change. Drop rules whose mistakes can no longer happen.

| Rule | Enforcement |
| --- | --- |
| Single host metadata source (`machines.toml`) & `pkgs.stdenv.hostPlatform.system` | `nix-hygiene` `[no-deprecated-pkgs-system]`, `[no-hardcoded-workstation-display]`; `flake.nix` reads `machines.toml` |
| Take `unstable-pkgs` as module arg (never `import inputs.nixpkgs-unstable`; [ADR-0001](docs/adr/0001-machines-toml-driven-flake.md)) | `nix-hygiene` `[no-local-unstable-import]` |
| Pin transitive `inputs.nixpkgs.follows = "nixpkgs"` | `nix-hygiene` `[flake-nixpkgs-follows]` |
| Flake input updates use the [nix-update workflow](.agents/skills/nix-update/SKILL.md) | `flake-bump` owns sync and update; `nix-hygiene` `[instruction-conflicts]` rejects raw update recipes in agent instructions |
| Write new automation/helpers in Go (no new `.py` or inline Python heredocs; [ADR-0012](docs/adr/0012-go-for-automation-scripts.md)) | `nix-hygiene` `[no-new-python-scripts]` + shrinking `legacy-python-baseline.txt` |
| Use `pkgs.writeShellApplication` (no new `writeShellScriptBin`, zero new ShellCheck issues) | `nix-hygiene` `[no-new-write-shell-script-bin]` + ShellCheck ratchet |
| Encrypt secrets with sops-nix; no plaintext private keys | `nix-hygiene` `[sops-encrypted-secrets]`, `[no-plaintext-private-key]` |
| No impure Nix (`<nixpkgs>`, `builtins.getEnv`, `builtins.currentSystem`) | `nix-hygiene` `[no-impure-nix]` |
| No placeholder Nix hashes (`sha256-AAA...=`, `0{52}`, `lib.fakeHash`) in `.nix` or `*hash*`/`*source*.json` | `nix-hygiene` `[no-placeholder-hash]` |
| Pi TS sources/tests auto-discovered; single/dir extensions registered in `home/cli/pi.nix` | Architecture (`home/cli/tsconfig.json` `include`, `managedDirExtensions`, `flake.nix` `pi-extensions` auto-discovery) + `nix-hygiene` `[pi-extension-registry]`, `[pi-extension-managed-sources]` |
| OMP extensions wired in `home/cli/omp.nix` (or `tyler-browser.nix`) and `flake.nix` `checks` | `nix-hygiene` `[omp-extension-registry]` |
| No blocking async locks / manual Promises in Pi `tool_call` hooks (parallel tool batches prepare all `tool_call` hooks before executing any tool) | `nix-hygiene` `[pi-tool-call-no-blocking-async]` + `home/cli/pi-extensions/tool-ergonomics.test.ts` |
| Every test file (`.test.py`, `.test.ts`, non-`pkgs/` `_test.go`) wired into CI/flake check | `nix-hygiene` `[wired-test-files]` (supports reasoned expiring header) |
| Every `pkgs/<dir>` Go module with `*_test.go` has a test-enabled derivation registered under `flake.nix` `checks` covering all test packages | `nix-hygiene` `[wired-go-pkg-tests]`; rejects `packages`-only exports, `doCheck = false`, and `subPackages` omitting internal tests without `checkPhase` |
| No `state.json` reads/decodes in Noctalia Luau plugins; bounded large-transcript render | `nix-hygiene` `[no-noctalia-luau-state-json-decode]` + `checks.<system>.noctalia-toolbar` |
| `vault-v2` `schedulerStart` exported env vars covered by `workIntakeEnvAllowlist` | Nix assertion in `home/services/vault-v2.nix` + `nix-hygiene` `[vault-v2-work-intake-env-allowlist]` |
| No unguarded Linux-only `flake.nix` pkg/check refs breaking Darwin eval | `nix-hygiene` `[flake-cross-system-refs]` + `nix run .#check -- cross-eval` (`checks.{aarch64-darwin,aarch64-linux,x86_64-linux}`) |
| Nested `go.mod` in `buildGoModule` sets `subPackages` | `nix-hygiene` `[go-module-nested-subpackages]` |
| Stable profile paths for `xdph` `custom_picker_binary`; no `sudo nixos-rebuild`, `hyprctl keyword`, legacy `hyprctl dispatch`, `--vo=wlshm`, `systemd.user` `ManagedOOMMemoryPressure*`, cross-channel `*-unwrapped`, or full `pkgs.clang` in `home.packages` | `nix-hygiene` `[xdph-stable-picker-path]`, `[no-sudo-nixos-rebuild]`, `[no-deprecated-hyprctl-keyword]`, `[no-legacy-hyprctl-dispatch]`, `[no-mpv-vo-wlshm]`, `[no-user-managed-oom-pressure]`, `[no-cross-channel-unwrapped]`, `[no-home-pkgs-clang]` |
| Work host corporate/Netskope TLS parity & `server-no-private-ssh` | `checks.<system>.work-tls-parity` (in `fast`), `checks.x86_64-linux.server-no-private-ssh` |
| `/.scratch/` and `.worktrees/` stay gitignored; doc/skill relative links resolve | `nix-hygiene` `[scratch-gitignored]`, `[worktrees-gitignored]`, `[domain-doc-links]` |
| Rule table stays accurate and skills/docs do not recommend forbidden patterns | `nix-hygiene` `[rule-table-consistency]`, `[instruction-conflicts]`; `rule-conflict-check` skill |
| Tyler browser/vault rules bundled into `agy` plugin & cross-agent `SKILL.md` parity | `nix-hygiene` `[tyler-browser-agent-parity]` + `checks.<system>.agent-desktop-parity` |
| No Claude or Anthropic packages, providers, credentials, or model slugs | `nix-hygiene` `[no-claude-anthropic]` + `checks.<system>.agent-desktop-parity` |
| Corporate LiteLLM/WebAI & work SOPS secrets (`secrets/work.yaml`) excluded from `workstation` | `nix-hygiene` `[work-secrets-isolation]` + `checks.<system>.agent-desktop-parity` + `checks.<system>.workstation-security` |
| Stage new flake files immediately before checks/rebuilds | `repo-check` preflight (`git ls-files --others`) |
| Pre-push cross-host flake check & clean commit verification | `.githooks/pre-push` (`git-pre-push-guard`) + `.githooks/pre-commit` (`checks.<system>.fast` + TLA+ area checks) |
| Package scope (`home/` vs `system/`), `.override` before overlay, consult `docs/*.md` runbooks | `judgment` |
