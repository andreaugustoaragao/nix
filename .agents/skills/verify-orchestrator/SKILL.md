---
name: verify-orchestrator
description: Verify Orchestrator state-machine invariants after edits to home/cli/pi-extensions/orchestrator/{index.ts,protocol.ts}.
---

# Orchestrator State-Machine Verification

Run `go run -C home/cli/pi-extensions/orchestrator/verification .` from the Nix repository root with Go 1.24+ and Java 21. First use downloads checksum-pinned TLC 1.7.4 (or uses `$XDG_CACHE_HOME/network-verification/tla2tools-1.7.4.jar` / `TLA2TOOLS`).

- **Covered files**: `home/cli/pi-extensions/orchestrator/index.ts`, `home/cli/pi-extensions/orchestrator/protocol.ts`
- **Bounds**: `MaxHandoffs = 4`, `MaxReviews = 2`
- **Configs**:
  - `fixed.cfg`: must pass with 0 invariant violations and 0 deadlocks (`NoMidTurnPhaseFlip`, `BoundedHandoffs`, `BoundedReviews`).
  - `midturn_flip.cfg`: replays commit `8b40989` (mid-turn phase flip alongside sibling tool calls); must fail on `NoMidTurnPhaseFlip`.
  - `budget_overflow.cfg`: replays unbounded handoffs; must fail on `BoundedHandoffs`.
- **Sync baseline**: `8b40989`.
