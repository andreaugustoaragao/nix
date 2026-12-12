# Isolate Hosts by Role and Split `workstation` into Dual UNIX Users

`machines.toml` separates hardware/runtime **Profile** from security **Role** (`personal`, `work`, `personal-server`, `work-server`, and `workstation-dual`), replacing `isWorkMachine`, `personalOnly`, and the monolithic `secrets/secrets.yaml` bundle with role- and host-scoped Secret Bundles. On `workstation`, `aragao` (UID 1000, `wheel`, `netadmin`, `vaultctl`) owns personal and host-admin state, while an unprivileged `aragao-work` account (UID 1001, `homeMode = "0700"`) owns Fulcrum, Shared Vault, corporate CAs (via user environment variables), and work credentials, enforced by kernel policy routing plus `OUTPUT`/`POSTROUTING` SNAT to `192.168.10.76` and loopback UID ACLs.

## Considered Options

- **Keep one desktop UID with `bwrap` sandboxes only**: rejected because autonomous agents, IDE extensions, and local MCP servers running under the same UNIX user share `/run/secrets/`, `ssh-agent`, browser profiles, and loopback sockets.
- **Move the work desktop into a KVM guest on `workstation`**: deferred as heavier operationally than dual UNIX users with separate `greetd` VT sessions, though it remains a clean upgrade path if full kernel separation is later wanted for work GUI workloads.
- **Run `ip rule` / `prefsrc` alone without `OUTPUT` anti-spoof or loopback ACLs**: rejected because unbound sockets initially pick primary `.75` before `POSTROUTING` SNAT and host-wide `127.0.0.1` ports (`agent-browsers`, `fulcrum`) are reachable across UIDs on a shared kernel.

## Consequences

- Extends ADR-0007 (`secrets/secrets.yaml` splits into `personal.yaml`, `work.yaml`, `cursor-bridge.yaml`, and per-host `secrets/hosts/<host>.yaml`; `secrets/bitwarden.yaml` is retired as work uses an independent Vaultwarden account via `vault_email_work` without `vaultctl` or family org access).
- Updates ADR-0003: `workstation-worker` moves to the `work-server` Role (work-only GitHub/GPG/LiteLLM credentials, `agent-desktop-parity` targets `aragao-work` instead of `aragao`).
- Shared local inference (**Strata**) runs as a hardened system service on `127.0.0.1:8080` so both workstation roles share one 20 GiB GPU/RAM model instance.
- Strict `work` hosts carry zero personal SSH/GPG keys (pulling this flake read-only over HTTPS) and disable unattended root auto-upgrades.
