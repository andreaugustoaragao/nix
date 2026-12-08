# `tyler-load` — Closed-Loop Real-Browser Load Testing Reference

## CLI Quick Commands

```bash
tyler-load run --config tyler-load.toml [--json-out report.json]
tyler-load run --config tyler-load.toml --ssh-workers worker1,worker2
tyler-load worker --config-stdin   # stateless remote worker invoked over SSH
```

## `tyler-load.toml`

```toml
base_url = "http://127.0.0.1:3102"
scenario = "load/workbench.luau"
skip_media = true               # cancels image/font/media subresources to cut RAM/CPU
max_vus_per_browser = 10        # shards VUs across multiple headless --load-worker processes
renderer_process_limit = 4
timeout_ms = 15000

[[stages]]
duration_secs = 10
target_vus = 5

[[stages]]
duration_secs = 20
target_vus = 5

[[stages]]
duration_secs = 5
target_vus = 0

[thresholds]
http_error_rate_max = 0.01
iteration_p95_ms_max = 3000
step_p95_ms_max = { open_chat = 1200, search_vault = 800 }
```

## Scenario Script (`*.luau`)

Uses the exact same `page` / `locator` / `assert_*` API as `tyler-test`, plus `step(name, fn)` and `think(min_ms, max_ms?)`:

```lua
return function(page)
  step("open_home", function()
    page:goto("/")
    page:locator("main"):wait_visible(10000)
  end)
  think(250, 750)
  step("open_palette", function()
    page:press_key("k", { "ctrl" })
    page:locator('[role="dialog"]'):wait_visible(5000)
    page:press_key("Escape")
  end)
end
```

## Distributed Workers (`--ssh-workers`)

`tyler-load` shards `target_vus` proportionally across `--ssh-workers host1,host2`, pipes the self-contained JSON bundle to `ssh <host> tyler-load worker --config-stdin`, streams NDJSON per-step/iteration `HdrHistogram` snapshots back over stdout, and merges them losslessly into a single final SLA report.
