# Perform Desktop Rebuilds as unprivileged builds with GUI-authorized closure activation

Desktop Rebuilds build the target system closure as the normal logged-in user and elevate only to activate that exact immutable Nix-store closure via native OS GUI authentication — never terminal `sudo`, passwordless rules, or credentials in chat/scripts. On Linux (`noctalia-nix-rebuild`), activation runs via `pkexec --disable-internal-agent` inside a transient `systemd --user` unit (surviving Noctalia restarts) and rejects live `tmp.mount` transitions that would tear down D-Bus/logind; on macOS (`darwin-nix-rebuild`), activation runs an immutable store activator via SecurityAgent (`osascript ... with administrator privileges`).

## Consequences

- Agents have standing authorization to invoke the Desktop Rebuild helper directly; the OS GUI prompt remains the sole human approval boundary.
- Activation must be verified by comparing `/run/current-system` against the built closure path, not by Git cleanliness or build exit code.
