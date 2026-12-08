#!/usr/bin/env python3
"""Conditionally bind bare Escape to cancel Voxtype only while actively recording.

Watches $XDG_RUNTIME_DIR/voxtype/state via Linux inotify and binds bare Escape
only while state is "recording" or "streaming". Unbinds immediately when state
leaves recording (before transcription/typing begins) so Escape is untouched in
apps while idle and never interferes with wtype output (hyprwm/Hyprland#3165).

Supports both Hyprland (hyprctl eval hl.bind/hl.unbind) and Niri (atomic live-
reloaded KDL include file).
"""

from __future__ import annotations

import argparse
import ctypes
import os
from pathlib import Path
import select
import signal
import struct
import subprocess
import sys
import tempfile
import time

ACTIVE_STATES = frozenset({"recording", "streaming"})

IN_MODIFY = 0x00000002
IN_CLOSE_WRITE = 0x00000008
IN_MOVED_FROM = 0x00000040
IN_MOVED_TO = 0x00000080
IN_CREATE = 0x00000100
IN_DELETE = 0x00000200
IN_DELETE_SELF = 0x00000400
IN_MOVE_SELF = 0x00000800
IN_Q_OVERFLOW = 0x00004000
WATCH_MASK = (
    IN_MODIFY
    | IN_CLOSE_WRITE
    | IN_MOVED_FROM
    | IN_MOVED_TO
    | IN_CREATE
    | IN_DELETE
    | IN_DELETE_SELF
    | IN_MOVE_SELF
)


def default_state_path() -> Path:
    runtime_dir = os.environ.get("XDG_RUNTIME_DIR") or f"/run/user/{os.getuid()}"
    return Path(runtime_dir) / "voxtype" / "state"


def default_niri_include_path() -> Path:
    config_home = os.environ.get("XDG_CONFIG_HOME") or str(Path.home() / ".config")
    return Path(config_home) / "niri" / "voxtype-cancel.kdl"


def read_state(state_path: Path) -> str:
    try:
        return state_path.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def is_recording(state_path: Path) -> bool:
    return read_state(state_path) in ACTIVE_STATES


def detect_compositor(requested: str, env: dict[str, str] | None = None) -> str:
    if requested in ("hyprland", "niri"):
        return requested
    environ = os.environ if env is None else env
    if environ.get("HYPRLAND_INSTANCE_SIGNATURE"):
        return "hyprland"
    if environ.get("NIRI_SOCKET"):
        return "niri"
    return "none"


def kdl_escape(value: str) -> str:
    return value.replace("\\", "\\\\").replace('"', '\\"')


def niri_bind_kdl(self_bin: str) -> str:
    escaped = kdl_escape(self_bin)
    return (
        "binds {\n"
        f'    Escape repeat=false hotkey-overlay-title="Cancel voice dictation" {{ spawn "{escaped}" "cancel"; }}\n'
        "}\n"
    )


def atomic_write_text(path: Path, content: str) -> bool:
    """Write content atomically; return False when file already has exact content."""
    try:
        if path.exists() and not path.is_symlink() and path.read_text(encoding="utf-8") == content:
            return False
    except OSError:
        pass
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp_name = tempfile.mkstemp(prefix=f".{path.name}.", dir=path.parent)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(content)
        os.chmod(tmp_name, 0o644)
        os.replace(tmp_name, path)
    except Exception:
        try:
            os.unlink(tmp_name)
        except OSError:
            pass
        raise
    return True


