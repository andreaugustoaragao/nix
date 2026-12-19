#!/usr/bin/env python3
"""Ensure one or more Agent Skill directories are explicit-only across OMP, Cursor, and Codex.

For every supplied skill directory:
  1. Sets `disable-model-invocation: true` in `SKILL.md` YAML frontmatter.
  2. Merges `policy.allow_implicit_invocation: false` into `agents/openai.yaml`,
     preserving existing metadata such as `interface`.
"""

import re
import sys
from pathlib import Path
import yaml

FRONTMATTER_RE = re.compile(r"\A---\n(.*?)\n---(\n|\Z)", re.DOTALL)
DMI_LINE_RE = re.compile(r"(?m)^disable-model-invocation\s*:.*$")


def update_skill_md(skill_dir: Path) -> None:
    skill_md = skill_dir / "SKILL.md"
    if not skill_md.is_file():
        raise SystemExit(f"Missing SKILL.md in {skill_dir}")

    text = skill_md.read_text(encoding="utf-8")
    match = FRONTMATTER_RE.match(text)
    if not match:
        raise SystemExit(f"Missing YAML frontmatter in {skill_md}")

    raw_fm = match.group(1)
    newline = match.group(2)
    body = text[match.end() :]

    if DMI_LINE_RE.search(raw_fm):
        new_fm = DMI_LINE_RE.sub("disable-model-invocation: true", raw_fm, count=1)
    else:
        new_fm = f"{raw_fm}\ndisable-model-invocation: true"

    parsed = yaml.safe_load(new_fm)
    if not isinstance(parsed, dict):
        raise SystemExit(f"Frontmatter is not a mapping in {skill_md}")
    if parsed.get("disable-model-invocation") is not True:
        raise SystemExit(f"Failed to set disable-model-invocation in {skill_md}")
    if not parsed.get("name") or not parsed.get("description"):
        raise SystemExit(f"Missing required name or description in {skill_md}")

    skill_md.write_text(f"---\n{new_fm}\n---{newline}{body}", encoding="utf-8")


def update_openai_yaml(skill_dir: Path) -> None:
    yaml_path = skill_dir / "agents" / "openai.yaml"
    if yaml_path.exists():
        loaded = yaml.safe_load(yaml_path.read_text(encoding="utf-8"))
        if loaded is None:
            data = {}
        elif isinstance(loaded, dict):
            data = loaded
        else:
            raise SystemExit(f"Unexpected YAML structure in {yaml_path}")
    else:
        yaml_path.parent.mkdir(parents=True, exist_ok=True)
        data = {}

    policy = data.get("policy")
    if policy is None:
        policy = {}
    elif not isinstance(policy, dict):
        raise SystemExit(f"Unexpected policy structure in {yaml_path}")
    policy["allow_implicit_invocation"] = False
    data["policy"] = policy

    rendered = yaml.safe_dump(data, sort_keys=False, allow_unicode=True)
    yaml_path.write_text(rendered, encoding="utf-8")

    check = yaml.safe_load(yaml_path.read_text(encoding="utf-8"))
    if not isinstance(check, dict) or check.get("policy", {}).get("allow_implicit_invocation") is not False:
        raise SystemExit(f"Failed to verify policy.allow_implicit_invocation in {yaml_path}")


def verify_skill_md(skill_dir: Path, require_explicit: bool) -> list[str]:
    errors: list[str] = []
    skill_md = skill_dir / "SKILL.md"
    if not skill_md.is_file():
        return [f"{skill_dir}: missing SKILL.md"]
    text = skill_md.read_text(encoding="utf-8")
    match = FRONTMATTER_RE.match(text)
    if not match:
        return [f"{skill_md}: missing YAML frontmatter"]
    parsed = yaml.safe_load(match.group(1))
    if not isinstance(parsed, dict):
        return [f"{skill_md}: frontmatter is not a mapping"]
    if not parsed.get("name") or not parsed.get("description"):
        errors.append(f"{skill_md}: missing required name or description")
    if require_explicit and parsed.get("disable-model-invocation") is not True:
        errors.append(f"{skill_md}: disable-model-invocation must be true")
    return errors


def verify_openai_yaml(skill_dir: Path) -> list[str]:
    yaml_path = skill_dir / "agents" / "openai.yaml"
    if not yaml_path.is_file():
        return [f"{skill_dir}: missing agents/openai.yaml"]
    loaded = yaml.safe_load(yaml_path.read_text(encoding="utf-8"))
    if not isinstance(loaded, dict) or loaded.get("policy", {}).get("allow_implicit_invocation") is not False:
        return [f"{yaml_path}: policy.allow_implicit_invocation must be false"]
    return []


def audit_entries(argv: list[str]) -> int:
    allow_ambient: set[str] = set()
    entries: list[tuple[str, Path]] = []
    idx = 0
    while idx < len(argv):
        arg = argv[idx]
        if arg == "--allow-ambient":
            idx += 1
            if idx >= len(argv):
                raise SystemExit("--allow-ambient requires a skill name")
            allow_ambient.add(argv[idx])
        elif "=" in arg:
            label, raw_path = arg.split("=", 1)
            entries.append((label, Path(raw_path)))
        else:
            raise SystemExit(f"Expected <root/name>=<path> or --allow-ambient <name>, got {arg!r}")
        idx += 1

    if not entries:
        raise SystemExit("No skill entries provided to --check")

    errors: list[str] = []
    seen_names: set[str] = set()
    checked_skills = 0

    for label, root_path in entries:
        skill_name = label.rsplit("/", 1)[-1]
        seen_names.add(skill_name)
        if not root_path.is_dir():
            errors.append(f"{label}: {root_path} is not a directory")
            continue
        skill_dirs = sorted({p.parent for p in root_path.rglob("SKILL.md")})
        if not skill_dirs:
            errors.append(f"{label}: contains no SKILL.md under {root_path}")
            continue
        is_ambient = skill_name in allow_ambient
        for skill_dir in skill_dirs:
            checked_skills += 1
            rel = skill_dir.relative_to(root_path)
            tag = label if str(rel) == "." else f"{label}/{rel}"
            for err in verify_skill_md(skill_dir, require_explicit=not is_ambient):
                errors.append(f"{tag}: {err}")
            if not is_ambient:
                for err in verify_openai_yaml(skill_dir):
                    errors.append(f"{tag}: {err}")

    stale_allow = sorted(allow_ambient - seen_names)
    for name in stale_allow:
        errors.append(f"--allow-ambient {name!r} does not match any installed skill")

    if errors:
        raise SystemExit("Explicit-only skill audit failed:\n  " + "\n  ".join(errors))
    print(f"Verified {checked_skills} skill(s) across {len(entries)} entries ({len(allow_ambient)} ambient allowlisted).")
    return 0


def main(argv: list[str]) -> int:
    if not argv:
        raise SystemExit("Usage: make-explicit-skill.py [--check [--allow-ambient NAME ...] LABEL=DIR ...] | <skill-dir> [...]")
    if argv[0] == "--check":
        return audit_entries(argv[1:])
    for raw in argv:
        skill_dir = Path(raw)
        if not skill_dir.is_dir():
            raise SystemExit(f"Not a directory: {skill_dir}")
        update_skill_md(skill_dir)
        update_openai_yaml(skill_dir)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
