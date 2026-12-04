# Pi RACE Mode Extension

Opt-in, Nexo-RACE-inspired context masking for Pi (`@earendil-works/pi-coding-agent` 1.7.0).

## When to use

- **Use `pi --race` (or `/race on` mid-session)** for long debugging, log forensics, or multi-stage refactors (`>= 12` turns, large reads/test output), interactive sessions with `> 5m` idle pauses (cold prompt cache), or tight context budgets.
- **Stick to normal `pi`** for short `< 10`-turn uninterrupted tasks—especially on `5%/125%` cache-ratio models (`litellm/gpt-6.2-sol`), where a `25×` write-to-read ratio needs ~12+ turns (or a cold cache) to amortize a warm prefix rewrite.
- Full decision table, architecture details, and live A/B benchmark results: [`docs/pi-race-mode.md`](../../../docs/pi-race-mode.md).

## Usage

- Default OFF: normal Pi sessions incur zero tool/prompt/runtime overhead (`race_recall` is never registered and `context_with_system` returns `undefined`).
- Enable for a session: `pi --race`
- Choose policy: `pi --race --race-policy auto` (default: cost-gated voluntary + cold + forced cuts) or `pi --race --race-policy mask` (forced cuts only).
- Override pricing ratio: `--race-cache-ratio 0.10:1.25` (`readRatio[:writeRatio]`).
- Override forced ceiling: `--race-ceiling 32000`.
- Interactive commands: `/race on`, `/race off`, `/race status`, `/race policy <auto|mask>`, `/race cut`.

## Double-Load Warning

Because Home Manager installs this directory at `~/.pi/agent/extensions/race`, do **not** pass `-e ./home/cli/pi-extensions/race/index.ts` unless `--no-extensions` is also passed (Pi deduplicates by `path.resolve`, not `realpathSync`).

## Compaction Interaction

Pi's built-in compaction and overflow recovery remain active and are never blindly cancelled. While RACE is enabled, provider `usage` on assistant messages reflects the masked request view, naturally deferring threshold compaction. On `/race off`, if the raw unmasked projection exceeds the model's safe budget, the command warns you to run `/compact` before sending the next prompt.
