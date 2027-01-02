---
name: nix-update
description: Update this repository's flake inputs and lockfile, resolve update-related compatibility failures, and validate the NixOS and nix-darwin configurations. Use for flake updates or refreshing locked inputs; system activation is a separate nix-apply workflow.
---

# Update flake inputs

Update the requested inputs in this checkout and leave a validated, reviewable
diff. A request to update flakes authorizes updating their locks and fixing
compatibility issues caused by that update. Creating this skill alone does
not request another update. Per the `AGENTS.md` `nix-update` exception, lock-only
refreshes leave the current generation running unless activation was also
requested.

## Update within the configured pins

- Inspect Git status, `flake.nix` inputs and their comments, and `flake.lock`.
  Save the working lockfile to a unique scratch path under `/tmp` before
  changing it. Existing uncommitted lock changes are part of the starting
  state, not something to discard or compare only against Git HEAD.
- On clean `main`, run `nix run .#flake-bump -- -check <input>...` (or
  `nix run .#flake-bump -- -check -all` for all inputs). The helper
  syncs with the remote before updating and checks the live remote tip before
  verification. On a dirty or topic checkout, add `-no-sync` before the
  input names or `-all` to skip branch sync and the remote-tip check.
- Preserve explicit revisions, release branches, tags, compatibility pins,
  and `follows` relationships (checked by `nix-hygiene` `[flake-nixpkgs-follows]`).
  Updating a lock does not mean changing the configured source URLs to newer
  releases. Report intentional pins that remain unchanged rather than silently
  removing them.
- Compare the result with the saved working lockfile and report updated, added,
  and removed inputs (including transitive inputs). Do not delete or regenerate
  the lockfile from scratch, commit, stash, or reset unrelated work.

## Resolve compatibility and verify

Reuse the `flake-bump -check` result if still applicable. If it found an
update-related incompatibility, fix it and rerun `nix run .#nix-flake-check`.
Then run the cross-platform evaluation:

```sh
nix run .#check -- cross-eval
```

`nix run .#nix-flake-check` prepares SSH host keys and the pinned Fulcrum
archive before running `nix flake check --no-build --no-write-lock-file` (pass
`-- --build` to build the current platform's checks). `nix run .#check -- cross-eval`
evaluates `checks.{aarch64-darwin,aarch64-linux,x86_64-linux}`. For host closure
changes, also evaluate the affected host (e.g.,
`nix eval --raw .#darwinConfigurations.mac-work.system.drvPath`).

For failures introduced by the update, inspect the actual upstream module,
package source, or options before making a focused fix. Use the NixOS MCP
for input/package/option discovery and LSP for Nix code navigation. Remove
obsolete overrides when the upstream default now supplies the supported
behavior; do not blindly rename an override to a different runtime type.

Run `checks.<system>.fast` (`nixfmt`, `statix`, `deadnix`, `nix-hygiene`) and
relevant tests after fixes (new flake files must be staged per `repo-check`).
Rerun failed or affected checks after fixes; retain valid passing evidence for
unaffected checks. Build a relevant package or system closure when the change
needs build verification beyond evaluation.

If a failure cannot be fixed within the update's scope, keep its evidence
and report the affected input and limitation. Do not silently roll back an
input, relax a compatibility pin, or claim the update passed.

## Report and optionally apply

Summarize the input changes, necessary compatibility edits, checks completed,
and any remaining failure. Distinguish updated files from the running system.

If activation was also requested (or follows from work Andre started on `workstation` or `prl-dev-vm` under Tier 1), use the project-local
[nix-apply skill](../nix-apply/SKILL.md) for interactive authentication and
activation verification. For `mac-work`, `maui`, `tala`, and all other hosts,
obtain explicit Tier 2 approval from Andre via `[Orchestrator]` → Grok Bot first
(recording approval timestamp and host scope). Otherwise leave the system
running its current generation and mention `$nix-apply` as the way to apply the
update.
