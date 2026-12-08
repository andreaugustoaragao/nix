#!/usr/bin/env python3
"""Unit tests for voxtype-cancel-bind."""

from __future__ import annotations

import importlib.util
import os
from pathlib import Path
import subprocess
import tempfile
import threading
import time
import unittest

MOD_PATH = Path(__file__).with_name("voxtype-cancel-bind.py")
SPEC = importlib.util.spec_from_file_location("voxtype_cancel_bind", MOD_PATH)
assert SPEC is not None and SPEC.loader is not None
MOD = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MOD)


class FakeRunner:
    def __init__(self) -> None:
        self.calls: list[list[str]] = []

    def __call__(self, argv, **kwargs):
        self.calls.append(list(argv))
        return subprocess.CompletedProcess(argv, 0)


class CancelBindUnitTests(unittest.TestCase):
    def test_detect_compositor(self) -> None:
        self.assertEqual(MOD.detect_compositor("auto", {"HYPRLAND_INSTANCE_SIGNATURE": "abc"}), "hyprland")
        self.assertEqual(MOD.detect_compositor("auto", {"NIRI_SOCKET": "/tmp/niri.sock"}), "niri")
        self.assertEqual(MOD.detect_compositor("auto", {}), "none")
        self.assertEqual(MOD.detect_compositor("niri", {"HYPRLAND_INSTANCE_SIGNATURE": "abc"}), "niri")

    def test_hyprland_bind_unbind_and_cancel_order(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "voxtype" / "state"
            state_path.parent.mkdir(parents=True)
            state_path.write_text("recording\n", encoding="utf-8")
            runner = FakeRunner()
            binder = MOD.CompositorBinder(
                compositor="hyprland",
                self_bin="/nix/store/fake/bin/voxtype-cancel-bind",
                hyprctl_bin="/nix/store/fake/bin/hyprctl",
                niri_include=Path(tmp) / "voxtype-cancel.kdl",
                runner=runner,
            )
            self.assertTrue(binder.bind())
            rc = MOD.run_cancel(binder, "/nix/store/fake/bin/voxtype", state_path, runner=runner)
            self.assertEqual(rc, 0)
            self.assertEqual(
                runner.calls,
                [
                    [
                        "/nix/store/fake/bin/hyprctl",
                        "eval",
                        'hl.bind("Escape", hl.dsp.exec_cmd("/nix/store/fake/bin/voxtype-cancel-bind cancel"))',
                    ],
                    [
                        "/nix/store/fake/bin/hyprctl",
                        "eval",
                        'hl.unbind("Escape")',
                    ],
                    [
                        "/nix/store/fake/bin/voxtype",
                        "record",
                        "cancel",
                    ],
                ],
            )

    def test_niri_atomic_bind_unbind_and_cross_compositor_cleanup(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            include_file = Path(tmp) / "niri" / "voxtype-cancel.kdl"
            niri_binder = MOD.CompositorBinder(
                compositor="niri",
                self_bin="/nix/store/fake/bin/voxtype-cancel-bind",
                hyprctl_bin="hyprctl",
                niri_include=include_file,
            )
            self.assertTrue(niri_binder.bind())
            content = include_file.read_text(encoding="utf-8")
            self.assertIn("binds {", content)
            self.assertIn('Escape repeat=false hotkey-overlay-title="Cancel voice dictation"', content)
            self.assertIn('spawn "/nix/store/fake/bin/voxtype-cancel-bind" "cancel";', content)

            # Switching to Hyprland still clears a leftover Niri include on cleanup.
            runner = FakeRunner()
            hypr_binder = MOD.CompositorBinder(
                compositor="hyprland",
                self_bin="/nix/store/fake/bin/voxtype-cancel-bind",
                hyprctl_bin="hyprctl",
                niri_include=include_file,
                runner=runner,
            )
            hypr_binder.unbind()
            self.assertEqual(include_file.read_text(encoding="utf-8"), "")
            self.assertEqual(runner.calls, [["hyprctl", "eval", 'hl.unbind("Escape")']])

    def test_watch_loop_binds_only_during_recording_and_unbinds_before_typing(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "voxtype" / "state"
            state_path.parent.mkdir(parents=True)
            state_path.write_text("idle\n", encoding="utf-8")

            runner = FakeRunner()
            binder = MOD.CompositorBinder(
                compositor="hyprland",
                self_bin="/bin/self",
                hyprctl_bin="hyprctl",
                niri_include=Path(tmp) / "voxtype-cancel.kdl",
                runner=runner,
            )
            stop_r, stop_w = os.pipe()
            os.set_blocking(stop_r, False)
            os.set_blocking(stop_w, False)

            thread = threading.Thread(
                target=MOD.watch_loop,
                args=(state_path, binder),
                kwargs={"stop_read_fd": stop_r, "idle_poll_secs": 0.5, "active_poll_secs": 0.2},
                daemon=True,
            )
            thread.start()
            try:
                # Wait for initial baseline unbind.
                deadline = time.monotonic() + 2.0
                while len(runner.calls) < 1 and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertEqual(runner.calls, [["hyprctl", "eval", 'hl.unbind("Escape")']])

                # Recording starts -> Escape bound via inotify without waiting for idle poll.
                t0 = time.monotonic()
                state_path.write_text("recording\n", encoding="utf-8")
                deadline = time.monotonic() + 1.0
                while len(runner.calls) < 2 and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertEqual(len(runner.calls), 2)
                self.assertLess(time.monotonic() - t0, 0.4)
                self.assertTrue(runner.calls[1][2].startswith('hl.bind("Escape"'))

                # State transitions to transcribing -> Escape immediately unbound before wtype types.
                tmp_state = state_path.with_suffix(".tmp")
                tmp_state.write_text("transcribing\n", encoding="utf-8")
                os.replace(tmp_state, state_path)
                deadline = time.monotonic() + 1.0
                while len(runner.calls) < 3 and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertEqual(len(runner.calls), 3)
                self.assertEqual(runner.calls[2][2], 'hl.unbind("Escape")')

                # Idle after transcribing does not re-unbind or spin.
                state_path.write_text("idle\n", encoding="utf-8")
                time.sleep(0.3)
                self.assertEqual(len(runner.calls), 3)
            finally:
                os.write(stop_w, b"x")
                thread.join(timeout=2.0)
                os.close(stop_r)
                os.close(stop_w)

            # Final cleanup unbind on shutdown.
            self.assertEqual(runner.calls[-1], ["hyprctl", "eval", 'hl.unbind("Escape")'])

    def test_watch_loop_retries_unbind_after_transient_failure(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "voxtype" / "state"
            state_path.parent.mkdir(parents=True)
            state_path.write_text("idle\n", encoding="utf-8")

            calls: list[list[str]] = []
            unbind_attempts = 0

            def flaky_runner(argv, **kwargs):
                nonlocal unbind_attempts
                calls.append(list(argv))
                if argv[2] == 'hl.unbind("Escape")':
                    unbind_attempts += 1
                    # Fail the first post-recording unbind (attempt 2; attempt 1 is startup cleanup).
                    if unbind_attempts == 2:
                        return subprocess.CompletedProcess(argv, 1)
                return subprocess.CompletedProcess(argv, 0)

            binder = MOD.CompositorBinder(
                compositor="hyprland",
                self_bin="/bin/self",
                hyprctl_bin="hyprctl",
                niri_include=Path(tmp) / "voxtype-cancel.kdl",
                runner=flaky_runner,
            )
            stop_r, stop_w = os.pipe()
            os.set_blocking(stop_r, False)
            os.set_blocking(stop_w, False)

            thread = threading.Thread(
                target=MOD.watch_loop,
                args=(state_path, binder),
                kwargs={"stop_read_fd": stop_r, "idle_poll_secs": 1.0, "active_poll_secs": 0.05},
                daemon=True,
            )
            thread.start()
            try:
                deadline = time.monotonic() + 2.0
                while len(calls) < 1 and time.monotonic() < deadline:
                    time.sleep(0.01)

                state_path.write_text("recording\n", encoding="utf-8")
                deadline = time.monotonic() + 1.0
                while len(calls) < 2 and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertTrue(calls[1][2].startswith('hl.bind("Escape"'))

                # First unbind fails transiently -> watch_loop must keep bound=True and retry.
                state_path.write_text("idle\n", encoding="utf-8")
                deadline = time.monotonic() + 1.0
                while len(calls) < 4 and time.monotonic() < deadline:
                    time.sleep(0.01)
                self.assertEqual(
                    [c[2].split("(")[0] for c in calls[:4]],
                    ["hl.unbind", "hl.bind", "hl.unbind", "hl.unbind"],
                )

                # Once unbind succeeds, no further spurious unbinds occur while idle.
                time.sleep(0.2)
                self.assertEqual(len(calls), 4)
            finally:
                os.write(stop_w, b"x")
                thread.join(timeout=2.0)
                os.close(stop_r)
                os.close(stop_w)

    def test_stale_cancel_after_recording_stops_unbinds_without_discarding_transcription(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "voxtype" / "state"
            state_path.parent.mkdir(parents=True)
            state_path.write_text("transcribing\n", encoding="utf-8")
            runner = FakeRunner()
            binder = MOD.CompositorBinder(
                compositor="hyprland",
                self_bin="/bin/self",
                hyprctl_bin="hyprctl",
                niri_include=Path(tmp) / "voxtype-cancel.kdl",
                runner=runner,
            )
            rc = MOD.run_cancel(binder, "voxtype", state_path, runner=runner)
            self.assertEqual(rc, 0)
            self.assertEqual(runner.calls, [["hyprctl", "eval", 'hl.unbind("Escape")']])

    def test_missing_state_dir_stays_quiet_on_unrelated_parent_events(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            state_path = root / "voxtype" / "state"
            watcher = MOD.StateWatcher(state_path)
            stop_r, stop_w = os.pipe()
            os.set_blocking(stop_r, False)
            os.set_blocking(stop_w, False)
            try:
                # Unrelated event in grandparent while voxtype/ does not exist.
                (root / "unrelated").write_text("hi", encoding="utf-8")
                self.assertTrue(watcher.wait_for_change(stop_r, 0.5))
                # Must NOT self-retrigger with IN_IGNORED after handling the event.
                self.assertFalse(watcher.wait_for_change(stop_r, 0.25))
                self.assertEqual(watcher._watched_dir, root)

                # Once voxtype/ appears, watch transitions cleanly to voxtype/ and goes quiet.
                state_path.parent.mkdir()
                self.assertTrue(watcher.wait_for_change(stop_r, 0.5))
                self.assertEqual(watcher._watched_dir, state_path.parent)
                # Drain the single IN_IGNORED from the one-time grandparent->parent transition.
                watcher.wait_for_change(stop_r, 0.05)
                self.assertFalse(watcher.wait_for_change(stop_r, 0.25))
            finally:
                watcher.close()
                os.close(stop_r)
                os.close(stop_w)


if __name__ == "__main__":
    unittest.main()
