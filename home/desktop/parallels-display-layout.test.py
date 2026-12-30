import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock


source = Path(__file__).with_name("parallels-display-layout.py")
spec = importlib.util.spec_from_file_location("parallels_display_layout", source)
layout_module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(layout_module)


def config(count):
    return f"Dynamic Resolution: new heads config (id=12(C), heads_count={count}, ext_width=13488)"


def head(index, x):
    return f"Dynamic Resolution:  head {index}) width=3384, height=6016, x={x}, y=0"


class HeadLayoutTests(unittest.TestCase):
    def test_parallels_can_reverse_the_portrait_display_indices(self):
        layout = layout_module.HeadLayout()
        for line in (config(3), head(0, 0), head(1, 6720), head(2, -3384)):
            layout.feed(line)
        self.assertEqual(layout.latest, ("Virtual-3", "Virtual-2"))

        for line in (config(3), head(0, 0), head(1, -3384), head(2, 6720)):
            layout.feed(line)
        self.assertEqual(layout.latest, ("Virtual-2", "Virtual-3"))

    def test_windowed_layout_clears_the_previous_three_display_mapping(self):
        layout = layout_module.HeadLayout()
        for line in (config(3), head(0, 0), head(1, -3384), head(2, 6720)):
            layout.feed(line)
        layout.feed(config(1))
        self.assertIsNone(layout.latest)

    def test_positions_follow_live_output_sizes(self):
        outputs = {
            name: {
                "logical": {"width": width, "scale": 2.0},
                "current_mode": 0,
                "modes": [{"width": width * 2}],
            }
            for name, width in (
                ("Virtual-1", 3360),
                ("Virtual-2", 1692),
                ("Virtual-3", 1692),
            )
        }
        self.assertEqual(
            layout_module.desired_positions(("Virtual-2", "Virtual-3"), outputs),
            {"Virtual-2": 0, "Virtual-1": 1692, "Virtual-3": 5052},
        )

    def test_fractional_scale_does_not_overlap_the_next_display(self):
        outputs = {
            "Virtual-3": {
                "logical": {"width": 1353, "scale": 2.5},
                "current_mode": 0,
                "modes": [{"width": 3384}],
            },
            "Virtual-1": {
                "logical": {"width": 2688, "scale": 2.5},
                "current_mode": 0,
                "modes": [{"width": 6720}],
            },
            "Virtual-2": {"logical": {"width": 1353, "scale": 2.5}},
        }
        self.assertEqual(
            layout_module.desired_positions(("Virtual-3", "Virtual-2"), outputs),
            {"Virtual-3": 0, "Virtual-1": 1354, "Virtual-2": 4042},
        )

    def test_hyprland_positions_follow_live_monitor_sizes_and_transforms(self):
        monitors = [
            {"name": "Virtual-3", "width": 6016, "height": 3384, "scale": 1.5, "transform": 1},
            {"name": "Virtual-1", "width": 2057, "height": 1290, "scale": 1.5, "transform": 0},
            {"name": "Virtual-2", "width": 3384, "height": 6016, "scale": 1.5, "transform": 0},
        ]
        # Virtual-3 rotated 90deg -> 3384 / 1.5 = 2256
        # Virtual-1 -> 2057 / 1.5 = 1371.333... -> std::round = 1371 (no 1px gap)
        self.assertEqual(
            layout_module.hyprland_desired_positions(("Virtual-3", "Virtual-2"), monitors),
            {"Virtual-3": 0, "Virtual-1": 2256, "Virtual-2": 3627},
        )

    def test_desired_scale_distinguishes_laptop_from_larger_display(self):
        def outputs_for(width, scale=1.5):
            return {
                "Virtual-1": {
                    "logical": {"width": int(width / scale), "scale": scale},
                    "current_mode": 0,
                    "modes": [{"width": width}],
                }
            }

        self.assertEqual(layout_module.desired_scale(outputs_for(2056)), 1.25)
        self.assertEqual(layout_module.desired_scale(outputs_for(2560)), 1.25)
        self.assertEqual(layout_module.desired_scale(outputs_for(3360)), 1.25)
        self.assertEqual(layout_module.desired_scale(outputs_for(3840)), 1.25)
        self.assertIsNone(layout_module.desired_scale({}))

    def test_hyprland_desired_scale_distinguishes_laptop_from_larger_display(self):
        self.assertEqual(
            layout_module.hyprland_desired_scale(
                [{"name": "Virtual-1", "width": 2056, "height": 1290, "scale": 1.5, "transform": 0}]
            ),
            1.25,
        )
        self.assertEqual(
            layout_module.hyprland_desired_scale(
                [{"name": "Virtual-1", "width": 3840, "height": 2160, "scale": 1.5, "transform": 0}]
            ),
            1.25,
        )

    def test_hyprland_scale_preference_survives_docking(self):
        monitors = [
            {"name": "Virtual-1", "width": 3008, "height": 1692, "scale": 1.5},
            {"name": "Virtual-2", "width": 1688, "height": 3008, "scale": 1.25},
            {"name": "Virtual-3", "width": 1688, "height": 3008, "scale": 1.25},
        ]
        with mock.patch.dict(os.environ, {"PRL_HYPRLAND_SCALE": "1.25"}):
            self.assertEqual(layout_module.hyprland_desired_scale(monitors[:1]), 1.25)
            self.assertEqual(layout_module.hyprland_desired_scale(monitors), 1.25)

    def test_docked_scales_match_workstation_logical_geometry_across_modes(self):
        # Parallels Scaled (current live modes): 3008x1692 + 1688x3008 -> 1.0 + 1.175
        self.assertEqual(
            layout_module.hyprland_desired_scales(
                [
                    {"name": "Virtual-1", "width": 3008, "height": 1692, "scale": 1.25, "transform": 0},
                    {"name": "Virtual-2", "width": 1688, "height": 3008, "scale": 1.25, "transform": 0},
                    {"name": "Virtual-3", "width": 1688, "height": 3008, "scale": 1.25, "transform": 0},
                ]
            ),
            {"Virtual-1": 1.0, "Virtual-2": 1.175, "Virtual-3": 1.175},
        )
        # Native 4K: 3840x2160 + 2160x3840 -> exact workstation 1.25 + 1.5
        self.assertEqual(
            layout_module.hyprland_desired_scales(
                [
                    {"name": "Virtual-1", "width": 3840, "height": 2160, "scale": 1.0, "transform": 0},
                    {"name": "Virtual-2", "width": 2160, "height": 3840, "scale": 1.25, "transform": 0},
                    {"name": "Virtual-3", "width": 2160, "height": 3840, "scale": 1.25, "transform": 0},
                ]
            ),
            {"Virtual-1": 1.25, "Virtual-2": 1.5, "Virtual-3": 1.5},
        )
        # Retina 2x: 6016x3384 + 3384x6016 -> 235/120 (1.958333) + 282/120 (2.35)
        self.assertEqual(
            layout_module.hyprland_desired_scales(
                [
                    {"name": "Virtual-1", "width": 6016, "height": 3384, "scale": 2.0, "transform": 0},
                    {"name": "Virtual-2", "width": 3384, "height": 6016, "scale": 2.0, "transform": 0},
                    {"name": "Virtual-3", "width": 3384, "height": 6016, "scale": 2.0, "transform": 0},
                ]
            ),
            {"Virtual-1": 1.958333, "Virtual-2": 2.35, "Virtual-3": 2.35},
        )
        # Niri docked scales match the same workstation logical targets
        self.assertEqual(
            layout_module.desired_scales(
                {
                    "Virtual-1": {
                        "logical": {"width": 2406, "scale": 1.25},
                        "current_mode": 0,
                        "modes": [{"width": 3008, "height": 1692}],
                    },
                    "Virtual-2": {
                        "logical": {"width": 1350, "scale": 1.25},
                        "current_mode": 0,
                        "modes": [{"width": 1688, "height": 3008}],
                    },
                    "Virtual-3": {
                        "logical": {"width": 1350, "scale": 1.25},
                        "current_mode": 0,
                        "modes": [{"width": 1688, "height": 3008}],
                    },
                }
            ),
            {"Virtual-1": 1.0, "Virtual-2": 1.175, "Virtual-3": 1.175},
        )

    def test_docked_low_resolution_clamps_scale_to_one(self):
        self.assertEqual(
            layout_module.desired_scale(
                {
                    "Virtual-1": {
                        "logical": {"width": 1536, "scale": 1.25},
                        "current_mode": 0,
                        "modes": [{"width": 1920, "height": 1080}],
                    },
                    "Virtual-2": {"logical": {"width": 1440, "scale": 1.5}},
                    "Virtual-3": {"logical": {"width": 1440, "scale": 1.5}},
                }
            ),
            1.0,
        )
        self.assertEqual(
            layout_module.hyprland_desired_scales(
                [
                    {"name": "Virtual-1", "width": 1920, "height": 1080, "scale": 1.25, "transform": 0},
                    {"name": "Virtual-2", "width": 2160, "height": 3840, "scale": 1.25, "transform": 0},
                    {"name": "Virtual-3", "width": 2160, "height": 3840, "scale": 1.25, "transform": 0},
                ]
            ),
            {"Virtual-1": 1.0, "Virtual-2": 1.5, "Virtual-3": 1.5},
        )

    def test_apply_niri_layout_scales_single_laptop_display_without_three_heads(self):
        calls = []
        state = {
            "Virtual-1": {
                "logical": {"x": 0, "y": 0, "width": 1370, "scale": 1.5},
                "current_mode": 0,
                "modes": [{"width": 2056}],
            }
        }

        def fake_run(argv, **_kwargs):
            calls.append(argv)
            if argv[1:] == ["msg", "--json", "outputs"]:
                return mock.Mock(stdout=json.dumps(state))
            if argv[1:5] == ["msg", "output", "Virtual-1", "scale"]:
                state["Virtual-1"]["logical"]["scale"] = float(argv[5])
            return mock.Mock(stdout="")

        with mock.patch.object(layout_module.subprocess, "run", side_effect=fake_run):
            self.assertTrue(layout_module.apply_niri_layout(None, "niri"))
        self.assertIn(["niri", "msg", "output", "Virtual-1", "scale", "1.25"], calls)

    def test_apply_niri_layout_updates_scale_before_computing_three_head_positions(self):
        calls = []
        state = {
            "Virtual-2": {
                "logical": {"x": 0, "y": 0, "width": 1440, "scale": 1.5},
                "current_mode": 0,
                "modes": [{"width": 2160}],
            },
            "Virtual-1": {
                "logical": {"x": 1440, "y": 0, "width": 2560, "scale": 1.5},
                "current_mode": 0,
                "modes": [{"width": 3840}],
            },
            "Virtual-3": {
                "logical": {"x": 4512, "y": 0, "width": 1440, "scale": 1.5},
                "current_mode": 0,
                "modes": [{"width": 2160}],
            },
        }

        def fake_run(argv, **_kwargs):
            calls.append(argv)
            if argv[1:] == ["msg", "--json", "outputs"]:
                return mock.Mock(stdout=json.dumps(state))
            if argv[1:5] == ["msg", "output", "Virtual-1", "scale"]:
                state["Virtual-1"]["logical"]["scale"] = float(argv[5])
            return mock.Mock(stdout="")

        with mock.patch.object(layout_module.subprocess, "run", side_effect=fake_run):
            self.assertTrue(layout_module.apply_niri_layout(("Virtual-2", "Virtual-3"), "niri"))
        self.assertEqual(
            calls,
            [
                ["niri", "msg", "--json", "outputs"],
                ["niri", "msg", "output", "Virtual-1", "scale", "1.25"],
                ["niri", "msg", "--json", "outputs"],
            ],
        )

    def test_read_drm_preferred_modes_reads_connected_virtual_connectors(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            v1 = root / "card1-Virtual-1"
            v1.mkdir()
            (v1 / "status").write_text("connected\n")
            (v1 / "modes").write_text("2056x1290\n1920x1080\n")

            v2 = root / "card1-Virtual-2"
            v2.mkdir()
            (v2 / "status").write_text("disconnected\n")
            (v2 / "modes").write_text("3840x2160\n")

            v3 = root / "card1-Virtual-3"
            v3.mkdir()
            (v3 / "status").write_text("connected\n")
            (v3 / "modes").write_text("2160x3840\n")

            self.assertEqual(
                layout_module.read_drm_preferred_modes(root),
                {"Virtual-1": (2056, 1290), "Virtual-3": (2160, 3840)},
            )

    def test_hyprland_mode_spec_prefers_known_rate_and_falls_back_to_60(self):
        monitor = {
            "name": "Virtual-1",
            "width": 1024,
            "height": 768,
            "refreshRate": 59.949,
            "availableModes": [
                "1024x768@59.95Hz",
                "1920x1200@59.88Hz",
                "1920x1200@59.95Hz",
                "2560x1600@75.00Hz",
            ],
        }
        self.assertEqual(
            layout_module.hyprland_mode_spec(monitor, (1920, 1200)),
            "1920x1200@59.95",
        )
        self.assertEqual(
            layout_module.hyprland_mode_spec(monitor, (2560, 1600)),
            "2560x1600@75.00",
        )
        self.assertEqual(
            layout_module.hyprland_mode_spec(monitor, (2056, 1290)),
            "2056x1290@60",
        )

    def test_apply_hyprland_layout_syncs_drm_mode_and_scale_together(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            v1 = root / "card1-Virtual-1"
            v1.mkdir()
            (v1 / "status").write_text("connected\n")
            (v1 / "modes").write_text("3840x2160\n1024x768\n")

            calls = []
            state = [
                {
                    "name": "Virtual-1",
                    "width": 1024,
                    "height": 768,
                    "refreshRate": 59.949,
                    "x": 0,
                    "y": 0,
                    "scale": 1.25,
                    "transform": 0,
                    "availableModes": ["1024x768@59.95Hz"],
                }
            ]

            def fake_run(argv, **_kwargs):
                calls.append(argv)
                if argv[1:] == ["-j", "monitors"]:
                    return mock.Mock(stdout=json.dumps(state))
                if argv[1] == "eval":
                    expr = argv[2]
                    mode = expr.split('mode = "')[1].split('"')[0]
                    size = mode.split("@")[0].split("x")
                    scale = expr.split("scale = ")[1].split(",")[0].split(" }")[0]
                    state[0]["width"] = int(size[0])
                    state[0]["height"] = int(size[1])
                    state[0]["scale"] = float(scale)
                return mock.Mock(stdout="ok\n")

            rejected = {}
            with mock.patch.object(layout_module.subprocess, "run", side_effect=fake_run):
                self.assertTrue(
                    layout_module.apply_hyprland_layout(
                        None, "hyprctl", drm_root=root, rejected_modes=rejected
                    )
                )

            self.assertIn(
                [
                    "hyprctl",
                    "eval",
                    'hl.monitor({ output = "Virtual-1", mode = "3840x2160@60", position = "0x0", scale = 1.25 })',
                ],
                calls,
            )
            self.assertEqual(rejected, {})

    def test_apply_hyprland_layout_three_head_positioning_keeps_drm_mode(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name, mode in (
                ("card1-Virtual-1", "3360x1890"),
                ("card1-Virtual-2", "2160x3840"),
                ("card1-Virtual-3", "2160x3840"),
            ):
                conn = root / name
                conn.mkdir()
                (conn / "status").write_text("connected\n")
                (conn / "modes").write_text(f"{mode}\n")

            calls = []
            state = [
                {
                    "name": "Virtual-1",
                    "width": 3360,
                    "height": 1890,
                    "refreshRate": 60.0,
                    "x": 0,
                    "y": 0,
                    "scale": 1.5,
                    "transform": 0,
                    "availableModes": ["1024x768@59.95Hz"],
                },
                {
                    "name": "Virtual-2",
                    "width": 2160,
                    "height": 3840,
                    "refreshRate": 60.0,
                    "x": 2240,
                    "y": 0,
                    "scale": 1.5,
                    "transform": 0,
                    "availableModes": ["1024x768@59.95Hz"],
                },
                {
                    "name": "Virtual-3",
                    "width": 2160,
                    "height": 3840,
                    "refreshRate": 60.0,
                    "x": 3680,
                    "y": 0,
                    "scale": 1.5,
                    "transform": 0,
                    "availableModes": ["1024x768@59.95Hz"],
                },
            ]

            def fake_run(argv, **_kwargs):
                calls.append(argv)
                if argv[1:] == ["-j", "monitors"]:
                    return mock.Mock(stdout=json.dumps(state))
                return mock.Mock(stdout="ok\n")

            with mock.patch.object(layout_module.subprocess, "run", side_effect=fake_run):
                self.assertTrue(
                    layout_module.apply_hyprland_layout(
                        ("Virtual-3", "Virtual-2"), "hyprctl", drm_root=root
                    )
                )

            commands = [c[2] for c in calls if c[1] == "eval"]
            self.assertEqual(len(commands), 1)
            # 3360 / 3072 = 1.09375 -> snapped to 131/120 = 1.091667 -> round(3360/1.091667) = 3078
            # 2160x3840 -> 3840 / 2560 = 1.5 -> width = 1440
            self.assertEqual(
                commands[0].splitlines(),
                [
                    'hl.monitor({ output = "Virtual-3", mode = "2160x3840@60.00", position = "0x0", scale = 1.5 })',
                    'hl.monitor({ output = "Virtual-1", mode = "3360x1890@60.00", position = "1440x0", scale = 1.091667 })',
                    'hl.monitor({ output = "Virtual-2", mode = "2160x3840@60.00", position = "4518x0", scale = 1.5 })',
                ],
            )

    def test_hyprland_resize_and_portrait_swap_use_final_sizes_in_one_update(self):
        before = [
            dict(name="Virtual-1", width=1024, height=768, scale=1.5, x=0, y=0),
            dict(name="Virtual-2", width=1688, height=3008, scale=1.25, x=683, y=0),
            dict(name="Virtual-3", width=1688, height=3008, scale=1.25, x=2033, y=0),
        ]
        after = [
            dict(before[0], width=3008, height=1692, scale=1.0, x=1437),
            dict(before[1], scale=1.175, x=4445),
            dict(before[2], scale=1.175, x=0),
        ]
        layout = ("Virtual-3", "Virtual-2")
        modes = {"Virtual-1": (3008, 1692)}
        with (
            mock.patch.object(layout_module, "read_drm_preferred_modes", return_value=modes),
            mock.patch.object(layout_module.subprocess, "run") as run,
        ):
            run.side_effect = [
                mock.Mock(stdout=json.dumps(before)),
                mock.Mock(stdout="ok\n"),
                mock.Mock(stdout=json.dumps(after)),
            ]
            self.assertTrue(layout_module.apply_hyprland_layout(layout, "hyprctl"))
        self.assertEqual([call.args[0][1] for call in run.call_args_list], ["-j", "eval", "-j"])
        self.assertEqual(run.call_args_list[1].args[0][2].splitlines(), [
            'hl.monitor({ output = "Virtual-3", mode = "1688x3008@60", position = "0x0", scale = 1.175 })',
            'hl.monitor({ output = "Virtual-1", mode = "3008x1692@60", position = "1437x0", scale = 1 })',
            'hl.monitor({ output = "Virtual-2", mode = "1688x3008@60", position = "4445x0", scale = 1.175 })',
        ])
        self.assertEqual(
            layout_module.hyprland_monitor_plan(
                layout,
                after,
                modes,
                {"Virtual-1": 1.0, "Virtual-2": 1.175, "Virtual-3": 1.175},
            ),
            ([], {}),
        )

    def test_apply_hyprland_layout_stops_retrying_rejected_mode_until_drm_changes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            v1 = root / "card1-Virtual-1"
            v1.mkdir()
            (v1 / "status").write_text("connected\n")
            (v1 / "modes").write_text("2056x1290\n")

            calls = []
            state = [
                {
                    "name": "Virtual-1",
                    "width": 1024,
                    "height": 768,
                    "refreshRate": 59.949,
                    "x": 0,
                    "y": 0,
                    "scale": 1.25,
                    "transform": 0,
                    "availableModes": ["1024x768@59.95Hz"],
                }
            ]

            def fake_run(argv, **_kwargs):
                calls.append(argv)
                if argv[1:] == ["-j", "monitors"]:
                    return mock.Mock(stdout=json.dumps(state))
                return mock.Mock(stdout="ok\n")

            rejected = {}
            with mock.patch.object(layout_module.subprocess, "run", side_effect=fake_run):
                self.assertFalse(
                    layout_module.apply_hyprland_layout(
                        None,
                        "hyprctl",
                        drm_root=root,
                        rejected_modes=rejected,
                        settle_attempts=2,
                        settle_interval=0,
                    )
                )
                self.assertEqual(rejected, {"Virtual-1": (2056, 1290)})

                calls.clear()
                self.assertTrue(
                    layout_module.apply_hyprland_layout(
                        None,
                        "hyprctl",
                        drm_root=root,
                        rejected_modes=rejected,
                        settle_attempts=2,
                        settle_interval=0,
                    )
                )
                self.assertEqual(
                    [c for c in calls if c[1] == "eval"],
                    [],
                )

                (v1 / "modes").write_text("2560x1600\n")
                self.assertFalse(
                    layout_module.apply_hyprland_layout(
                        None,
                        "hyprctl",
                        drm_root=root,
                        rejected_modes=rejected,
                        settle_attempts=2,
                        settle_interval=0,
                    )
                )
                self.assertIn(
                    [
                        "hyprctl",
                        "eval",
                        'hl.monitor({ output = "Virtual-1", mode = "2560x1600@60", position = "0x0", scale = 1.25 })',
                    ],
                    calls,
                )

    def test_apply_hyprland_layout_waits_for_deferred_mode_reload_before_rejecting(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            v1 = root / "card1-Virtual-1"
            v1.mkdir()
            (v1 / "status").write_text("connected\n")
            (v1 / "modes").write_text("2056x1290\n")

            reads = 0
            state = [
                {
                    "name": "Virtual-1",
                    "width": 1024,
                    "height": 768,
                    "refreshRate": 59.949,
                    "x": 0,
                    "y": 0,
                    "scale": 1.25,
                    "transform": 0,
                    "availableModes": ["1024x768@59.95Hz"],
                }
            ]

            def fake_run(argv, **_kwargs):
                nonlocal reads
                if argv[1:] == ["-j", "monitors"]:
                    reads += 1
                    # Read 1: initial before keyword; Read 2: stale immediately after keyword;
                    # Read 3: settled after Hyprland render.preChecks applies the mode.
                    if reads >= 3:
                        state[0]["width"] = 2056
                        state[0]["height"] = 1290
                    return mock.Mock(stdout=json.dumps(state))
                return mock.Mock(stdout="ok\n")

            rejected = {}
            with mock.patch.object(layout_module.subprocess, "run", side_effect=fake_run):
                self.assertTrue(
                    layout_module.apply_hyprland_layout(
                        None,
                        "hyprctl",
                        drm_root=root,
                        rejected_modes=rejected,
                        settle_attempts=4,
                        settle_interval=0,
                    )
                )
            self.assertEqual(reads, 3)
            self.assertEqual(rejected, {})

if __name__ == "__main__":
    unittest.main()
