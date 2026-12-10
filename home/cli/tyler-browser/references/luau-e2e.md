# `tyler-test` — Deterministic Luau E2E Reference

## CLI Quick Commands

```bash
tyler-test init [dir]                                # scaffold tyler-test.toml, tyler-test.d.luau, tests/example.luau
tyler-test list [--config tyler-test.toml] \
  [--filter <substr>] [--invert-grep <substr>] [--tag <tag>] [--shard 1/4]
tyler-test run [--config tyler-test.toml] \
  [--workers 4] [--filter <substr>] [--invert-grep <substr>] [--tag <tag>] \
  [--headed] [--retries 1] [--fail-fast] [--max-failures N] \
  [--repeat N] [--shard i/N] [--update-snapshots] \
  [--json-report report.json] [--junit report.xml] [--html-report report.html]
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
snapshots_dir = "snapshots"
# html_report = "test-results/report.html"

# Optional managed app dev server (process-group teardown on exit):
# [web_server]
# command = "npm run dev -- --port 3000"
# url = "http://127.0.0.1:3000/health"
# cwd = "."
# reuse_existing = true
# timeout_ms = 30000

# Optional one-time auth/seed setup before workers start:
# setup = "tests/tyler/setup.luau"
# storage_state = "test-results/auth.json"
```

## Luau Script API (`*.luau`)

### Test Organization, Hooks, Modules & Assertions
- `describe("Suite", function() ... end)` (nestable; prefixes test names `"Suite > Sub > test"`)
- `test("name", [opts], function(page) ... end)` where `opts = { tags = { "smoke" }, skip = false, only = false }`
- `test.skip("name", [opts], fn)` and `test.only("name", [opts], fn)`
- Lifecycle hooks: `before_all(fn(page))`, `after_all(fn(page))` (upvalues persist across tests in the file), `before_each(fn(page))`, `after_each(fn(page))`
- Modular helpers: `require("./helpers")` (sandboxed strictly inside the suite root directory, cached per VM)
- `step("label", function() ... end)` — timed step block; `think(min_ms, max_ms?)` — bounded think pause
- Fluent assertions: `expect(val):to_equal(exp, msg?)`, `:not_to_equal`, `:to_contain`, `:not_to_contain`, `:to_match(lua_pat)`, `:to_be_truthy`, `:to_be_falsy`, `:to_be_nil`, `:to_be_greater_than(n)`, `:to_be_less_than(n)`
- Classic assertions: `assert_eq`, `assert_ne`, `assert_contains`, `assert_true`, `assert_false`
- Globals: `base_url`, `env["VAR"]` (from `[env]` and `TYLER_TEST_*`), `json.encode(val)`, `json.decode(str)`
- Editor LSP types: `tyler-test init` emits `--!strict` `tyler-test.d.luau`

### `page` Methods
- **Navigation & Waits**:
  - `page:goto(url_or_path, { wait_until = "load" | "domcontentloaded" | "none" }?)`
  - `page:reload(ignore_cache?)`, `page:back()`, `page:forward()`, `page:url()`, `page:title()`, `page:sleep(ms)`
  - `page:wait_for({ selector?, text?, timeout_ms? })`
  - `page:wait_for_function(js_expr_or_fn, timeout_ms_or_opts?)`
- **Locators & Frames** (strict-mode, push `MutationObserver` auto-wait):
  - `page:locator(css_or_table)`, `page:get_by_role(role, name_or_opts?)`, `page:get_by_label(label, opts?)`, `page:get_by_test_id(testid)`, `page:get_by_text(text, opts?)`
  - `page:frame(index_or_css_or_url)` -> `Frame` (`:locator`, `:get_by_*`, `:eval`, `:wait_for_function`, `:index`)
- **Input, Scroll & Dialog**:
  - `page:press_key(key, modifiers?)`, `page:type_text(text)` (blocked on password/Blind Vault fields)
  - `page:mouse_click(x, y, opts?)`, `page:mouse_dblclick(x, y)`, `page:mouse_right_click(x, y)`, `page:mouse_move(x, y)`, `page:mouse_down(x, y, btn?)`, `page:mouse_up(x, y, btn?)`, `page:mouse_wheel(dx, dy, x?, y?)`
  - `page:scroll(dir, amount_px?)`, `page:dialog("inspect"|"accept"|"dismiss", prompt_text?)`
