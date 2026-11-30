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

- **Hosts**: `machines.toml` is the single source of truth for host metadata, platforms, profiles, and flags. Gate platform/profile differences via `pkgs.stdenv.hostPlatform.system` or `specialArgs` (`isWorkstation`, `isLaptop`, `isVm`, `isServer`, `isDarwinHost`, `isWorkMachine`, `personalOnly`, `useNoctalia`, `useDms`, `appearance`).
- **Unstable packages**: take `unstable-pkgs` from module arguments (`flake.nix` instantiates one shared set per host). Never call `import inputs.nixpkgs-unstable` inside a module.
- **Flake inputs**: pin transitive nixpkgs dependencies with `inputs.nixpkgs.follows = "nixpkgs"`, update selectively with `nix flake update <name>`, and keep `flake.lock` intact.
- **Package scope**: add user apps/dotfiles under `home/` (`home.packages`) and system-wide tools/services under `system/` (`environment.systemPackages`). Use `.override` / `.overrideAttrs` before adding an overlay; inside overlays use `final` for dependencies and `prev` for the modified package.
- **Secrets**: encrypt with **sops-nix** (`secrets/*.yaml`, age keys in `.sops.yaml`) and pass decrypted runtime paths (`config.sops.secrets.<name>.path` → `/run/secrets/`). Never inline plaintext secrets in Nix expressions.
- **Stage new flake files immediately**: Nix flakes evaluate only the Git index. Run `git add <path>` right after creating any new file the flake reads (modules, packages, patches, scripts, assets) before running checks or rebuilds — no need to commit. **Exception**: never stage `/.scratch/` (gitignored local tickets).
- **Operational runbooks**: consult `docs/*.md` when modifying `maui`, `workstation` KVM guests (`workstation-worker`, `workstation-k8s-vm`), Polkit GUI elevation, `noctalia-nix-rebuild`, agent browsers, or Shared Vault recovery.

## Quality checks

Before considering a Nix change complete:

1. `nix build --no-link .#checks.<system>.format .#checks.<system>.statix .#checks.<system>.deadnix` (RFC 166 `nixfmt`, `statix`, `deadnix`)
2. `nix flake check --no-build` (evaluates all flake outputs, hosts, and parity assertions)
3. Relevant unit/integration checks (e.g. `.#checks.<system>.<check>` or `python3 <file>.test.py`) and `nix build .#nixosConfigurations.<host>.config.system.build.toplevel` when appropriate

## Activation

After requested changes that require Nix activation, automatically start or join the desktop rebuild flow using [`.agents/skills/nix-apply/SKILL.md`](.agents/skills/nix-apply/SKILL.md) (standing authorization — do not re-ask). Let the native GUI authentication dialog collect credentials, then verify `/run/current-system` and live services before reporting changes as applied.
