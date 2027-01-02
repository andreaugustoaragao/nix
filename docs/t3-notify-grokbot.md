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

## Automatic Question Notifications (`t3-question-hook`)

On `workstation` (`!isWorkMachine && runServer && antigravityEnabled`), `home/desktop/t3code.nix` installs the `t3-question-notify` Antigravity plugin into both the default `antigravity` and `orchestrator-personal` profile plugin directories. It registers `t3-question-hook` (`pkgs/t3-question-hook`, zero-dependency Go) as a `PreToolUse` hook matching `mcp_t3-code_tool_call|ask_question|request_secret|call_mcp_tool|tern_interact_elevate`.

- **Triggers:**
  - `ask_question` (extracts the first question prompt).
  - `request_secret` (direct or via `mcp_t3-code_tool_call` / `call_mcp_tool` on `t3-code`) — **skips** inline pastes when `value` is non-empty (no user card).
  - `tern_interact_elevate` or `call_mcp_tool` (`ServerName == "tern_interact"`, `ToolName == "elevate"`) — **skips** non-interactive calls when `passwordFile` is non-empty.
- **Zero-secret extraction:** Extracts only non-secret metadata (`label`, `reason`, field labels, first question prompt). Secret fields (`value`, `password`, `token`, etc.) are structurally ignored and never stored or emitted.
- **Message format (`<= 1,500` bytes):**
  ```text
  <ThreadName> is waiting on <kind>: <what is needed>
  Link: [<ThreadName>](t3-thread://v2/<envId>/<threadId>)
  ```
  Resolves `threadId` from `$T3CODE_THREAD_ID` (fallback `$T3_THREAD_ID` / `unknown`) and looks up the thread title via a bounded read-only `sqlite3` query (`-noinit -readonly -batch -noheader`, `.timeout 300`, hex-encoded ID against `orchestration_v2_projection_threads`), falling back to `basename(cwd)` or `threadId`.
- **Workstation-only & fail-open:** Invokes `~/.local/bin/t3-notify-grokbot --kind question --thread <tid> --project <cwd> --message -` (default `4s` timeout) only when the notifier is executable and `~/.config/grokbot/t3-webhook-secret` is readable. Always prints `{"decision":"allow"}` on stdout and exits `0` so notifier, sqlite, or network errors never block tool execution.

## Standing Escalation & Key Lookup Rules

- **Immediate `kind=question` escalation:** On any `secret_request`, permission/approval prompt (including interactive `elevate`), or pending user question, immediately escalate with `kind=question` (naming the thread, what is needed, and the verbatim T3 thread link; never secret values). On non-Antigravity and `prl-dev-vm` threads, escalate upward via `[Orchestrator]`.
- **No broad key/credential scans:** Broad root or home filesystem scans (`find /`, recursive scans) searching for missing age/SSH/GPG keys or credentials are banned. Check only standard expected paths (`/var/lib/sops-nix/key.txt`, `~/.config/sops/age/keys.txt`, `~/.ssh/`, `~/.gnupg/`); if missing, stop and ask.
- **Single-host `secret_request` hygiene:** Open at most **one `secret_request` per host and per secret**, with the label naming **exactly one host** (never combine two hosts' passwords in one field). Never reuse one host's saved secret file on another host. Prefer existing non-interactive paths first (e.g., `sudo -n`, an existing same-host `<24h` sudo file, or SSH keys); open a separate single-host `secret_request` only if truly needed, and immediately escalate `kind=question` before blocking on it.
