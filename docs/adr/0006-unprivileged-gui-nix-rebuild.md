# Perform Desktop Rebuilds as unprivileged builds with GUI-authorized closure activation

Desktop Rebuilds build the target system closure as the normal logged-in user and elevate only to activate that exact immutable Nix-store closure via an interactive human authentication boundary — never raw terminal `sudo -S`, passwordless rules, or credentials in chat/scripts. On Linux desktop bars and non-Pi callers (`noctalia-nix-rebuild`), activation runs via `pkexec --disable-internal-agent` inside a transient `systemd --user` unit (surviving Noctalia restarts) and rejects live `tmp.mount` transitions that would tear down D-Bus/logind; inside interactive Linux Pi TUI sessions, the `elevate` extension (`/nix-apply` or `elevate` tool) applies the same unprivileged build, closure validation, and `tmp.mount` guard, then authenticates directly in Pi's masked PAM modal via `/run/wrappers/bin/sudo -k -A` with the one-shot AF_UNIX `pi-elevate-askpass` Go helper and immediate `sudo -K` ticket revocation; on macOS (`darwin-nix-rebuild`), activation runs an immutable store activator via SecurityAgent (`osascript ... with administrator privileges`).

## Consequences

- Agents have standing authorization to invoke the Desktop Rebuild flow directly; the OS GUI prompt or in-Pi masked PAM modal remains the sole human approval boundary.
- Activation must be verified by comparing `/run/current-system` against the built closure path, not by Git cleanliness or build exit code.
