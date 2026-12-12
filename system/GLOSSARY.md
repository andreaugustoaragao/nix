# Fleet & Host Infrastructure

The multi-machine host topology, isolation boundaries, secret ownership, and homelab server roles declared by this flake.

## Host Taxonomy

**Host**:
A named machine entry in `machines.toml` built into a NixOS or nix-darwin system configuration.
_Avoid_: box, node (except for Kubernetes), machine

**Profile**:
The hardware and runtime shape of a Host (`workstation`, `vm`, `server`, `maui`, `darwin`, `worker`, `kubernetes`, `gcp-agent`), independent of trust domain.
_Avoid_: role, flavor, preset

**Role**:
The security, credential, and hardening domain governing a Host or workstation user account (`personal`, `work`, `personal-server`, `work-server`, or `workstation-dual`).
_Avoid_: profile, flavor, preset

**Work Context**:
A Host assigned the `work` or `work-server` Role (`mac-work`, `prl-dev-vm`, `vmw-dev-vm`, `gcp-aragao-agent-wk`, `workstation-worker`, `workstation-k8s-vm`, `prl-k8s-vm`) or the Work User on `workstation`, receiving work-scoped credentials, corporate CAs, and Fulcrum integrations.
_Avoid_: corporate host, work profile, work machine

**Work User**:
The unprivileged `aragao-work` account on the dual-role `workstation`, isolated at the UNIX user, SOPS, browser, and egress-network boundaries from the personal admin user (`aragao`).
_Avoid_: work profile, secondary user

**Build Worker**:
The isolated KVM guest (`workstation-worker`) hosted on `workstation` with the `work-server` Role that runs unprivileged Nix remote builds and work agent compilation jobs without host filesystem shares, personal keys, or desktop credentials.
_Avoid_: builder VM, agent VM, workstation guest

**Kubernetes Guest**:
A dedicated NixOS KVM/Parallels VM (`workstation-k8s-vm`, `prl-k8s-vm`) with the `work-server` Role running an isolated K3s cluster with its own disks and network, separate from any desktop host.
_Avoid_: local k3s, host cluster

## Homelab Servers

**Tala**:
The server Host (`profile = server`) owning Authentik IdP, `netwatch`, centralized Loki ingest, and the private Immich pilot.
_Avoid_: VPS, gateway box

**Maui**:
The self-sufficient LAN-hosted home server Host (`profile = maui`) owning `/data` storage, Vaultwarden, Continuwuity Matrix, Grafana/Prometheus, `matrix-ops`, Samba Time Machine, and Nginx/ACME TLS (with per-service LAN or Cloudflare ingress).
_Avoid_: NAS box, home server

**Netwatch**:
The Go firewall advisory, exposure-drift, and syslog anomaly daemon running on Tala.
_Avoid_: security daemon, alert bot

**Matrix-Ops**:
The Go ChatOps, alert-webhook, and fleet-briefing daemon running on Maui for Matrix operations rooms.
_Avoid_: matrix bot, alert bridge

## Trust Boundaries

**Secret Bundle**:
A role- or host-scoped SOPS-encrypted YAML file (`secrets/personal.yaml`, `secrets/work.yaml`, `secrets/hosts/<host>.yaml`, `secrets/cursor-bridge.yaml`, `secrets/maui.yaml`, `secrets/tala.yaml`, `secrets/netadmin.yaml`, `secrets/gcp/*.yaml`, `secrets/workers/*.yaml`) encrypted only to authorized age recipients.
_Avoid_: vault file, env file

**Client Signing Key**:
A root-held per-host Nix store signing key whose public key is pinned on the Build Worker so imported build inputs are verified without trusting the SSH builder account.
_Avoid_: builder key, SSH key
