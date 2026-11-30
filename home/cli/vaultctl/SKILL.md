---
name: vaultctl
description: Use the Linux vaultctl broker when the user asks to find or maintain Bitwarden login entries or sign in to an enrolled SSH destination in Herdr without exposing a password.
---

# Bitwarden maintenance with vaultctl

On the managed workstation, run the installed `vaultctl` client from the dedicated `vault-agent` login and its own Herdr core. If the current agent runs as the desktop owner, stop and tell the user to launch an isolated agent session. Never initiate a privileged identity switch from the agent. The operator owns the broker, its Bitwarden session and a separate private terminal. Logins with Bitwarden master-password re-prompt are excluded. If the broker has idle-locked, is unavailable, or denies a request, report the failed action. Keep the owner's vault session, policy and terminal private. Never fall back to raw `bw`, clipboard access, or asking for a password in chat.

## Find and change an entry

Use `vaultctl search 'title fragment'` for active logins or `vaultctl trash-list 'title fragment'` for deleted ones. Search is by title within the enrolled folder. Results contain `items[].Name` and `items[].ID`; an empty result can omit `items`. Use the UUID for subsequent commands. If multiple entries fit the request, ask which ID the user means before making a change.

| Requested action | Client command |
| --- | --- |
| Create a login with a generated password | `vaultctl create -name 'Lab router' -username operator -password generate` |
| Store a password the owner will enter | `vaultctl update -password private ITEM_UUID` |
| Rename an entry | `vaultctl update -name 'Router maintenance' ITEM_UUID` |
| Move to Trash or restore | `vaultctl trash ITEM_UUID` or `vaultctl restore ITEM_UUID` |

For create or update, `-password` accepts only `generate` or `private`. Omit it on metadata-only updates. Put update flags before the UUID. Changing a stored password changes the vault entry only; a target service has its own rotation procedure.

Submit the requested mutation once. Tell the user when the request is waiting for approval or private entry on the **broker operator terminal**. Keep the client running and wait for its receipt. Report success only after `ok: true`. If the receipt is lost, check active entries or Trash before retrying. Search cannot verify a password change. Ask the owner to verify an uncertain update privately before issuing another one.

## Sign in through Herdr

Run `vaultctl ssh ITEM_UUID` in the foreground of the **already enrolled Herdr pane**. Use the Herdr controls to target that pane and let the operator approve the displayed SSH account, host key and terminal. The broker authenticates directly and hands the remote shell to that pane. Perform only the requested work there. The client returns its receipt after the SSH session ends.

Browser autofill, clipboard paste and password entry into an existing shell or sudo prompt are outside the broker's interface. If one of those is requested, explain the limitation and leave credential entry to the user.
