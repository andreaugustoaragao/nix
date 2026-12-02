# Enforce explicit-only Portable Skills and cross-host Agent Harness parity

All Portable Skills (`home/cli/portable-skills/`) and Pocock Skills (`home/cli/pocock.nix`) are transformed at build time by `make-explicit-skill.py` to set `disable-model-invocation: true` in `SKILL.md` and `policy.allow_implicit_invocation: false` in `agents/openai.yaml`, preventing unsolicited workflow triggers while keeping skill descriptions out of auto-invocation loops. The `agent-desktop-parity` flake check enforces that `prl-dev-vm`, `workstation`, and `workstation-worker` ship identical managed skills, instructions, pinned agent versions, and model defaults.

The workstation and dev VM share a Grok Build release and its command aliases. The check permits the worker to use Cursor CLI. Grok Build discovers the shared skills through `~/.agents/skills/`.
