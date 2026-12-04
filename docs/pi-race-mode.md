# Pi RACE Mode (`pi --race`) — Usage & Decision Guide

Opt-in, Nexo-RACE-inspired context masking extension for Pi (`home/cli/pi-extensions/race/`), installed across desktop and worker hosts via `home/cli/pi.nix`.

Default is **OFF**: normal `pi` sessions never register `race_recall`, never touch outgoing messages, and incur zero prompt or runtime overhead.

---

## When to use `pi --race`

| Situation | Recommendation | Why |
|---|---|---|
| **Long debugging, log forensics, or multi-stage refactors (`>= 12` turns, large reads/test output)** | **Use `pi --race`** | Cuts cumulative tokens by ~50% and `CacheRead` by ~59% with 100% pass parity; `race_recall` fetches exact slices when an older detail is needed. |
| **Interactive sessions with `> 5m` idle pauses** (reading, meetings, reviews between prompts) | **Use `pi --race`** (or `/race on` before resuming) | Once the provider prompt cache is cold (`C_rewrite = 0`), RACE sweeps old tool outputs for free and saves full uncached input on every resumed turn. |
| **Models with higher cache-read cost (`10%–25%` cache read: Gemini 3, Claude 5m, OpenAI/Codex, Grok)** | **Use `pi --race`** on any medium-to-long session | Voluntary cuts amortize quickly (`-9%` to `-32%` USD even on 10–15 turn tasks). |
| **Models with very steep cache write-to-read ratios (`5%` read / `125%` write, e.g. `litellm/gpt-6.2-sol`) on short `< 10`-turn uninterrupted tasks** | **Use normal `pi`** (or wait to `/race on` once the session grows) | A `25×` write-to-read ratio needs ~12+ turns (or a cold cache) to pay back a warm prefix rewrite; short tasks break even or lose ~3%. |
| **Short Q&A, single-file edits, or quick lookups (`< 8` turns)** | **Use normal `pi`** | EOQ gating normally refuses to cut anyway, and omitting `--race` avoids declaring the `race_recall` tool schema. |
| **Tight context budgets / avoiding premature compaction on smaller windows (`128k–200k`)** | **Use `pi --race`** (optionally `--race-ceiling <tokens>`) | Keeps raw history intact on disk while shrinking the live request view well below Pi's compaction threshold. |

### Mid-session rule of thumb

Start with normal `pi` for quick tasks. If a session turns into a multi-file investigation or accumulates large build/test logs, run `/race on` (and optionally `/race cut` when idle) — mode and masked stubs persist on the active session branch across `/resume` and `/tree`.

---

## Commands & flags

### CLI flags

```sh
pi --race                              # Enable RACE mode (policy=auto)
pi --race --race-policy mask           # Forced cuts only (no voluntary/cold cuts)
pi --race --race-cache-ratio 0.10:1.25 # Override readRatio[:writeRatio] pricing calibration
pi --race --race-ceiling 48000         # Override forced-cut token ceiling
```

### Interactive slash commands

- `/race status` — Show active policy, masked count, estimated tokens saved, epoch cuts, prefix breaks, and recalls.
- `/race on` / `/race off` — Toggle RACE mode while idle. On `/race off`, if the raw unmasked projection exceeds `contextWindow - reserveTokens`, Pi warns you to run `/compact` before your next prompt to avoid overflow.
- `/race policy auto|mask` — Switch policy on the active branch.
- `/race cut` — Trigger an immediate Tier 0–2 cut while idle without perturbing request prefix-break accounting.

### Double-load warning

Because Home Manager installs the extension at `~/.pi/agent/extensions/race`, do **not** pass `-e home/cli/pi-extensions/race/index.ts` unless `--no-extensions` is also passed. Also do not pass a narrow `--tools` allowlist that excludes `race_recall` alongside `--race` (the extension detects this and disables itself rather than emitting un-recallable stubs).

---

## How it works (and what it preserves)

- **Non-destructive view masking (`context_with_system`):** Persisted session history is never modified. System messages (leading and mid-conversation patches), user/assistant prose, tool-call/result pairing, images, and active errors are preserved untouched.
- **Prefix-stable epochs:** Between cuts, the committed stub set is replayed verbatim so provider prompt caches stay warm. Voluntary warm cuts use Wilson EOQ batching on post-cut surviving cached tokens, a 4-call cooldown, catalog pricing resolution (`ctx.modelRegistry` + model-family fallbacks), a `350t` floor for Tier 2 source reads, and suppression on the turn right after a passing verification test (`h = 0`).
- **Exact branch-safe recall (`race_recall`):** Reads strictly from `ctx.sessionManager.buildSessionProjection()` (never resurrects sibling-branch or `context_edit`-omitted entries). Supports auto-digested full retrieval (`> 16k` chars), `offset`/`limit`, literal substring `search`, and `char_offset`/`char_limit` for single-line outputs.
- **Compaction coexistence:** Pi's built-in compaction and overflow recovery stay active. On `session_compact`, RACE prunes pre-compaction stubs and resets its growth baseline.

---

## Measured A/B benchmark evidence

Measured head-to-head via the pure-Go harness in `benchmarks/pi-race/` (`nix run .#pi-race-bench`, ADR-0012) with alternating arm order, isolated `PI_CODING_AGENT_DIR` + `GOCACHE`, objective Go verifiers, and `pi-rs-rewrite.ts` loaded on **both** arms (`log-forensics-two-stage` 142 KB + `marathon-ledger-migration` 213 KB):

| Model & Suite | Pass Rate (`plain` / `race-auto`) | Total Tokens | `CacheRead` | Uncached `Input` | `CacheWrite` | Wall Time | Native Rate-Card USD |
|---|---|---:|---:|---:|---:|---:|---:|
| **`litellm/gemini-4-neon`** (`N = 4`, 16 runs) | 8/8 / 8/8 | **-49.8%** | **-58.6%** | +1.9% | n/a (in `input`) | **-20.4%** | **-10.8%** (`5%` actual; `-16.5%` Claude-5m, `-19.5%` Codex, `-32.0%` Gemini-25%) |
| **`litellm/gpt-6.2-sol`** (`N = 2`, 8 runs) | 4/4 / 4/4 | **-49.3%** | **-59.1%** | +20.5% | +21.8% | +29.3% | **+3.0%** (`5%/125%`; `-8.0%` Claude-5m, `-11.8%` Codex, `-28.6%` Gemini-25%; won on marathon rep 1 with `-16%` `CacheWrite` & `-79%` `CacheRead`) |

### Reproducing benchmarks

```sh
cd benchmarks/pi-race
go test ./...
go run . --model litellm/gemini-4-neon --thinking medium \
  --tasks log-forensics-two-stage,marathon-ledger-migration \
  --arms plain,race-auto --repeats 4 \
  --pi-rs-rewrite ~/.pi/agent/extensions/pi-rs-rewrite.ts \
  --extension ../../home/cli/pi-extensions/race/index.ts \
  --out-dir ../../.scratch/pi-race/my-run
```
