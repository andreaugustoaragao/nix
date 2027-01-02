# Isolate agent and build jobs in a KVM Build Worker with per-client Nix signing

> **Status: Superseded / Decommissioned (2027-01-02)** — The `workstation-worker` KVM guest and client tooling were decommissioned. The untrusted per-client Nix store signing pattern remains in active use for the `mac-work` → `prl-dev-vm` remote Linux builder (`secrets/prl-builder/`, `system/prl-linux-builder.nix`, `darwin/linux-builder.nix`).

`workstation` runs untrusted compilation and agent jobs inside a dedicated KVM guest (`workstation-worker`, capped at 20 vCPUs / 104 GiB) with no host filesystem shares, desktop credentials, GPU passthrough, or privileged host sockets. Nix remote builds use a separate untrusted SSH account paired with distinct root-held Client Signing Keys whose public keys are pinned on the Build Worker, preserving store signature verification without elevating the SSH account to a trusted Nix user.

## Considered Options

- **Run agents under the desktop user or a separate host UNIX account**: rejected because both share the desktop kernel and expose desktop state or credentials.
- **Add the SSH builder account to `trusted-users`**: rejected because trusted Nix users have effective root equivalence on the daemon.
