# Write all new automation, CLIs, and deterministic scripts in Go

All new repository automation, linters, helper CLIs, and operational scripts are written in **Go** (zero-dependency stdlib where practical, packaged with `buildGoModule` and `doCheck = true`) rather than Python. Go produces single self-contained binaries with compile-time type checking, fast startup, built-in `go test`, and zero runtime interpreter or site-packages drift across NixOS and macOS hosts.

## Consequences

- Existing `.py` scripts are grandfathered on a ratchet-only allowlist (`pkgs/nix-hygiene/legacy-python-baseline.txt`) until retired or migrated to Go.
- `checks.<system>.nix-hygiene` rejects any new `.py` file (`[no-new-python-scripts]`) and flags removed legacy `.py` files (`[stale-python-baseline]`) so the baseline can only shrink.
- Tiny shell wrappers (e.g. `writeShellScript`, git hooks) remain acceptable only for trivial process `exec` glue; any non-trivial logic goes in Go.
