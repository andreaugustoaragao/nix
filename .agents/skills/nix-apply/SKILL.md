---
name: nix-apply
description: Apply this Nix repository's configuration to the current NixOS or macOS (nix-darwin) desktop host using interactive authentication (in-session masked PAM modal via `elevate` on Linux Pi/OMP, or native SecurityAgent dialog via `darwin-nix-rebuild` on macOS). Tier 1 implicitly authorizes `workstation` and `prl-dev-vm` ONLY when following from work Andre started; `mac-work` (`darwin-nix-rebuild`) and all other hosts require explicit Tier 2 approval from Andre first.
---

# Apply Nix with interactive authentication

Approval boundary (approved `2027-01-01 19:35 MT`, amended `19:37 MT`):
- **Tier 1 (implicitly authorized):** Rebuilds and activations of **`workstation` and `prl-dev-vm` ONLY** whenever they follow from work Andre started (no explicit rebuild request or asking first; still require unprivileged build + `tmp.mount` parity check; lock-only `nix-update` skips activation unless requested).
- **Tier 2 (ask Andre first via `[Orchestrator]` → Grok Bot):** Rebuilds and switches of **all other hosts** (`mac-work` / `darwin-nix-rebuild`, `maui`, `tala`, etc.). Record Andre's approval timestamp and exact host scope.
Creating or reading this skill alone does not authorize a rebuild. This workflow targets the local desktop host (NixOS or macOS), not remote hosts.

Select the activation flow for the current OS and host harness:

- **Linux (interactive Pi or OMP TUI with `elevate` tool):**
  prefer in-session activation — build the host closure strictly unprivileged as the
  normal user, verify `tmp.mount` parity, and activate that exact immutable
  closure via the `elevate` tool (`nixos-rebuild switch --store-path <closure>
  --no-reexec`). Users can also invoke `/nix-apply` directly in Pi or OMP. No
  external Polkit window steals focus, and it works over SSH/Rex/Herdr as well as
  local Wayland.
- **Linux (T3 Code / RPC Pi or OMP session):**
  build and verify `tmp.mount` parity identically, then call
  `mcp__t3-code__request_secret` with `delivery: "file"` to collect the user's
  sudo/PAM password into a `0600` temp file, and pass its path as `passwordFile`
  to the `elevate` tool. When the host process runs under `NoNewPrivs: 1` (such
  as T3 Code's Electron sandbox), `elevate` automatically wraps `sudo` in
  `systemd-run --user --quiet --wait --pipe --collect` and cleans up with
  `sudo -K`. Never read, print, or pass password literals in chat or argv.
- **macOS / nix-darwin (`Darwin`):** `darwin-nix-rebuild` — builds as the normal
  user, then invokes macOS's native SecurityAgent GUI dialog (`osascript`
  `with administrator privileges`, supporting Touch ID / password) to activate
  the exact built closure via an immutable Nix-store activator.

## In-Pi Linux flow (preferred when `elevate` tool is available)

1. Reuse passing checks from the current task; run any missing project-required
   checks before building. Stage intended new flake files; never commit, stash,
   or reset anything unless asked.
   **Pre-activation staleness check (worktrees):** before building or switching
   from a branch/worktree, verify it is not behind `main` (`git merge-base
   --is-ancestor main HEAD`, and compare against `origin/main` when present).
   If `HEAD` is behind `main`, refuse activation and rebase onto `main` first so
   a stale worktree cannot roll back live system activations from another session.
2. Build the host toplevel closure strictly unprivileged:

   ```sh
   mkdir -p "$HOME/.local/state/pi-nix-apply" && \
   nix build --json --no-write-lock-file --print-build-logs \
     --out-link "$HOME/.local/state/pi-nix-apply/result" \
     ".#nixosConfigurations.<host>.config.system.build.toplevel"
   ```

   Substitute `<host>` with the local hostname (avoiding `$(...)` / `${...}`
   shell expansions so orchestrator evidence checks stay valid). Validate that
   JSON stdout returns **one** `/nix/store/<32-chars>-nixos-system-<host>-...`
   closure, and refuse live activation if `/run/current-system/etc/systemd/system/tmp.mount`
   presence differs from `<closure>/etc/systemd/system/tmp.mount`.
