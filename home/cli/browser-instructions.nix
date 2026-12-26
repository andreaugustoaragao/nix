''
  # Browser control

  Use **Tyler** (`tyler_help` + `tyler_call`) for web automation, frontend QA, `tyler-test`, and `tyler-load`. Before any browser, Agent Vault, or CLI OAuth task, read the `tyler-browser` skill.
  - Keep one route and profile (`automation-personal` / `automation-work`) end-to-end; never mix work and personal or drive everyday `personal`/`work` windows without an explicit lease.
  - Never request or pass secrets, OTPs, or codes in chat or tool arguments; use `request_vault_login`, `submit_challenge`, or `desktop_task` handoff.
  - For signed-in Google Workspace (`aragao@avaya.com`), use `gws`, `email-send`, and `chat-send` (`Mod+F10` opens its accounts browser; Fulcrum's built-in browser is separate).
''
