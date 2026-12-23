---
name: poteto-hardening
description: "Run a systematic /poteto-mode hardening pass on a repository: mine git history and reviews for recurring mistakes, eliminate them structurally (architecture -> types -> fix-naming lint -> real tests), run /no-comments, add executable TLA+ formal models for concurrency/state-machine bugs, replace implementation-pinning unit tests while preserving all security/legal tests, and prepare one RED->GREEN-proven slice per step (commit/push/PR only when explicitly authorized)."
---

# Poteto Hardening

Run a multi-step `/poteto-mode` hardening pass on a repository to make recurring human and agent mistakes impossible instead of documenting them.

## 1. Mine recurring mistakes first

Before changing code, gather ground truth from the repository:
- Read `git log`, past `fix(...)` commits, retro/guardrail commits, PR review comments, and prose coding standards/docs to cluster mistakes that recurred across commits or reviews.
- Check existing lint rules, hygiene checks, CI workflows, and any existing formal models for drift or coverage gaps.
- Preserve unrelated edits, worktrees, and concurrent peer agents' files; work in an isolated worktree branched from the clean integration base.

## 2. Eliminate each mistake in strict hierarchy

For every recurring mistake class, prefer stronger guarantees over weaker ones and prune now-enforced prose:
1. **Architecture**: make the wrong state or call path unrepresentable by construction (shared single-owner modules, atomic helpers, session gates, fail-closed defaults).
2. **Types**: encode invariants in discriminated unions, parameter structs, and narrow types.
3. **Lint / deterministic hygiene**: add an AST lint or hygiene check whose error message names the exact fix.
4. **Tests**: add real DB, HTTP, or browser E2E regression tests (never mocks or source-text pins).

## 3. Remove restating comments (`/no-comments`)

- Delete comments that restate code or narrate steps.
- For any comment explaining a real constraint or invariant, encode that constraint in architecture, types, lint, or a formal model first, then remove the redundant prose.
- Preserve `// SAFETY:` blocks, non-obvious OS/protocol/RFC/spec notes, explicit lint/baseline exception annotations, and generated-file headers.

## 4. Formalize concurrency, retries, and state machines (`/create-formal-verification-skill`)

Where concurrency, retries, shutdown races, locking, or state machines caused real bugs:
- Write an executable formal model (e.g. TLA+ checked by pinned TLC) covering the real code transitions.
- Ship both a fixed config (must pass with zero invariant violations and zero deadlocks) and historical-bug replay configs (each must fail on the exact past bug's invariant or deadlock).
- Wire the formal runner into local static checks, pre-commit hooks, and CI (distinguishing local runs from hosted CI when Actions is disabled), and create or update the repo's formal-verification skill with covered files, bounds, and sync commit.

## 5. Replace implementation-pinning unit tests (keep all security and legal tests)

- Audit unit tests that mock internals, monkeypatch globals, call private helpers, or pin incidental defaults/hash outputs.
- Replace them with formal models plus real DB, HTTP, or browser E2E tests exercising observable behavior and adversarial concurrency cases.
- **Never drop a security or legal guard.** Keep every security/auth/sanitization/confinement/anti-phishing/ReDoS test intact (or migrate its exact security assertion into a real E2E test before removing a mock wrapper).

## 6. Prepare one verifiable slice per step with RED -> GREEN proof

- Prepare one focused, verifiable branch/slice per step (e.g., server/core invariants, web/tooling invariants, formal models + CI, `/no-comments` + test replacement). Only commit, push, or open PRs when explicitly authorized by the user (matching `autopilot` and `split-to-prs`).
- **Prove every check catches a real past mistake before trusting it**:
  - Run each new regression test's *exact final bytes* unchanged against the clean base commit and confirm it fails RED on the specific bug it guards, then passes GREEN after the fix.
  - Run each new lint/hygiene rule against a real violation before fixing it (plus positive and negative unit fixtures).
  - Run each formal buggy-replay config and confirm TLC fails on the exact expected invariant or deadlock.
- Report observed verification honestly (local vs hosted CI, exact commands, pass counts, and any deferred overlapping work).
