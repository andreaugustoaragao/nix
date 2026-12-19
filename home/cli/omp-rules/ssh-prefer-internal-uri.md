---
description: Prefer `ssh://host/<path>` in `read` and `grep` over shelling out to `ssh` for remote file inspection
scope:
  - tool:bash
condition: '^\s*ssh\b[^\n;|&]*(?:\bcat\b|\bhead\b|\btail\b|\bgrep\b|\brg\b|\bls\b)'
interruptMode: never
repeatMode: after-gap
---
Prefer `read` or `grep` with `ssh://<host>/<path>` instead of running `ssh ... cat/head/tail/grep/rg/ls` in `bash`.
