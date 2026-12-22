# Perform Desktop Rebuilds as unprivileged builds with GUI-authorized closure activation

Desktop Rebuilds build the target system closure as the normal logged-in user and elevate only to activate that exact immutable Nix-store closure via an interactive human authentication boundary — never raw terminal `sudo -S`, passwordless rules, or credentials in chat/scripts. Inside interactive Linux Pi/OMP TUI sessions, the `elevate` extension (`/nix-apply` or `elevate` tool) builds unprivileged, validates the closure and `tmp.mount` parity, then authenticates directly in the masked PAM modal via `/run/wrappers/bin/sudo -k -A` with the one-shot AF_UNIX `pi-elevate-askpass` Go helper and immediate `sudo -K` ticket revocation; on macOS (`darwin-nix-rebuild`), activation runs an immutable store activator via SecurityAgent (`osascript ... with administrator privileges`). (The former `noctalia-nix-rebuild` desktop bar widget/helper has been retired in favor of in-session `elevate` / `/nix-apply`.)

## Consequences

- Agents have standing authorization to invoke the Desktop Rebuild flow directly; the OS GUI prompt or in-Pi masked PAM modal remains the sole human approval boundary.
- Activation must be verified by comparing `/run/current-system` against the built closure path, not by Git cleanliness or build exit code.
