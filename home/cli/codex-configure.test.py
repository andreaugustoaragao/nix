"""Check Codex activation preserves Orca/runtime additions and rejects bad TOML."""

import importlib.util
from pathlib import Path
import tempfile
import unittest

import tomlkit


spec = importlib.util.spec_from_file_location("configure", Path(__file__).with_name("codex-configure.py"))
configure = importlib.util.module_from_spec(spec)
spec.loader.exec_module(configure)


class ConfigureTests(unittest.TestCase):
    def test_preserves_runtime_settings_and_updates_nix_owned_leaves(self):
        with tempfile.TemporaryDirectory() as directory:
            existing = Path(directory) / "config.toml"
            desired = Path(directory) / "new.toml"
            existing.write_text('''# User preference
personality = "pragmatic"
model = "old"
[projects."/work/orca-child"]
trust_level = "trusted"
[mcp_servers.user_added]
command = "user-mcp"
[mcp_servers.nix_managed]
command = "/nix/store/old/bin/mcp"
startup_timeout_sec = 45
[hooks.trust]
orca_digest = "approved"
''')
            template = '''model = "new"
[mcp_servers.nix_managed]
command = "/nix/store/new/bin/mcp"
'''
            for _ in range(2):
                desired.write_text(template)
                configure.configure(existing, desired)
                parsed = tomlkit.parse(desired.read_text())
                self.assertEqual(parsed["model"], "new")
                self.assertEqual(parsed["personality"], "pragmatic")
                self.assertEqual(parsed["projects"]["/work/orca-child"]["trust_level"], "trusted")
                self.assertEqual(parsed["hooks"]["trust"]["orca_digest"], "approved")
                self.assertEqual(parsed["mcp_servers"]["user_added"]["command"], "user-mcp")
                self.assertEqual(parsed["mcp_servers"]["nix_managed"], {
                    "command": "/nix/store/new/bin/mcp", "startup_timeout_sec": 45,
                })
                self.assertIn("# User preference", desired.read_text())
                existing.write_text(desired.read_text())

    def test_invalid_existing_file_is_not_replaced(self):
        with tempfile.TemporaryDirectory() as directory:
            existing = Path(directory) / "config.toml"
            desired = Path(directory) / "new.toml"
            existing.write_text("invalid = [")
            desired.write_text('model = "new"\n')
            with self.assertRaises(tomlkit.exceptions.ParseError):
                configure.configure(existing, desired)
            self.assertEqual(existing.read_text(), "invalid = [")
            self.assertEqual(desired.read_text(), 'model = "new"\n')

    def test_first_activation_creates_config_from_template(self):
        with tempfile.TemporaryDirectory() as directory:
            desired = Path(directory) / "new.toml"
            desired.write_text('model = "new"\n')
            configure.configure(Path(directory) / "missing.toml", desired)
            self.assertEqual(tomlkit.parse(desired.read_text())["model"], "new")

    def test_prunes_retired_managed_mcp_servers_while_keeping_user_servers(self):
        with tempfile.TemporaryDirectory() as directory:
            existing = Path(directory) / "config.toml"
            desired = Path(directory) / "new.toml"
            existing.write_text('''[mcp_servers.dev_browser]
command = "/nix/store/old/bin/browser-task"
args = ["mcp"]
[mcp_servers.user_added]
command = "user-mcp"
''')
            desired.write_text('''[mcp_servers.tyler]
command = "/home/user/.local/bin/tyler-browser-mcp"
''')
            configure.configure(existing, desired)
            parsed = tomlkit.parse(desired.read_text())
            self.assertNotIn("dev_browser", parsed["mcp_servers"])
            self.assertEqual(parsed["mcp_servers"]["user_added"]["command"], "user-mcp")
            self.assertEqual(parsed["mcp_servers"]["tyler"]["command"], "/home/user/.local/bin/tyler-browser-mcp")

    def test_prunes_retired_caveman_and_unmanaged_model_providers(self):
        with tempfile.TemporaryDirectory() as directory:
            existing = Path(directory) / "config.toml"
            desired = Path(directory) / "new.toml"
            existing.write_text('''[mcp_servers.caveman]
command = "caveman"
[mcp_servers.user_added]
command = "user-mcp"
[model_providers.caveman]
name = "Caveman"
[model_providers.chatgpt-retry]
name = "ChatGPT"
[model_providers.openai-sops]
name = "OpenAI (SOPS)"
[model_providers.custom_user]
name = "Custom"
''')
            desired.write_text('''[model_providers.litellm]
name = "LiteLLM"
''')
            configure.configure(existing, desired)
            parsed = tomlkit.parse(desired.read_text())
            self.assertNotIn("caveman", parsed["mcp_servers"])
            self.assertEqual(parsed["mcp_servers"]["user_added"]["command"], "user-mcp")
            self.assertNotIn("caveman", parsed["model_providers"])
            self.assertNotIn("chatgpt-retry", parsed["model_providers"])
            self.assertNotIn("openai-sops", parsed["model_providers"])
            self.assertEqual(parsed["model_providers"]["custom_user"]["name"], "Custom")
            self.assertEqual(parsed["model_providers"]["litellm"]["name"], "LiteLLM")

    def test_prunes_litellm_when_absent_from_desired(self):
        with tempfile.TemporaryDirectory() as directory:
            existing = Path(directory) / "config.toml"
            desired = Path(directory) / "new.toml"
            existing.write_text('''[model_providers.litellm]
name = "LiteLLM"
base_url = "https://gateway.invalid"
''')
            desired.write_text('model = "gpt-6.2-sol"\nmodel_provider = "openai"\n')
            configure.configure(existing, desired)
            parsed = tomlkit.parse(desired.read_text())
            self.assertNotIn("model_providers", parsed)


if __name__ == "__main__":
    unittest.main()
