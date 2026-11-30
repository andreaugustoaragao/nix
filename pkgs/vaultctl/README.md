# vaultctl

A Linux broker for maintaining Bitwarden Password Manager login items. The client can search one personal folder by title, create and edit logins, move items to Trash, restore them, and request a password-authenticated SSH session in one approved Herdr pane.

The CLI returns JSON containing titles and item IDs or a receipt. The broker owns the Bitwarden CLI profile, prompts for private input on its operator terminal, and authenticates SSH over the verified connection. The workstation clipboard, agent command line and Herdr input stream carry no passwords. Browser sign-in is a separate integration and is outside this version.

## Build and exercise the prototype

From the Nix checkout on Linux, build the flake package and run the client:

```sh
nix build --no-link .#vaultctl
nix run .#vaultctl -- --help
go test -C pkgs/vaultctl -race ./...
```

The opt-in integration tests start their own loopback Vaultwarden server, a TLS endpoint, and an empty CLI profile, then register a disposable account. They take executable paths only. The identity test uses Linux subordinate UID mappings with `unshare` and `setpriv`.

```sh
VAULTCTL_TEST_BW="$(realpath "$(command -v bw)")" \
VAULTCTL_TEST_VAULTWARDEN="$(realpath "$(command -v vaultwarden)")" \
VAULTCTL_TEST_IDENTITIES=1 \
go test -C pkgs/vaultctl -race -count=1 -timeout=8m ./...
```

For an interactive SSH smoke test, build the test executable with `go test -C pkgs/vaultctl -c -o /tmp/vaultctl-smoke.test`. Run `VAULTCTL_TEST_HERDR_PANE=1 /tmp/vaultctl-smoke.test -test.run '^TestSSHBoundary$' -test.v` in the intended Herdr split. Enter `status` at the fixture's prompt. The test authenticates to a disposable loopback SSH server.

## Workstation identities and enrollment

The workstation configuration provisions two locked Linux accounts. Run agent processes as `vault-agent` (UID 22840), with its own private home, agent credentials and Herdr core. The trusted human uses `vault-broker` in an independently controlled login terminal. Both share only `vault-access`. Home Manager installs the client and companion skill for the isolated agent. The desktop owner is an administrator and is outside this threat model. Moving a command to a new pane under the desktop owner's UID does not isolate it. Never run an untrusted owner-UID agent alongside an operator handling live credentials.

Start the dedicated agent from a trusted administrative session using a fresh login environment. Keep owner SSH agents, GUI/session buses, input devices, Herdr sockets, checkout write access, and privileged groups out of that environment. Verify `id` before starting the harness. Keep the agent off the active graphical seat to avoid logind device ACLs. For operator login use a separate trusted VT or trusted terminal host. An inner sudo PTY cannot secure an outer terminal controlled by the agent.

The NixOS module creates `/run/vaultctl` and a private `/var/lib/vault-broker/cli` profile directory. It starts with `my.vaultctl.enrollment = null`. For enrollment set the following **public metadata** in the workstation configuration, then activate:

```nix
my.vaultctl.enrollment = {
  ServerURL = "https://vault.example.org";
  AccountID = "00000000-0000-0000-0000-000000000001";
  FolderID = "00000000-0000-0000-0000-000000000002";
  IdleTimeoutSeconds = 900;
};
```

Replace the sample values with the exact server URL and IDs of the intended profile. In the broker's private login, export `BITWARDENCLI_APPDATA_DIR=/var/lib/vault-broker/cli`, configure the HTTPS server, log in privately with `bw login --quiet`, and lock the profile. Use a profile with an explicit HTTPS base URL matching `bw status`. Run `chmod 600 "$(tty)"` and `vaultctl-serve` in that same trusted terminal. The launcher uses the immutable policy source directly. The optional `CACert` field accepts the absolute canonical path to a protected public CA bundle. The optional `SSH` object uses the fields below.

The legacy desktop helper and the three Bitwarden login secrets are removed from the workstation configuration. The migration unlinks the old local plaintext session-cache file. Previously copied session keys or passwords require separate revocation or rotation if exposure is suspected.

## Manual setup outside the managed workstation

Use a separate, unprivileged Linux account for the broker, with a private home and a separate login session. The agent can run arbitrary commands as its own UID. It must have no way to become the broker or root, replace the installed broker binary or its dependencies, control the operator's terminal master, or read the broker's CLI profile. Install a reviewed build in an administrator-owned location outside the agent's checkout. A separate tab in an agent-controlled desktop session does not establish this boundary.

