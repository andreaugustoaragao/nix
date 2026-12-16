---
name: verify-pua-delivery
description: Verify private Matrix sends after changes to Pua trust, original retrieval, attachment batching or reply ordering.
---

# Pua private delivery

From the Nix repository root run `go run .agents/skills/verify-pua-delivery/verify.go`.

A stale authorization can expose a backup after access changes. Report any extra send after denial, even if the job later fails. Check whether the simulated observations can occur in production before attributing a mismatch to Pua. Preserve genuine counterexamples.

The model assumes fresh pending jobs, successful retrieval and stable observations from each authorization through send initiation. It cannot establish live encryption, races within that interval, crash recovery or cancellation behavior.

Sync commit `1faa14d8b5713f60e47fdf5559db794d2451af0a`

| Under `pkgs/pua/src` | Coverage |
| --- | --- |
| `matrix.rs` | `identities`, `Policy::authorize`, `deliver`, `process`. Matrix I/O and `original` are simulated. |
| `agent.rs`, `archive.rs` | `Job`, `admit`, `now`, `open`, `digest` |
| `media.rs`, `rich.rs` | `MAX_FILES`, `queue`, `items`, `attachment`, `relation`, `with_media` |

Review changed trust inputs and new send paths against `model.rs`. For intended changes revise the observation domains, transitions and independent expected sends. Advance the sync commit only after confirming coverage at that revision. Use `/maintain-formal-verification-skill` to catch up.