class CompositorBinder:
    def __init__(
        self,
        *,
        compositor: str,
        self_bin: str,
        hyprctl_bin: str,
        niri_include: Path,
        runner=subprocess.run,
    ) -> None:
        self.compositor = compositor
        self.self_bin = self_bin
        self.hyprctl_bin = hyprctl_bin
        self.niri_include = niri_include
        self.runner = runner

    def _run(self, argv: list[str]) -> bool:
        try:
            res = self.runner(
                argv,
                check=False,
                timeout=5,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
            return getattr(res, "returncode", 0) == 0
        except (OSError, subprocess.SubprocessError) as exc:
            print(f"voxtype-cancel-bind: command {argv[0]} failed: {exc}", file=sys.stderr)
            return False

    def bind(self) -> bool:
        if self.compositor == "hyprland":
            cmd = kdl_escape(f"{self.self_bin} cancel")
            return self._run(
                [
                    self.hyprctl_bin,
                    "eval",
                    f'hl.bind("Escape", hl.dsp.exec_cmd("{cmd}"))',
                ]
            )
        if self.compositor == "niri":
            atomic_write_text(self.niri_include, niri_bind_kdl(self.self_bin))
            return True
        return False

    def unbind(self) -> bool:
        ok = True
        if self.compositor == "hyprland":
            ok = self._run([self.hyprctl_bin, "eval", 'hl.unbind("Escape")'])
        elif self.compositor == "niri":
            atomic_write_text(self.niri_include, "")
        # Clear any stale Niri include left behind after switching compositors.
        if self.compositor != "niri" and self.niri_include.exists():
            try:
                if self.niri_include.read_text(encoding="utf-8") != "":
                    atomic_write_text(self.niri_include, "")
            except OSError:
                pass
        return ok


class StateWatcher:
    """Inotify watcher on the state file's parent directory (or grandparent until it exists)."""

    def __init__(self, state_path: Path) -> None:
        self.state_path = state_path
        self._libc = ctypes.CDLL("libc.so.6", use_errno=True)
        self._libc.inotify_init1.argtypes = [ctypes.c_int]
        self._libc.inotify_init1.restype = ctypes.c_int
        self._libc.inotify_add_watch.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_uint32]
        self._libc.inotify_add_watch.restype = ctypes.c_int
        self._libc.inotify_rm_watch.argtypes = [ctypes.c_int, ctypes.c_int]
        self._libc.inotify_rm_watch.restype = ctypes.c_int

        self.fd = self._libc.inotify_init1(os.O_NONBLOCK | os.O_CLOEXEC)
        if self.fd < 0:
            err = ctypes.get_errno()
            raise OSError(err, os.strerror(err))
        self._watches: list[int] = []
        self._watched_dir: Path | None = None
        self.ensure_watch()

    def close(self) -> None:
        if self.fd >= 0:
            os.close(self.fd)
            self.fd = -1

    def _clear_watches(self) -> None:
        for wd in self._watches:
            self._libc.inotify_rm_watch(self.fd, wd)
        self._watches.clear()
        self._watched_dir = None

    def ensure_watch(self) -> None:
        parent = self.state_path.parent
        target = parent if parent.is_dir() else parent.parent
        if target == self._watched_dir and self._watches:
            return
        self._clear_watches()
        if target.is_dir():
            wd = self._libc.inotify_add_watch(self.fd, os.fsencode(target), WATCH_MASK)
            if wd >= 0:
                self._watches.append(wd)
                self._watched_dir = target

    def wait_for_change(self, stop_fd: int, timeout: float) -> bool:
        ready, _, _ = select.select([self.fd, stop_fd], [], [], timeout)
        if stop_fd in ready:
            return False
        if self.fd not in ready:
            return False
        try:
            data = os.read(self.fd, 65536)
        except BlockingIOError:
            return False
        dirty = False
        rearm = False
        offset = 0
        while offset + 16 <= len(data):
            _wd, mask, _cookie, name_len = struct.unpack_from("iIII", data, offset)
            offset += 16 + name_len
            if mask & (IN_DELETE_SELF | IN_MOVE_SELF | IN_Q_OVERFLOW):
                rearm = True
                dirty = True
            elif mask & WATCH_MASK:
                dirty = True
        if rearm:
            self._clear_watches()
        self.ensure_watch()
        return dirty


def run_cancel(
    binder: CompositorBinder,
    voxtype_bin: str,
    state_path: Path,
    runner=subprocess.run,
) -> int:
    # Always unbind first so Escape is freed even if voxtype is unresponsive
    # or the compositor fired a stale bind after recording already stopped.
    binder.unbind()
    if not is_recording(state_path):
        return 0
    try:
        res = runner(
            [voxtype_bin, "record", "cancel"],
            check=False,
            timeout=5,
            stdout=subprocess.DEVNULL,
            stderr=sys.stderr,
        )
        return int(getattr(res, "returncode", 0))
    except (OSError, subprocess.SubprocessError) as exc:
        print(f"voxtype-cancel-bind: failed to cancel recording: {exc}", file=sys.stderr)
        return 1

def watch_loop(
    state_path: Path,
    binder: CompositorBinder,
    *,
    stop_read_fd: int,
    idle_poll_secs: float = 1.0,
    active_poll_secs: float = 0.25,
) -> int:
    watcher = StateWatcher(state_path)
    bound = False
    try:
        # Ensure clean baseline on start.
        binder.unbind()
        while True:
            should_bind = is_recording(state_path)
            if should_bind and not bound:
                if binder.bind():
                    bound = True
            elif not should_bind and bound:
                if binder.unbind():
                    bound = False

            watcher.ensure_watch()
            timeout = active_poll_secs if (bound or not state_path.parent.is_dir()) else idle_poll_secs
            ready, _, _ = select.select([watcher.fd, stop_read_fd], [], [], timeout)
            if stop_read_fd in ready:
                break
            if watcher.fd in ready:
                watcher.wait_for_change(stop_read_fd, 0.0)
    finally:
        watcher.close()
        binder.unbind()
    return 0


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Conditionally bind Escape to cancel Voxtype recording.")
    parser.add_argument("action", choices=("watch", "cancel", "cleanup"))
    parser.add_argument("--state-path", type=Path, default=default_state_path())
    parser.add_argument("--self-bin", default=sys.argv[0])
    parser.add_argument("--voxtype-bin", default="voxtype")
    parser.add_argument("--hyprctl-bin", default="hyprctl")
    parser.add_argument("--niri-include", type=Path, default=default_niri_include_path())
    parser.add_argument("--compositor", choices=("auto", "hyprland", "niri"), default="auto")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    compositor = detect_compositor(args.compositor)
    binder = CompositorBinder(
        compositor=compositor,
        self_bin=args.self_bin,
        hyprctl_bin=args.hyprctl_bin,
        niri_include=args.niri_include,
    )
    if args.action == "cleanup":
        binder.unbind()
        return 0
    if args.action == "cancel":
        return run_cancel(binder, args.voxtype_bin, args.state_path)

    stop_r, stop_w = os.pipe()
    os.set_blocking(stop_r, False)
    os.set_blocking(stop_w, False)

    def handle_signal(_signum, _frame):
        try:
            os.write(stop_w, b"x")
        except OSError:
            pass

    signal.signal(signal.SIGTERM, handle_signal)
    signal.signal(signal.SIGINT, handle_signal)
    try:
        return watch_loop(args.state_path, binder, stop_read_fd=stop_r)
    finally:
        os.close(stop_r)
        os.close(stop_w)


if __name__ == "__main__":
    raise SystemExit(main())
