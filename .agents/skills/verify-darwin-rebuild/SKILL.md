---
name: verify-darwin-rebuild
description: Verify darwin-nix-rebuild dual-lock invariants after edits to pkgs/darwin-nix-rebuild/main.go.
---

# Darwin Rebuild Dual-Lock Verification

Run `go run -C pkgs/darwin-nix-rebuild/verification .` from the Nix repository root with Go 1.24+ and Java 21. First use downloads checksum-pinned TLC 1.7.4 (or uses `$XDG_CACHE_HOME/network-verification/tla2tools-1.7.4.jar` / `TLA2TOOLS`).

- **Covered files**: `pkgs/darwin-nix-rebuild/main.go` (`Start`, `JobActive`)
- **Configs**:
  - `fixed.cfg`: must pass with 0 invariant violations and 0 deadlocks (`AtMostOneActiveRunner`).
  - `no_launch_lock.cfg`: replays missing `launch.lock`; must fail on `AtMostOneActiveRunner`.
  - `early_unlock.cfg`: replays premature `launch.lock` release before `run.lock` acquisition; must fail on `AtMostOneActiveRunner`.
- **Sync baseline**: `8b40989`.
