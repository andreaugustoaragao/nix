# Rule enforcement table

When corrected, fix the mistake and add a row here. If the rule was already listed with `judgment`, promote it to a higher level (architecture, type/check, or test) in the same change. Drop a row once its mistake can no longer happen.

| Rule | Enforcement |
| --- | --- |
| Single host metadata source (`machines.toml`) & `pkgs.stdenv.hostPlatform.system` | `nix-hygiene` `[no-deprecated-pkgs-system]`; `flake.nix` reads `machines.toml` |
| Take `unstable-pkgs` as module arg (never `import inputs.nixpkgs-unstable`; [ADR-0001](../adr/0001-machines-toml-driven-flake.md)) | `nix-hygiene` `[no-local-unstable-import]` |
| Pin transitive `inputs.nixpkgs.follows = "nixpkgs"` | `nix-hygiene` `[flake-nixpkgs-follows]` |
| Write new automation/helpers in Go (no new `.py` or inline Python heredocs; [ADR-0012](../adr/0012-go-for-automation-scripts.md)) | `nix-hygiene` `[no-new-python-scripts]` + shrinking `legacy-python-baseline.txt` |
| Use `pkgs.writeShellApplication` (no new `writeShellScriptBin`, zero new ShellCheck issues) | `nix-hygiene` `[no-new-write-shell-script-bin]` + ShellCheck ratchet |
| Encrypt secrets with sops-nix; no plaintext private keys | `nix-hygiene` `[sops-encrypted-secrets]`, `[no-plaintext-private-key]` |
| No impure Nix (`<nixpkgs>`, `builtins.getEnv`, `builtins.currentSystem`) | `nix-hygiene` `[no-impure-nix]` |
| No placeholder Nix hashes (`sha256-AAA...=`, `0{52}`, `lib.fakeHash`) in `.nix` or `*hash*`/`*source*.json` | `nix-hygiene` `[no-placeholder-hash]` |
| Pi TS sources/tests auto-discovered; single/dir extensions registered in `home/cli/pi.nix` | Architecture (`home/cli/tsconfig.json` `include`, `managedDirExtensions`, `flake.nix` `pi-extensions` auto-discovery) + `nix-hygiene` `[pi-extension-registry]`, `[pi-extension-managed-sources]` |
| OMP extensions wired in `home/cli/omp.nix` (or `tyler-browser.nix`) and `flake.nix` `checks` | `nix-hygiene` `[omp-extension-registry]` |
| No blocking async locks / manual Promises in Pi `tool_call` hooks (parallel tool batches prepare all `tool_call` hooks before executing any tool) | `nix-hygiene` `[pi-tool-call-no-blocking-async]` + `home/cli/pi-extensions/tool-ergonomics.test.ts` |
| Every test file (`.test.py`, `.test.ts`, non-`pkgs/` `_test.go`) wired into CI/flake check | `nix-hygiene` `[wired-test-files]` (supports reasoned expiring header) |
| Every `pkgs/<dir>` Go module with `*_test.go` has a test-enabled derivation registered under `flake.nix` `checks` | `nix-hygiene` `[wired-go-pkg-tests]`; a `packages` export alone is not a check |
| No `state.json` reads/decodes in Noctalia Luau plugins; bounded large-transcript render | `nix-hygiene` `[no-noctalia-luau-state-json-decode]` + `checks.<system>.noctalia-toolbar` |
| `vault-v2` `schedulerStart` exported env vars covered by `workIntakeEnvAllowlist` | Nix assertion in `home/services/vault-v2.nix` + `nix-hygiene` `[vault-v2-work-intake-env-allowlist]` |
| No unguarded Linux-only `flake.nix` pkg/check refs breaking Darwin eval | `nix-hygiene` `[flake-cross-system-refs]` + `nix run .#check -- cross-eval` (`checks.{aarch64-darwin,aarch64-linux,x86_64-linux}`) |
| Nested `go.mod` in `buildGoModule` sets `subPackages` | `nix-hygiene` `[go-module-nested-subpackages]` |
| Stable profile paths for `xdph` `custom_picker_binary`; no `sudo nixos-rebuild`, `hyprctl keyword`, `--vo=wlshm`, `systemd.user` `ManagedOOMMemoryPressure*`, or cross-channel `*-unwrapped` | `nix-hygiene` `[xdph-stable-picker-path]`, `[no-sudo-nixos-rebuild]`, `[no-deprecated-hyprctl-keyword]`, `[no-mpv-vo-wlshm]`, `[no-user-managed-oom-pressure]`, `[no-cross-channel-unwrapped]` |
| Work host corporate/Netskope TLS parity & `server-no-private-ssh` | `checks.<system>.work-tls-parity` (in `fast`), `checks.x86_64-linux.server-no-private-ssh` |
| `/.scratch/` and `.worktrees/` stay gitignored; doc/skill relative links resolve | `nix-hygiene` `[scratch-gitignored]`, `[worktrees-gitignored]`, `[domain-doc-links]` |
| Rule table stays accurate and skills/docs do not recommend forbidden patterns | `nix-hygiene` `[rule-table-consistency]`, `[instruction-conflicts]`; `rule-conflict-check` skill |
| Tyler browser/vault rules bundled into `agy` plugin & cross-agent `SKILL.md` parity | `nix-hygiene` `[tyler-browser-agent-parity]` + `checks.<system>.agent-desktop-parity` |
| Stage new flake files immediately before checks/rebuilds | `repo-check` preflight (`git ls-files --others`) |
| Pre-push cross-host flake check & clean commit verification | `.githooks/pre-push` (`git-pre-push-guard`) + `.githooks/pre-commit` (`checks.<system>.fast` + TLA+ area checks) |
| Package scope (`home/` vs `system/`), `.override` before overlay, consult `docs/*.md` runbooks | `judgment` |
