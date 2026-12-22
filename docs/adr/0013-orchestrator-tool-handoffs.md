# Use a `model-only` tool for Orchestrator handoffs

Orchestrator phase transitions (`execute`, `replan`, `review`) use a dedicated `model-only` tool (`orchestrator_handoff`) rendered as a collapsible single-line timeline receipt instead of fenced JSON in assistant text.

## Considered Options

- **Fenced JSON in assistant text**: Simple to parse at `turn_end`, but leaks raw multi-line JSON onto the timeline during streaming and after settlement, duplicates Executor and review prose, and has no collapse/inspect toggle.
- **`registerMarkdownTransformer` on assistant text**: String-in/string-out only; cannot render an interactive collapse toggle or `toolFrame`, leaves blank spacer lines when emptied, and still exposes partial JSON while tokens stream.
- **Dedicated `model-only` tool (`orchestrator_handoff`) with `setActiveTools`**: Eliminates raw JSON from assistant prose, validates arguments natively, stays hidden from `codemode`, keeps `params.tools` prefix-cache-invariant across phases when `pi/orchestrator` is selected, and renders via `renderShell: "self"` with click/`Ctrl+O` inline inspection.

## Consequences

- `orchestrator_handoff` is activated only when `pi/orchestrator` is selected (and never in child subagents), and is excluded from `minimal-ui` so phase receipts cleanly separate Planner exploration and Executor activity runs.
- Planner uses **soft delegation**: it can perform surgical edits (1–2 files, known exact diff), one-shot commands, or small fixes in deep sessions directly without handing off, and delegates to Executor via `orchestrator_handoff(action: "execute")` for multi-turn implementation/test loops or broad mechanical rollouts. Hard read-only `tool_call` blocking is reserved for `/plan` mode and `review` passes.
- `action: "execute"` accepts `skipReview: true` (recommended by default whenever deterministic verification checks or small/mechanical edits suffice; reserve Planner review for multi-file architectural, security-sensitive, or hard-to-verify changes) so Executor can settle directly **only after observed checks pass**. `verification` strings are declarative tool matchers, never shell input to be run automatically. The extension records exact test-command outcomes, complete reads and runtime success markers; `checksRun` prose is informational only. Evidence is per run, invalidated by observed edits and accumulated across replans.
- Planner review requires changed-file content, relevant patch hunks or independent verification. A metadata-only review gets at most one retry within the existing review budget; unresolved checks or insufficient review replace the finalized answer with an unverified result. The gate is not a shell sandbox or a substitute for trustworthy test assertions.
- `orchestrator.audit.v1` custom entries carry verification, review, interruption and shadow routing metrics, not commands or source contents. The shadow policy must not change model selection, tools or the prompt prefix. The existing virtual-model route remains authoritative.
- Mid-run `model_select` switches to `pi/orchestrator` while `!ctx.isIdle()` defer activation until the next `before_agent_start`, keeping `messages[0]` (`STATIC_PROTOCOL`) and `params.tools` prefix-cache-invariant and avoiding mid-turn read-only traps.
- Harness-triggered fallback transitions (3-failure auto-replan and `agent_before_settle` review fallback) emit a matching single-line `custom_message` receipt instead of silent or prose-heavy transitions.
