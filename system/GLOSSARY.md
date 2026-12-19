# Fleet & Host Infrastructure

The multi-machine host topology, isolation boundaries, secret ownership, and homelab server roles declared by this flake.

## Host Taxonomy

**Host**:
A named machine entry in `machines.toml` built into a NixOS or nix-darwin system configuration.
_Avoid_: box, node (except for Kubernetes), machine

**Profile**:
The coarse operational role assigned to a Host (`workstation`, `vm`, `server`, `maui`, `darwin`, `worker`, `kubernetes`, `gcp-agent`).
_Avoid_: role, flavor, preset

**Work Machine**:
A Host flagged `isWorkMachine = true` (`prl-dev-vm`, `vmw-dev-vm`, `mac-work`, `gcp-aragao-agent-wk`) that receives work-scoped tooling and Fulcrum integrations, as opposed to personal-only hosts.
_Avoid_: corporate host, work profile

**Development VM**:
The **Work Machine** named `prl-dev-vm` that Andre uses for development in Parallels. Use the full **Host** name in maintenance requests to distinguish it from `vmw-dev-vm`.
_Avoid_: devvm, dev VM (in host lists)

**Build Worker**:
The isolated KVM guest (`workstation-worker`) hosted on `workstation` that runs unprivileged Nix remote builds and agent compilation jobs without host filesystem shares or desktop credentials.
_Avoid_: builder VM, agent VM, workstation guest

**Kubernetes Guest**:
A dedicated NixOS KVM/Parallels VM (`workstation-k8s-vm`, `prl-k8s-vm`) running an isolated K3s cluster with its own disks and network, separate from any desktop host.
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
A host- or domain-scoped SOPS-encrypted YAML file (`secrets/secrets.yaml`, `secrets/maui.yaml`, `secrets/tala.yaml`, `secrets/bitwarden.yaml`) encrypted only to authorized age recipients.
_Avoid_: vault file, env file

**Client Signing Key**:
A root-held per-host Nix store signing key whose public key is pinned on the Build Worker so imported build inputs are verified without trusting the SSH builder account.
_Avoid_: builder key, SSH key
