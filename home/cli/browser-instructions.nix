''
  # Browser control

  Use **Tyler** (progressive-disclosure `tyler` MCP tools `tyler_help` + `tyler_call`, or the `tyler-browser` skill) as the default browser engine for interactive web automation, frontend QA/auditing, deterministic Luau E2E tests (`tyler-test`), and real-browser load testing (`tyler-load`).
  - For personal tasks covered by a paired `tyler_vault` server (or work tasks covered by `tyler_vault_work`), use its registered tools automatically. See the `tyler-browser` skill. Use the original task as scope, omit account hints unless explicitly requested, and poll pending decisions on the same connection. Never fall back to the everyday Vault or standard browser after a refusal, lock or missing grant.
  - For managing Agent Vault (`automation-work` / `automation-personal`): in Pi & OMP use `tyler_vault_status` / `tyler_vault_action` or `/tyler-vault` (masked in-TUI overlays); in Codex, Cursor, and `agy` use the unregistered host `tyler` MCP `"vault"` tools (`vault_status`, `vault_list`, `vault_prompt_action`, `vault_pair_client`). Never pass secrets in chat or tool arguments.
  - When the desktop task tool is available, for other signed-in work call the standard `tyler` server's `desktop_task` with `{"op":"start","url":URL,"label":"agent and task","project_dir":ABSOLUTE_PROJECT_PATH}`. The work and personal automation profiles have separate persistent sign-ins. The agent owns its window and child tabs automatically. Skip lease requests.
  - Use `desktop_task` with `op` set to `show` to watch, `handoff` for human sign-in, `status` while waiting for Resume and `finish` when done. Never resume on behalf of the user. `Mod+Shift+F10` shows or hides a task and `Mod+V` tiles it. Use ephemeral tabs for isolated QA.
  - Progressive disclosure: call `tyler_help` (zero browser startup) to list tools by category or inspect one tool's exact schema, then call `tyler_call({tool, arguments})` (`create_ephemeral_tab` -> `observe_page` / `batch_actions` / `locator_action` -> `audit_page` / `capture_screenshot` / `get_console_logs` -> `close_leased_tab`).
  - Never auto-discover or drive the user's everyday `personal`/`work` Tyler browser windows unless the user explicitly leases a tab.

  ## Signed-in Google Workspace (`aragao@avaya.com`)
  - Use `gws`, `email-send`, and `chat-send` for signed-in Google Workspace (Gmail, Calendar, Chat, Drive).
  - Never ask for passwords, OTPs, or codes in chat or pass them through agent tools; use Tyler's `request_vault_login` or interactive human handoff (`desktop_task` handoff, or `Mod+F10` for the Google Workspace accounts browser) when authentication is required. Fulcrum's built-in browser is separate.
''
