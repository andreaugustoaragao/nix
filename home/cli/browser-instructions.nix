''
  # Browser control

  Use `browser-task` for browser work. It manages two persistent profiles:
  `accounts` for signed-in services and `development` for local apps, test
  accounts, and frontend checks. Each has its own browser process and data.
  Never auto-discover a browser or attach to the everyday browser. Desktop
  services are configured on Linux; their presence on macOS is not assumed.

  Start with `browser-task start ROLE --label "short task description"`
  (optionally `--url URL`, `--visible` or `--headless`, `--viewport WIDTHxHEIGHT`,
  `--locale TAG`, `--timezone ID`) and retain the returned task UUID. Reuse that
  task while working. `browser-task list` and `browser-task info TASK` inspect
  ownership and state. Create additional pages with
  `browser-task open TASK --page NAME [--url URL] [--viewport WIDTHxHEIGHT]`.

  For browser navigation, reading, clicking, filling, and screenshots, use
  the `dev_browser` tool in Codex and Pi with `task`, `action`, optional
  `page` (default `main`), and optional `timeout` (default 30 seconds).
  Other clients send one JSON action on stdin:

  `printf '%s\n' '{"type":"snapshot"}' | browser-task action TASK --page main --timeout 30`

  Actions include `navigate`, `snapshot`, `evaluate`, `click`, `fill`, `key`,
  `wait`, `scroll`, `viewport`, `screenshot`, and `upload`. Read the tool schema
  or run `browser-task schema` for their exact arguments. `upload` sets files on
  one connected, enabled file input in the top document, including a hidden
  input selected by a unique CSS selector. It accepts 1–4 absolute regular-file
  paths, at most 25 MiB in total, and rejects symlinks and non-regular files
  before changing the page. A snapshot returns live
  opaque refs. Use a ref or a unique accessible role and name for `click`,
  `fill`, and `wait`. Take a new snapshot after navigation or page changes;
  a later snapshot or navigation invalidates earlier refs. Inspect page
  state before retrying a failed action.

  `evaluate` accepts a synchronous JavaScript expression in the owned page
  and returns its value. It has no host bindings or host filesystem API.
  Page globals remain until navigation. Do not pass a Promise or use it for browser navigation or
  input. Use typed actions for those operations. The native tool does not
  expose persistent console or network event listeners. Use a screenshot
  action to inspect layout and styling. It returns a private PNG artifact
  path. Capture the screenshot before keeping the task.
  Never create or select tabs through raw browser, CDP, or controller APIs.
  Preserve unrelated, manually opened, and login tabs.

  Run `browser-task finish TASK` only when the browser work is complete.
  Completed task pages remain for one hour, then cleanup closes only those
  registered pages. An action ending, idle time, and an agent turn ending
  do not mean the task is complete. Active tasks have no expiry.

  Both profiles run headless by default. For interactive workflows (such as
  sign-in, CAPTCHAs, checkout, or user review in a real window), start directly
  with `browser-task start ROLE --visible --label "..." [--url URL]` or switch
  modes with `browser-task mode ROLE visible` (equivalent to
  `agent-browser-mode ROLE visible`). Switching modes applies a temporary
  desktop-session override to that profile's service, preserving cookies and
  storage and starting a clean window without restoring previous tabs.
  `browser-task` automatically picks up the live runtime mode, so
  `browser-task show TASK --page main` focuses the visible window and marks the
  task `kept` without requiring `--config`. If a mode switch restarted the
  browser, old task IDs are stale; start a new task at the requested URL.
  Wait for the user to finish interacting and return control in chat, then
  resume with `browser-task resume TASK` (or restore headless background
  operation with `browser-task mode ROLE headless` when done).
  Do not ask for passwords or codes in chat or pass them through agent tools.

  Use the Browser assistance app only when the user requests it. Run
  `browser-task assist TASK --page main --prompt "Explain what the user needs to do"`.
  This opens the native Rune Browser assistance app with an interactive screenshot
  and private input fields. Agent actions and lifecycle changes are blocked while the
  user has control. Wait until `browser-task info TASK` no longer reports
  `assistance`, then take a fresh snapshot before continuing. Returning control
  does not itself prove a login succeeded; check the page. Closing the app keeps
  the task paused. If the app crashed, the user can run `browser-task assist-cancel
  TASK`, then explicitly resume; never cancel a user's handoff to bypass the pause.
  Some authentication challenges require browser or OS dialogs that the assistance
  app cannot display. Report that limitation without attaching to another profile.

  For user review without interaction, capture a screenshot, then run
  `browser-task keep TASK` to protect the task indefinitely. `show` requires
  a visible browser (started with `--visible` or switched via `browser-task mode`).
  Use `browser-task resume TASK` before further automation or `finish` on
  a kept task. Resume completed tasks before continuing them as well.

  If a managed profile or task is unavailable, report the specific failure.
  Do not fall back to an everyday browser, install browsers, or make persistent
  profile or launch changes for a temporary handoff. Fulcrum's built-in browser is separate from this
  workflow.
''
