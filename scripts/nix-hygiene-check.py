#!/usr/bin/env python3
"""Deterministic repository hygiene checks for the NixOS + nix-darwin flake.

Each violation names the exact file, rule, and concrete fix so mistakes are
blocked mechanically rather than repeated in prose.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path
import re
import sys
import yaml

FRONTMATTER_RE = re.compile(r"\A---\n(.*?)\n---(\n|\Z)", re.DOTALL)
MD_LINK_RE = re.compile(r"\[[^\]]+\]\(([^)#]+)(?:#[^)]*)?\)")
PEM_KEY_RE = re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")
IMPURE_NIX_RE = re.compile(r"(<nixpkgs>|\bbuiltins\.getEnv\b|\bbuiltins\.currentSystem\b)")
UNSTABLE_IMPORT_RE = re.compile(r"\bimport\s+inputs\.nixpkgs-unstable\b")
TOP_LEVEL_WITH_RE = re.compile(r"^with\s+(pkgs|lib)\s*;")

SKIP_DIRS = frozenset({".git", ".scratch", ".worktrees", "node_modules", "target", "result"})


def strip_nix_line_comment(line: str) -> str:
    """Strip trailing `# ...` outside double-quoted strings (best-effort single-line)."""
    in_quotes = False
    escaped = False
    for idx, ch in enumerate(line):
        if escaped:
            escaped = False
            continue
        if ch == "\\" and in_quotes:
            escaped = True
            continue
        if ch == '"':
            in_quotes = not in_quotes
        elif ch == "#" and not in_quotes:
            return line[:idx]
    return line


def iter_files(root: Path):
    for path in sorted(root.rglob("*")):
        if any(part in SKIP_DIRS for part in path.relative_to(root).parts):
            continue
        if path.is_file():
            yield path


def check_nix_files(root: Path) -> list[str]:
    errors: list[str] = []
    for path in iter_files(root):
        if path.suffix != ".nix":
            continue
        rel = path.relative_to(root).as_posix()
        try:
            lines = path.read_text(encoding="utf-8").splitlines()
        except OSError as exc:
            errors.append(f"{rel}: unreadable ({exc})")
            continue
        for lineno, raw in enumerate(lines, start=1):
            code = strip_nix_line_comment(raw)
            if rel != "flake.nix" and UNSTABLE_IMPORT_RE.search(code):
                errors.append(
                    f"{rel}:{lineno}: [no-local-unstable-import] Take `unstable-pkgs` as a module argument instead of importing `inputs.nixpkgs-unstable`."
                )
            if TOP_LEVEL_WITH_RE.match(code):
                errors.append(
                    f"{rel}:{lineno}: [no-top-level-with] Remove top-level `with`; qualify references explicitly or scope `with` inside `home.packages`/`buildInputs`."
                )
            match = IMPURE_NIX_RE.search(code)
            if match:
                errors.append(
                    f"{rel}:{lineno}: [no-impure-nix] Found `{match.group(1)}`; use explicit flake inputs (`inputs.nixpkgs`) and host `system` from `machines.toml`."
                )
    return errors


def resolve_flake_input(nodes: dict, start_node: str, ref) -> str | None:
    """Resolve a flake.lock input reference (string or follows path) to its target node name."""
    if isinstance(ref, str):
        return ref
    if isinstance(ref, list):
        current = "root"
        for step in ref:
            node = nodes.get(current)
            if not isinstance(node, dict):
                return None
            nxt = node.get("inputs", {}).get(step)
            if isinstance(nxt, list):
                current = resolve_flake_input(nodes, current, nxt)
                if current is None:
                    return None
            elif isinstance(nxt, str):
                current = nxt
            else:
                return None
        return current
    return None


def check_flake_lock_follows(root: Path) -> list[str]:
    lock_path = root / "flake.lock"
    if not lock_path.is_file():
        return []
    errors: list[str] = []
    lock = json.loads(lock_path.read_text(encoding="utf-8"))
    nodes = lock.get("nodes", {})
    root_nixpkgs = nodes.get("root", {}).get("inputs", {}).get("nixpkgs")
    if not isinstance(root_nixpkgs, str):
        return ["flake.lock: [flake-nixpkgs-follows] Missing root `nixpkgs` input."]

    for name, node in sorted(nodes.items()):
        if name == "root" or not isinstance(node, dict):
            continue
        inputs = node.get("inputs", {})
        if "nixpkgs" not in inputs:
            continue
        target = resolve_flake_input(nodes, name, inputs["nixpkgs"])
        if target != root_nixpkgs:
            errors.append(
                f"flake.lock: [flake-nixpkgs-follows] Input `{name}` resolves `nixpkgs` to `{target}` instead of `{root_nixpkgs}`. Add `inputs.nixpkgs.follows = \"nixpkgs\";` in `flake.nix` and relock."
            )
    return errors


def check_secrets(root: Path) -> list[str]:
    errors: list[str] = []
    secrets_dir = root / "secrets"
    if secrets_dir.is_dir():
        for path in sorted(secrets_dir.rglob("*.yaml")):
            rel = path.relative_to(root).as_posix()
            try:
                data = yaml.safe_load(path.read_text(encoding="utf-8"))
            except yaml.YAMLError as exc:
                errors.append(f"{rel}: [sops-encrypted-secrets] Invalid YAML ({exc}).")
                continue
            if not isinstance(data, dict) or "sops" not in data:
                errors.append(
                    f"{rel}: [sops-encrypted-secrets] Missing top-level `sops:` metadata; encrypt this file with `sops -e -i {rel}` before staging."
                )

    for path in iter_files(root):
        rel = path.relative_to(root).as_posix()
        if rel in ("scripts/nix-hygiene-check.py", "scripts/nix-hygiene-check.test.py"):
            continue
        if path.suffix in (".png", ".jpg", ".jpeg", ".webp", ".gif", ".otf", ".ttf", ".gz", ".crx"):
            continue
        try:
            text = path.read_text(encoding="utf-8")
        except (OSError, UnicodeDecodeError):
            continue
        if PEM_KEY_RE.search(text):
            errors.append(
                f"{rel}: [no-plaintext-private-key] Found unencrypted PEM private key header; encrypt with sops-nix and remove plaintext."
            )
    return errors


def check_portable_skills(root: Path) -> list[str]:
    skills_dir = root / "home" / "cli" / "portable-skills"
    if not skills_dir.is_dir():
        return []
    errors: list[str] = []
    for entry in sorted(skills_dir.iterdir()):
        if not entry.is_dir():
            continue
        skill_md = entry / "SKILL.md"
        rel = skill_md.relative_to(root).as_posix()
        if not skill_md.is_file():
            errors.append(f"{rel}: [portable-skill-frontmatter] Missing `SKILL.md` in portable skill directory `{entry.name}`.")
            continue
        text = skill_md.read_text(encoding="utf-8")
        match = FRONTMATTER_RE.match(text)
        if not match:
            errors.append(f"{rel}: [portable-skill-frontmatter] Missing YAML frontmatter (`--- ... ---`).")
            continue
        try:
            parsed = yaml.safe_load(match.group(1))
        except yaml.YAMLError as exc:
            errors.append(
                f"{rel}: [portable-skill-frontmatter] Invalid YAML frontmatter ({exc}). Quote values containing `: `."
            )
            continue
        if not isinstance(parsed, dict) or not parsed.get("name") or not parsed.get("description"):
            errors.append(
                f"{rel}: [portable-skill-frontmatter] Frontmatter must define non-empty `name` and `description`."
            )
    return errors


def check_domain_docs_and_scratch(root: Path) -> list[str]:
    errors: list[str] = []
    gitignore = root / ".gitignore"
    if gitignore.is_file():
        lines = {line.strip() for line in gitignore.read_text(encoding="utf-8").splitlines()}
        if "/.scratch/" not in lines:
            errors.append(
                ".gitignore: [scratch-gitignored] Add `/.scratch/` to `.gitignore` so private local tickets are never staged."
            )

    doc_files: list[Path] = []
    glossary_map = root / "GLOSSARY-MAP.md"
    if glossary_map.is_file():
        doc_files.append(glossary_map)
    agents_dir = root / "docs" / "agents"
    if agents_dir.is_dir():
        doc_files.extend(sorted(agents_dir.glob("*.md")))

    for doc in doc_files:
        rel = doc.relative_to(root).as_posix()
        text = doc.read_text(encoding="utf-8")
        for target in MD_LINK_RE.findall(text):
            if target.startswith(("http://", "https://", "mailto:")):
                continue
            resolved = (doc.parent / target).resolve()
            if not resolved.exists():
                errors.append(
                    f"{rel}: [domain-doc-links] Broken relative link `{target}`; fix path or create target file."
                )
    return errors


def run_all_checks(root: Path) -> list[str]:
    return (
        check_nix_files(root)
        + check_flake_lock_follows(root)
        + check_secrets(root)
        + check_portable_skills(root)
        + check_domain_docs_and_scratch(root)
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Run deterministic Nix repo hygiene checks.")
    parser.add_argument("root", nargs="?", type=Path, default=Path("."))
    args = parser.parse_args(argv)
    errors = run_all_checks(args.root.resolve())
    if errors:
        for err in errors:
            print(err, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
