# Drive all hosts from `machines.toml` with one shared `unstable-pkgs`

All NixOS, nix-darwin, and guest Hosts are declared as data entries in `machines.toml` and assembled by `flake.nix` (`setSpecialArgs`), passing one shared `unstable-pkgs` instance per Host. Centralizing host metadata prevents per-machine drift across shared modules, and sharing `unstable-pkgs` avoids repeated full `nixpkgs-unstable` evaluations that double memory and evaluation time.

## Consequences

- Modules must take `unstable-pkgs` as a function argument and never call `import inputs.nixpkgs-unstable` directly.
- Adding a new Host or flag means editing `machines.toml` and `setSpecialArgs` in `flake.nix`, not copying flake boilerplate.
