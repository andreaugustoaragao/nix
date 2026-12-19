---
description: Use `edit` or `write` instead of inline Python scripts to write files
scope:
  - tool:bash
condition: '(?s)\bpython3?\b.*\.(?:write_text|write_bytes)\(|\bpython3?\b.*\bopen\([^)]*,\s*\\?["'']w'
interruptMode: never
repeatMode: after-gap
---
Do not use `python`/`python3` via `bash` to edit or write workspace files; use `edit` or `write` instead.
