# Tyler Agent Vault–backed local `sudo` elevation leases

Local agent privilege elevation (`elevate` in Pi/OMP) currently requires a fresh interactive PAM prompt inside a TUI modal for every command, or a one-shot `passwordFile` from an external RPC harness. Users want the T3 Code ergonomics of securely storing a host `sudo` password once and granting bounded, task-scoped elevation leases — without weakening credential isolation, leaking passwords to LLM context, or leaving ambient `sudo` tickets behind.

## Decision

Integrate local `sudo` elevation with **Tyler Agent Vault** (`tyler-agent-vault`) as the credential store, policy engine, and audit log, reusing `agent_policy.rs` and extending the existing `pi-elevate` one-shot askpass boundary rather than adding harness-local password caching:

1. **New `"sudo"` item kind** (`crates/tyler-vault/src/agent_store/item.rs`):
   - Canonical origin: `sudo://<hostname>` (single local host, no port/path/query/fragment/userinfo), reusing `valid_label` and `Drop` zeroization.
   - Required fields: `username`, `password`. Optional: none initially (future: `totp` or PAM-factor note).
   - Listed in `Vault::list` metadata only (`id`, `alias`, `kind`, `origins`, `fields` keys); `password` stays rejected/redacted in `tyler-vault-ctl` and collected only via masked `zenity`/TUI/`/dev/tty` prompts.
   - Reuses existing `ssh` precedent (`ADR-0023`): local host items do not need a remote transport, and remote hosts continue to use `kind: "ssh"` (`sudo_password` / `sudo_same_as_login`).

2. **Policy & task-scoped leases** (`crates/tyler-vault/src/agent_policy.rs`):
   - Extend `Action::accepts()` and `Action::valid()` with `operation: "local_sudo"`, `origin: "sudo://<hostname>"`, `method: "exec"`, and `resource: <posix-quoted argv>` (for requests) or `<prefix>*` / `*` (for standing/task scopes).
   - Reuse `Scope`, `Grant`, `Task`, and `Request` verbatim:
     - **Allow once**: single `Request` approval bound to exact `argv` and `cwd`.
     - **Allow matching prefix for this task**: `Task.allowed` entry (e.g. `nixos-rebuild *`, `systemctl *`) that auto-expires on task finish or `Task.expires_at`.
     - **Allow any root command for this focus/TTL**: bounded `Task.allowed` entry with `resource: "*"` and explicit TTL.
     - **Deny / Ask**: existing `Rule::Deny` and `Rule::Ask` overrides still win (e.g. never auto-allow destructive commands even under a broad task lease).
   - Every lease is invalidated immediately on task finish, TTL expiry, vault lock, `revoke`, or `lockdown`.
   - Every approved and rejected invocation is written to `Event` (`activity` log) using non-secret metadata (`agent`, `task`, `alias`, `operation`, `origin`, `outcome`, `permission`).

3. **Zero-knowledge askpass handoff** (`vault-admin.sock` + `pi-elevate`):
   - Add two narrow operations on `vault-admin.sock` (or a dedicated `0600` local elevation socket with `SO_PEERCRED`):
     - `sudo_authorize`: validates caller `agent`/task against `agent_policy`, returns either `{ status: "pending", request_id }` (routed to `decide_request`) or `{ status: "approved", token, expires_at }` for a single-use approval bound to SHA-256 of `(host, cwd, argv)`.
     - `sudo_claim`: invoked **only** by the askpass helper (`pi-elevate-askpass`) or a brokered `tyler-sudo-exec` wrapper with the single-use `token` and exact `argv` digest; writes the password once into a `Zeroizing` stream and immediately burns the token.
   - `sudo -k -A` and unconditional `sudo -K` remain mandatory (`home/cli/pi-extensions/elevate/runner.ts`), so no ambient root timestamp ticket is left behind for ordinary `bash` calls.
   - Second askpass invocation from `sudo` deterministically signals PAM rejection and suspends auto-retry without logging stderr or credentials.

4. **Fallback & compatibility**:
   - When Tyler Agent Vault is locked, unreachable, or has no `"sudo"` item for the current host, `elevate` falls back cleanly to the existing in-Pi masked PAM modal (TUI) or `passwordFile` (RPC).
   - All agents (`pi`, `omp`, `codex`, `cursor`, `agy`) share the same Vault item, approval UX, and audit trail instead of maintaining separate password caches.

## Considered Options

- **Harness-local session password cache in Pi/OMP**: Simpler, but duplicates credential storage per harness, cannot share leases or revocation with Tyler's `decide_request` / `lockdown`, and keeps the plaintext password in the Node.js extension process heap for the entire session.
- **Persistent `sudo` timestamp ticket (`NOPASSWD` or long `timestamp_timeout`)**: Violates least privilege by widening root access to every command in the user's `bash` tool and shell session, with no per-`argv` scoping or audit trail.
- **Tyler-backed brokered exec only (daemon spawns `sudo -k -A`)**: Strongest boundary against a compromised same-UID caller swapping `argv` after authorization, but complicates streaming output, `systemd-run` scoping, and PTY handling in Pi/OMP. Chosen as a **Phase 2 hardening** after the token-bound askpass MVP proves out the schema and UX.
- **Tyler-backed `"sudo"` item + `agent_policy` leases + token-bound askpass (chosen)**: Reuses Tyler's encrypted `NotDumpable` store, `Scope`/`Grant`/`Task`/`Request` model, `decide_request` owner UX, and `pi-elevate`'s existing `sudo -k -A` + `sudo -K` runner with minimal new surface.

## Consequences

- Decrypted `sudo` passwords live inside `tyler-agent-vault` memory and pass transiently through the single-use askpass socket only — never in LLM context, tool arguments, session transcripts, env vars, or disk.
- Same-UID caveat remains identical to `vault-admin.sock` (`ADR-0022`): `SO_PEERCRED` isolates other users and sandboxed agents, not hostile processes already running as the same OS user. Moving to Phase 2 brokered exec closes the post-approval `argv`-swap gap within the same UID.
- Implementation requires coordinated changes across `/home/aragao/projects/personal/tyler` (`item.rs`, `agent_policy.rs`, `vault_admin_ipc.rs`, `agent_store/service.rs`, `tyler-vault-ctl`) and this repo (`pkgs/pi-elevate`, `home/cli/pi-extensions/elevate`, `home/cli/omp-extensions/elevate`, `home/cli/tyler-vault-ext`).
- `docs/adr/0014` and `/home/aragao/projects/personal/tyler/docs/adr/0024-agent-vault-local-sudo.md` document the cross-repo contract before implementation begins; keep both in sync if the schema evolves.