3. Call the `elevate` tool with:
   - `argv`: `["/run/current-system/sw/bin/nixos-rebuild", "switch", "--store-path", "<closure>", "--no-reexec"]`
   - `reason`: `"Activate built NixOS closure for <host>"`
   - `passwordFile`: *(T3 Code / RPC sessions only)* path returned by `mcp__t3-code__request_secret(delivery: "file")`
   In interactive TUI mode, the user reviews the exact store path and authenticates
   via PAM in Pi's masked modal overlay (or presses `Esc` to cancel). In T3 Code
   RPC mode, `elevate` reads the `0600` secret file, zeroes the buffer after the
   single askpass write, and runs via `systemd-run --user` when `NoNewPrivs: 1`
   is set. Never collect passwords in chat, use `sudo -S`, or add passwordless
   rules.
4. Verify `readlink -f /run/current-system` equals `<closure>` and check changed
   installed files/services before reporting changes as applied.

## macOS helper flow (`darwin-nix-rebuild`)

`darwin-nix-rebuild` runs independently of the agent so activation cannot lose
the rebuild job.

## Start or join the job

1. Reuse passing checks from the current task; run any missing project-required
   checks before starting. Preserve unrelated user changes. Stage intended new
   files as the project requires; do not commit, stash, or reset anything unless
   the user asked to commit. Verify `git merge-base --is-ancestor main HEAD`
   (and `origin/main` when present) before activating from a worktree; if behind
   `main`, rebase onto `main` first instead of rolling back live activations.
2. Confirm explicit Tier 2 approval from Andre via `[Orchestrator]` → Grok Bot before starting a `mac-work` rebuild/switch (record approval timestamp). Run a single preflight `darwin-nix-rebuild status` check (do not poll). Check that `repository` identifies this
   checkout. A rebuild includes all tracked working-tree changes, not only this
   task's diff. If `busy` is true, monitor that job rather than starting
   another. A previous `done` status does not mean newer edits are applied.
3. Confirm the current session is the interactive Aqua GUI session:

   ```sh
   launchctl managername  # must print Aqua
   ```

4. Run `darwin-nix-rebuild start --wait` (or `darwin-nix-rebuild start --allow-clean`
   when activating a clean checkout after committing verified changes, or
   `darwin-nix-rebuild wait` to join an already-busy job). Read the returned
   `started` and `busy` fields. Without `--allow-clean`, the helper refuses to
   start when Git is clean; never make dummy edits just to dirty the working
   tree — pass `--allow-clean` or report the clean status if no clean-checkout
   activation was intended.
Use the helper's installed configuration and entry point. If it is missing
(e.g. before the first activation that installs it), points at another
checkout, or lacks a working GUI authentication session, identify that specific
problem instead of substituting terminal sudo or changing authentication policy.

## Monitor and authenticate

Use blocking wait (`darwin-nix-rebuild start --wait`, `darwin-nix-rebuild start --allow-clean --wait`, or `darwin-nix-rebuild wait`) instead of polling `darwin-nix-rebuild status` in a loop. `building` means an unprivileged build; `applying` means the helper has reached GUI authorization or activation. Read the returned `log` path with focused reads or `darwin-nix-rebuild log` only if needed after completion or failure.

Emit an upward event via `[Orchestrator]` → Grok Bot (`question`/`request`) when authentication is ready, cancelled, or failed so Andre can enter the password or use Touch ID in the system's GUI dialog. Never collect credentials in chat or tools, use `sudo -S`, or enable passwordless access.

`osascript ... with administrator privileges` opens the native SecurityAgent
dialog (no terminal fallback). Cancelling returns `-128`, which the helper
records as `phase = "cancelled"`.

Continue independent work while authentication is pending. Do not launch
duplicate jobs or bypass a cancelled or rejected authorization. If the job
reports `cancelled`, stop this application attempt. For `failed` or
`interrupted`, inspect the log and actual system state before considering a
retry; activation failures can be partial.

## Verify the applied result

After `phase` becomes `done` and `busy` is false:

- Compare `readlink -f /run/current-system` with the status JSON's `system`.
- Check the changed installed files, relevant services, and live behavior
  where practical. A successful build alone does not prove activation or
  that a running application loaded new configuration.
- Report what is active, any remaining restart or login requirement, and
  any failure or cancellation. Git dirtiness is not activation status.

macOS implementation: `home/cli/darwin-nix-rebuild.nix`, `pkgs/darwin-nix-rebuild/`.