- **JS Evaluation** (native V8 isolated call, CSP-safe): `page:eval(expr, { await_promise?, timeout_ms?, frame_index? }?)`
- **Network Interception & Waits** (per-tab native CEF):
  - `page:mock_route(url_pattern, { status?, json?, body?, body_base64?, content_type?, headers?, method?, times?, abort?, delay_ms? })`
  - `page:abort_route(url_pattern, { method?, times? }?)`, `page:clear_routes(route_id?)`, `page:routes()` (returns active/exhausted routes + `hits`)
  - `page:wait_for_request(pattern, [action_fn], [timeout_ms_or_opts])`, `page:wait_for_response(pattern, [action_fn], [timeout_ms_or_opts])`
- **Multi-Tab, Popups & Downloads**:
  - `page:new_page(url?, opts?)` -> `Page` (auto-closed on test end; call `child:close()` to close early)
  - `page:wait_for_popup(action_fn, timeout_ms?)` -> `Page` (waits past `about:blank`, auto-closed on test end)
  - `page:wait_for_download(action_fn, timeout_ms?)` -> `{ id, filename, path, bytes, total_bytes, url, mime_type }`
- **Visual Regression & Media**:
  - `page:assert_screenshot(name, { max_diff_ratio?, per_channel_tolerance?, full_page?, selector?, update? }?)` (pure-Rust RGBA diff; embeds 3-up expected/actual/diff PNGs in `--html-report`)
  - `page:screenshot(opts?)`, `page:pdf(output_path?, opts?)`, `page:start_recording(opts?)`, `page:stop_recording(opts?)`
- **Clock & Environment Emulation** (auto-reset on warm tab reuse):
  - `page:clock_install(iso_or_epoch_ms?)`, `page:clock_advance(delta_ms)`, `page:clock_set_time(iso_or_epoch_ms)`, `page:clock_uninstall()`
  - `page:emulate_timezone(tz)`, `page:emulate_locale(locale)`, `page:emulate_geolocation(lat, lon, accuracy?)`, `page:reset_environment()`
  - `page:emulate_viewport(opts)`, `page:emulate_media(opts)`, `page:emulate_network(opts)`
- **Storage & Telemetry**:
  - `page:save_storage(path?, include_session?)`, `page:load_storage(path_or_table)`, `page:clear_storage(scope?)`
  - `page:audit()` (a11y/overflow/duplicate IDs/broken images/overlap), `page:observe(opts?)`, `page:console_logs(opts?)`, `page:network_requests(opts?)`

### `locator` Methods (chainable)
- **Chaining**: `loc:locator(...)`, `loc:get_by_role(...)`, `loc:get_by_label(...)`, `loc:get_by_test_id(...)`, `loc:get_by_text(...)`, `loc:nth(idx)`, `loc:first()`
- **Actions**: `loc:click(opts?)`, `loc:dblclick(opts?)`, `loc:right_click(opts?)`, `loc:fill(text, opts?)`, `loc:select(value, opts?)`, `loc:check(opts?)`, `loc:uncheck(opts?)`, `loc:press(key, mods_or_opts?)`, `loc:scroll_into_view(opts?)`, `loc:hover(opts?)`, `loc:upload(path_or_paths)`, `loc:drag_to(target_loc, steps?)`
- **Waits & Assertions**: `loc:wait(timeout_ms?)`, `loc:wait_visible(timeout_ms?)`, `loc:assert_visible(timeout_ms?)`, `loc:wait_hidden(timeout_ms?)`, `loc:assert_hidden(timeout_ms?)`, `loc:assert_text(expected, timeout_ms?)`, `loc:assert_value(expected, timeout_ms?)`, `loc:assert_count(expected, timeout_ms?)`
- **Reads**: `loc:text(timeout_ms?)`, `loc:value(timeout_ms?)`, `loc:count()`, `loc:all_texts()`, `loc:get_attribute(name, opts?)`, `loc:is_visible()`, `loc:is_enabled()`, `loc:is_checked()`, `loc:bounding_box(opts?)`
