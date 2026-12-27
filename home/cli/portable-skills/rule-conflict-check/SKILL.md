---
name: rule-conflict-check
description: Check proposed or existing agent rules, AGENTS.md edits, and SKILL.md files for contradictions against higher-precedence global instructions, ADRs, and deterministic linters.
---

# Rule Conflict-Check

Audit proposed or existing instruction files (`AGENTS.md`, `docs/agents/*.md`, `.agents/skills/*/SKILL.md`, `home/cli/portable-skills/*/SKILL.md`) for contradictions against higher-precedence layers before saving or committing a new rule.

## Precedence order (higher wins)

1. **Layer 1 — Global & architectural invariants**
   - Global Nix-managed agent instructions (`~/.pi/agent/AGENTS.md`, `~/.codex/AGENTS.md`, `~/.omp/agent/RULES.md`)
   - System ADRs (`docs/adr/*.md`)
2. **Layer 2 — Repository rules & deterministic enforcement**
   - Repo root `AGENTS.md`, including its rule enforcement table
   - Deterministic checks (`pkgs/nix-hygiene`, Nix assertions, `.githooks/*`, `flake.nix` checks)
3. **Layer 3 — Workflow & domain skills**
   - Repo-local skills (`.agents/skills/*/SKILL.md`)
   - Portable skills (`home/cli/portable-skills/*/SKILL.md`)

A lower layer may specialize a higher layer, never weaken or contradict it. Reject by default any proposed rule that conflicts with a higher layer unless the operator explicitly approves updating the higher layer first.

## Procedure

1. **Run the deterministic pass first.**
   - In the Nix repo, run `go run -C pkgs/nix-hygiene ./cmd/nix-hygiene ../..` (or `nix build --builders '' --no-link .#checks.<system>.fast`) to catch `[rule-table-consistency]`, `[instruction-conflicts]`, `[domain-doc-links]`, and `[portable-skill-frontmatter]`.
   - Fix any deterministic findings before running the semantic audit.

2. **Run a fresh read-only semantic audit.**
   - Identify the target text (a proposed rule, staged/unstaged diff, or specific `AGENTS.md` / `SKILL.md` file).
   - Delegate to a fresh read-only reviewer following [`../review/references/independent-review.md`](../review/references/independent-review.md) (in Pi: `subagent` with `agent: "reviewer"`, `thinking: "high"`, `timeoutSec: 1800`; in Codex: `spawn_agent` with `fork_turns: "none"`), passing:
     - the exact target text or diff,
     - the paths to Layer 1, Layer 2, and relevant peer Layer 3 files.
   - Ask the reviewer to check for:
     - **Direct contradiction**: lower layer commands what a higher layer forbids (or vice versa).
     - **Silent weakening**: lower layer loosens a safety, security, secret-handling, privilege, or verification gate.
     - **Redundant prose**: rule duplicates an invariant already enforced by architecture, types, or `nix-hygiene` (prefer citing the enforcer or dropping prose).
     - **Peer ambiguity**: two skills or sections give competing instructions for the same trigger/workflow.

3. **Report findings as a table.**

   | Severity | Type | Lower-layer ref | Higher-layer ref | Resolution |
   | --- | --- | --- | --- | --- |
   | `blocking` / `advisory` | `contradiction` / `weakening` / `redundant` / `ambiguity` | `path:line` | `path:line` | Concrete edit or reject |

   If no conflicts exist, state `No cross-layer conflicts found` and list the files inspected.

4. **Resolution policy.**
   - **Blocking** (`contradiction` or `weakening` against Layer 1 or Layer 2): reject the lower-layer rule by default. If the higher-layer rule is actually outdated, pause and ask the operator to approve changing the higher layer (e.g., superseding ADR + code/check update) first.
   - **Advisory** (`redundant` or `ambiguity`): propose trimming prose already enforced by code/checks or clarifying trigger boundaries.
   - When adding a genuinely new enforceable rule, promote it to the highest feasible level (architecture -> linter/assertion -> test -> `judgment` prose) and add a row to the rule enforcement table in `AGENTS.md`.
