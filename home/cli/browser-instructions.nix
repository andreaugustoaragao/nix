''
  # Browser control

  Use **Tyler** (`tyler_help` + `tyler_call`) for web automation, frontend QA, `tyler-test`, and `tyler-load`. Before any browser, Agent Vault, or CLI OAuth task, read the `tyler-browser` skill.
  - **Automation ladder (Agent Vault first):**
    1. Prefer CLI, SSH, API, or registered `tyler_vault` / `tyler_vault_work` tools (`request_vault_api`, `request_vault_github`, `request_vault_ssh`) before driving a browser UI.
    2. For browser sign-in or secrets, always try **Tyler Agent Vault** first: check `tyler_vault_status` (or `vault_status`), unlock headlessly in T3 Code via `request_secret` (`delivery: "file"`) + `tyler_vault_action` (`action: "unlock"`, `profile`, `passwordFile`) (or the native TSP drawer in Tern), inspect `items`, import missing entries from the paired everyday Vault (`tyler_vault_action` with `action: "import"`), and authenticate via `request_vault_login` / `submit_challenge`.
    3. Never fall back to `desktop_task` `handoff` just because Agent Vault is locked or `vault_prompt_action` returned `tty_required`. Reserve `desktop_task` `handoff` strictly as a last resort for blockers Agent Vault cannot automate (CAPTCHA/Turnstile, hardware security keys, push-app MFA, `handoff_required`, `no_visible_fields`, or one-time secret reveals that must stay out of LLM context).
  - Keep one route and profile (`automation-personal` / `automation-work`) end-to-end; never mix work and personal or drive everyday `personal`/`work` windows without an explicit lease.
  - **Tier 2 approval, zero polling, & expiry handling:** Tyler actions require explicit Tier 2 approval from Andre first (via `[Orchestrator]` → Grok Bot). Never poll Tyler `status` or retry expired requests in a loop — emit an upward event immediately when waiting on Andre or if a Tyler request expires/times out, and check status once only after Andre replies.
  - Never request or pass secrets, OTPs, or codes in chat or tool arguments; use `request_secret` (`delivery: "file"`), `tyler_vault_action`, `request_vault_login`, `submit_challenge`, or last-resort `desktop_task` handoff.
  - For signed-in Google Workspace (`aragao@avaya.com`), use `gws`, `email-send`, and `chat-send` (`Mod+F10` opens its accounts browser; Fulcrum's built-in browser is separate).
''
