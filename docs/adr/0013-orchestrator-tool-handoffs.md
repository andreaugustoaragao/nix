# Use a `model-only` tool for Orchestrator handoffs

Orchestrator phase transitions (`execute`, `replan`, `review`) use a dedicated `model-only` tool (`orchestrator_handoff`) rendered as a collapsible single-line timeline receipt instead of fenced JSON in assistant text.

## Considered Options

- **Fenced JSON in assistant text**: Simple to parse at `turn_end`, but leaks raw multi-line JSON onto the timeline during streaming and after settlement, duplicates Executor and review prose, and has no collapse/inspect toggle.
- **`registerMarkdownTransformer` on assistant text**: String-in/string-out only; cannot render an interactive collapse toggle or `toolFrame`, leaves blank spacer lines when emptied, and still exposes partial JSON while tokens stream.
- **Dedicated `model-only` tool (`orchestrator_handoff`) with `setActiveTools`**: Eliminates raw JSON from assistant prose, validates arguments natively, stays hidden from `codemode`, keeps `params.tools` prefix-cache-invariant across phases when `litellm/orchestrator` is selected, and renders via `renderShell: "self"` with click/`Ctrl+O` inline inspection.

## Consequences

- `orchestrator_handoff` is activated only when `litellm/orchestrator` is selected (and never in child subagents), and is excluded from `minimal-ui` so phase receipts cleanly separate Planner exploration and Executor activity runs.
- `action: "execute"` accepts `skipReview: true` (recommended by default whenever deterministic verification checks or small/mechanical edits suffice; reserve Planner review for multi-file architectural, security-sensitive, or hard-to-verify changes) so Executor can settle directly without a redundant Planner review round-trip.
- Mid-run `model_select` switches to `litellm/orchestrator` while `!ctx.isIdle()` defer activation until the next `before_agent_start`, keeping `messages[0]` (`STATIC_PROTOCOL`) and `params.tools` prefix-cache-invariant and avoiding mid-turn read-only traps.
- Harness-triggered fallback transitions (3-failure auto-replan and `agent_before_settle` review fallback) emit a matching single-line `custom_message` receipt instead of silent or prose-heavy transitions.
