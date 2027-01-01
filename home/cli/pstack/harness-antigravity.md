# pstack in Antigravity

Apply this guide whenever any pstack skill runs in Antigravity (standalone
`agy` CLI/IDE or Antigravity inside T3 Code). It is the authoritative source
for tool mapping, subagent dispatch, model selection, and model-family
classification in Antigravity. Preserve project instructions and rules for
delegation, review, and commits (including T3 Code Personal Orchestrator
boundaries when active).

## Tools and subagents

| pstack / Cursor concept | Antigravity equivalent |
| --- | --- |
| `Task` (inside T3 Code) | `delegate_task` (`mcp_t3-code_delegate_task`, after calling `orchestrator_capabilities` once per thread) with `target: { providerInstanceId, model }`, `role`, and optional `isolation: "worktree"`. Follow its async lifecycle (`next`); do not poll `task_status` early. |
| `Task` (standalone `agy`) | `invoke_subagent` (`TypeName: "self"` for read-write or `"research"` for read-only, `Role`, `Prompt`, `Model`, optional `Workspace: "share"` or `"branch"`). Continue via `send_message`; never poll. |
| `subagent_type: "poteto-agent"` | `delegate_task` (`role: "implementation"`) inside T3 Code, or `invoke_subagent` (`TypeName: "self"`) standalone, including `<pstack>/agents/poteto-agent.md` instructions/path in the brief (never pass Cursor-only `subagent_type` names). |
| `subagent_type: "generalPurpose"` (read-write) | `delegate_task` (`role: "general"` or `"implementation"`) inside T3 Code, or `invoke_subagent` (`TypeName: "self"`) standalone. |
| `subagent_type: "generalPurpose"` + `readonly: true` | `delegate_task` (`role: "research"` or `"review"`, plus explicit "do not edit files" in the brief) inside T3 Code, or `invoke_subagent` (`TypeName: "research"`) standalone. |
| `comment-sicko` | `delegate_task` or `invoke_subagent` (`TypeName: "self"`) with `<pstack>/agents/comment-sicko.md` instructions. |
| `AskQuestion` | `ask_question` (multiple-choice with the recommended option first; use plain text for trivial yes/no questions). |
| Open a todolist | `update_steps` (3-12 short imperative steps). |
| Run another pstack skill | `read_file` on `<pstack>/skills/<name>/SKILL.md` and follow it. Inside T3 Code (`agy acp` with isolated `GEMINI_HOME`), `~/.gemini/config/skills.json` excludes pstack's `swarm` skill so Antigravity's built-in `/swarm` owns swarm orchestration cleanly; standalone `agy` 1.6.2 auto-discovers `~/.agents/skills` natively and does not enforce `skills.json` exclusions. |
| `environment: "cloud"` | `isolation: "worktree"` on `delegate_task` (or `Workspace: "share"` / `"branch"` on `invoke_subagent`); Antigravity has no Cursor cloud agents. |
| `run_in_background: true` | Both `delegate_task` (`mode: "async"` default) and `invoke_subagent` run asynchronously and wake on completion; never poll. |
| `/loop` | `schedule` tool (one-shot `DurationSeconds` with optional `TimerCondition`, or 5-field `CronExpression` with optional `MaxIterations`; cancel via `manage_task`; never use shell `sleep`). |
| Cursor Automations / Bugbot / built-in PR tool | Skip Automations and Bugbot with a one-line `Skipped in Antigravity: <step>. <reason>.` note; use `gh` (or T3 Code PR tools when available) for PRs and review threads. |

## Delegation regimes

Detect the active regime by checking whether `delegate_task`
(`mcp_t3-code_delegate_task`) and `orchestrator_capabilities` are available in
the session's tools.

### Regime 1: Inside T3 Code (`delegate_task` — Personal Pool, Gemini + Claude)

Call `orchestrator_capabilities` once per thread before the first
`delegate_task` to confirm live availability and model options.

Allowed Personal Pool:

- **`providerInstanceId: "antigravity"`:**
  - `gemini-pro-orchestrator-neon` (default Neon — planning, architecture,
    security-boundary code, synthesis; or `gemini-4-neon` if advertised for
    direct Neon)
  - `gemini-4-carbon` (preferred for deep reasoning, complex refactors, and
    independent / security-boundary review)
  - `gemini-helium` (mechanical edits, docs/scripts, read-only checks,
    test/verification runs — **NEVER writes security-boundary code**)
  - `claude-opus-5-5` (fallback when Carbon is unavailable/quota-limited, when
    explicitly requested, or for true cross-family Gemini ↔ Claude Arena
    judging)
- **`providerInstanceId: "pi-local"`:**
  - `llama-cpp/local-default` (optional offline/low-cost local worker for
    boilerplate or lightweight sub-tasks)
- **`providerInstanceId: "omp"`:**
  - `google-ai-ultra/gemini-4-neon` (optional personal worker when OMP's
    native `lsp`, `ast_grep`, `ast_edit`, or `web_search` tools help)

