# Isolate automated browsing into Tyler shared desktop tasks and Agent Browsers

Automated web tasks run by default through **Tyler** (`tyler_help` / `tyler_call` MCP tools) using isolated `automation-work` / `automation-personal` shared desktop tasks (`desktop_task`) and private **Agent Vault** sign-in (`prepare_login` / `request_vault_login` / human `desktop_task` handoff). Signed-in Google Workspace tooling (`gws`, `email-send`, `chat-send`) continues to use the dedicated headless `accounts` browser service controlled via `browser-task`.

## Consequences

- Everyday personal/work browser windows stay unattached and free of remote debugging flags; agents must never auto-discover or drive the user's everyday `personal`/`work` Tyler windows unless the user explicitly leases a tab.
- Secrets, passwords, OTPs, and passkeys are never passed through chat or tool arguments; authentication stays strictly inside Agent Vault (`request_vault_login`) or interactive human handoff (`desktop_task` handoff / `Mod+F10`).
- Work and personal automation profiles never share sign-ins or credentials.
