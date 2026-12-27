# Pi Local Extensions Reference

Disclosed reference for Nix-managed Pi slash commands, shortcuts, and environment knobs configured in `home/cli/pi.nix`. (Pi's `/` autocomplete menu remains the live source of truth for command descriptions; active tool schemas live in each extension.)

## Slash Commands & Shortcuts

| Command / Key | Extension | Purpose |
| --- | --- | --- |
| `/plan [on\|off\|status]`, `Ctrl+Alt+P` | `plan-mode.ts` | Toggle read-only Plan Mode (blocks `edit`, `write`, `ast_edit`, `elevate`, `codemode`, mutating `lsp`, mutating `bash`); persists per branch. |
| `/orchestrator [status\|planner <spec>\|executor <spec>\|routing <policy>\|accept\|reject\|reopen\|reset]` | `orchestrator` | Configure models and routing per branch; grade the last finished task without changing verification. |
| `/skills`, `$<name>`, mid-line `/skill:<name>` | `inline-skills.ts` | Autocomplete and expand multiple skills anywhere in a prompt (start, mid-sentence, or multi-line), or multi-select via `/skills`. |
| Paste image / image file path (`Ctrl+V`, bracketed paste) | `inline-images.ts` | Replaces pasted clipboard images or image file paths with `[Image #N]` tokens, renders an inline preview widget above the editor, displays submitted images inline in the transcript, and prepends a deterministic positional index for the model. |
| `/btw <question>` | `btw.ts` | Stream an ephemeral side-channel answer against recent session context without appending to history or busting prompt cache. |
| `/context` | `context-view.ts` | Inspect context-window share across system prompt sections, active tool schemas, live branch turns, and heaviest tool results. |
| `/history [query]` | `session-search.ts` | Search `~/.pi/agent/sessions/**/*.jsonl` interactively; press `Enter` to insert a session reference into the editor. |
| `/safety-net [on\|off\|status]` | `safety-net.ts` | Toggle confirmation gate for destructive bash commands and sensitive secret file reads (fail-closed in headless/subagent runs). |
| `/loop-guard [status\|on\|off\|reset]` | `loop-guard.ts` | Inspect, reset, or toggle the loop & spend circuit breaker (blocks repeated identical or period-2/3 cyclic top-level tool calls and enforces per-run turn/USD limits; fail-closed in headless/subagent runs). |
| `/suggest [text\|status\|refresh\|mode <auto\|manual\|off>\|clear\|model <provider/id\|auto\|off>]` | `next-step` | Inspect, override, or disable OMP-style composer predictions (`Tab`/`Right` accepts suffix; `Tab` cycles up to 4 alternatives). |
| `/brief [refresh\|show\|hide\|title <text>\|model <spec>\|status]`, `Alt+S` | `session-brief` | Compact dimmed 2-line session topic, completed milestone count, summary, and idle-age attention cue above the editor; `Alt+S` opens the full brief overlay. |
| `/outline [tui\|card\|html\|refresh\|model <spec>\|status]`, `Alt+O` | `outline` | Host-aware conversation outline navigator: publishes live `pi.outline` GPUI cards to Herdr Desktop's dedicated `Outline` panel (`personal-outline` mod), opens live SSE HTML card splits in Tern (`tern browser`/`tern open --preview`) and Rex (`terminal-browser`), and falls back to the Pi TUI overlay (`tui`). |
| `/subagents`, `Alt+A` | `subagent` | Open the subagent inspector to view tool timelines or cancel background runs. |
| `/race` | `race` | Toggle Nexo-RACE context masking mode (see `docs/pi-race-mode.md`). |
| `Ctrl+O` | `minimal-ui.ts` | Expand/collapse semantic tool bullets into full native tool detail frames (in fullscreen Pi, click a bullet directly). |
| `Ctrl+T` | core Pi | Toggle collapsed thinking blocks. |

## Daily Orchestrator scorecard

On hosts with `pi/orchestrator` enabled, Home Manager schedules `pi-usage-audit --scorecard` at **00:15 local time** for the previous calendar day. Linux uses the persistent `pi-orchestrator-scorecard.timer` user timer; macOS uses `org.nix-home.pi-orchestrator-scorecard` at login and on schedule. A missed run covers the most recently completed day, not a backlog.

- Read `${XDG_STATE_HOME:-$HOME/.local/state}/pi-usage-audit/orchestrator/latest.md` or a dated `YYYY-MM-DD.md` in the same directory. Files are local, mode `0600`, and replaced atomically. No model calls, shell rewrite probes, uploads, prompts, commands, or tool snippets are needed in a report.
- Preview today: `pi-usage-audit --scorecard --date "$(date +%F)"`. Filter a preview with `--session <id-prefix>`. Only complete, unfiltered days may be saved.
- Rerun on Linux: `systemctl --user start pi-orchestrator-scorecard.service`. To backfill a specific date, run `pi-usage-audit --scorecard --date YYYY-MM-DD --scorecard-dir "${XDG_STATE_HOME:-$HOME/.local/state}/pi-usage-audit/orchestrator"`. Backfills older than yesterday leave `latest.md` alone.
- Compare logged outcomes, tool errors, delegation, weighted transition cache hits, actual vs shadow routing and spend with the preceding local day. Missing evidence is **not logged**, not zero successes. A direct stop is not proof of acceptance. Use `pi-usage-audit --date YYYY-MM-DD --session <id-prefix> --json` for the underlying session.
- A final is an aggregate verification verdict, not a test or a user grade. Compare declared-check and implicit-only cases separately. Stale means previously verified evidence lost freshness. Unknown is not zero. Operator grading is optional: `/orchestrator accept`, `/orchestrator reject` or `/orchestrator reopen`. Grades never change gates or execute a task.

### Task-level audit

- `pi-usage-audit --tasks --date YYYY-MM-DD` emits just the task report as JSON, without prompts, tool arguments or session paths. Filter with `--session <id-prefix>`. Unlike the general JSON report, this is suitable for aggregate comparisons. `.rows[]` contains pseudonymous per-task costs, tool dispositions, repairs, grades and final evidence. `.coverage` exposes unlinked calls, side spend, missing verdicts and grades. Older logs without task boundaries cannot support task attribution; they are not reconstructed from stops.
- `.byRoute` and `.byRecommendationAndRoute` show observed cohorts, not randomized comparisons. `.usdPerIndependentlyAccepted` uses all fully attributed tasks in the numerator, including unsuccessful attempts, and only explicitly accepted ones in the denominator. Null means insufficient coverage. Keep unlinked costs visible; review costs are subsets, not surcharges.
- To check producer/consumer compatibility locally, build the audit CLI with `go build -C pkgs/pi-usage-audit -o <absolute-path> .` and set `PI_ORCHESTRATOR_TEST_AUDIT=<absolute-path>` for the Orchestrator test suite. The round trip uses an in-memory Pi session and synthetic files only.

### Trends, cost scenarios and regression alerts

- **Trends:** the seven local calendar days ending on the report date versus the preceding seven, pooled by observation (cache by tokens). Active-day counts expose sparse weeks. Today's preview includes the partial day. All 14 days use a single pass over local session logs; prior Markdown reports are not required.
- **Execution-only modeled economics:** for comparable Neon → Helium/Hydrogen blocks, compare recorded brief + execution spend against the same work priced as direct Neon with 90%, 95% or 98% entry cache hits. Positive modeled savings favor delegation. Costs are not added to the recorded total; neither quality nor time saved can be inferred. Excluded blocks and missing data are shown explicitly. Review and subsequent repairs are not included in this counterfactual.
- **Alerts:** compare the report day against the **preceding** seven days (the day itself is excluded). Flag a fall of at least 10 percentage points in declared check evidence coverage, the pass rate among executed final checks, or either transition cache rate, requiring at least 5 daily and 15 baseline observations per metric. The existing absolute low-cache warning is informational, not a regression notification.
- The scheduled desktop job passes `--notify` to deliver one combined, local notification per affected date, with aggregate metrics only. No delivery for previews, explicit dates, filtered reports or servers. If the notification fails the report remains saved; rerunning the service retries delivery. A private `.notified-YYYY-MM-DD` marker prevents repeat notifications. To generate a report without alerting, omit `--notify`.

Run `go run -C home/cli/pi-extensions/orchestrator/verification .` for the bounded TLC checks and required counterexample replays. See the [verification skill](../.agents/skills/verify-orchestrator/SKILL.md) for the model’s scope.

## Environment Knobs

- `PI_ORCHESTRATOR_PLANNER`, `PI_ORCHESTRATOR_EXECUTOR` — default `provider/id[:thinking]` specs for `pi/orchestrator` (defaults: `litellm/gemini-4-neon` planner, `litellm/gemini-helium` executor). Mid-run switches to `pi/orchestrator` defer activation until the next prompt; small/mechanical handoffs may request `skipReview: true`, conditional on current verification evidence. See [Orchestrator handoffs](adr/0013-orchestrator-tool-handoffs.md).
- `PI_ORCHESTRATOR_ROUTING` — `standard` (default), `direct`, `isolated` or `adaptive`. `/orchestrator routing <policy>` overrides it on this branch. `direct` keeps the Planner model while retaining phase gates; `isolated` drops older history only for eligible self-contained first briefs. `adaptive` prefers warm execution, then direct for tiny cold/deep work or isolation for eligible cold/deep briefs. See the ADR for trial design and limits.
  - Prefer `verification: [{kind:"read",path:"file"}, {kind:"bash",command:"go test ./..."}, {kind:"runtime",command:"./probe",expected:"READY"}]` or legacy `verification: ["bash: go test ./...", "read: path/to/file", "runtime: ./isolated-test => FRAME_OK"]` as applicable. Run each check separately after the last edit. The runtime marker must appear as a full output line. Use a test script for complicated checks, not shell chains. For Pi extension edits run `nix build --builders '' --no-link .#checks.<host-system>.pi-extensions` before switching. Run activation separately, never batched. Binary replacement in known installation directories requires a runtime check. Read-only review must inspect actual changes or verify a check independently.
  - `pi-usage-audit --date YYYY-MM-DD [--session <id-prefix>] [--json | --tool-errors]` filters by local event date. In JSON, `.orchestrator.perSession[]` contains transition costs/cache and shadow routes. Main spend includes handoffs and review; add only background and separate subagent spend. Older logs have no verification outcomes. Shadow recommendations use recent Executor entry cache, context size and planned changes/checks; they never select a model.
- `PI_NEXT_STEP_MODEL` — override prediction model for `next-step` (`provider/id`, `session`, `fast`, or `off`; defaults to the active session model, unwrapping virtual models like `pi/orchestrator`).
- `PI_NEXT_STEP_MODE` — `auto` (default), `manual` (`/suggest refresh`) or `off`. `/suggest mode manual` selects on-demand predictions. `PI_NEXT_STEP_MAX_CALLS`, `PI_NEXT_STEP_MAX_COST_USD`, `PI_NEXT_STEP_MIN_CACHE_HIT_PCT` are optional limits (0 disables). `/suggest status` shows current usage. Compare shown, accepted and retained predictions separately.
- `PI_SESSION_BRIEF_MODEL` — override summarizer model for `session-brief` (`provider/id`, `auto`, `fast`, `session`, or `off`; defaults to fastest available model).
- `PI_OUTLINE_MODEL` — override summarizer model for `outline` (`provider/id`, `auto`, `fast`, `session`, or `off`; defaults to fastest available model).
- `PI_OUTLINE_DISABLE=1` — disable loading the `outline` extension.
- `PI_OUTLINE_HERDR=0` — disable `hc label` (`pi.outline`) sync in `outline` when running inside `herdr-core`.
- `PI_SESSION_BRIEF_HERDR=0` — disable `hc label` (`pi.topic`, `pi.state`, `pi.brief`) sync in `session-brief` when running inside `herdr-core`.
- `PI_OSC26=1` — opt-in emission of OSC 26 (Terminal Agent Protocol v1) metadata (`SessionTitle`, `Status`, `Detail`, `TaskProgress`, `TaskList`) from `session-brief`.
- `work-plan`, `subagent`, and `session-brief` also emit OSC 7501 child records (`id=plan`, `id=sub/<id>`, `id=brief`) when running inside Herdr Core (`HC_TERMINAL_ID`), Rex (`REX_BLOCK` / `TERM_PROGRAM=rex`), or `PI_PROGRAM_STATUS=1`.
- `PI_WEB_SEARCH_PROVIDER` — pin preferred head of the `web_search` fallback chain (e.g., `searxng`, `exa`, `duckduckgo`, `tavily`, `brave`). Structured providers run first, LLM-backed search last. Failing providers trip a per-session circuit breaker (3m on `429`, 5m on `5xx`/network/timeout, 10m on `401`/`403`).
- `SEARXNG_ENDPOINT` — local SearXNG JSON endpoint (defaults to `http://127.0.0.1:18888` via `system/searx.nix` on non-server hosts).
- `PI_WEB_SEARCH_CACHE`, `PI_WEB_SEARCH_CACHE_DIR` — control `web_search` disk TTL caching (default `~/.pi/agent/webcache/search`, 30m TTL or 5m for `recency=day`; set `PI_WEB_SEARCH_CACHE=0` to disable).
- `PI_LSP_AUTO_DIAGNOSTICS=0` — disable automatic LSP error diagnostics appended to `edit`/`write` results by `lsp.ts` (reports only newly introduced errors via multiset baseline diffing for already-open files, and suppresses Nix-store `TS2307`/`TS2503`/`TS2580`/`TS2591`/`TS7006` cascades when local `node_modules/` is absent).
- `PI_EDIT_MODE` — override `smart-edit.ts` edit mode: `auto` (default), `hashline` (always emit `LINE+HASH|TEXT` anchors on `read` and steer `edit` to `lines[]`), or `replace` (disable hashline `read` anchoring; `lines[]` still works if passed explicitly).
- `PI_HASHLINE_MODELS` — case-insensitive regex of model IDs that activate hashline mode under `PI_EDIT_MODE=auto` (default: `hydrogen|helium|flash|qwen|bonsai|glm|deepseek|grok|minimax|devstral|-local`).
- `PI_EDIT_STRICT_STALENESS=1` — reject `edit` immediately when a previously read/edited file changed externally on disk (default `0`: non-blocking unless matching fails, in which case the mismatch error is annotated with an external-change notice).
- `PI_LOOP_GUARD_DISABLE=1` — disable the `loop-guard.ts` circuit breaker at startup.
- `PI_LOOP_GUARD_REPEAT_LIMIT` — consecutive identical top-level tool calls before soft-blocking (default `4`).
- `PI_LOOP_GUARD_CYCLE_REPEATS` — consecutive full period-2/3 tool-call cycles before soft-blocking (default `4`).
- `PI_LOOP_GUARD_HARD_ABORT_BLOCKS` — consecutive loop-guard blocks before calling `ctx.abort()` (default `4`).
- `PI_LOOP_GUARD_MAX_TURNS` — maximum assistant turns per uninterrupted run; `0` disables (default `150`).
- `PI_LOOP_GUARD_MAX_COST_USD` — maximum USD spend per uninterrupted run; `0` disables (default `15.0`).

## Deferred & Interactive Tools

- `edit` (`smart-edit.ts`, built-in override) — prefix-invariant file editor supporting both 5-tier resilient `edits[]` (`exact` → `trimmed-unicode` → `line-trimmed-indent` → `escape-unescaped` → `strip-line-prefixes`, plus `replaceAll`/`replace_all`) and OMP/`pi-rs`-compatible hashline `lines[]` (`replace`, `insert_after`, `insert_before`, `delete`), with BOM/CRLF preservation, session staleness tracking, `details.matchTiers`, and 0ms post-edit `.json` syntax validation.
- `ask_user` (`ask-user.ts`) — interactive 1–6 question single/multi-select TUI modal with custom `"Other…"` input (excluded from headless subagents and `minimal-ui` folding).
- `session_search` (`session-search.ts`, deferred) — programmatic search across past Pi session transcripts.
- `lsp` (`lsp.ts`, deferred) — 14-action LSP tool plus automatic error diagnostics after `edit`/`write`.
