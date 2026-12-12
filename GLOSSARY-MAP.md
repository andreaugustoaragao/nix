# Glossary Map

## Contexts

- [Fleet & Host Infrastructure](./system/GLOSSARY.md): hosts, profiles, KVM guests, SOPS trust boundaries, and homelab servers (`tala`, `maui`)
- [Wayland Desktop & UX](./home/desktop/GLOSSARY.md): compositors, desktop shells, appearance/theming, browser profiles, dictation, Herdr Desktop, and desktop rebuilds
- [Agent Harness & Workflows](./home/cli/GLOSSARY.md): coding agents, portable skills, parity contracts, isolated agent browsers, Shared Vault, and Fulcrum/work-intake

## Relationships

- **Fleet & Host Infrastructure → Wayland Desktop & UX**: host Profiles and Roles (`machines.toml`, `colorScheme`, `desktopShell`, `contextRole`) select which desktop shell, palette, browsers, and services a graphical session runs
- **Fleet & Host Infrastructure ↔ Agent Harness & Workflows**: `workstation` (`aragao-work`), `prl-dev-vm`, and `workstation-worker` share a strict Agent Harness parity contract while keeping host SOPS identities, personal accounts, and Nix signing keys isolated
- **Wayland Desktop & UX ↔ Agent Harness & Workflows**: Herdr Desktop hosts agent workspaces and preview/status mods; isolated Agent Browsers and Voxtype bridge desktop UI with agent workflows
