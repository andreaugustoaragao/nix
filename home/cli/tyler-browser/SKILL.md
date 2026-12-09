---
name: tyler-browser
description: Control the Tyler browser for web automation, frontend QA/auditing, deterministic Luau E2E tests (tyler-test), and real-browser load tests (tyler-load) via progressive disclosure without stealing desktop focus.
---

# Tyler Browser Automation & Testing

Use **Tyler** as the default browser engine for interactive web automation, frontend QA/UX audits, deterministic E2E suites (`tyler-test`), and closed-loop real-browser load testing (`tyler-load`).

- **Zero workspace-jumping**: `tyler-browser-mcp` runs `tyler-mcp --compact --profile=automation --auto-spawn --background`. Tyler spawns silently into `special:tyler-auto` (`app_id=tyler-automation`, falling back to `--headless` when `WAYLAND_DISPLAY` is unset) and exits cleanly after 5 minutes idle. Press **`Mod+Shift+F10`** anytime to peek or intervene.
- **Boundary**: Use `gws`, `email-send`, and `chat-send` for signed-in Google Workspace (`aragao@avaya.com`). Never drive the everyday personal/work browser unless the user explicitly leases a tab.

## 1. Interactive Automation & QA (Progressive-Disclosure MCP or CLI)

The registered `tyler` MCP server exposes only **2 compact tools (~450 tokens)**:

1. **`tyler_help`** (zero browser startup):
   - `{}` or `{"category": "session|nav|interact|inspect|qa|network|media"}` -> compact catalog of all 48 tools.
   - `{"tool": "<name>"}` -> exact JSON `inputSchema` for any single tool.
2. **`tyler_call`** (`{"tool": "<name>", "arguments": {...}}`):
   - Typical flow:
     1. `create_ephemeral_tab` (`{"url": "http://127.0.0.1:3000", "wait_until": "idle", "keep_alive": true, "return_observation": true}`) -> returns `tab_id` + sanitized interactive hints (`keep_alive` exempts from idle TTL cleanup).
     2. Drive UI with `batch_actions` (multi-step in one roundtrip), `locator_action` (role/label/testid/text/css with push auto-wait, dblclick/right_click/check/press/get_attribute/is_visible/all_texts), `mouse_action`, `type_text`, or `click_hint` / `type_hint` / `press_key`.
     3. Inspect & audit with `audit_page` (a11y/overflow/overlap/broken-images), `get_console_logs`, `get_network_requests`, `get_routes`, `get_downloads`, `capture_screenshot` (inline PNG/JPEG), `emulate_viewport`, `emulate_media`, `emulate_environment`, `evaluate_js`.
     4. Clean up with `close_leased_tab` (`{"tab_id": N}`).

**No-MCP / Shell fallback** (same progressive disclosure):
```bash
tyler-mcp schema                          # categorized catalog (zero browser startup)
tyler-mcp schema locator_action           # exact JSON schema for one tool
tyler-mcp --profile=automation --auto-spawn --background call create_ephemeral_tab '{"url":"http://127.0.0.1:3000"}'
tyler-mcp --dev --visible                 # isolated zero-disk temp dev profile + ephemeral password fill
```

## 2. Deterministic E2E Testing (`tyler-test`)

Run agent-free, parallel, headless E2E suites written in sandboxed **Luau** (`*.test.luau` + `tyler-test.toml`) with native CEF route mocking, `storage_state`, and zero-CPU `retain-on-failure` trace/video bundles.
- Read [references/luau-e2e.md](./references/luau-e2e.md) before authoring or debugging `tyler-test` scripts.

## 3. Closed-Loop Real-Browser Load Testing (`tyler-load`)

Run multi-VU real-browser load tests (`tyler-load.toml` + Luau scenarios) with linear ramping `[[stages]]`, `HdrHistogram` p50/p95/p99 latency reporting, `[thresholds]` SLA gates, `--skip-media`, and stateless `--ssh-workers`.
- Read [references/load-testing.md](./references/load-testing.md) before authoring or running load tests.
