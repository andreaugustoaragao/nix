''
  # Browser control

  Use **Tyler** (progressive-disclosure `tyler` MCP tools `tyler_help` + `tyler_call`, or the `tyler-browser` skill) as the default browser engine for interactive web automation, frontend QA/auditing, deterministic Luau E2E tests (`tyler-test`), and real-browser load testing (`tyler-load`).
  - `tyler-browser-mcp` spawns `tyler --profile=automation --background` silently on first call (falling back to `--headless` when `WAYLAND_DISPLAY` is unset), lands in Hyprland `special:tyler-auto` without stealing focus or jumping workspaces, and auto-exits after 5 minutes idle. Press `Mod+Shift+F10` anytime to inspect or intervene.
  - Progressive disclosure: call `tyler_help` (zero browser startup) to list tools by category or inspect one tool's exact schema, then call `tyler_call({tool, arguments})` (`create_ephemeral_tab` -> `observe_page` / `batch_actions` / `locator_action` -> `audit_page` / `capture_screenshot` / `get_console_logs` -> `close_leased_tab`).
  - Never auto-discover or drive the user's everyday `personal`/`work` Tyler browser windows unless the user explicitly leases a tab.

  ## Signed-in Google Workspace (`accounts` profile)
  - Keep `gws` (and legacy `browser-task` / `dev_browser` with `profile: "accounts"`, `Mod+F10`) strictly for signed-in Google Workspace (`aragao@avaya.com`) until `gws` migrates to Tyler.
  - Never ask for passwords, OTPs, or codes in chat or pass them through agent tools; use interactive handoff (`assist` on `accounts`, or Tyler's `request_vault_login` / `Mod+Shift+F10` on `tyler-auto`) when human authentication is required. Fulcrum's built-in browser is separate.
''
