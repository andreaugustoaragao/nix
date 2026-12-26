# NixOS & nix-darwin Flake

Multi-machine NixOS, nix-darwin, and Home Manager flake driven by `machines.toml`.

## Pointers

- **Issues / triage**: `.scratch/` (gitignored; never stage). See `docs/agents/issue-tracker.md` and `docs/agents/triage-labels.md`.
- **Architecture / terminology**: `GLOSSARY-MAP.md` (`system/`, `home/desktop/`, `home/cli/`), `docs/adr/`, and `docs/agents/domain.md`.
- **Runbooks**: read `docs/*.md` before modifying `maui`, `workstation` KVM guests, Polkit GUI elevation, agent browsers, or Shared Vault recovery.
- **Rule ledger**: `docs/agents/rule-enforcement.md` (when corrected, add/promote a row there; `nix-hygiene` enforces most rules in ~1.1s).

## Authoring invariants

- **Hosts**: `machines.toml` is the single source of truth; gate via `pkgs.stdenv.hostPlatform.system` or `specialArgs` (`isWorkstation`, `isVm`, `isServer`, `isDarwinHost`, `isWorkMachine`, `personalOnly`, `useNoctalia`, `appearance`).
- **Inputs & packages**: pin `inputs.nixpkgs.follows = "nixpkgs"` and update via `nix run .#flake-bump -- <name>|-all` on clean `main`. Put user apps/dotfiles in `home/`, system-wide tools/services in `system/`. Take `unstable-pkgs` as a module arg. Prefer `.override`/`.overrideAttrs` over overlays (inside overlays: `final` for deps, `prev` for modified).
- **Scripts & secrets**: write new automation in Go (not Python) and shell helpers with `pkgs.writeShellApplication`. Encrypt secrets with sops-nix (`secrets/*.yaml`) and pass `config.sops.secrets.<name>.path`.
- **Git index**: `git add <path>` new flake-read files immediately before checks or rebuilds (never stage `/.scratch/`).

## Quality checks

- **Inner loop (~1.1s)**: `nix build --builders '' --no-link .#checks.<system>.fast` (`nixfmt`, `statix`, `deadnix`, `nix-hygiene`) or `nix run .#check -- fast` / `nix run .#check -- pi-ext [file.test.ts]`, plus targeted tests for touched files.
- **Cross-host / pre-push**: `nix run .#check -- cross-eval` after `flake.nix` or shared-module changes; `nix run .#nix-flake-check` before pushing (`git-pre-push-guard` runs it on commits touching `flake.nix`).

## Activation

After requested Nix changes needing activation, run [`.agents/skills/nix-apply/SKILL.md`](.agents/skills/nix-apply/SKILL.md) automatically (standing authorization — do not re-ask) and verify `/run/current-system` and live services. Lock-only `nix-update` refreshes skip activation unless requested.

## Post-task retro

After non-trivial tasks (skip trivial edits and Q&A), close with a compact retro:
- Separate unexecuted proposals under **Suggested follow-ups (not executed)**.
- Prefix each item with `[Time]`, `[Cost]`, or `[Other]`.
- Cover **Determinism**, **Automation & cost**, and **Guardrails** with concrete benefit + ask whether to implement (or `[Other] None`).