1. In a terminal controlled exclusively by the broker owner, set the terminal device to mode 0600 with `chmod 600 "$(tty)"`. A private Linux virtual console or an independently controlled terminal session works. Use this terminal for all approvals, master passwords and private item passwords.
2. Under the broker account, create a mode-0700 directory for `BITWARDENCLI_APPDATA_DIR`. Export that variable when configuring the profile. Configure the intended Bitwarden or Vaultwarden server, then run `bw login --quiet` interactively to suppress the session-key output. Lock the profile with `bw lock`.
3. Select a dedicated maintenance folder in that account. Record the account UUID from `bw status` and the folder UUID from the Bitwarden client. Use a dedicated test account first. The CLI session can decrypt account data. The broker applies the folder restriction at its API. The agent can search the titles of eligible logins. Items requiring Bitwarden master-password re-prompt are excluded.
4. Provision a directory such as `/run/vaultctl`, owned by the broker and a group containing the agent, mode 2750. Its setgid bit gives the broker socket that group. Only the configured UID passes the separate kernel peer-credential check. Keep the profile and policy in broker-owned or administrator-owned directories.
5. Put the following policy in a protected file such as `/etc/vaultctl/policy.json`. Substitute actual IDs and the resolved, trusted CLI binary path from `realpath "$(command -v bw)"`. All-zero IDs below are placeholders.

```json
{
  "AgentUID": 1201,
  "Socket": "/run/vaultctl/agent.sock",
  "BW": "/nix/store/REPLACE-bitwarden-cli/bin/bw",
  "AppData": "/var/lib/vaultctl/cli",
  "ServerURL": "https://vault.example.org",
  "IdleTimeoutSeconds": 900,
  "AccountID": "00000000-0000-0000-0000-000000000000",
  "FolderID": "00000000-0000-0000-0000-000000000000"
}
```

Run the installed `vaultctl serve /etc/vaultctl/policy.json` in the operator terminal. It checks the policy paths and account identity, prompts privately to unlock, then accepts one request at a time. Search works unattended. The broker writes timestamped operation names and outcomes to the operator terminal and spaces out vault syncs. By default it exits and locks after 15 minutes without operator approval, including during an outstanding prompt or SSH session. Agent traffic cannot extend that timer. Each mutation shows its action, exact ID and requested fields for approval. Use Ctrl-C there to stop accepting requests, end an active SSH session and lock the broker's CLI profile. An abrupt process kill may leave a stale socket. After verifying the broker has stopped, the owner can remove its socket and run `bw lock` against the same profile.

## Agent commands

```sh
vaultctl search router
vaultctl create -name 'router maintenance' -username operator -password generate
vaultctl update -name 'router maintenance (lab)' ITEM_UUID
vaultctl update -password private ITEM_UUID
vaultctl trash ITEM_UUID
vaultctl trash-list router
vaultctl restore ITEM_UUID
```

Choose `private` for owner entry or `generate` for a 40-character random password. Updating the stored password only changes Bitwarden. Rotation on the target service requires its own workflow. Edits preserve the accompanying record and recheck the item after approval. Reserve this maintenance folder for one writer during operations. The CLI lacks a transaction spanning multiple independent clients. If a receipt is lost, check search or Trash before retrying a creation or mutation.

## Enroll one Herdr SSH destination

Add an `SSH` object to the protected policy and restart the broker. Determine the live device by running `tty` in the intended split and verifying its pane ID with Herdr. Use a dedicated group containing only the agent and broker accounts. In that split, the device owner can run `chgrp vault-access "$(tty)"` followed by `chmod 0660 "$(tty)"` to grant the broker read and write access to that one device. Obtain the target's SSH host **public** key through a trusted host console or existing verified inventory.

```json
{
  "ItemID": "00000000-0000-0000-0000-000000000000",
  "Address": "192.0.2.10:22",
  "User": "maintenance",
  "HostKey": "ssh-ed25519 REPLACE_WITH_VERIFIED_HOST_PUBLIC_KEY",
  "PaneTTY": "/dev/pts/12"
}
```

From that pane, run `vaultctl ssh ITEM_UUID` in the foreground. The owner sees the item, remote user, IP, host fingerprint and terminal device before approving. The broker uses the configured remote user independently of the editable vault username. It holds an open descriptor for the enrolled terminal and checks the descriptor passed by the client. After SSH authentication, it connects that terminal to the remote shell. The agent can then do anything the remote account permits. Choose its permissions accordingly. Closing the client ends the session, and an absolute 30-minute connection deadline bounds its lifetime.

Treat closing or replacing a pane as ending its enrollment. Recheck the new pane before updating policy and restarting. Existing shell, sudo, switch CLI and browser password prompts are outside this SSH path. The authenticated destination necessarily receives the password. This design trusts that destination and the broker OS.