Strict personal boundary: **never** route to `litellm/*`, `cursor`, `codex`,
`orchestrator-personal`, `orchestrator-work`, or `pi` default
(`pi/orchestrator`). Always target worker instances (`antigravity`,
`pi-local`, `omp`), never orchestrator instances. Pass bare `claude-opus-5-5`
(never append Cursor-style effort or speed suffixes).

| Pstack role | T3 Code `delegate_task` target(s) |
| --- | --- |
| `feature, refactoring` | `antigravity` / `gemini-pro-orchestrator-neon` |
| `bug-fix` | `antigravity` / `gemini-pro-orchestrator-neon` |
| `perf-issue` | `antigravity` / `gemini-4-carbon` |
| `hillclimb` | `antigravity` / `gemini-4-carbon` |
| `judgment and prose` | `antigravity` / `gemini-4-carbon` *(fallback: `claude-opus-5-5`)* |
| `how` | `antigravity` / `gemini-4-carbon` (`role: "research"`) |
| `arena runners` | `antigravity` / `gemini-pro-orchestrator-neon`, `antigravity` / `claude-opus-5-5` |
| `arena cross-judge pool` | `antigravity` / `claude-opus-5-5`, `antigravity` / `gemini-4-carbon` |
| `swarm workers` | `antigravity` / `gemini-helium` (or `pi-local` / `llama-cpp/local-default` for offline boilerplate; never security-boundary code) |
| `interrogate reviewers` | `antigravity` / `gemini-4-carbon` *(preferred; fallback: `claude-opus-5-5`)* |

### Regime 2: Standalone `agy` (`invoke_subagent` — Gemini-only)

Standalone `agy` 1.6.2 only supports these 4 `Model` enum values on
`invoke_subagent` (not display names or explicit model slugs):

- `inherit`, `pro`, `flash`, `flash_lite`

| Pstack role | Standalone `invoke_subagent` `Model` |
| --- | --- |
| `feature, refactoring` | `pro` (or `inherit` when inheriting parent) |
| `bug-fix` | `pro` |
| `perf-issue` | `pro` |
| `hillclimb` | `pro` |
| `judgment and prose` | `pro` |
| `how` | `pro` (`TypeName: "research"`) |
| `arena runners` | `pro` *(same-model only in standalone `agy`; multi-runner model diversity requires T3 Code's `delegate_task`)* |
| `arena cross-judge pool` | *(none — Gemini-only; see below)* |
| `swarm workers` | `flash` (or `flash_lite` for trivial high-volume tasks; never security-boundary code) |
| `interrogate reviewers` | `pro` *(same-model only in standalone `agy`; multi-runner model diversity requires T3 Code's `delegate_task`)* |

#### Model diversity vs. family diversity (standalone `agy`)

Standalone `agy` 1.6.2 exposes only those 4 Gemini-family enum values on
`invoke_subagent`. Therefore, when `delegate_task` is unavailable:

- **Multi-runner model diversity and cross-family judging require T3 Code's
  `delegate_task`.** Standalone `arena runners` and `interrogate reviewers`
  run the same `pro` tier across independent subagent contexts.
- For **Arena Phase C (Cross-judge)** and any other step requiring a different
  model family from a Gemini parent, **no qualifying non-Gemini family is
  available**. Skip Phase C, pick the base alone in Phase D, and report that no
  cross-family judge was available — never treat another Gemini model as
  satisfying a cross-family check.

## Model families and cross-family judging

Classify model families after stripping any `provider/` prefix:

- `gemini`: `gemini-*`, `pro`, `flash`, `flash_lite` (and `inherit` when parent is Gemini)
- `claude`: `claude-*`
- `local`: `llama-cpp/*`

Inside T3 Code (Personal Pool), allowed families are **`gemini`** and
**`claude`** (plus optional local `llama-cpp/local-default`). For Arena Phase C
cross-judging inside T3 Code:

- A `gemini` parent selects `antigravity` / `claude-opus-5-5`.
- A `claude` parent selects `antigravity` / `gemini-4-carbon`.

In standalone `agy`, the allowed family is **`gemini`** only; skip Phase C
cross-family judging as described above.

If a model is rejected, report the exact error and fall back to the closest
valid slug in the same family within the active regime's allowed pool. Never
cross into work providers or violate cross-family judging constraints.

## Configuration ownership

This guide is Nix-managed in
`~/projects/personal/nix/home/cli/pstack/harness-antigravity.md` (packaged by
`home/cli/pstack.nix`, with `~/.gemini/config/skills.json` managed in
`home/cli/antigravity-skills.nix`). Note that `~/.gemini/config/skills.json`
exclusions (such as `pstack/swarm`, `aragao-mode`, and work-only skills on
non-work `workstation`) apply inside T3 Code (`agy acp` with isolated
`GEMINI_HOME`); standalone `agy` 1.6.2 auto-discovers `~/.agents/skills`
natively and does not enforce those exclusions. Do not edit Nix store files,
overwrite runtime profile configs, or write legacy Cursor model rule files under
`~/.cursor/rules/`. Update the Nix source and activate to change role mappings.
