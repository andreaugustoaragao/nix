#!/usr/bin/env python3
"""Unit tests for scripts/nix-hygiene-check.py (positive and negative fixtures)."""

from __future__ import annotations

import importlib.util
import json
from pathlib import Path
import tempfile
import unittest

MOD_PATH = Path(__file__).with_name("nix-hygiene-check.py")
SPEC = importlib.util.spec_from_file_location("nix_hygiene_check", MOD_PATH)
assert SPEC is not None and SPEC.loader is not None
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


def write_file(root: Path, rel: str, content: str) -> Path:
    path = root / rel
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(content, encoding="utf-8")
    return path


def seed_clean_repo(root: Path) -> None:
    write_file(root, ".gitignore", "/.scratch/\n")
    write_file(
        root,
        "flake.nix",
        "{ inputs, ... }: let unstable-pkgs = import inputs.nixpkgs-unstable {}; in {}\n",
    )
    write_file(
        root,
        "flake.lock",
        json.dumps(
            {
                "nodes": {
                    "root": {"inputs": {"nixpkgs": "nixpkgs", "dep": "dep"}},
                    "nixpkgs": {},
                    "dep": {"inputs": {"nixpkgs": ["nixpkgs"]}},
                }
            }
        ),
    )
    write_file(root, "home/example.nix", "# mentions <nixpkgs> only in comment\n{ pkgs, unstable-pkgs, ... }: {}\n")
    write_file(root, "secrets/host.yaml", "key: ENC[AES256_GCM,data:abc]\nsops:\n  version: 3.9.0\n")
    write_file(
        root,
        "home/cli/portable-skills/demo/SKILL.md",
        '---\nname: demo\ndescription: "A skill: with colon"\n---\n# Demo\n',
    )
    write_file(root, "system/GLOSSARY.md", "# System\n")
    write_file(root, "GLOSSARY-MAP.md", "- [System](./system/GLOSSARY.md)\n")


class NixHygieneTests(unittest.TestCase):
    def test_clean_repo_passes(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_clean_repo(root)
            self.assertEqual(MOD.run_all_checks(root), [])

    def test_catches_local_unstable_import_and_top_level_with_and_impure_nix(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_clean_repo(root)
            write_file(
                root,
                "home/bad.nix",
                "with pkgs;\nlet u = import inputs.nixpkgs-unstable {}; e = builtins.getEnv \"X\"; in <nixpkgs>\n",
            )
            errors = MOD.run_all_checks(root)
            joined = "\n".join(errors)
            self.assertIn("[no-top-level-with]", joined)
            self.assertIn("[no-local-unstable-import]", joined)
            self.assertIn("[no-impure-nix]", joined)

    def test_catches_missing_nixpkgs_follows(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_clean_repo(root)
            write_file(
                root,
                "flake.lock",
                json.dumps(
                    {
                        "nodes": {
                            "root": {"inputs": {"nixpkgs": "nixpkgs", "dep": "dep"}},
                            "nixpkgs": {},
                            "nixpkgs_2": {},
                            "dep": {"inputs": {"nixpkgs": "nixpkgs_2"}},
                        }
                    }
                ),
            )
            errors = MOD.run_all_checks(root)
            self.assertTrue(any("[flake-nixpkgs-follows]" in e and "dep" in e for e in errors), errors)

    def test_catches_unencrypted_secret_and_plaintext_private_key(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_clean_repo(root)
            write_file(root, "secrets/plain.yaml", "api_key: supersecret\n")
            write_file(root, "home/leak.txt", "-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n")
            errors = MOD.run_all_checks(root)
            self.assertTrue(any("[sops-encrypted-secrets]" in e for e in errors), errors)
            self.assertTrue(any("[no-plaintext-private-key]" in e for e in errors), errors)

    def test_catches_broken_skill_yaml_broken_glossary_link_and_missing_scratch_ignore(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            seed_clean_repo(root)
            write_file(root, ".gitignore", "result\n")
            write_file(
                root,
                "home/cli/portable-skills/broken/SKILL.md",
                "---\nname: broken\ndescription: unquoted: colon breaks yaml\n---\n",
            )
            write_file(root, "GLOSSARY-MAP.md", "- [Missing](./missing/GLOSSARY.md)\n")
            errors = MOD.run_all_checks(root)
            joined = "\n".join(errors)
            self.assertIn("[scratch-gitignored]", joined)
            self.assertIn("[portable-skill-frontmatter]", joined)
            self.assertIn("[domain-doc-links]", joined)


if __name__ == "__main__":
    unittest.main()
