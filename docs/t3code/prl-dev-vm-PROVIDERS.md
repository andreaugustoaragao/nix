# T3 Code Providers — `prl-dev-vm`

Generated declaratively from `home/desktop/t3code-providers.nix` (pool: `work`). Do not edit by hand.

| Order | Group | ID | Display Name | Enabled | Backend | Command | Config Dir | Env Refs |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `orchestrator` | `orchestrator-work` | Work Orchestrator (OMP · LiteLLM) | `true` | Corporate LiteLLM (OMP) | `~/.local/bin/omp` | `~/.omp/agent` | LOCAL_DECISION_URL |
| 2 | `harness` | `omp` | OMP (LiteLLM) | `true` | Corporate LiteLLM (OMP) | `~/.local/bin/omp` | `~/.omp/agent` | LOCAL_DECISION_URL |
| 3 | `harness` | `pi` | Pi (LiteLLM) | `true` | Corporate LiteLLM (Pi) | `~/.local/bin/pi` | `~/.pi/agent` | LITELLM_API_KEY |
| 4 | `harness` | `codex` | Codex (Corporate OpenAI) | `true` | Corporate OpenAI Direct (avaya.com / ent26, gpt-6.2-sol) | `~/.local/bin/codex` | `~/.codex` | none |
| 5 | `harness` | `cursor` | Grok Build | `true` | Grok Build / Cursor (not signed in; kept per Decision 3) | `~/.local/bin/grok` | `~/.grok` | CURSOR_API_KEY |
| 6 | `harness` | `claudeAgent` | Claude | `true` | Claude Agent CLI (claude not on PATH; kept enabled per Decision 3) | `claude` | `~/.claude` | none |
| 7 | `local` | `pi-local` | Pi (Local · Qwen 35B) | `true` | Local llama.cpp (mac-work.local:8080, Qwen 35B) | `~/.local/bin/pi` | `~/.t3/userdata/providers/pi-local/agent` | none |

## Notes

- JSON keys in `~/.t3/userdata/settings.json` follow the order above (orchestrator, harnesses, local). In T3 Code `0.1.18`, the Settings UI groups rows by built-in driver order while keeping key order within each driver.
- `claudeAgent` is enabled per Decision 3 (`claude` is not installed on `PATH`); corporate Codex uses `~/.codex/auth.json` (`avaya.com` / `ent26`) directly.
