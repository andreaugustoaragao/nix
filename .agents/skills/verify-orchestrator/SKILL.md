---
name: verify-orchestrator
description: Verify Orchestrator phase, evidence and recovery invariants after edits to home/cli/pi-extensions/orchestrator/{index.ts,protocol.ts,evidence.ts,policy.ts}.
---

# Orchestrator state-machine verification

From the repository root, with Go 1.24+ and Java 21:

```sh
go run -C home/cli/pi-extensions/orchestrator/verification .
```

The runner checks the SHA-256 of TLC 1.7.4. It uses `TLA2TOOLS` if set, otherwise downloads on a cache miss under `$XDG_CACHE_HOME/network-verification/tla2tools-1.7.4.jar` (Go's user cache directory). Pre-commit uses the staged snapshot; stage the model, config and runner together. For runner changes also run `go test -C home/cli/pi-extensions/orchestrator/verification -race ./...`.

Expect `PASS fixed`, `PASS evidence`, `PASS recovery` and all `REPLAYED` lines, exit 0. Each fixed model must finish without errors or deadlocks. Each mutant must exit 12 with the exact named invariant violation, not merely mention its name. The runner uses isolated temporary directories, up to three JVMs, one TLC worker per case, fixed fingerprint polynomial and seed, and ordered reporting. On mismatch, inspect the printed TLC trace, especially the first divergence between observations and gate state.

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

`Recovery.tla` continues through committed repair handoffs and models the settlement decisions in `policy.ts` and `index.ts`. `recovery.cfg` checks a single task with up to six execute handoffs, four reviews, three repairs and one stale-only Executor recheck. The runner changes only `Bug` for each replay.

| Mutant | Required violation | Regression |
| --- | --- | --- |
| `skip_after_repair` | `RuntimeReviewed` | Let a repair brief that omits the original probe and requests skip bypass fresh review |
| `clear_on_steer`, `replace_on_steer` | `SteeringPreserved` | Drop unresolved checks on steering after inspection or on the subsequent execute brief |
| `empty_fallback` | `NoWorkPauses` | Force review after a no-work replan instead of pausing for clarification |
| `free_repair`, `double_charge`, `charge_resume` | `RepairAccounting` | Miss or duplicate a review → execute charge, or charge a plan → execute resume after a repair |
| `mixed_recheck` | `RecheckOnlyStale` | Recheck when a stale pass coexists with a missing, failed or blocked check |
| `repeat_recheck` | `BoundedRechecks` | Request another recheck without fresh evidence |
| `deny_recheck` | `RecheckAvailable` | Disable even the first eligible stale-only recheck |

The fixed model also checks that required review follows partial work in Planner, inspected passing evidence permits verification, and a budgeted repair is available after inspection. It counts actual review → execute edges separately from the repair budget. A recheck asks for another turn; it never supplies a result or executes a declaration.

## Bounds and limits

- One ordinary test, test plus runtime, test plus Pi build, or direct Planner Pi build. Pi cases start just after the extension edit. One further edit can occur before, during or after a check; one check can be in flight. Repeated checks and deployment retries reuse finite state. A deployment result is success or an unresolved gap; denied requests are not executed.
- `EvidenceGate` covers one replan/resume with unchanged requirements, one read-only review phase, status versus substantive inspection, and three independently varied shadow recommendations under standard routing. Live policy selection and actual scoring are outside the model.
- `Recovery` starts after delegation with two declared checks, optionally including a mandatory runtime probe. An edit invalidates passes; a check attempt or edit counts as work. Repairs and steered resumes ask to skip review and omit the primary check; explicit replans keep both. A steer is not a new task. The model assumes unlocked execution without an operator veto, deployment gap or separate in-phase fix available. It omits new-task follow-ups, review retries, tool permissions and arbitrary brief replacements. The three graphs are separate, not a product.
- These are bounded safety and enabledness checks, not liveness proofs or execution of TypeScript. Tool classification, exact command/line matching, path relevance, truncation, event ordering beyond the modeled race, and audit output need TypeScript tests. Keep the abstractions and replays in sync when those contracts change.
