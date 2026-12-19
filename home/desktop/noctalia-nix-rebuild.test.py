"""Exercise Git detection, process boundaries and the real widget; never activate."""

from datetime import datetime
import importlib.util
import io
import os
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("nix_rebuild", ROOT / "noctalia-nix-rebuild.py")
backend = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(backend)
LUAU = "luau"
SYSTEM = "/nix/store/" + "0" * 32 + "-nixos-system-test-host-26.05"


class RebuildTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="noctalia-nix-rebuild-")
        self.addCleanup(self.temp.cleanup)
        self.base = Path(self.temp.name)
        self.repo = self.base / "repo"
        self.repo.mkdir()
        self.config = {
            "repository": str(self.repo), "hostname": "test-host",
            **{name: name for name in (
                "git", "systemctl", "systemd_run", "nix", "pkexec", "rebuild", "notify", "log_viewer",
            )},
        }
        self.runner = backend.Rebuilder(self.config, self.base / "config.json", self.base / "state")
        self.runner.current_system = self.base / "current-system"
        self.runner.current_system.symlink_to("/nix/store/previous-system")
        self.switches_system = True
        self.calls = []
        self.active = False
        self.git_dirty = True
        self.build_code = 0
        self.auth_code = 0
        self.build_json = json.dumps([{"outputs": {"out": SYSTEM}}])

    def fake(self, name, *args, **kwargs):
        self.calls.append((name, args, kwargs))
        stdout, code = "", 0
        if name == "git":
            stdout = b" M tracked\0" if self.git_dirty else b""
        elif name == "systemctl":
            stdout = "active\n" if self.active else "inactive\n"
        elif name == "nix":
            stdout, code = self.build_json, self.build_code
        elif name == "pkexec":
            code = self.auth_code
            if code == 0 and self.switches_system:
                self.runner.current_system.unlink()
                self.runner.current_system.symlink_to(SYSTEM)
        return subprocess.CompletedProcess([name, *args], code, stdout, "")

    def invoke(self):
        with patch.object(self.runner, "command", side_effect=self.fake):
            return self.runner.run()

    def test_real_git_staged_unstaged_untracked_and_ignored(self):
        def git(*args):
            subprocess.run(
                ["git", "-C", str(self.repo), "-c", "core.hooksPath=/dev/null",
                 "-c", "commit.gpgsign=false", *args],
                check=True, capture_output=True,
            )
        git("init", "-q")
        tracked = self.repo / "tracked"
        tracked.write_text("baseline")
        git("add", "tracked")
        self.assertTrue(self.runner.dirty(), "staged additions count")
        git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "baseline")
        self.assertFalse(self.runner.dirty())
        tracked.write_text("changed")
        self.assertTrue(self.runner.dirty(), "unstaged changes count")
        git("checkout", "--", "tracked")
        (self.repo / "untracked").write_text("new")
        self.assertTrue(self.runner.dirty(), "untracked files count without staging them")
        self.assertEqual(subprocess.check_output(["git", "-C", str(self.repo), "diff", "--cached"]), b"")
        (self.repo / "untracked").unlink()
        (self.repo / ".git/info/exclude").write_text("ignored\n")
        (self.repo / "ignored").write_text("scratch")
        self.assertFalse(self.runner.dirty(), "ignored files do not count")
        self.repo.rename(self.base / "moved")
        with self.assertRaises(ValueError):
            self.runner.dirty()

    def test_success_builds_before_gui_auth_and_applies_only_built_path(self):
        self.assertEqual(self.invoke(), 0)
        names = [name for name, _, _ in self.calls]
        self.assertLess(names.index("nix"), names.index("pkexec"))
        nix_args = next(args for name, args, _ in self.calls if name == "nix")
        self.assertIn("--no-write-lock-file", nix_args)
        self.assertEqual(nix_args[-1], str(self.repo) + "#nixosConfigurations.test-host.config.system.build.toplevel")
        auth_args = next(args for name, args, _ in self.calls if name == "pkexec")
        self.assertEqual(auth_args, (
            "--disable-internal-agent", "rebuild", "switch", "--store-path", SYSTEM, "--no-reexec",
        ))
        self.assertNotIn("--flake", auth_args, "root must not evaluate a changed checkout")
        self.assertEqual(self.runner.read_state()["phase"], "done")
        self.assertTrue(self.repo.exists(), "never commit, reset or remove the checkout")

    def test_build_failure_or_invalid_output_never_authenticates(self):
        for code, output in ((1, self.build_json), (0, "malformed"), (0, "[]"),
                             (0, json.dumps([{"outputs": {"out": "/tmp/unsafe"}}]))):
            with self.subTest(code=code, output=output):
                self.calls = []
                self.build_code, self.build_json = code, output
                self.assertEqual(self.invoke(), 1)
                self.assertNotIn("pkexec", [name for name, _, _ in self.calls])
                self.assertEqual(self.runner.read_state()["phase"], "failed")

    def test_zero_exit_without_selecting_built_system_is_partial_failure(self):
        self.switches_system = False
        self.assertEqual(self.invoke(), 1)
        self.assertEqual(self.runner.read_state()["phase"], "failed")
        self.assertIn("partial", self.runner.read_state()["message"])
        self.assertNotEqual(str(self.runner.current_system.resolve()), SYSTEM)

    def test_tmp_mount_removal_is_rejected_before_gui_authorization(self):
        active = self.base / "previous-system"
        unit = active / "etc/systemd/system/tmp.mount"
        unit.parent.mkdir(parents=True)
        unit.write_text("[Mount]\nWhat=tmpfs\nWhere=/tmp\n")
        self.runner.current_system.unlink()
        self.runner.current_system.symlink_to(active)
        self.assertEqual(self.invoke(), 1)
        self.assertNotIn("pkexec", [name for name, _, _ in self.calls])
        self.assertIn("boot-only", self.runner.read_state()["message"])

    def test_store_path_validation(self):
        self.assertEqual(backend.Rebuilder.built_system(self.build_json, "test-host"), SYSTEM)
        for value in (None, "--option", SYSTEM + "/bin", SYSTEM.replace("test-host", "other-host")):
            with self.subTest(value=value), self.assertRaises(ValueError):
                backend.Rebuilder.built_system(json.dumps([{"outputs": {"out": value}}]), "test-host")
        with self.assertRaises(ValueError):
            backend.Rebuilder.built_system(json.dumps([{}, {}]), "test-host")

    def test_authentication_cancellation_failure_and_partial_activation(self):
        for code, expected, result in ((126, "cancelled", 0), (127, "failed", 1), (1, "failed", 1)):
            with self.subTest(code=code):
                self.auth_code = code
                self.assertEqual(self.invoke(), result)
                self.assertEqual(self.runner.read_state()["phase"], expected)
                if code == 1:
                    self.assertIn("partial", self.runner.read_state()["message"])

    def test_root_and_clean_checkout_do_not_build(self):
        with patch.object(backend.os, "geteuid", return_value=0), self.assertRaises(ValueError):
            self.invoke()
        self.assertEqual(self.calls, [])
        self.git_dirty = False
        self.assertEqual(self.invoke(), 0)
        self.assertNotIn("nix", [name for name, _, _ in self.calls])
        self.assertEqual(self.runner.read_state()["phase"], "idle")

    def test_start_uses_transient_singleton_without_authenticating(self):
        with patch.object(self.runner, "command", side_effect=self.fake):
            self.assertEqual(self.runner.start(), {"started": True, "busy": True})
        args = next(args for name, args, _ in self.calls if name == "systemd_run")
        self.assertIn("--unit=" + backend.UNIT, args)
        self.assertIn("--collect", args)
        self.assertEqual(args[-1], "run")
        self.assertNotIn("pkexec", [name for name, _, _ in self.calls])
        self.active = True
        self.calls = []
        with patch.object(self.runner, "command", side_effect=self.fake):
            self.assertEqual(self.runner.start(), {"started": False, "busy": True})
        self.assertEqual([name for name, _, _ in self.calls], ["systemctl"])
        self.active, self.git_dirty = False, False
        with patch.object(self.runner, "command", side_effect=self.fake):
            self.assertFalse(self.runner.start()["started"])
        self.calls = []
        with patch.object(self.runner, "command", side_effect=self.fake):
            self.assertEqual(self.runner.start(allow_clean=True), {"started": True, "busy": True})
        clean_args = next(args for name, args, _ in self.calls if name == "systemd_run")
        self.assertEqual(clean_args[-2:], ("run", "--allow-clean"))
        self.calls = []
        with patch.object(self.runner, "command", side_effect=self.fake):
            self.assertEqual(self.runner.run(allow_clean=True), 0)
        self.assertIn("nix", [name for name, _, _ in self.calls])
        self.assertEqual(self.runner.read_state()["phase"], "done")

    def test_concurrent_launch_lock(self):
        with (self.runner.state_dir / "launch.lock").open("a") as lock:
            backend.fcntl.flock(lock, backend.fcntl.LOCK_EX | backend.fcntl.LOCK_NB)
            with self.assertRaises(BlockingIOError):
                self.runner.start()

    def test_status_reconciles_stale_job_and_unknown_systemd(self):
        self.runner.save("building", "old job")
        with patch.object(self.runner, "command", side_effect=self.fake):
            state = self.runner.status()
        self.assertEqual(state["phase"], "interrupted")
        self.assertTrue(state["dirty"])
        self.assertFalse(state["busy"])
        self.active = True
        with patch.object(self.runner, "command", side_effect=self.fake):
            self.assertTrue(self.runner.status()["busy"])
        with patch.object(self.runner, "unit_active", side_effect=ValueError("user systemd unavailable")), \
             patch.object(self.runner, "dirty", return_value=True):
            state = self.runner.status()
        self.assertTrue(state["busy"])
        self.assertIn("unavailable", state["error"])
        with patch.object(self.runner, "unit_active", return_value=False), \
             patch.object(self.runner, "dirty", side_effect=ValueError("Git unavailable")):
            self.assertFalse(self.runner.status()["dirty"])

    def test_log_uses_read_only_rune_viewer(self):
        self.runner.log_file.write_text("test log")
        with patch.object(self.runner, "command", side_effect=self.fake):
            self.assertEqual(self.runner.show_log(), 0)
        self.assertEqual([name for name, _, _ in self.calls], ["log_viewer"],
                         "opening or closing the viewer must not touch the rebuild job")
        self.assertEqual(self.calls[0][1], (
            "--log", self.runner.log_file, "--status", self.runner.state_file,
        ))

    def test_missing_log_notifies_without_launching_a_viewer(self):
        with patch.object(self.runner, "command", side_effect=self.fake):
            self.assertEqual(self.runner.show_log(), 0)
        self.assertEqual([name for name, _, _ in self.calls], ["notify"])

    def test_log_path_is_passed_literally_without_a_shell(self):
        captured = self.base / "argv.json"
        viewer = self.base / "fake viewer"
        viewer.write_text(
            "#!" + sys.executable + "\nimport json,sys\nfrom pathlib import Path\n"
            + "Path(" + repr(str(captured)) + ").write_text(json.dumps(sys.argv[1:]))\n"
        )
        viewer.chmod(0o700)
        self.runner.log_file = self.base / "log with spaces; $(touch unsafe).log"
        self.runner.log_file.write_text("test log")
        self.config["log_viewer"] = str(viewer)
        self.assertEqual(self.runner.show_log(), 0)
        self.assertEqual(json.loads(captured.read_text()), [
            "--log", str(self.runner.log_file), "--status", str(self.runner.state_file),
        ])
        self.assertFalse((self.base / "unsafe").exists())

    def test_capture_timestamps_are_persisted_with_the_local_offset(self):
        output = io.StringIO()
        fixed = datetime.fromisoformat("2026-11-09T17:08:09-07:00")
        log = backend.TimestampLog(output, now=lambda: fixed)
        log.write("building\n\nwarning: example\n")
        self.assertEqual(output.getvalue(), (
            "[2026-11-09T17:08:09-07:00] building\n\n"
            "[2026-11-09T17:08:09-07:00] warning: example\n"
        ))

    def test_timestamped_stderr_does_not_modify_nix_json_stdout(self):
        output = io.StringIO()
        fixed = datetime.fromisoformat("2026-11-09T17:08:09-07:00")
        self.config["python"] = sys.executable
        program = "import sys; sys.stdout.write(" + repr(self.build_json) + "); sys.stderr.write('warning: café\\npartial output')"
        result = self.runner.command("python", "-c", program,
                                     log=backend.TimestampLog(output, now=lambda: fixed), capture_stdout=True)
        self.assertEqual(result.returncode, 0)
        self.assertEqual(result.stdout, self.build_json)
        self.assertEqual(output.getvalue(), (
            "[2026-11-09T17:08:09-07:00] warning: café\n"
            "[2026-11-09T17:08:09-07:00] partial output\n"
        ))

    def test_invalid_utf8_json_is_rejected_instead_of_rewritten(self):
        with self.assertRaises(UnicodeDecodeError):
            backend.logged_run(
                [sys.executable, "-c", "import sys; sys.stdout.buffer.write(b'\\xff')"],
                backend.TimestampLog(io.StringIO()), capture_stdout=True,
            )

    def test_verbose_child_drains_both_pipes_and_preserves_failure_status(self):
        output = io.StringIO()
        program = "import sys\nfor i in range(2000):\n sys.stdout.write('out-' + str(i) + ':' + 'x'*80 + '\\n')\n sys.stderr.write('err-' + str(i) + ':' + 'y'*80 + '\\n')\nsys.exit(7)"
        result = backend.logged_run([sys.executable, "-c", program], backend.TimestampLog(output))
        self.assertEqual(result.returncode, 7)
        self.assertEqual(len(output.getvalue().splitlines()), 4000)
        self.assertIn("out-1999:", output.getvalue())
        self.assertIn("err-1999:", output.getvalue())

    def test_widget_visibility_and_duplicate_clicks(self):
        host = r'''
local values, watchers = {}, {}
local nowMs = 100000
local data = {dirty = false, busy = false}
local failPoll, rejectLaunch = false, false
local statusPolls, starts, logs, errors = 0, 0, 0, 0
local startCallback
local deferStatus, pendingStatusCallbacks = false, {}
local serviceUpdateFn, serviceIpcFn
local widgets = {
    { visible = nil, text = nil, color = nil, tooltip = nil },
    { visible = nil, text = nil, color = nil, tooltip = nil },
}
local currentRegister = "service"
noctalia = {
    nowMs = function() return nowMs end,
    setUpdateInterval = function(ms)
        if currentRegister == "service" then assert(ms == 2000) end
    end,
    state = {
        get = function(key) return values[key] end,
        set = function(key, value)
            values[key] = value
            for _, cb in ipairs(watchers[key] or {}) do cb(value) end
        end,
        watch = function(key, cb)
            watchers[key] = watchers[key] or {}
            table.insert(watchers[key], cb)
        end,
    },
    json = { decode = function(_) if failPoll then error("malformed") end; return data end },
    notifyError = function(_, _) errors = errors + 1 end,
    runAsync = function(argv, callback)
        assert(argv[1] == "noctalia-nix-rebuild" and #argv == 2)
        if argv[2] == "status" then
            statusPolls = statusPolls + 1
            if deferStatus then
                table.insert(pendingStatusCallbacks, callback)
            else
                callback({exitCode = 0, stdout = "fixture"})
            end
        elseif argv[2] == "start" then
            starts = starts + 1
            if rejectLaunch then return false end
            startCallback = callback
        elseif argv[2] == "log" then
            assert(callback == nil, "log viewer must outlive the widget")
            logs = logs + 1
        else error("unexpected command") end
        return true
    end,
}
'''
        service_src = (ROOT / "noctalia-plugins/nix-rebuild/rebuild-service.luau").read_text()
        widget_src = (ROOT / "noctalia-plugins/nix-rebuild/rebuild.luau").read_text()
        script_body = host + "\ndo\n" + service_src + "\nserviceUpdateFn = update; serviceIpcFn = onIpc\nend\n"
        for idx in (1, 2):
            script_body += (
                f"\ncurrentRegister = 'widget{idx}'\n"
                f"local w{idx} = {{}}\n"
                "do\n"
                "local barWidget = {\n"
                f"    setVisible = function(value) widgets[{idx}].visible = value end,\n"
                "    setGlyph = function(value) assert(value == \"snowflake\") end,\n"
                f"    setText = function(value) widgets[{idx}].text = value end,\n"
                f"    setColor = function(value) widgets[{idx}].color = value end,\n"
                "    setGlyphColor = function(_) end,\n"
                f"    setTooltip = function(value) widgets[{idx}].tooltip = value end,\n"
                "}\n"
                + widget_src
                + f"\nw{idx}.onClick = onClick; w{idx}.onRightClick = onRightClick; w{idx}.onIpc = onIpc\nend\n"
            )
        assertions = r'''
assert(statusPolls == 1, "two widgets must share one initial status poll")
assert(not widgets[1].visible and not widgets[2].visible, "clean checkout hides both capsules")
w1.onClick(); assert(starts == 0)

-- Idle polling stays at 15s (does not poll at +5s, polls at +15s).
nowMs = nowMs + 5000
serviceUpdateFn()
assert(statusPolls == 1, "idle poll must wait 15s")
data = {dirty = true, busy = false}
nowMs = nowMs + 10000
serviceUpdateFn()
assert(statusPolls == 2)
assert(widgets[1].visible and widgets[1].text == "Rebuild" and widgets[2].visible and widgets[2].text == "Rebuild")
assert(string.find(widgets[1].tooltip, "does not stage or commit", 1, true))

w1.onClick(); w1.onClick(); assert(starts == 1, "rapid clicks must not duplicate the job")
data = {dirty = true, busy = true, phase = "building"}; startCallback({exitCode = 0})
assert(statusPolls == 3)
assert(widgets[1].visible and widgets[1].text == "Building" and widgets[2].text == "Building")
w2.onClick(); assert(starts == 1, "a running job cannot be started again from another bar")

-- Active busy polling runs at 2s.
data.phase = "applying"
nowMs = nowMs + 2000
serviceUpdateFn()
assert(statusPolls == 4 and widgets[1].text == "Applying" and widgets[2].text == "Applying")

data = {dirty = true, busy = false, phase = "done"}
nowMs = nowMs + 15000
serviceUpdateFn()
assert(widgets[1].visible, "successful rebuild does not clean Git")
w1.onRightClick(); assert(logs == 1)

data = {dirty = false, busy = true}
nowMs = nowMs + 15000
serviceUpdateFn()
assert(not widgets[1].visible and not widgets[2].visible, "visibility follows Git even if a job is running")

failPoll = true
nowMs = nowMs + 15000
serviceUpdateFn()
assert(not widgets[1].visible)

failPoll = false; data = {dirty = true, busy = true, error = "unavailable"}
w1.onIpc("refresh")
w1.onClick(); assert(starts == 1)
data = {dirty = true, busy = false}; w1.onIpc("refresh")
rejectLaunch = true
w1.onClick(); assert(starts == 2 and errors == 1 and widgets[1].color == "error")
print("Rebuild shared service + widgets passed: single poller, 15s/2s cadence, visibility, lifecycle, errors, logs, and duplicate clicks.")

-- Periodic poll in flight must not swallow an explicit post-click refresh (nor queue periodic ticks).
local basePolls = statusPolls
deferStatus = true
data = {dirty = true, busy = false}
nowMs = nowMs + 15000
serviceUpdateFn()
assert(statusPolls == basePolls + 1 and #pendingStatusCallbacks == 1)
nowMs = nowMs + 15000
serviceUpdateFn()
assert(statusPolls == basePolls + 1, "periodic tick must not queue while polling")
rejectLaunch = false
w1.onClick()
assert(starts == 3)
data = {dirty = true, busy = true, phase = "building"}
startCallback({exitCode = 0})
assert(statusPolls == basePolls + 1, "queued refresh waits until in-flight poll finishes")
table.remove(pendingStatusCallbacks, 1)({exitCode = 0, stdout = "fixture"})
assert(statusPolls == basePolls + 2 and #pendingStatusCallbacks == 1, "stale poll must trigger coalesced trailing refresh")
table.remove(pendingStatusCallbacks, 1)({exitCode = 0, stdout = "fixture"})
assert(widgets[1].text == "Building" and widgets[2].text == "Building")
'''
        script = self.base / "widget.test.luau"
        script.write_text(script_body + assertions)
        subprocess.run([LUAU, str(script)], check=True)

    def test_wait_transitions_and_cli_start_wait(self):
        states = [
            {"phase": "building", "busy": True, "dirty": True, "error": None},
            {"phase": "applying", "busy": True, "dirty": True, "error": None},
            {"phase": "done", "busy": False, "dirty": True, "error": None, "system": SYSTEM},
        ]
        sleeps = []
        clock = [100.0]

        def fake_sleep(dt):
            sleeps.append(dt)
            clock[0] += dt

        with patch.object(self.runner, "status", side_effect=states):
            final_state, code = self.runner.wait(
                timeout=30.0, interval=2.0, sleep_fn=fake_sleep, monotonic_fn=lambda: clock[0],
            )
        self.assertEqual(code, 0)
        self.assertEqual(final_state["phase"], "done")
        self.assertEqual(sleeps, [2.0, 2.0])

        for fail_phase in ("failed", "interrupted", "cancelled"):
            with patch.object(
                self.runner, "status", return_value={"phase": fail_phase, "busy": False, "dirty": True, "error": None},
            ):
                final_state, code = self.runner.wait(timeout=10.0, interval=1.0)
                self.assertEqual(code, 1)
                self.assertEqual(final_state["phase"], fail_phase)

        clock[0] = 0.0
        with patch.object(
            self.runner, "status", return_value={"phase": "building", "busy": True, "dirty": True, "error": None},
        ):
            final_state, code = self.runner.wait(
                timeout=3.0, interval=2.0, sleep_fn=fake_sleep, monotonic_fn=lambda: clock[0],
            )
        self.assertEqual(code, 124)
        self.assertTrue(final_state["timed_out"])

        cfg_path = self.base / "config.json"
        cfg_path.write_text(json.dumps(self.config))
        out = io.StringIO()
        with patch.dict(os.environ, {"XDG_STATE_HOME": str(self.base / "state")}), \
             patch.object(sys, "argv", ["noctalia-nix-rebuild", "--config", str(cfg_path), "start", "--wait", "--interval", "0.5"]), \
             patch.object(backend.Rebuilder, "start", return_value={"started": True, "busy": True}), \
             patch.object(backend.Rebuilder, "wait", return_value=({"phase": "done", "busy": False, "system": SYSTEM}, 0)), \
             patch("sys.stdout", out):
            rc = backend.main()
        self.assertEqual(rc, 0)
        payload = json.loads(out.getvalue())
        self.assertTrue(payload["started"])
        self.assertEqual(payload["phase"], "done")

        out2 = io.StringIO()
        with patch.dict(os.environ, {"XDG_STATE_HOME": str(self.base / "state")}), \
             patch.object(sys, "argv", ["noctalia-nix-rebuild", "--config", str(cfg_path), "wait", "--timeout", "10"]), \
             patch.object(backend.Rebuilder, "wait", return_value=({"phase": "cancelled", "busy": False}, 1)), \
             patch("sys.stdout", out2):
            rc2 = backend.main()
        self.assertEqual(rc2, 1)
        self.assertEqual(json.loads(out2.getvalue())["phase"], "cancelled")

if __name__ == "__main__":
    if len(sys.argv) > 1 and not sys.argv[1].startswith("-"):
        LUAU = sys.argv.pop(1)
    unittest.main()
