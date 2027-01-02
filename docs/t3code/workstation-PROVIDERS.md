# T3 Code Providers — `workstation`

Generated declaratively from `home/desktop/t3code-providers.nix` (pool: `personal`). Do not edit by hand.

| Order | Group | ID | Display Name | Enabled | Backend | Command | Config Dir | Env Refs |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `orchestrator` | `orchestrator-personal` | Personal Orchestrator (Antigravity) | `true` | Google AI / Antigravity | `antigravity (built-in)` | `~/.t3/userdata/providers/antigravity/<hash>` | LOCAL_DECISION_URL |
| 2 | `harness` | `antigravity` | Antigravity (Google AI) | `true` | Google AI / Antigravity | `antigravity (built-in)` | `~/.t3/userdata/providers/antigravity/<hash>` | LOCAL_DECISION_URL |
| 3 | `harness` | `omp` | OMP (Google AI Ultra) | `true` | Google AI Ultra (OMP) | `~/.local/bin/omp` | `~/.omp/agent` | LOCAL_DECISION_URL |
| 4 | `harness` | `cursor` | Grok Build (Personal) | `true` | Grok Build (personal account only; host-local ~/.grok) | `~/.local/bin/grok` | `~/.grok` | CURSOR_API_KEY |
| 5 | `harness` | `claudeAgent` | Claude | `true` | Claude Agent CLI (claude not on PATH; kept enabled per Decision 3) | `claude` | `~/.claude` | none |
| 6 | `harness` | `pi` | Pi (LiteLLM) | `false` | Corporate LiteLLM (disabled on workstation per Decision 1) | `~/.local/bin/pi` | `~/.pi/agent` | none |
| 7 | `harness` | `codex` | Codex (Disabled) | `false` | Disabled on workstation (corporate Codex restricted to prl-dev-vm) | `~/.local/bin/codex` | `~/.codex` | none |
| 8 | `local` | `pi-local` | Pi (Local · Muse 30B) | `true` | Local llama.cpp (127.0.0.1:8080, Muse 30B) | `~/.local/bin/pi` | `~/.t3/userdata/providers/pi-local/agent` | none |

## Notes

- JSON keys in `~/.t3/userdata/settings.json` follow the order above (orchestrator, harnesses, local). In T3 Code `0.1.18`, the Settings UI groups rows by built-in driver order while keeping key order within each driver.
- `claudeAgent` is enabled per Decision 3 (`claude` is not installed on `PATH`); corporate Codex is strictly forbidden on `workstation` (restricted to `prl-dev-vm`).
- `Grok Build` (`cursor`) uses host-local state only (`~/.grok`; no cross-host credential sharing): `prl-dev-vm` is restricted to the corporate account (`avaya.com`) only, and `workstation` is restricted to a personal account only (never sign in with a corporate account on `workstation`).
