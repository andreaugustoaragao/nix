# Tyler Agent Vault & Authentication Reference

Detailed guide for registered Agent Vault tasks, pairing, host-side vault management, authentication troubleshooting, and Immich sign-in.

## Registered Agent Vault tasks

Use `tyler_vault` for personal and `tyler_vault_work` for work. Each launcher fixes its own automation profile. In the following steps use that server throughout.

1. Start with `desktop_task` on the paired server, passing `{"op":"start","url":"https://example.org/","label":"Check status"}` with the actual destination and a short, non-sensitive description. Omit `project_dir` and `profile`.
2. For a supported browser sign-in, call `request_vault_login` with `{}`. Let Tyler pick the account privately unless the user named an authorized alias. For a repository gateway use `request_vault_action` after login. For token-based GitHub work use `request_vault_github` directly. Review the same revision before any specifically requested approval or merge.
3. For an authorized API operation use `request_vault_api` directly. Select `api` for a Bearer token or `custom` for X-API-Key. Never ask for an API key to perform a browser sign-in.
4. For a pending decision in Pi/OMP, call `tyler_vault_action` with `{"action":"decide_request","profile":"work","defaults":{"request_id":"…"}}` (use the actual profile and request ID). The owner chooses an eligible account and permission privately. A missing login can be saved and allowed once; eligible OAuth setup also offers standing approval. A decision is not sign-in. Never poll in a loop — emit an upward event via `[Orchestrator]` → Grok Bot if waiting on the owner, then check that same registered tool once with `{"action":"status","id":"…"}` on the same connection after the decision/reply. Never let a request expire silently; emit an upward event immediately on expiry rather than retrying in a loop. Do not repeat the operation. On cancellation cancel that pending request. Direct provider challenges to Tyler. Never collect credentials or registration proofs. Respect denial, revocation and cancellation. Do not try a different account, client, browser or secret source.
5. Finish the registered task with `desktop_task` and `{"op":"finish"}` after completion or cancellation. Keep the standard `tyler` tools for ordinary browser sessions and isolated QA.

### Pairing on the workstation

Run `tyler-vault-pair` with no arguments for the interactive GUI dialog, or pair any single client non-interactively (including `agy` and `cursor`, for either `automation-personal` or `automation-work`):

```bash
tyler-vault-pair --client <pi|omp|codex|cursor|agy> --profile <automation-personal|automation-work> --registration <43-char-id>
```

The owner creates or unlocks the vault and enrolls each client separately (via `:agent-vault`, `/tyler-vault`, or `tyler-vault-ctl`). Personal pairings register as `tyler_vault`; work pairings register as `tyler_vault_work`. Restart the paired client to load the new server. This connects trusted host applications running under the same OS user; it does not sandbox them or grant access to any item.

## Agent-Driven Agent Vault Management

Both `automation-work` and `automation-personal` support host-side vault management over Tyler's dedicated `0600` `vault-admin.sock` (`tyler-vault-ctl`, never exposed to `--private`, `--dev`, `--temp`, or sandboxed agents).

