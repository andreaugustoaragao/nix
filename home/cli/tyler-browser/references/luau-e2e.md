# `tyler-test` — Deterministic Luau E2E Reference

## CLI Quick Commands

```bash
tyler-test init [dir]                                # scaffold tyler-test.toml + sample test
tyler-test list [--config tyler-test.toml]           # discover tests without launching browser
tyler-test run [--config tyler-test.toml] \
  [--workers 4] [--filter <substr>] [--tag <tag>] \
  [--headed] [--retries 1] \
  [--json-report report.json] [--junit report.xml]
```

## `tyler-test.toml`

```toml
base_url = "http://127.0.0.1:3000"
test_dir = "tests/tyler"
workers = 4
headed = false
timeout_ms = 15000
retries = 0
video = "retain-on-failure"      # "off" | "on" | "retain-on-failure"
artifacts_dir = "test-results"

# Optional one-time auth/seed setup before workers start:
# setup = "tests/tyler/setup.luau"
# storage_state = "test-results/auth.json"
```

## Luau Script API (`*.test.luau`)

### Test Registration & Globals
- `test("name", function(page) ... end)` or `test("name", { tags = { "smoke" } }, function(page) ... end)`
- `test.skip("name", fn)`
- `step("label", function() ... end)` — timed step block
- `think(min_ms, max_ms?)` — deterministic/bounded think pause
- Assertions: `assert_eq(actual, expected, msg?)`, `assert_ne(a, b, msg?)`, `assert_contains(haystack, needle, msg?)`, `assert_true(cond, msg?)`, `assert_false(cond, msg?)`
- Helpers: `base_url`, `env["VAR"]`, `json.encode(val)`, `json.decode(str)`

### `page` Methods
- **Navigation**: `page:goto(url_or_path)`, `page:reload(ignore_cache?)`, `page:back()`, `page:forward()`, `page:url()`, `page:title()`, `page:wait_for({ selector?, text?, timeout_ms? })`, `page:sleep(ms)`
- **Locators** (strict-mode, push `MutationObserver` auto-wait):
  - `page:locator(css_or_table)` — e.g. `page:locator("#submit")` or `page:locator({ role = "button", name = "Save" })` or `{ label = "Email" }` or `{ testid = "composer" }`
  - `page:get_by_role(role, { name?, exact?, nth? }?)`
  - `page:get_by_label(label, { exact?, nth? }?)`
  - `page:get_by_test_id(testid)`
  - `page:get_by_text(text, { exact?, nth? }?)`
- **Keyboard / Scroll / Dialog**: `page:press_key(key, modifiers?)`, `page:scroll(dir, amount_px?)`, `page:dialog("inspect"|"accept"|"dismiss", prompt_text?)`
- **JS Evaluation** (native V8 isolated call, CSP-safe): `page:eval(expr, { await_promise?, timeout_ms?, frame_index? }?)`
- **Network Mocking** (per-tab native CEF):
  - `page:mock_route(url_pattern, { status?, json?, body?, content_type?, headers?, method?, times? })`
  - `page:abort_route(url_pattern, { method?, times? }?)`
  - `page:clear_routes(route_id?)`
  - `page:wait_for_request(url_pattern, { method?, timeout_ms? }?)`
- **Storage State** (ephemeral-only): `page:save_storage(path?)`, `page:load_storage(path_or_table)`, `page:clear_storage(scope?)`
- **Emulation & Media**: `page:emulate_viewport({ width, height, mobile?, device_scale_factor?, reset? })`, `page:emulate_media({ color_scheme?, reduced_motion?, reset? })`, `page:emulate_network({ preset?, offline?, latency_ms?, reset? })`, `page:screenshot({ path?, full_page?, selector?, format? }?)`
- **Telemetry**: `page:observe(opts?)`, `page:console_logs({ level?, limit?, clear? }?)`, `page:network_requests({ failed_only?, filter?, limit? }?)`

### `locator` Methods (chainable)
- Chaining: `loc:locator(...)`, `loc:get_by_role(...)`, `loc:get_by_test_id(...)`, `loc:nth(idx)`
- Actions: `loc:click(opts?)`, `loc:fill(text, opts?)`, `loc:hover(opts?)`, `loc:upload(path_or_paths)`
- Waits & Assertions: `loc:wait(timeout_ms?)`, `loc:wait_visible(timeout_ms?)`, `loc:assert_visible(timeout_ms?)`, `loc:wait_hidden(timeout_ms?)`, `loc:assert_hidden(timeout_ms?)`, `loc:assert_text(expected, opts?)`, `loc:assert_contains(substr, opts?)`, `loc:assert_value(expected, opts?)`
- Reads: `loc:text(timeout_ms?)`, `loc:value(timeout_ms?)`, `loc:count()`
