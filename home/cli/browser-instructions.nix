''
  # Browser control

  Use `browser-task` (or MCP tools `browser_task` + `dev_browser` in Codex/Pi) for browser work.
  Two isolated persistent profiles exist: `accounts` (signed-in services) and `development` (local apps, frontend checks, test accounts); both run in private Xvnc virtual displays with on-demand viewers (toggling visibility never restarts Chromium or invalidates tasks).
  Never auto-discover or attach to the everyday Brave/Chrome browser, and never bypass `browser-task` with raw CDP.

  ## Lifecycle & Ownership
  - Start once with `browser_task` (`command: "start"`, `profile: "accounts"|"development"`, `label`) or `browser-task start ROLE --label "..."` and reuse the returned task UUID.
  - Open extra pages with `open` (`--page NAME`). Inspect with `list`/`info`; check managed vs unmanaged tab counts with `browser-task audit`.
  - Finish only when all browser work is done (`finish`); completed tabs expire after 5 minutes (active and `kept` tasks do not expire).
  - Use `keep` to protect a task for user review, and `resume` before continuing a `kept` or `finished` task.

  ## Actions (`dev_browser` / `browser-task action`)
  - Prefer `snapshot` (`mode: "compact"` default, or `"interactive"`, `"full"`, `root`, `diff: true`). Snapshots return short stable refs (`@e1`, `@e2`) and non-secret state badges (`[has_value]`, `[checked]`, `[disabled]`, `[expanded]`, `[focused]`) — never raw input values.
  - Combine multi-step flows (fill/type/click/wait + trailing `snapshot`) into one `batch` action to stay inside a single session and minimize turns.
  - Supported actions: `navigate`, `back`, `forward`, `reload`, `snapshot`, `extract` (`markdown`|`text`|`tables`|`links`), `pdf`, `evaluate` (sync by default; optional `await_promise`), `click`, `hover`, `drag`, `focus`, `fill`, `type` (`clear`, `keystrokes`, `submit_key`), `select`, `key`, `wait` (`target` | `selector` | `text` | `url` | `expression` | `network_idle_ms`), `scroll`, `viewport`, `screenshot` (`format: "png"|"jpeg"|"webp"`, `inline: true` for single-turn MCP image return; background capture never steals focus unless `allow_foreground_retry: true`), `upload` (1–20 files, ≤100 MiB, regular non-symlink files), `download` (explicit `url`; click `trigger` is disabled on shared browser contexts and requires an isolated BrowserContext), `console` / `network` (opt-in redacted ring buffers via broker), `dialog` (inspect/accept/dismiss JS dialogs), `screencast`, and `batch`.
  - CLI callers may pass `--json '<payload>'` or pipe JSON on stdin. Multi-window popups can be inspected with `spawned` and adopted via `adopt`.

  ## Interactive Handoff & Trust Boundary
  - Never ask for passwords, OTPs, or codes in chat or pass them through agent tools.
  - Prefer page-scoped `assist` for credential sign-in or sensitive prompts (suppresses the profile viewer, pauses agent actions, and invalidates telemetry). Wait until `info` clears `assistance`, then take a fresh snapshot; never cancel a user's handoff to bypass pause.
  - Reserve `show` (interactive viewer + marks task `kept`) for browser chrome, passkeys, or native dialogs that `assist` cannot drive. `Mod+F10` opens a view-only inspection viewer (clipboard off) and does not pause automation.
  - Task isolation prevents accidental cross-tab interference among cooperating agents; it is not a security boundary against hostile local processes running under the same Unix UID. If a managed profile is unavailable, report the failure; do not fall back to the everyday browser. Fulcrum's built-in browser is separate.
''
