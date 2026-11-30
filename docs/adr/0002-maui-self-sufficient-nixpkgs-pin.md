# Pin `maui` to its own `nixpkgs-maui` input without workstation dependencies

Maui pins its own stable `nixpkgs-maui` input (`nixos-26.11`) and imports only `system/maui/` without private `fulcrum-src` inputs or workstation Home Manager modules. This keeps the home server rebuildable and recoverable from bare metal directly on Maui even when `workstation`, private work GitHub SSH keys, or desktop inputs are unavailable.

## Considered Options

- **Share `inputs.nixpkgs` or `inputs.nixpkgs-unstable` with desktop hosts**: rejected because desktop channel bumps or private input failures would couple Maui recovery to workstation state.
