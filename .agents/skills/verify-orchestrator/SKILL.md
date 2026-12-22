---
name: verify-orchestrator
description: Verify Orchestrator phase and evidence-gate invariants after edits to home/cli/pi-extensions/orchestrator/{index.ts,protocol.ts,evidence.ts}.
---

# Orchestrator state-machine verification

From the repository root, with Go 1.24+ and Java 21:

```sh
go run -C home/cli/pi-extensions/orchestrator/verification .
```

The runner checks the SHA-256 of TLC 1.7.4. It uses `TLA2TOOLS` if set, otherwise downloads on a cache miss under `$XDG_CACHE_HOME/network-verification/tla2tools-1.7.4.jar` (Go's user cache directory). Pre-commit uses the staged snapshot; stage the model, config and runner together. For runner changes also run `go test -C home/cli/pi-extensions/orchestrator/verification .`.

Expect `PASS fixed`, `PASS evidence` and all `REPLAYED` lines, exit 0. Each fixed model must finish without errors or deadlocks. Each mutant must exit 12 with the exact named invariant violation, not merely mention its name. The runner uses isolated temporary directories, up to three JVMs, one TLC worker per case, fixed fingerprint polynomial and seed, and ordered reporting. On mismatch, inspect the printed TLC trace, especially the first divergence between observations and gate state.

## Models and required replays

`Orchestrator.tla` models deferred phase changes and budgets (`MaxHandoffs = 6`, `MaxReviews = 4`). `fixed.cfg` checks `NoMidTurnPhaseFlip`, `BoundedHandoffs` and `BoundedReviews`. `midturn_flip.cfg` replays `8b40989` (phase flip with siblings still running) against `NoMidTurnPhaseFlip`; `budget_overflow.cfg` must violate `BoundedHandoffs`.

`EvidenceGate.tla` abstracts `Evidence.observe`, `blocked`, `guard` and the handoff, deployment, routing and verified-answer decisions in `index.ts`. The operational ledger is checked against raw outcomes and their start revisions. `verify` means allowing a verified answer, **not** merely ending a run. `repair` means authorizing a repair handoff, not certifying its result. The runner changes only `Bug` in a temporary copy of `evidence.cfg` for each replay; all invariants stay enabled.

| Mutant | Required violation | Regression |
| --- | --- | --- |
| `missing`, `failed`, `blocked` | `NoMissingCheck`, `NoFailedCheck`, `NoBlockedCheck` respectively | Authorize verification or deployment without a passing test |
| `keep_after_edit`, `late_result` | `FreshEvidence` | Retain an old pass or credit a check that raced an edit |
| `mixed_deploy` | `IsolatedDeployment` | Allow a sibling or nested deployment |
| `skip_ts` | `ExtensionBuilt` | Activate without the Pi TypeScript build |
| `startup` | `RuntimeAccepted` | Treat successful startup without the exact acceptance line as success |
| `no_probe` | `ReplacementNeedsProbe` | Replace a binary without a declared runtime probe |
| `ignore_deploy_failure` | `DeploymentSucceeded` | Verify despite an unresolved deployment failure |
| `status_only` | `SubstantiveReview` | Accept status/stat alone for verification or repair |
| `skip_on_resume` | `ReviewPreserved` | Let a replan and new skip request erase mandatory review |
| `unreviewable_review` | `ReviewRequiresWork` | Enter read-only review on a direct deploy with no edits or checks |
| `deny_deploy` | `GoodEvidenceUsable` | Disable valid deployment; the fixed model also checks that eligible verified answers are enabled |
| `shadow_route` | `ShadowIndependent` | Route a resumed handoff according to telemetry instead of phase |

## Bounds and limits

- One ordinary test, test plus runtime, test plus Pi build, or direct Planner Pi build. Pi cases start just after the extension edit. One further edit can occur before, during or after a check; one check can be in flight. Repeated checks and deployment retries reuse finite state. A deployment result is success or an unresolved gap; denied requests are not executed.
- One replan/resume with unchanged requirements, one read-only review phase, status versus substantive inspection, and three possible shadow recommendations. Review retry counts, changing briefs, repair execution, actual scoring and model selection exceptions are outside this model. The phase and evidence graphs are checked separately, not as a product.
- These are bounded safety and enabledness checks, not liveness proofs or execution of TypeScript. Tool classification, exact command/line matching, path relevance, truncation, event ordering beyond the modeled race, and audit output need TypeScript tests. Keep the abstractions and replays in sync when those contracts change.
