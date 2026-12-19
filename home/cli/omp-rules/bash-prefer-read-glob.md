---
description: Prefer `read <dir>` or `glob` over standalone `ls` in `bash`
scope:
  - tool:bash
condition: '^\s*ls(?:\s|$)'
interruptMode: never
repeatMode: after-gap
---
Prefer `read` on a directory path or `glob` instead of `ls` in `bash`, unless you specifically need permissions, symlink targets, or device metadata.