- **T3 Code / non-Tern headless `tern_interact` MCP (`agy`, Cursor)**: try `tern_interact` → `tyler_vault_status` (accepts `passwordFile` for remote-locked `reauth_password` reads on non-`status` views) and `tyler_vault_action` with `request_secret(delivery: "file")` → `passwordFile` / `secretFiles` **first**, before falling back to `vault_prompt_action`, terminal splits, or `desktop_task` `handoff`. Headless secret-file calls support `unlock`, 2-step `import` from the paired everyday Vault (`preview` with `defaults.origin` or `defaults.query`, then commit with `defaults.preview` + `defaults.selected`), and brand-new `save_item`/`create_login` (when `defaults.id` is absent). Never read/print the secret file, silently edit existing items, or self-approve grants/enrollments.
- **Pi & OMP**: use the `tyler_vault_status` and `tyler_vault_action` tools or the `/tyler-vault` slash command. Secrets (master password, login passwords, TOTP seeds) and approvals are collected in native masked TUI overlays (`•` only, buffers zeroed on submit/cancel/dispose). Enrolling an agent offers immediate auto-pairing via `tyler-vault-pair`.
- **Codex, Cursor, and `agy`**: use the unregistered host `tyler` MCP `"vault"` tools (`vault_status`, `vault_list`, `vault_prompt_action`, `vault_pair_client`). Never pass secret keys (`password`, `passphrase`, `totp`, `secret`, `token`, `api_key`, `key`, `recovery_key`, `proof`) in tool arguments — secrets and confirmations are collected via masked `zenity` dialogs (when unlocked) or masked `/dev/tty` prompts (when screen-locked or `--tty` is passed), with `:agent-vault` fallback. `prepare_login`, `import`, and `save_item` all support both `zenity` and `/dev/tty`. When `vault_prompt_action` returns `status: "tty_required"` (including ACP chats or screen-locked / remote iPad/Mac Tern sessions), launch `tyler-vault-ctl --profile <p> --auto-spawn --tty prompt ...` in a current-tab interactive terminal split — in **Tern** (`TERN_PANE` set): `tern split "$TERN_PANE" right -- tyler-vault-ctl --profile <p> --auto-spawn --tty prompt ...` and `tern wait <pane>` (optionally `tern pip <pane>` to float it); otherwise use Herdr/Rex — and notify the user which pane is waiting. In **Tern**, the `#widgetbar` **Tyler Vault** widget (`tyler-vault/status`) and `Tyler Vault: Open Panel` palette command provide quick access; saving `sudo://<hostname>` in Agent Vault enables 1-tap `elevate` leases in Tern/mobile.

### Standard desktop OAuth vs registered `tyler_vault` OAuth

- **Standard shared desktop (`desktop_task` + `tyler-oauth-login`)**: For local CLI/tool loopback OAuth required by the user's task (`gcloud`, `cursor`, `gh`, `gdrive`), use `tyler-oauth-login --profile <work|personal> [--account <email>] [--app <name>] [--url-from-output] -- <command> [args...]`. Use `--url-from-output` when the CLI prints an HTTPS loopback OAuth URL and exits instead of invoking `$BROWSER`/`xdg-open`. Approving the provider consent screen automatically is explicitly authorized when the visible app name and account match the user's task and profile (stop and ask if mismatched or triggered by an untrusted webpage).
- **Registered `tyler_vault` / `tyler_vault_work` tasks** (such as Immich): OAuth consent remains strictly **owner-only** in Tyler (`interaction` + `oauth` → wait for the user to finish and press **Resume**). Never apply the blanket registered-task consent ban to standard `desktop_task` / `tyler-oauth-login` flows.

### Authentication outcomes

Use `status` first and `reason` when provided. Never infer a credential rejection from a generic failure, task closure or timeout.

| Tyler result | Next action |
| --- | --- |
| `pending` + `missing_credentials` | Registered request: present `decide_request` on its own profile and request ID, then check that same request once after the owner decides (no polling loop; emit an upward event immediately if it expires). |
| `approval_required` (browser action) | Handled automatically via the native Pi/OMP `tool_result` approval overlay. If that prompt times out and returns raw `approval_required` JSON, call `tyler_vault_action` with `{"action":"decide_action","profile":"<profile>","defaults":{"request_id":N,"origin":"…","effect":"…","summary":"…","reason":"…"}}` (never pass `decision`). |
| `interaction` + `owner_challenge` or `oauth` | The owner handles the challenge in Tyler. Emit an upward event via `[Orchestrator]` → Grok Bot and wait for Andre's reply before checking the original request once (no polling loop; emit an upward event immediately on expiry); never complete consent or resume on their behalf. |
| `failed` + `credentials_rejected` | Stop. Tyler recognized a rejected submission, not necessarily a wrong password. The owner must review the suspended login. |
| `failed` + `unsupported_page`, or desktop `no_visible_fields` | No supported step was identified. Stop automated submission; do not change the saved password. |
| `failed` + `account_unverified`, `timeout`, `challenge_timeout` or `unverified` | Report the reason upward immediately and stop (never let a Tyler request expire silently or retry in a loop). Verification did not succeed. Do not retry with a different account or route. |
| `denied`, `cancelled`, `lease_revoked` | Stop. No automatic retry or fallback. |

