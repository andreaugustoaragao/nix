# Keep `/proc` `hidepid=2` and resolve Polkit sessions via logind D-Bus

`system/security.nix` keeps `/proc` mounted with `hidepid=2`, which hides `/proc/1/cgroup` from unprivileged processes and breaks `libsystemd`'s `UnixSessionSubject(pid)` inside `hyprpolkitagent`. Rather than weakening `hidepid` or trusting the `XDG_SESSION_ID` environment variable, we patch `hyprpolkitagent` to query logind over the system D-Bus (`GetSessionByPID(getpid())`, falling back only on `NoSessionForPID` for UWSM user services to `GetUserByPID` → `User.Display` → cross-checked `Session.Id`), failing closed on any error or ID mismatch.

## Considered Options

- **Relax `hidepid=2` or add `proc` group exemptions**: rejected to preserve process isolation across the desktop host.
- **Read `XDG_SESSION_ID`**: rejected because caller-controlled environment variables are untrusted.
