# T3 Code → Grok Bot Inbound Webhook (`t3-notify-grokbot`)

Allows any personal T3 Code thread on `workstation` to notify Grok Bot (Vegeta) via its signed inbound webhook routine.

- **Binary:** `~/.local/bin/t3-notify-grokbot` (Nix package `pkgs/t3-notify-grokbot`, also installed declaratively by `home/desktop/t3code.nix` on `workstation`).
- **Webhook URL:** `https://api2.cursor.sh/automations/webhook/f177f317-3631-5c51-ae7d-955094133f6f`
- **Signing secret path:** `~/.config/grokbot/t3-webhook-secret` strictly on **`workstation` only** (mode `0600`, random 32-byte hex / 64 chars — never print, pass on argv, or copy to `prl-dev-vm` or other machines; propose first if direct reporting is ever needed).
- **Signature header:** `X-T3-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256 of "<t>.<raw body>">` with `Content-Type: application/json`.
- **JSON body:** `{"thread":"<T3 thread id>","project":"<path>","kind":"result|question|request|alert","message":"<text>"}`

> [!TIP]
> Use `--dry-run` to validate inputs, secret file permissions, JSON serialization, and HMAC signing offline without sending an HTTP POST.

## Usage

```sh
# Positional form (project defaults to cwd; thread defaults to $T3_THREAD_ID / $T3CODE_THREAD_ID)
t3-notify-grokbot result "Build passed and PR #123 is ready."

# Explicit flags
t3-notify-grokbot \
  --kind question \
  --thread "mcp:..." \
  --project "/home/aragao/projects/personal/nix" \
  --message "Should I activate workstation now?"

# Multiline message from stdin
printf '%s\n' "Line 1" "Line 2" | t3-notify-grokbot --kind alert --thread "mcp:..." --message -

# Offline check (validates inputs, 0600 secret file, JSON, and HMAC without sending HTTP)
t3-notify-grokbot --dry-run result "offline check"
```

## Behavior & Guardrails

- Prints **only** the HTTP status code on stdout (e.g. `200`) and exits `0` on `2xx`, non-zero otherwise.
- Locks the destination strictly to the built-in `https://` webhook URL (no `--url` flag or `GROKBOT_WEBHOOK_URL` override) and refuses HTTP redirects (`http.ErrUseLastResponse`) so `X-T3-Signature` and request bodies cannot be replayed elsewhere.
- Caps `--message-file` and stdin (`--message -`) reads at `1 MiB` (`1048576` bytes), rejecting larger inputs with exit code `2`.
- Reads the signing secret strictly from `--secret-file` / `$GROKBOT_WEBHOOK_SECRET_FILE` / `~/.config/grokbot/t3-webhook-secret` via `Lstat` + `O_NOFOLLOW` + `f.Stat` (`SameFile`), rejecting symlinks, non-regular files, permissions looser than `0600`, or secrets shorter than `32` bytes, and zeroes raw secret buffers before returning.
- Never prints the secret, signature, response body, or headers.

## When T3 Agents Should Call It

Per the orchestration contract approved `2027-01-01 19:35 MT` (amended `19:37 MT`):
- Grok Bot (Vegeta) communicates with T3 Code **ONLY** through `[Orchestrator]` (`01da322d-65e2-4388-9143-1d845bb9224b`), never directly to project threads.
- Every result, question, alert, and approval request meant for Andre flows `child/owner -> [Orchestrator] (T3 event / t3_thread_send over environment link from prl-dev-vm) -> Grok Bot (t3-notify-grokbot)`.
- Only `[Orchestrator]` on `workstation` invokes `t3-notify-grokbot` (do not copy `~/.config/grokbot/t3-webhook-secret` to `prl-dev-vm` or other machines):
  - **`result`** — finishes with a summary/outcome.
  - **`question`** — is blocked waiting on an answer from Grok Bot or Andre.
  - **`request`** — needs Grok Bot or Andre approval/follow-up (including Tier 2/3 approvals and Tyler expiry events).
  - **`alert`** — hits an unexpected failure, timeout/expiry, or safety block.
