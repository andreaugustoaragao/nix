#!/usr/bin/env python3
"""Source regressions for greetd autologin session class.

These checks read the Nix modules. They do not evaluate the flake, start a
session, or exercise a Polkit prompt.
"""

from pathlib import Path
import re
import unittest

ROOT = Path(__file__).resolve().parents[1]
DISPLAY_MANAGER = ROOT / "system" / "display-manager.nix"
NIRI = ROOT / "home" / "desktop" / "niri.nix"
HYPRLAND = ROOT / "home" / "desktop" / "hyprland.nix"
DOC = ROOT / "docs" / "polkit-gui.md"
PATCH = ROOT / "pkgs" / "hyprpolkitagent-registration.patch"
TEST_SRC = ROOT / "pkgs" / "hyprpolkitagent-logind-session.test.cpp"


def _block(text, name):
    match = re.search(
        rf"{name} = \{{(.*?)\n\s*\}};",
        text,
        re.DOTALL,
    )
    if match is None:
        raise AssertionError(f"missing {name} block")
    return match.group(1)


class DisplayManagerSessionClassTests(unittest.TestCase):
    def setUp(self):
        self.source = DISPLAY_MANAGER.read_text()
        self.niri = NIRI.read_text()
        self.hyprland = HYPRLAND.read_text()
        self.doc = DOC.read_text()
        self.patch = PATCH.read_text()
        self.test_src = TEST_SRC.read_text()

    def test_autologin_is_initial_user_session_not_greeter(self):
        self.assertNotIn("if autoLogin then", self.source)
        initial = _block(self.source, "initial_session")
        self.assertIn("command = lib.getExe niriSession;", initial)
        self.assertIn("user = owner.name", initial)
        self.assertIn("lib.optionalAttrs autoLogin {", self.source)
        self.assertLess(
            self.source.index("lib.optionalAttrs autoLogin {"),
            self.source.index("initial_session = {"),
        )

    def test_default_session_stays_greeter_for_every_combination(self):
        default = _block(self.source, "default_session")
        self.assertIn('user = "greeter"', default)
        self.assertNotIn("owner.name", default)
        self.assertNotIn("initial_session", default)
        # desktop-greeter (tuigreet) is the !useDmsGreeter fallback after the
        # autologin user session exits while greetd is still running.
        self.assertIn("lib.optionalAttrs (!useDmsGreeter)", default)
        self.assertIn('command = "/run/current-system/sw/bin/desktop-greeter";', default)
        greeter = re.search(
            r'desktopGreeter\s*=\s*pkgs\.writeShellScriptBin\s*"desktop-greeter"\s*\'\'(.*?)\'\';',
            self.source,
            re.DOTALL,
        )
        self.assertIsNotNone(greeter, "missing desktopGreeter script")
        self.assertIn("exec ${pkgs.tuigreet}/bin/tuigreet", greeter.group(1))
        self.assertIn("--cmd ${lib.escapeShellArg (lib.getExe niriSession)}", greeter.group(1))

    def test_dms_greeter_fallback_covers_autologin(self):
        self.assertIn(
            'useDmsGreeter = useDms && hostName != "workstation";',
            self.source,
        )
        self.assertIn(
            "imports = lib.optionals useDmsGreeter [ inputs.dank-greeter.nixosModules.default ];",
            self.source,
        )
        self.assertNotIn("useDms && !autoLogin", self.source)
        self.assertNotIn("useDmsGreeter && !autoLogin", self.source)
        self.assertIn("lib.optionalAttrs useDmsGreeter {", self.source)
        self.assertIn("programs.dms-greeter", self.source)

    def test_combination_gates_are_independent(self):
        """autoLogin adds the user session; useDmsGreeter only selects the greeter."""
        auto_login = self.source.split("lib.optionalAttrs autoLogin {", 1)[1]
        self.assertIn("initial_session = {", auto_login)
        self.assertNotIn("default_session = {", auto_login)
        use_dms_command = _block(self.source, "default_session")
        self.assertIn("lib.optionalAttrs (!useDmsGreeter)", use_dms_command)
        self.assertNotIn("autoLogin", use_dms_command)
        # DMS greeter import is not disabled for autologin hosts.
        self.assertNotIn("!autoLogin", self.source)

    def test_authentication_is_not_weakened(self):
        for source in (self.source, self.niri):
            self.assertNotIn("security.polkit.extraConfig", source)
            self.assertNotIn("auth_admin_keep", source)
        self.assertNotRegex(self.source, r"polkit\.(extraConfig|debug)")
        self.assertIn("security.polkit.enable = true;", self.source)
        self.assertNotRegex(self.source, r"services\.greetd\.restart\s*=")

    def test_compositor_still_owns_the_auth_agent(self):
        self.assertIn(
            'spawn-at-startup "${niriPolkitAgent}" "--agent" "${pkgs.hyprpolkitagent}/libexec/hyprpolkitagent"',
            self.niri,
        )
        self.assertIn(
            "niriPolkitAgent = lib.getExe (pkgs.callPackage ../../pkgs/niri-polkit-agent.nix { });",
            self.niri,
        )
        self.assertIn("graphical logind session", self.niri)
        self.assertIn("logind D-Bus fallback", self.niri)
        self.assertNotIn("polkit refuses auth-agent listeners", self.niri)
        self.assertIn(
            '"uwsm app -- ${pkgs.hyprpolkitagent}/libexec/hyprpolkitagent"',
            self.hyprland,
        )

    def test_logind_lookup_preserves_proc_hardening_and_authentication(self):
        self.assertIn("prev.hyprpolkitagent.overrideAttrs", self.source)
        self.assertIn("(old.patches or [ ]) ++ [", self.source)
        self.assertIn("../pkgs/hyprpolkitagent-registration.patch", self.source)
        self.assertIn("gnome-keyring = prev.gnome-keyring.overrideAttrs", self.source)
        self.assertEqual(self.source.count("nixpkgs.overlays = ["), 1)
        for phrase in (
            "logindSessionForProcess(*m_conn, static_cast<uint32_t>(getpid()))",
            "org.freedesktop.login1.Manager",
            "GetSessionByPID",
            "GetUserByPID",
            "org.freedesktop.login1.NoSessionForPID",
            "org.freedesktop.login1.User",
            '"Display"',
            "org.freedesktop.DBus.Properties",
            '"Id"',
            "sdbus::Struct<std::string, sdbus::ObjectPath>",
        ):
            self.assertIn(phrase, self.patch)
        for forbidden in ("getenv", "XDG_SESSION_ID", "GetUser\""):
            # Ensure the added C++ code does not read XDG_SESSION_ID or call GetUser(uid).
            added = "\n".join(
                line[1:]
                for line in self.patch.splitlines()
                if line.startswith("+") and not line.startswith("+++") and not line[1:].lstrip().startswith("//")
            )
            self.assertNotIn(forbidden, added)
        self.assertIn("tests.logind-session", self.source)
        self.assertIn("imports = [ ./security-base.nix ];",
                      (ROOT / "system/security.nix").read_text())
        self.assertIn('"/proc".options = [ "hidepid=2" ];',
                      (ROOT / "system/security-base.nix").read_text())
        self.assertIn("user-display-session-id-mismatch", self.test_src)

    def test_doc_records_pending_relogin(self):
        for phrase in (
            "initial_session",
            "class=user",
            "auth_admin",
            "source change does not change the",
            "graphical",
            "is not an explanation",
            "registerListener",
            "Display=2",
            "PID 3538",
            "/run/greetd.run",
            "restartIfChanged",
            "reload does not talk to greetd",
            "stays stopped",
            "explicitly started",
            "while that daemon is still running",
        ):
            self.assertIn(phrase, self.doc)
        self.assertNotIn("passwordless", self.doc.lower())
        self.assertNotIn("If that process later exits", self.doc)

    def test_greeter_fallback_requires_a_living_daemon(self):
        self.assertIn("while this greetd process is still running", self.source)
        self.assertIn("daemon exit stays stopped", self.source)
        self.assertIn("explicitly started greetd", self.source)
        self.assertNotIn("this greetd process still has a login", self.source)
        self.assertIn("stays stopped", self.doc)
        self.assertIn("user-session exit", self.doc)
        self.assertNotRegex(self.source, r"services\.greetd\.restart\s*=")


if __name__ == "__main__":
    unittest.main()