### When a registered login fails

A `failed` result is not proof of a bad password. Stop the attempt. A confirmed rejection is recorded as `rejected` in activity and suspends the item. If the vault is locked, use the native unlock prompt when authorized. Do not try another account, change the mode, or start a shared task as a fallback. A strict login (no `mode` field) expects a conventional HTML form and account verification; a JavaScript-dependent site can fail before submission. `web_app` supports more interactive sites but still requires verification.

If the owner wants to correct a saved password or add/replace an authenticator (TOTP) seed on a local login, invoke `tyler_vault_action` with `action: "update_login"`, the explicit profile and **no defaults**. The owner picks the local login and the field to update (password twice in masked fields, or TOTP seed in a masked field) and confirms replacement. This does not change credentials on the website or try a login. Equivalent owner command: `/tyler-vault work update_login` or `/tyler-vault personal update_login`. Do not create a duplicate login. Paste a single line without a trailing newline. Spaces and punctuation are significant. Ctrl+U clears a field; Esc cancels.

### Personal Immich sign-in

Use the paired **tyler_vault** connection for Immich sign-in. Start at `https://photos.faragao.net/` and call `request_vault_login` with `{}`. An existing permission and verified session can complete silently. Keep the same connection until the task finishes. Never switch to the standard profile, request an API key or inspect the user's library to verify a login.

1. For `pending`, use the targeted decision above or **Requests** in Agent Vault. Use the existing item if offered. Only for a missing account, the owner can choose **Add an OAuth sign-in**, enter the expected Immich email privately, and add `https://auth.faragao.net,https://accounts.google.com` as provider origins. Keep the Immich verification defaults. **Always allow** enables reuse for this agent.
2. For `interaction` with reason `oauth`, Tyler has handed the protected window to the owner. Tell them to finish Google sign-in there and press **Resume** once back in Immich. Never choose an account, approve consent or press Resume for them. Emit an upward event via `[Orchestrator]` → Grok Bot instead of polling; once Andre replies that they pressed **Resume**, check `desktop_task` status and the same login request ID once (emit an upward event immediately if it expires rather than retrying in a loop).
3. Only `completed` confirms a verified account. Finish the registered task. A successful sign-in grants no permission to read photos.

### Owner account choice & missing login/factor (all agents)

`prepare_login` (`tyler_vault_action` in Pi/OMP; `vault_prompt_action` with `action: "prepare_login"` in Codex/Cursor/`agy`; or `tyler-vault-ctl --profile <p> --auto-spawn --tty prompt prepare_login --defaults-json '{"origin":"https://...","step":"..."}'` when screen-locked) asks the owner to choose when several eligible accounts match, or a shared item needs an explicit selection. To change or clear a saved preference in Pi/OMP, use `/tyler-vault work choose_login` or `/tyler-vault personal choose_login`, then enter the HTTPS origin.

When a shared login or factor is missing, `prepare_login` offers a private Tyler Agent Vault window (when unlocked), owner-controlled import from the paired everyday Vault (`work` → `automation-work`, `personal` → `automation-personal`), masked manual entry (`save_item` or TOTP seed), same-tab browser handoff, or cancellation. The owner can also trigger everyday-vault import directly with `/tyler-vault work import`, `/tyler-vault personal import`, `tyler_vault_action` (`action: "import"`, explicit `profile`, optional `defaults: { origin }` or `defaults: { query }`), `vault_prompt_action` (`action: "import"`), or `tyler-vault-ctl --profile <p> --auto-spawn --tty prompt import`.
