#!/usr/bin/env python3
"""Unit tests for home/cli/omp-configure.py."""

import importlib.util
import json
from pathlib import Path
import tempfile
import unittest
import yaml

SPEC = importlib.util.spec_from_file_location(
    "omp_configure", Path(__file__).with_name("omp-configure.py")
)
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


class OmpConfigureTest(unittest.TestCase):
    def test_preserves_unmanaged_and_user_overrides_until_nix_changes(self):
        desired = {
            "modelRoles": {
                "default": "litellm/gemini-helium:high",
                "smol": "litellm/gemini-3.8-flash:medium",
            },
            "tui": {"vimMode": True},
            "retry": {"fallbackChains": {"default": ["litellm/gpt-6.2-sol:high"]}},
        }
        existing = {
            "modelRoles": {"default": "litellm/gemini-helium:high"},
            "setupVersion": 3,
        }

        cfg1, rec1 = MOD.reconcile_config(desired, existing, {})
        self.assertEqual(cfg1["setupVersion"], 3)
        self.assertEqual(cfg1["modelRoles"]["smol"], "litellm/gemini-3.8-flash:medium")
        self.assertTrue(cfg1["tui"]["vimMode"])

        # User tweaks default model and disables vimMode via /settings
        user_edited = dict(cfg1)
        user_edited["modelRoles"] = dict(cfg1["modelRoles"])
        user_edited["modelRoles"]["default"] = "litellm/gpt-6.2-sol:high"
        user_edited["tui"] = {"vimMode": False}

        # Re-running with same desired Nix config preserves user's runtime edits
        cfg2, rec2 = MOD.reconcile_config(desired, user_edited, rec1)
        self.assertEqual(cfg2["modelRoles"]["default"], "litellm/gpt-6.2-sol:high")
        self.assertFalse(cfg2["tui"]["vimMode"])

        # Changing a value in Nix updates only the changed key
        desired_v2 = {
            "modelRoles": {
                "default": "litellm/gemini-helium:high",
                "smol": "cursor/gemini-3.8-flash:medium",
            },
            "tui": {"vimMode": True},
        }
        cfg3, rec3 = MOD.reconcile_config(desired_v2, cfg2, rec2)
        self.assertEqual(cfg3["modelRoles"]["default"], "litellm/gpt-6.2-sol:high")
        self.assertEqual(cfg3["modelRoles"]["smol"], "cursor/gemini-3.8-flash:medium")
        self.assertFalse(cfg3["tui"]["vimMode"])
        # retry.fallbackChains.default was unchanged by user and removed from desired_v2 -> pruned
        self.assertNotIn("retry", cfg3)
        self.assertNotIn(MOD.encode_path(("retry", "fallbackChains", "default")), rec3)

    def test_mcp_merge_preserves_shared_vault_and_enabled_toggle(self):
        desired_mcp = {
            "nixos": {"type": "stdio", "command": "/nix/store/a-mcp-nixos/bin/mcp-nixos", "args": []},
            "context7": {"type": "http", "url": "https://mcp.context7.com/mcp"},
        }
        existing_mcp = {
            "mcpServers": {
                "shared_vault": {"type": "stdio", "command": "/nix/store/sv/bin/vault-mcp", "args": []}
            }
        }

        mcp1, rec1 = MOD.reconcile_mcp(desired_mcp, existing_mcp, {})
        self.assertIn("shared_vault", mcp1["mcpServers"])
        self.assertIn("nixos", mcp1["mcpServers"])
        self.assertIn("$schema", mcp1)

        # User disables nixos via /mcp disable nixos
        mcp1["mcpServers"]["nixos"]["enabled"] = False
        # Store path updates on next Nix rebuild -> enabled: false is preserved
        desired_mcp_v2 = {
            "nixos": {"type": "stdio", "command": "/nix/store/b-mcp-nixos/bin/mcp-nixos", "args": []},
        }
        mcp2, _ = MOD.reconcile_mcp(desired_mcp_v2, mcp1, rec1)
        self.assertEqual(
            mcp2["mcpServers"]["nixos"],
            {
                "type": "stdio",
                "command": "/nix/store/b-mcp-nixos/bin/mcp-nixos",
                "args": [],
                "enabled": False,
            },
        )
        # context7 was removed from desired -> retired, while shared_vault remains
        self.assertNotIn("context7", mcp2["mcpServers"])
        self.assertIn("shared_vault", mcp2["mcpServers"])

    def test_end_to_end_cli_writes_private_files(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            desired_cfg = root / "desired-cfg.json"
            desired_mcp = root / "desired-mcp.json"
            cfg_file = root / "agent/config.yml"
            mcp_file = root / "agent/mcp.json"
            receipt_file = root / "state/receipt.json"

            desired_cfg.write_text(json.dumps({"tui": {"vimMode": True}}))
            desired_mcp.write_text(json.dumps({"nixos": {"type": "stdio", "command": "mcp-nixos", "args": []}}))

            import subprocess, sys
            res = subprocess.run(
                [
                    sys.executable,
                    str(Path(__file__).with_name("omp-configure.py")),
                    "--desired-config", str(desired_cfg),
                    "--desired-mcp", str(desired_mcp),
                    "--config-file", str(cfg_file),
                    "--mcp-file", str(mcp_file),
                    "--receipt-file", str(receipt_file),
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertEqual(yaml.safe_load(cfg_file.read_text())["tui"]["vimMode"], True)
            self.assertIn("nixos", json.loads(mcp_file.read_text())["mcpServers"])
            self.assertEqual(cfg_file.stat().st_mode & 0o777, 0o600)

    def test_translate_compat_maps_and_strips_pi_only_keys(self):
        provider = {
            "api": "openai-completions",
            "apiKey": "!cat /run/secrets/litellm_api_key",
            "baseUrl": "https://gateway.example.com",
            "compat": {
                "supportsDeveloperRole": False,
                "promptCacheKeyMode": "enabled",
                "sendSessionAffinityHeaders": True,
                "whenThinking": {
                    "promptCacheKeyMode": "disabled",
                    "sendSessionAffinityHeaders": False,
                },
            },
            "models": [
                {
                    "id": "m1",
                    "compat": {
                        "promptCacheKeyMode": "enabled",
                        "supportsPromptCacheKey": False,
                        "sendSessionAffinityHeaders": True,
                    },
                }
            ],
            "modelOverrides": {
                "m2": {
                    "compat": {
                        "promptCacheKeyMode": "disabled",
                        "sendSessionAffinityHeaders": True,
                    }
                }
            },
        }
        out = MOD.translate_provider_for_omp(provider)
        self.assertEqual(
            out["compat"],
            {
                "supportsDeveloperRole": False,
                "supportsPromptCacheKey": True,
                "whenThinking": {"supportsPromptCacheKey": False},
            },
        )
        # Explicit supportsPromptCacheKey wins over promptCacheKeyMode
        self.assertEqual(out["models"][0]["compat"], {"supportsPromptCacheKey": False})
        self.assertEqual(
            out["modelOverrides"]["m2"]["compat"], {"supportsPromptCacheKey": False}
        )
        # Input was not mutated
        self.assertEqual(provider["compat"]["promptCacheKeyMode"], "enabled")

    def test_models_sync_replaces_legacy_symlink_and_preserves_omp_extras(self):
        import subprocess, sys

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pi_models = root / "pi/agent/models.json"
            omp_models = root / "omp/agent/models.yml"
            receipt = root / "state/omp/models-managed-state.json"
            pi_models.parent.mkdir(parents=True)
            omp_models.parent.mkdir(parents=True)

            pi_payload = {
                "providers": {
                    "litellm": {
                        "api": "openai-completions",
                        "apiKey": "!cat /run/secrets/litellm_api_key",
                        "baseUrl": "https://gateway.example.com",
                        "compat": {
                            "supportsDeveloperRole": False,
                            "promptCacheKeyMode": "enabled",
                            "sendSessionAffinityHeaders": True,
                        },
                        "models": [{"id": "gemini-4-neon"}],
                    },
                    "llama-cpp": {
                        "api": "openai-completions",
                        "apiKey": "local",
                        "baseUrl": "http://127.0.0.1:8080/v1",
                        "compat": {"supportsDeveloperRole": False},
                        "models": [{"id": "local-default"}],
                    },
                }
            }
            pi_models.write_text(json.dumps(pi_payload, indent=2) + "\n")
            omp_models.symlink_to(pi_models)

            cmd = [
                sys.executable,
                str(Path(__file__).with_name("omp-configure.py")),
                "--pi-models-file", str(pi_models),
                "--omp-models-file", str(omp_models),
                "--models-receipt-file", str(receipt),
            ]
            res = subprocess.run(cmd, capture_output=True, text=True, check=False)
            self.assertEqual(res.returncode, 0, res.stderr)
            self.assertFalse(omp_models.is_symlink())
            self.assertEqual(omp_models.stat().st_mode & 0o777, 0o600)

            # Pi's models.json stays untouched with Pi-only keys
            pi_after = json.loads(pi_models.read_text())
            self.assertEqual(
                pi_after["providers"]["litellm"]["compat"]["promptCacheKeyMode"], "enabled"
            )

            # OMP's models.yml has translated compat and valid YAML round-trip for !cat
            omp_doc = yaml.safe_load(omp_models.read_text())
            self.assertEqual(
                omp_doc["providers"]["litellm"]["apiKey"],
                "!cat /run/secrets/litellm_api_key",
            )
            self.assertEqual(
                omp_doc["providers"]["litellm"]["compat"],
                {
                    "supportsDeveloperRole": False,
                    "supportsPromptCacheKey": True,
                },
            )

            # User adds OMP-only top-level keys and custom provider; re-sync preserves them
            omp_doc["providerIcons"] = {"litellm": "provider:openai"}
            omp_doc["providers"]["custom-omp"] = {"baseUrl": "http://127.0.0.1:9000/v1"}
            omp_models.write_text(yaml.safe_dump(omp_doc, sort_keys=False))

            # Retire llama-cpp from Pi models.json; sync prunes only retired managed provider
            del pi_payload["providers"]["llama-cpp"]
            pi_models.write_text(json.dumps(pi_payload, indent=2) + "\n")
            res2 = subprocess.run(cmd, capture_output=True, text=True, check=False)
            self.assertEqual(res2.returncode, 0, res2.stderr)

            omp_doc2 = yaml.safe_load(omp_models.read_text())
            self.assertEqual(omp_doc2["providerIcons"], {"litellm": "provider:openai"})
            self.assertIn("custom-omp", omp_doc2["providers"])
            self.assertNotIn("llama-cpp", omp_doc2["providers"])
            self.assertIn("litellm", omp_doc2["providers"])

    def test_models_sync_cleans_broken_legacy_symlink_when_pi_models_missing(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pi_models = root / "pi/agent/models.json"
            omp_models = root / "omp/agent/models.yml"
            receipt = root / "state/omp/models-managed-state.json"
            omp_models.parent.mkdir(parents=True)
            omp_models.symlink_to(pi_models)

            MOD.sync_models(pi_models, omp_models, receipt)
            self.assertFalse(omp_models.exists())
            self.assertFalse(omp_models.is_symlink())


if __name__ == "__main__":
    unittest.main()
