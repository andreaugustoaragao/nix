# NixOS Configuration (multi-machine, reproducible)

Declarative NixOS + Home Manager setup for multiple machines (x86_64 and aarch64), with Wayland desktops (Hyprland, Niri), modern CLI tools, and a full developer environment.

### Highlights
- **Wayland**: Hyprland and Niri (scrollable-tiling) via UWSM
- **Status bar**: Waybar with Kanagawa theme and rich modules
- **Apps**: Brave, Ghostty, Foot, Alacritty, VS Code, Neovim (LazyVim)
- **Services**: Mako, Wofi, Wlogout, SwayOSD, Hyprpaper, Fcitx5
- **Dev tooling**: Node.js 22, Python, Go, Java 21, Nix; LSPs; Docker/Podman, k8s, cloud CLIs
- **Secrets**: sops-nix + age recipients
- **Flakes**: Single repo drives all machines

## Machines
Defined in `machines.toml` and wired via `flake.nix`:

| Host | Platform | Role |
|---|---|---|
| `workstation` | x86_64-linux | Primary desktop, k3s, LLM serving |
| `hp-laptop` | x86_64-linux | Portable laptop, WiFi |
| `tala` | x86_64-linux | Headless security/auth/media/log server (Authentik 2026.11.0, Immich 3.4.2, PostgreSQL 16.16, Loki, Alloy, netwatch; isolated `home/server.nix`, autonomous daily `03:00` `nixos-26.11` upgrades) |
| `maui` | x86_64-linux | Home infrastructure server (Vaultwarden, Matrix, Grafana, Prometheus, Nginx, Time Machine SMB; autonomous daily `04:30` `nixos-26.11` upgrades) — see [`docs/maui.md`](docs/maui.md) |
| `prl-dev-vm` | aarch64-linux | Parallels Desktop dev VM (mac-work) |
| `vmw-dev-vm` | aarch64-linux | VMware Fusion dev VM (mac-work) |
| `mac-work` | aarch64-darwin | nix-darwin on the work MacBook |

For setting up a new dev VM (Parallels or VMware Fusion), see [`VM-SETUP.md`](VM-SETUP.md).

## Layout
```text
nix/
  flake.nix
  machines.toml
  hardware/         # Per-host hardware-configuration.nix
  system/           # NixOS system modules
  darwin/           # nix-darwin modules (mac-work)
  home/             # Home Manager modules (Linux + macOS)
  scripts/          # install-nixos.sh, sops helpers, dev-loop scripts
  secrets/          # Encrypted with sops-nix
  keys/             # age public keys (recipients)
  certs/            # Corporate root CAs
  VM-SETUP.md       # Parallels / VMware Fusion VM walkthrough
  SOPS-SETUP-GUIDE.md
```

## Usage
Prereqs: NixOS with flakes enabled (or nix-darwin for `mac-work`).

- Switch the current host to its machine profile:
```bash
# Linux hosts
sudo nixos-rebuild switch --flake .#workstation
sudo nixos-rebuild switch --flake .#hp-laptop
sudo nixos-rebuild switch --flake .#tala
sudo nixos-rebuild switch --flake .#maui
sudo nixos-rebuild switch --flake .#prl-dev-vm
sudo nixos-rebuild switch --flake .#vmw-dev-vm

# macOS (mac-work)
darwin-rebuild switch --flake .#mac-work
```

- Update inputs and rebuild:
```bash
nix flake update
sudo nixos-rebuild switch --flake .#workstation
```

Notes
- Home Manager is integrated as a NixOS module; a single `nixos-rebuild switch` applies both system and user configs.
- For remote deploys, you can use `--target-host`/`--use-remote-sudo` with `nixos-rebuild`.

## Secrets (sops-nix)
- Encrypted secrets live under `secrets/` and are managed by sops-nix.
- age recipients are in `keys/*.age.pub` per machine.
- See `SOPS-SETUP-GUIDE.md` for bootstrap steps (adding host keys, editing `secrets/secrets.yaml`).

## Desktop Notes
- Hyprland and Niri can be selected via sessions (UWSM).
- Grok Bot on `prl-dev-vm` and `workstation` is installed through Home Manager. `pkgs/grok-bot.nix` pins the upstream Linux release for both supported architectures.
- Waybar uses a Kanagawa-inspired theme.
- Niri keybind highlights:
  - Mod+Home / Mod+End jump to first/last column
  - Up/Down focus and move wrap across workspaces at top/bottom

## Troubleshooting
- Check `hardware/<machine>/hardware-configuration.nix` when hardware changes.
- Verify `machines.toml` entries (platform/profile/stateVersion).
- Regenerate secrets recipients if adding a new machine.

---
Personal, reproducible configs for daily development and Wayland workflows.
