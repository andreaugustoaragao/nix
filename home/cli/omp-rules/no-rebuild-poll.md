---
description: Use `noctalia-nix-rebuild wait` or `start --wait` instead of shell status polling loops
scope:
  - tool:bash
condition: '(?s)\b(?:for|while|until)\b.*\bnoctalia-nix-rebuild\s+status\b'
interruptMode: tool-only
repeatMode: always
---
Do not poll `noctalia-nix-rebuild status` in a `for`/`while`/`until` shell loop.
Use `noctalia-nix-rebuild wait` (or `noctalia-nix-rebuild start --wait`) which blocks until the active unit finishes and prints the final JSON status.
