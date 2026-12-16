"""Reconcile Herdr registrations without replacing agent-owned preferences."""

import argparse
import copy
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import tempfile

import json5

RETIRED_PI_RS_HOOK = re.compile(r"^/nix/store/[^/\s]+-pi-rs-[^/\s]+/share/pi-rs/agent-hooks/")


def is_retired_pi_rs_hook(command):
    return any(RETIRED_PI_RS_HOOK.match(token) for token in shlex.split(command))


def load(path):
    if not path.exists():
        return {}
    parser = json5 if path.suffix == ".jsonc" else json
    value = parser.loads(path.read_text())
    if not isinstance(value, dict):
        raise ValueError(f"Expected an object in {path}")
    return value


def write(path, value):
    if path.exists() and load(path) == value:
        return
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(descriptor, "w") as output:
            output.write(json.dumps(value, indent=2) + "\n")
        os.replace(temporary, path)
    finally:
        Path(temporary).unlink(missing_ok=True)


def codex_hooks(value, script):
    result = copy.deepcopy(value)
    hooks = result.setdefault("hooks", {})
    if not isinstance(hooks, dict):
        raise ValueError("Codex hooks must be an object")
    # Retire previous Herdr lifecycle registrations, preserving other handlers
    # even when they share a matcher group with an old Herdr handler.
    for event, groups in hooks.items():
        if not isinstance(groups, list):
            raise ValueError(f"Codex {event} hooks must be an array")
        remaining = []
        for group in groups:
            handlers = group["hooks"]
            kept = []
            for handler in handlers:
                command = handler.get("command", "")
                if str(script) not in shlex.split(command):
                    kept.append(handler)
            if kept:
                remaining.append({**group, "hooks": kept})
        hooks[event] = remaining
    hooks.setdefault("SessionStart", []).append({"hooks": [{
        "type": "command", "command": f"bash {shlex.quote(str(script))} session", "timeout": 10,
    }]})
    return result



def configure(home, config_home, state_home):
    codex = home / ".codex/hooks.json"
    write(codex, codex_hooks(load(codex), home / ".codex/herdr-agent-state.sh"))

def retire_hooks(path, should_retire, prune_empty_events=False):
    if not path.exists():
        return
    value = load(path)
    hooks = value.get("hooks", {})
    if not isinstance(hooks, dict):
        return
    for event in list(hooks):
        groups = hooks[event]
        if not isinstance(groups, list):
            continue
        remaining = []
        for group in groups:
            handlers = group.get("hooks", [])
            kept = [handler for handler in handlers if not should_retire(handler.get("command", ""))]
            if kept or not handlers:
                remaining.append({**group, "hooks": kept})
        if prune_empty_events and not remaining and groups:
            del hooks[event]
        else:
            hooks[event] = remaining
    write(path, value)


def retire(home, config_home, state_home):
    script = str(home / ".codex/herdr-agent-state.sh")
    retire_hooks(
        home / ".codex/hooks.json",
        lambda command: (
            script in shlex.split(command)
            or command.startswith(": orca-agent-hook-form=1;")
            or is_retired_pi_rs_hook(command)
        ),
    )
    retire_hooks(
        home / ".claude/settings.json",
        is_retired_pi_rs_hook,
        prune_empty_events=True,
    )
    (state_home / "agent-json/claude.json").unlink(missing_ok=True)

    legacy_plugins = {"./herdr-opencode", "./herdr-tui-session.js"}
    for name in ("cli.json", "cli.jsonc", "tui.json", "tui.jsonc"):
        path = config_home / "opencode" / name
        if not path.exists():
            continue
        value = load(path)
        for key in ("plugins", "plugin"):
            if key in value:
                value[key] = [entry for entry in value[key]
                              if (entry[0] if isinstance(entry, list) and entry else entry)
                              not in legacy_plugins]
        write(path, value)

    archive = state_home / "retired-ai-tools/pi-extensions"
    for name in ("orca-agent-status.ts", "orca-prefill.ts", "orca-titlebar-spinner.ts"):
        path = home / ".pi/agent/extensions" / name
        if not path.exists():
            continue
        digest = hashlib.sha256(path.read_bytes()).hexdigest()
        archive.mkdir(parents=True, mode=0o700, exist_ok=True)
        path.replace(archive / f"{name}.{digest}")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", type=Path, required=True)
    parser.add_argument("--config-home", type=Path, required=True)
    parser.add_argument("--state-home", type=Path, required=True)
    parser.add_argument("--retire-legacy", action="store_true")
    args = parser.parse_args()
    action = retire if args.retire_legacy else configure
    action(args.home, args.config_home, args.state_home)
