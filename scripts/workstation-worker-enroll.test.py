import base64
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import re
import subprocess
import tempfile
import unittest

import yaml

SPEC = importlib.util.spec_from_file_location(
    "enroll", Path(__file__).with_name("workstation-worker-enroll.py")
)
enroll = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(enroll)


class EnrollmentTest(unittest.TestCase):
    def test_accepts_classic_x25519_and_pq_age_recipients_and_rejects_malformed(self):
        base = {
            "ssh": "ssh-ed25519 "
            + base64.b64encode(
                b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20" + b"h" * 32
            ).decode(),
            "cache": "workstation-worker-1:" + base64.b64encode(b"c" * 32).decode(),
        }
        classic = "age1" + "q" * 58
        pq = "age1pq1" + "q" * 1952
        self.assertEqual(enroll.public_identities({**base, "age": classic})["age"], classic)
        self.assertEqual(enroll.public_identities({**base, "age": pq})["age"], pq)
        for bad in ("age1short", "age1pq1short", "age1" + "1" * 58, pq + "q"):
            with self.assertRaisesRegex(ValueError, "Invalid worker age recipient"):
                enroll.public_identities({**base, "age": bad})

    def test_model_only_bundle_cannot_silently_omit_git_credentials(self):
        bundle = {name: "ENC[AES256_GCM,fixture]" for name in (
            "litellm_api_key", "litellm_base_url", "open_ai_key", "anthropic_api_key"
        )}
        bundle["sops"] = {"age": [{"recipient": "worker"}]}
        with self.assertRaisesRegex(ValueError, "selected development secrets"):
            enroll.check_bundle(yaml.safe_dump(bundle), ["worker"])

    def test_rejects_plaintext_and_extra_recipients(self):
        bundle = {name: "plaintext-fixture" for name in enroll.SECRET_NAMES}
        bundle["sops"] = {"age": [{"recipient": "worker"}]}
        with self.assertRaisesRegex(ValueError, "must be encrypted"):
            enroll.check_bundle(yaml.safe_dump(bundle), ["worker"])
        bundle.update({name: "ENC[AES256_GCM,fixture]" for name in enroll.SECRET_NAMES})
        bundle["sops"]["pgp"] = [{"fp": "unexpected"}]
        with self.assertRaisesRegex(ValueError, "non-age"):
            enroll.check_bundle(yaml.safe_dump(bundle), ["worker"])

    def test_real_sops_bundle_is_minimal_idempotent_and_separately_encrypted(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            keys = []
            for name in ("admin", "worker"):
                private = root / (name + ".key")
                subprocess.run(
                    ["age-keygen", "-o", str(private)], check=True, capture_output=True
                )
                keys.append(
                    subprocess.check_output(
                        ["age-keygen", "-y", str(private)], text=True
                    ).strip()
                )
            rules = f"keys:\n  - &admin_key {keys[0]}\ncreation_rules:\n  - path_regex: secrets/.*\\.yaml$\n    age: *admin_key\n"
            (root / ".sops.yaml").write_text(rules)
            (root / "secrets").mkdir()
            selected = {name: "fixture-" + name for name in enroll.SECRET_NAMES}
            source = {**selected, "desktop_token": "never-copy-this-fixture"}
            cipher = subprocess.check_output(
                [
                    "sops",
                    "--encrypt",
                    "--config",
                    "/dev/null",
                    "--input-type",
                    "json",
                    "--output-type",
                    "yaml",
                    "--age",
                    keys[0],
                    "/dev/stdin",
                ],
                input=json.dumps(source).encode(),
                cwd=root,
            )
            (root / "secrets/work.yaml").write_bytes(cipher)
            public = {
                "age": keys[1],
                "ssh": "ssh-ed25519 "
                + base64.b64encode(
                    b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20" + b"h" * 32
                ).decode(),
                "cache": "workstation-worker-1:" + base64.b64encode(b"c" * 32).decode(),
            }
            old_environment = os.environ.get("SOPS_AGE_KEY_FILE")
            try:
                os.environ["SOPS_AGE_KEY_FILE"] = str(root / "admin.key")
                self.assertTrue(enroll.enroll(root, public)["enrolled"])
                worker = root / enroll.WORKER_FILE
                digest = hashlib.sha256(worker.read_bytes()).hexdigest()
                self.assertNotIn("never-copy-this-fixture", worker.read_text())
                result = json.loads(
                    subprocess.check_output(
                        ["sops", "--decrypt", "--output-type", "json", str(worker)],
                        env={
                            **os.environ,
                            "SOPS_AGE_KEY_FILE": str(root / "worker.key"),
                        },
                    )
                )
                self.assertEqual(result, selected)
                self.assertEqual((root / "secrets/work.yaml").read_bytes(), cipher)
                loaded = yaml.safe_load((root / ".sops.yaml").read_text())
                self.assertEqual(
                    loaded["creation_rules"][1],
                    yaml.safe_load(rules)["creation_rules"][0],
                )
                self.assertEqual(
                    loaded["creation_rules"][0]["key_groups"][0]["age"], keys
                )
                staged = subprocess.check_output(
                    ["git", "-C", str(root), "ls-files"], text=True
                ).splitlines()
                self.assertIn(enroll.WORKER_FILE, staged)
                enroll.enroll(root, public)
                self.assertEqual(
                    hashlib.sha256(worker.read_bytes()).hexdigest(), digest
                )
                with self.assertRaisesRegex(ValueError, "rotation"):
                    enroll.enroll(
                        root,
                        {
                            **public,
                            "cache": "workstation-worker-1:"
                            + base64.b64encode(b"x" * 32).decode(),
                        },
                    )
                self.assertEqual(
                    hashlib.sha256(worker.read_bytes()).hexdigest(), digest
                )
                runtime = root / "runtime-secrets"
                runtime.mkdir()
                runtime_values = {
                    name: "runtime-" + name for name in enroll.SECRET_NAMES
                }
                for name, value in runtime_values.items():
                    (runtime / name).write_text(value)
                worker.unlink()
                (root / "secrets/work.yaml").unlink()
                enroll.enroll(root, public, runtime)
                result = json.loads(
                    subprocess.check_output(
                        ["sops", "--decrypt", "--output-type", "json", str(worker)],
                        env={
                            **os.environ,
                            "SOPS_AGE_KEY_FILE": str(root / "worker.key"),
                        },
                    )
                )
                self.assertEqual(result, runtime_values)
                enroll.enroll(root, public, runtime, refresh=True,
                              github_token="explicit-in-memory-github-fixture")
                result = json.loads(subprocess.check_output(
                    ["sops", "--decrypt", "--output-type", "json", str(worker)],
                    env={**os.environ, "SOPS_AGE_KEY_FILE": str(root / "worker.key")},
                ))
                self.assertEqual(result, {
                    **runtime_values, "github_token": "explicit-in-memory-github-fixture"
                })
                self.assertNotIn("explicit-in-memory-github-fixture", worker.read_text())
                digest = hashlib.sha256(worker.read_bytes()).hexdigest()
                with self.assertRaisesRegex(ValueError, "explicit runtime-secret"):
                    enroll.enroll(root, public, refresh=True)
                self.assertEqual(hashlib.sha256(worker.read_bytes()).hexdigest(), digest)
            finally:
                if old_environment is None:
                    os.environ.pop("SOPS_AGE_KEY_FILE", None)
                else:
                    os.environ["SOPS_AGE_KEY_FILE"] = old_environment

    def test_accepts_anchored_worker_rule_matching_repo_sops_layout_and_rejects_shadowed_or_rotated(self):
        repo_sops = Path(__file__).resolve().parents[1] / ".sops.yaml"
        real_doc = yaml.safe_load(repo_sops.read_text())
        real_matching, real_worker = enroll.first_matching_worker_rule(real_doc["creation_rules"])
        self.assertEqual(len(real_worker), 1)
        self.assertEqual(real_matching[0], real_worker[0])

        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            subprocess.run(["git", "init", "-q", str(root)], check=True)
            keys = []
            for name in ("admin", "workstation", "worker", "other"):
                private = root / (name + ".key")
                subprocess.run(
                    ["age-keygen", "-o", str(private)], check=True, capture_output=True
                )
                keys.append(
                    subprocess.check_output(
                        ["age-keygen", "-y", str(private)], text=True
                    ).strip()
                )
            raw_rules = repo_sops.read_text()
            rules_text = re.sub(
                r"(?m)^(\s*- &admin_key\s+)age1[0-9a-z]+",
                lambda match: match.group(1) + keys[0],
                raw_rules,
            )
            rules_text = re.sub(
                r"(?m)^(\s*- &workstation_worker_key\s+)age1[0-9a-z]+",
                lambda match: match.group(1) + keys[2],
                rules_text,
            )
            self.assertNotEqual(rules_text, raw_rules)
            (root / ".sops.yaml").write_text(rules_text)
            (root / "secrets").mkdir()
            selected = {name: "fixture-" + name for name in enroll.SECRET_NAMES}
            cipher = subprocess.check_output(
                [
                    "sops", "--encrypt", "--config", "/dev/null",
                    "--input-type", "json", "--output-type", "yaml",
                    "--age", keys[0], "/dev/stdin",
                ],
                input=json.dumps(selected).encode(),
                cwd=root,
            )
            (root / "secrets/work.yaml").write_bytes(cipher)
            public = {
                "age": keys[2],
                "ssh": "ssh-ed25519 "
                + base64.b64encode(
                    b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20" + b"h" * 32
                ).decode(),
                "cache": "workstation-worker-1:" + base64.b64encode(b"c" * 32).decode(),
            }
            old_environment = os.environ.get("SOPS_AGE_KEY_FILE")
            try:
                os.environ["SOPS_AGE_KEY_FILE"] = str(root / "admin.key")
                self.assertTrue(enroll.enroll(root, public)["enrolled"])
                # Preserves existing anchored .sops.yaml verbatim and pins age.pub.
                self.assertEqual((root / ".sops.yaml").read_text(), rules_text)
                self.assertEqual((root / "secrets/workers/age.pub").read_text(), keys[2] + "\n")
                # Re-running with explicit runtime secrets (--refresh equivalent) succeeds.
                runtime = root / "runtime-secrets"
                runtime.mkdir()
                for name in enroll.SECRET_NAMES:
                    (runtime / name).write_text("refreshed-" + name)
                self.assertTrue(enroll.enroll(root, public, runtime, refresh=True)["enrolled"])
                # Mismatched/rotated worker key in .sops.yaml fails explicitly.
                with self.assertRaisesRegex(ValueError, "key rotation"):
                    enroll.enroll(root, {**public, "age": keys[3]}, runtime, refresh=True)
                # Broad catch-all preceding the worker rule fails explicitly.
                shadowed = rules_text.replace(
                    "creation_rules:\n",
                    "creation_rules:\n  - path_regex: secrets/.*\\.yaml$\n    age: *admin_key\n",
                )
                (root / ".sops.yaml").write_text(shadowed)
                with self.assertRaisesRegex(ValueError, "precede general rules"):
                    enroll.enroll(root, public, runtime, refresh=True)
            finally:
                if old_environment is None:
                    os.environ.pop("SOPS_AGE_KEY_FILE", None)
                else:
                    os.environ["SOPS_AGE_KEY_FILE"] = old_environment


if __name__ == "__main__":
    unittest.main()
