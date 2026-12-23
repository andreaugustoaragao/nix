"""Exercise the real Luau adapters without changing host audio or recording."""

import json
import pathlib
import subprocess
import sys
import tempfile
import os
import unittest


LUAU = "luau"
PLUGINS = pathlib.Path(__file__).with_name("noctalia-plugins") / "dms-toolbar"


class ToolbarTests(unittest.TestCase):
    def test_recorder_states(self):
        subprocess.run([LUAU, str(PLUGINS / "recording.test.luau")], check=True)


    def test_recorder_shared_polling_and_adaptive_interval(self):
        host = r'''
local values, watchers, pending, execs = {}, {}, {}, {}
local nowMs = 100000
local serviceUpdateInterval, serviceUpdateFn, serviceIpcFn
local widgets = {}
barWidget = {
    setGlyph = function(v) widgets[#widgets].glyph = v end,
    setText = function(v) widgets[#widgets].text = v end,
    setColor = function(v) widgets[#widgets].color = v end,
    setGlyphColor = function(v) widgets[#widgets].glyphColor = v end,
    setTooltip = function(v) widgets[#widgets].tooltip = v end,
}
local currentRegister = "service"
noctalia = {
    nowMs = function() return nowMs end,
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
    runAsync = function(argv, cb)
        table.insert(execs, argv)
        table.insert(pending, { argv = argv, cb = cb })
        return true
    end,
    setUpdateInterval = function(ms)
        if currentRegister == "service" then serviceUpdateInterval = ms end
    end,
    togglePanel = function(id)
        table.insert(execs, { "togglePanel", id })
    end,
    json = {
        decode = function(raw)
            if raw == "idle" then
                return { status = "ready", canStartRecording = true, recordingId = "r1" }
            elseif raw == "recording" then
                return { status = "recording", canStartRecording = false, recordingId = "r2", startedAt = "2026-11-09T02:00:00.000Z" }
            end
            error("unexpected json")
        end,
    },
}
'''
        service_src = (PLUGINS / "recorder-service.luau").read_text()
        widget_src = (PLUGINS / "recorder.luau").read_text().replace("./recording.luau", "./recording")
        script_body = host + "\ndo\n" + service_src + "\nserviceUpdateFn = update; serviceIpcFn = onIpc\nend\n"
        for idx in (1, 2):
            script_body += (
                f"\ncurrentRegister = 'widget{idx}'\n"
                f"table.insert(widgets, {{}})\n"
                f"local w{idx} = {{}}\n"
                "do\n"
                "local barWidget = {\n"
                f"    setGlyph = function(v) widgets[{idx}].glyph = v end,\n"
                f"    setText = function(v) widgets[{idx}].text = v end,\n"
                f"    setColor = function(v) widgets[{idx}].color = v end,\n"
                f"    setGlyphColor = function(v) widgets[{idx}].glyphColor = v end,\n"
                f"    setTooltip = function(v) widgets[{idx}].tooltip = v end,\n"
                "}\n"
                + widget_src
                + f"\nw{idx}.onClick = onClick; w{idx}.onRightClick = onRightClick; w{idx}.update = update; w{idx}.onIpc = onIpc\nend\n"
            )
        assertions = r'''
-- Before widgets subscribe, service should not poll; once subscribed, only ONE poll is launched for two bars.
assert(serviceUpdateInterval == 2000)
assert(#execs == 1, "expected 1 shared poll across 2 bar widgets, got " .. #execs)
assert(execs[1][1] == "noctalia-record-call" and execs[1][2] == "status" and execs[1][3] == "--json")
table.remove(pending, 1).cb({ exitCode = 0, stdout = "idle" })
assert(widgets[1].text == "Rec" and widgets[2].text == "Rec")

-- Idle polling slows to 10s (no poll at +2s or +8s, polls at +10s).
nowMs = nowMs + 2000
serviceUpdateFn()
assert(#execs == 1, "must not poll idle after 2s")
nowMs = nowMs + 6000
serviceUpdateFn()
assert(#execs == 1, "must not poll idle after 8s")
nowMs = nowMs + 2000
serviceUpdateFn()
assert(#execs == 2, "must poll idle after 10s")

-- Active recording speeds polling back up to 2s.
table.remove(pending, 1).cb({ exitCode = 0, stdout = "recording" })
assert(widgets[1].color == "error" and widgets[2].color == "error")
nowMs = nowMs + 2000
serviceUpdateFn()
assert(#execs == 3, "must poll active recording after 2s")
table.remove(pending, 1).cb({ exitCode = 0, stdout = "recording" })

-- Left-click toggles the panel; right-click triggers quick stop/start + shared refresh updating both widgets.
w1.onClick()
assert(#execs == 4 and execs[4][1] == "togglePanel" and execs[4][2] == "aragao/dms-toolbar:recorder-panel")
w1.onRightClick()
assert(#execs == 5 and execs[5][2] == "stop")
assert(widgets[1].text == "Updating")
table.remove(pending, 1).cb({ exitCode = 0 })
assert(#execs == 6 and execs[6][2] == "status")
table.remove(pending, 1).cb({ exitCode = 0, stdout = "idle" })
assert(widgets[1].text == "Rec" and widgets[2].text == "Rec")
print("Shared recorder service passed: single poller, 10s idle / 2s active, and shared click refresh.")

-- Periodic poll in flight must not swallow an explicit post-click refresh (nor queue periodic ticks).
nowMs = nowMs + 10000
serviceUpdateFn()
assert(#execs == 7 and execs[7][2] == "status")
nowMs = nowMs + 10000
serviceUpdateFn()
assert(#execs == 7, "periodic tick must not queue while polling")
w1.onRightClick()
assert(#execs == 8 and execs[8][2] == "start")
table.remove(pending, 2).cb({ exitCode = 0 })
assert(#execs == 8, "queued refresh waits until in-flight poll finishes")
table.remove(pending, 1).cb({ exitCode = 0, stdout = "idle" })
assert(#execs == 9 and execs[9][2] == "status", "stale pre-click poll must trigger coalesced trailing refresh")
table.remove(pending, 1).cb({ exitCode = 0, stdout = "recording" })
assert(widgets[1].color == "error" and widgets[2].color == "error")
'''
        with tempfile.TemporaryDirectory(prefix="noctalia-toolbar-recorder-") as directory:
            tmp = pathlib.Path(directory)
            (tmp / "recording.luau").write_text((PLUGINS / "recording.luau").read_text())
            script = tmp / "recorder_service.test.luau"
            script.write_text(script_body + assertions)
            subprocess.run([LUAU, str(script)], check=True)

    def test_recorder_panel_live_transcript_and_background_processing(self):
        host = r'''
local values, watchers, execs, copied = {}, {}, {}, {}
local nowMs = 1794189615000 -- 2026-11-09T02:00:15Z
local renderedTree, wantsTicks, closed = nil, false, false
local pendingAsyncReads = {}

local files = {
    ["/calls/20261109-020000/recording.json"] = "active_manifest",
    ["/calls/20261109-020000/transcript.txt"] = "Speaker 1: Deploy tomorrow\nYou: Sounds good\n",
    ["/calls/20261109-010000/recording.json"] = "bg_manifest",
    ["/calls/20261109-010000/transcript.diarized.turns.txt"] = "Alice: Welcome back\n",
}

local jsonMap = {
    active_manifest = { status = "recording", startedAt = "2026-11-09T02:00:00.000Z" },
    bg_manifest = { status = "finalizing", startedAt = "2026-11-09T01:00:00.000Z", finalization = { completedWindows = 3, totalWindows = 4 } },
    bg_status = {
        status = "finalizing",
        finalization = { stage = "diarizing", completedWindows = 3, totalWindows = 4 },
        diarization = { status = "running", startedAt = "2026-11-09T02:00:05.000Z" },
    },
}

local function makeNode(kind)
    return function(props, children)
        return { kind = kind, props = props or {}, children = children or {} }
    end
end
ui = {}
for _, name in ipairs({"row", "column", "label", "glyph", "button", "progress", "toggle", "input", "scroll"}) do
    ui[name] = makeNode(name)
end

panel = {
    render = function(tree) renderedTree = tree end,
    setWantsSecondTicks = function(v) wantsTicks = v end,
    close = function() closed = true end,
}

noctalia = {
    nowMs = function() return nowMs end,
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
    listDir = function(dir)
        if dir == "/calls" then return { "20261109-010000", "20261109-020000" } end
        return nil
    end,
    readFile = function(path)
        assert(not string.find(path, "state.json", 1, true), "must never read huge state.json: " .. path)
        return files[path]
    end,
    fileExists = function(path) return files[path] ~= nil end,
    fileInfo = function(path)
        local c = files[path]
        if not c then return nil end
        return { mtime = 100, size = #c, isDir = false }
    end,
    readFileAsync = function(path, cb)
        table.insert(pendingAsyncReads, { path = path, cb = cb })
        return true
    end,
    copyToClipboard = function(text, mime)
        table.insert(copied, { text = text, mime = mime })
        return true
    end,
    runAsync = function(argv, cb)
        if argv[2] == "status" and argv[3] == "--json" and argv[4] == "/calls/20261109-010000" then
            cb({ exitCode = 0, stdout = "bg_status", stderr = "" })
            return true
        end
        table.insert(execs, argv)
        cb({ exitCode = 0, stdout = "", stderr = "" })
        return true
    end,
    json = {
        decode = function(raw)
            if jsonMap[raw] then return jsonMap[raw] end
            error("unexpected json: " .. tostring(raw))
        end,
    },
}

local function findText(node, needle)
    if not node then return false end
    if node.props and type(node.props.text) == "string" and string.find(node.props.text, needle, 1, true) then
        return true
    end
    for _, ch in ipairs(node.children or {}) do
        if findText(ch, needle) then return true end
    end
    return false
end

local function findKind(node, kind)
    if not node then return nil end
    if node.kind == kind then return node end
    for _, ch in ipairs(node.children or {}) do
        local hit = findKind(ch, kind)
        if hit then return hit end
    end
    return nil
end
'''
        panel_src = (PLUGINS / "recorder-panel.luau").read_text().replace("./recording.luau", "./recording")
        assertions = r'''
values.recorderState = {
    state = {
        status = "recording",
        recordingId = "rec-active",
        startedAt = "2026-11-09T02:00:00.000Z",
        outputDir = "/calls/20261109-020000",
        canStartRecording = false,
    },
}
onOpen()
assert(wantsTicks == true)
assert(renderedTree ~= nil)
assert(findText(renderedTree, "Background processing"), "expected background processing card")
update()
assert(findText(renderedTree, "Identifying speakers (10s)"), "expected diarizing elapsed time")
local prog = findKind(renderedTree, "progress")
assert(prog ~= nil and prog.props.progress == 0.75, "expected 75% progress bar")
assert(#pendingAsyncReads == 1 and pendingAsyncReads[1].path == "/calls/20261109-020000/transcript.txt")
local req = table.remove(pendingAsyncReads, 1)
req.cb(files[req.path], nil)
assert(findText(renderedTree, "Deploy tomorrow"))
assert(findText(renderedTree, "Sounds good"))

-- Filter narrows transcript lines
onFilterChanged("deploy")
assert(findText(renderedTree, "Deploy tomorrow"))
assert(not findText(renderedTree, "Sounds good"))
onFilterChanged("")

-- Guardrail: repeated 1s update() ticks must not re-parse an unchanged transcript
local parseCalls = 0
local origParse = recording.parseTranscriptLines
recording.parseTranscriptLines = function(...)
    parseCalls += 1
    return origParse(...)
end
for _ = 1, 5 do
    nowMs += 1000
    update()
end
recording.parseTranscriptLines = origParse
assert(parseCalls == 0, "update() must not re-parse unchanged transcript; got " .. tostring(parseCalls) .. " calls")

-- Copy sends raw transcript to clipboard
onCopyClicked()
assert(#copied == 1 and copied[1].mime == "text/plain" and string.find(copied[1].text, "Deploy tomorrow", 1, true))

-- Action buttons invoke record-call stop / route / two-step cancel
onCancelClicked()
assert(findText(renderedTree, "Confirm Cancel") and findText(renderedTree, "Keep"))
onAbortCancelClicked()
assert(not findText(renderedTree, "Confirm Cancel"))
onCancelClicked()
onConfirmCancelClicked()
assert(#execs == 1 and execs[1][2] == "cancel")
onStopClicked()
assert(#execs == 2 and execs[2][2] == "stop")
onRouteClicked()
assert(#execs == 3 and execs[3][2] == "route")

onClose()
assert(wantsTicks == false)
print("Recorder panel passed: live transcript, background diarizing queue, filter, copy, actions, and close.")
'''
        with tempfile.TemporaryDirectory(prefix="noctalia-toolbar-panel-") as directory:
            tmp = pathlib.Path(directory)
            (tmp / "recording.luau").write_text((PLUGINS / "recording.luau").read_text())
            script = tmp / "recorder_panel.test.luau"
            script.write_text(host + "\n" + panel_src + "\n" + assertions)
            subprocess.run([LUAU, str(script)], check=True)

    def test_recorder_panel_large_transcript_cpu_budget(self):
        host = r'''
local values, watchers, pendingAsyncReads = {}, {}, {}
local nowMs = 1794189615000
local renderedTree = nil
local parts = {}
for i = 1, 5000 do
    table.insert(parts, string.format("[%02d:%02d] Speaker %d: Line %d simulating a long call transcript", math.floor(i / 60), i % 60, (i % 2) + 1, i))
end
local bigTranscript = table.concat(parts, "\n") .. "\n"
local files = {
    ["/calls/20261109-020000/recording.json"] = "active_manifest",
    ["/calls/20261109-020000/transcript.txt"] = bigTranscript,
}
local jsonMap = {
    active_manifest = { status = "recording", startedAt = "2026-11-09T02:00:00.000Z" },
}
local function makeNode(kind)
    return function(props, children)
        return { kind = kind, props = props or {}, children = children or {} }
    end
end
ui = {}
for _, name in ipairs({"row", "column", "label", "glyph", "button", "progress", "toggle", "input", "scroll"}) do
    ui[name] = makeNode(name)
end
panel = {
    render = function(tree) renderedTree = tree end,
    setWantsSecondTicks = function(_) end,
    close = function() end,
}
noctalia = {
    nowMs = function() return nowMs end,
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
    listDir = function(dir)
        if dir == "/calls" then return { "20261109-020000" } end
        return nil
    end,
    readFile = function(path) return files[path] end,
    fileExists = function(path) return files[path] ~= nil end,
    fileInfo = function(path)
        local c = files[path]
        if not c then return nil end
        return { mtime = 100, size = #c, isDir = false }
    end,
    readFileAsync = function(path, cb)
        table.insert(pendingAsyncReads, { path = path, cb = cb })
        return true
    end,
    copyToClipboard = function() return true end,
    runAsync = function(_, cb) cb({ exitCode = 0, stdout = "", stderr = "" }); return true end,
    json = { decode = function(raw) return jsonMap[raw] end },
}
local function countNodes(node, kinds)
    if not node then return 0 end
    local n = kinds[node.kind] and 1 or 0
    for _, ch in ipairs(node.children or {}) do
        n += countNodes(ch, kinds)
    end
    return n
end
'''
        panel_src = (PLUGINS / "recorder-panel.luau").read_text().replace("./recording.luau", "./recording")
        assertions = r'''
values.recorderState = {
    state = {
        status = "recording",
        recordingId = "rec-big",
        startedAt = "2026-11-09T02:00:00.000Z",
        outputDir = "/calls/20261109-020000",
        canStartRecording = false,
    },
}
local t0 = os.clock()
onOpen()
assert(#pendingAsyncReads == 1)
local req = table.remove(pendingAsyncReads, 1)
req.cb(files[req.path], nil)
local labelNodes = countNodes(renderedTree, { label = true })
-- MAX_TRANSCRIPT_LINES=200 renders at most 2 labels/line (speaker + text) plus header chrome.
assert(labelNodes > 0 and labelNodes <= 450, "rendered transcript must stay bounded (<=450 label nodes), got " .. tostring(labelNodes))
onFilterChanged("line 49")
local filteredLabels = countNodes(renderedTree, { label = true })
assert(filteredLabels > 0 and filteredLabels <= 450, "filtered transcript must stay bounded, got " .. tostring(filteredLabels))
onFilterChanged("")
local parseCalls = 0
local origParse = recording.parseTranscriptLines
recording.parseTranscriptLines = function(...)
    parseCalls += 1
    return origParse(...)
end
for _ = 1, 10 do
    nowMs += 1000
    update()
end
recording.parseTranscriptLines = origParse
local elapsed = os.clock() - t0
assert(parseCalls == 0, "10 unchanged update() ticks must not re-parse transcript; got " .. tostring(parseCalls))
assert(elapsed < 0.15, string.format("large-transcript panel flow took %.4fs (>150ms CPU budget)", elapsed))
print(string.format("Recorder panel large-transcript budget passed: %.4fs, %d label nodes.", elapsed, labelNodes))
'''
        with tempfile.TemporaryDirectory(prefix="noctalia-toolbar-panel-big-") as directory:
            tmp = pathlib.Path(directory)
            (tmp / "recording.luau").write_text((PLUGINS / "recording.luau").read_text())
            script = tmp / "recorder_panel_big.test.luau"
            script.write_text(host + "\n" + panel_src + "\n" + assertions)
            subprocess.run([LUAU, str(script)], check=True)

    def test_volume_controls_and_queued_drag_updates(self):
        host = r'''
local current = 0.84
local isMuted = false
local pending = {}
local writes = {}
local tree
ui = {}
for _, name in ipairs({"row", "button", "slider", "label"}) do
    ui[name] = function(props, children) return { props = props, children = children } end
end
barWidget = {
    setTooltip = function(_) end,
    render = function(value) tree = value end,
}
noctalia = {
    setUpdateInterval = function(_) end,
    runAsync = function(argv, callback)
        if argv[2] == "get-volume" then
            callback({exitCode = 0, stdout = "Volume: " .. current .. (isMuted and " [MUTED]" or "")})
        elseif argv[2] == "set-volume" then
            table.insert(writes, argv)
            table.insert(pending, function()
                current = tonumber(argv[4])
                callback({exitCode = 0})
            end)
        elseif argv[2] == "set-mute" then
            isMuted = not isMuted
            callback({exitCode = 0})
        end
        return true
    end,
}
'''
        assertions = r'''
assert(tree.children[3].props.text == "84%")
onVolumeChanged("60")
onVolumeChanged("70")
assert(#writes == 1, "drag writes must be serialized")
table.remove(pending, 1)()
assert(#writes == 2 and writes[2][4] == "0.70", "latest drag value must win")
table.remove(pending, 1)()
assert(tree.children[3].props.text == "70%")
assert(tree.children[2].props.value == 70)
onVolumeChanged("0")
table.remove(pending, 1)()
assert(tree.children[3].props.text == "0%", "zero volume must be usable")
onVolumeChanged("invalid")
assert(#writes == 3, "invalid callback must not reach wpctl")
onMute()
assert(tree.children[1].props.glyph == "volume-off")
onMute()
assert(tree.children[1].props.glyph == "volume")
print("Volume controls passed: slider values, queued drags, mute, and invalid input.")
'''
        with tempfile.TemporaryDirectory(prefix="noctalia-toolbar-") as directory:
            script = pathlib.Path(directory) / "volume.test.luau"
            script.write_text(host + (PLUGINS / "volume.luau").read_text() + assertions)
            subprocess.run([LUAU, str(script)], check=True)

    def test_resource_numbers_without_progress_bars(self):
        self._run_resources(
            "ram",
            r'''
ramStats = {
    ram = { usedMb = 1536, totalMb = 8192, usagePercent = 95 },
    swap = { usedMb = 512, totalMb = 2048 },
}
noctalia.diskStats = function()
    error("ram widget must not query disk")
end
''',
            r'''
assertNumbers("memory", "1.5/8.0G", "RAM: 1.5 / 8.0 GiB\nSwap: 0.5 / 2.0 GiB")
assertControlCenter()
ramStats = nil
update()
assertNumbers("memory", "--", "System statistics are not available yet.")
assertControlCenter()
print("RAM numbers passed: label, tooltip, unavailable stats, and control center.")
''',
        )
        self._run_resources(
            "disk",
            r'''
diskStatsValue = {
    totalBytes = 10737418240,
    freeBytes = 6442450944,
    availableBytes = 5905580032,
    usagePercent = 40,
}
noctalia.systemStats = function()
    error("disk widget must not query memory")
end
''',
            r'''
assertNumbers("storage", "4.0/10.0G", "Root filesystem: 4.0 / 10.0 GiB\nAvailable: 5.5 GiB")
assertControlCenter()
diskStatsValue = nil
update()
assertNumbers("storage", "--", "System statistics are not available yet.")
assertControlCenter()
print("Disk numbers passed: label, tooltip, unavailable stats, and control center.")
''',
        )

    def _run_resources(self, resource, prelude, assertions):
        host = r'''
local tree
local tooltip
local interval
local clicks = {}
local progressCalls = 0
ui = {}
for _, name in ipairs({"row", "glyph", "label"}) do
    ui[name] = function(props, children)
        return { kind = name, props = props, children = children }
    end
end
ui.progress = function(props, children)
    progressCalls = progressCalls + 1
    return { kind = "progress", props = props, children = children }
end
barWidget = {
    setTooltip = function(text) tooltip = text end,
    render = function(value) tree = value end,
}
noctalia = {
    getConfig = function(key)
        assert(key == "resource", key)
        return "RESOURCE"
    end,
    setUpdateInterval = function(ms) interval = ms end,
    systemStats = function()
        return ramStats
    end,
    diskStats = function(path)
        assert(path == "/", path)
        return diskStatsValue
    end,
    runAsync = function(argv)
        table.insert(clicks, argv)
        return true
    end,
}
'''.replace("RESOURCE", resource)
        shared = r'''
local function assertNumbers(glyph, text, tip)
    assert(interval == 2000, "resource widgets must keep polling")
    assert(progressCalls == 0, "resource widgets must not draw progress bars")
    assert(tree.kind == "row" and tree.props.gap == 4 and tree.props.align == "center")
    assert(#tree.children == 2, "row should be glyph plus numeric label")
    assert(tree.children[1].kind == "glyph" and tree.children[1].props.name == glyph)
    assert(tree.children[1].props.size == 13)
    assert(tree.children[2].kind == "label" and tree.children[2].props.text == text, tree.children[2].props.text)
    assert(tooltip == tip, tooltip)
end
local function assertControlCenter()
    onClick()
    local argv = clicks[#clicks]
    assert(#argv == 5)
    assert(argv[1] == "noctalia" and argv[2] == "msg" and argv[3] == "panel-toggle")
    assert(argv[4] == "control-center" and argv[5] == "system")
end
'''
        with tempfile.TemporaryDirectory(prefix="noctalia-toolbar-") as directory:
            script = pathlib.Path(directory) / "resources.test.luau"
            script.write_text(host + prelude + (PLUGINS / "resources.luau").read_text() + shared + assertions)
            subprocess.run([LUAU, str(script)], check=True)

    @unittest.skipIf(os.environ.get("NOCTALIA_TOOLBAR_LUAU_ONLY") == "1", "Luau-only sandbox check")
    def test_centered_console_keeps_essential_controls(self):
        toolbar = pathlib.Path(__file__).with_name("noctalia-toolbar.nix")
        expression = r'''
let
  lib = {
    optional = cond: elem: if cond then [ elem ] else [ ];
    optionals = cond: list: if cond then list else [ ];
    splitString = sep: s: builtins.throw "splitString should stay lazy";
  };
  load = personalOnly: showTemperatures:
    import __TOOLBAR__ {
      inherit lib personalOnly showTemperatures;
      displays = { dp2 = "DP-2"; };
    };
  lists = cfg: {
    start = cfg.bar.main.start;
    center = cfg.bar.main.center;
    end = cfg.bar.main.end;
    groups = cfg.bar.main.capsule_group;
    portrait = cfg.bar.main.monitor.portrait;
    right = cfg.bar.main.monitor.right;
    third = cfg.bar.main.monitor.third;
    bands = builtins.mapAttrs (_: widget: widget.capsule_band or null) cfg.widget;
    cpu = cfg.widget.cpu;
    cpuTemp = cfg.widget.cpu-temp;
    gpuTemp = cfg.widget.gpu-temp;
    ram = cfg.widget.ram;
    disk = cfg.widget.disk;
    download = cfg.widget.download;
    upload = cfg.widget.upload;
    network = cfg.widget.network;
    inlineVolume = cfg.widget."inline-volume".type;
    recorder = cfg.widget.recorder.type;
    plugins = cfg.plugins.enabled;
    bluetooth = cfg.widget.bluetooth;
    privacy = cfg.widget.privacy;
    panel = cfg.shell.panel;
    notification = cfg.notification.position;
  };
in {
  shared = lists (load false false);
  workstation = lists (load false true);
  personal = lists (load true false);
}
'''.replace("__TOOLBAR__", json.dumps(str(toolbar)))
        result = subprocess.run(
            [
                "nix",
                "eval",
                "--offline",
                "--impure",
                "--option",
                "allow-import-from-derivation",
                "false",
                "--json",
                "--expr",
                expression,
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        rendered = json.loads(result.stdout)
        primary = [
            "launcher",
            "workspaces",
            "notifications",
            "privacy",
            "cpu",
            "ram",
            "disk",
            "download",
            "upload",
            "recorder",
            "volume",
            "battery",
            "control-center",
            "tray",
            "clock",
            "session",
        ]
        shared = rendered["shared"]
        workstation = rendered["workstation"]
        personal = rendered["personal"]
        after_cpu = primary.index("cpu") + 1
        workstation_primary = primary[:after_cpu] + ["cpu-temp", "gpu-temp"] + primary[after_cpu:]
        self.assertEqual(shared["groups"][0]["members"], primary)
        self.assertEqual(workstation["groups"][0]["members"], workstation_primary)
        self.assertEqual(personal["groups"][0]["members"], [item for item in primary if item != "recorder"])
        for output in (shared, workstation, personal):
            painted = {name for name, fill in output["bands"].items() if fill is not None}
            self.assertEqual(
                painted,
                {"cpu", "cpu-temp", "gpu-temp", "ram", "disk", "download", "upload", "volume", "battery", "control-center"},
            )
            self.assertEqual({output["bands"][name] for name in painted}, {"surface_container_high"})
            self.assertEqual(output["start"], [])
            self.assertEqual(output["end"], [])
            self.assertEqual(output["center"], ["group:console"])
            self.assertNotIn("network", output["end"])
            for monitor in ("portrait", "right", "third"):
                self.assertEqual(output[monitor]["end"], [])
                self.assertNotIn("network", output[monitor]["end"])
                self.assertEqual(output[monitor]["start"], [])
                self.assertEqual(output[monitor]["center"], ["group:console"])
            self.assertEqual(output["portrait"]["match"], "DP-2")
            self.assertEqual(output["right"]["match"], "DP-4")
            self.assertEqual(output["third"]["match"], "Virtual-3")
            self.assertEqual(
                output["cpu"],
                {
                    "type": "sysmon",
                    "capsule_band": "surface_container_high",
                    "stat": "cpu_usage",
                    "visualization": "none",
                    "label_min_width": 28,
                },
            )
            self.assertEqual(
                output["cpuTemp"],
                {
                    "type": "sysmon",
                    "capsule_band": "surface_container_high",
                    "stat": "cpu_temp",
                    "visualization": "none",
                    "label_min_width": 30,
                },
            )
            self.assertEqual(
                output["gpuTemp"],
                {
                    "type": "sysmon",
                    "capsule_band": "surface_container_high",
                    "stat": "gpu_temp",
                    "glyph": "gpu-usage",
                    "visualization": "none",
                    "label_min_width": 30,
                },
            )
            self.assertEqual(output["ram"]["type"], "aragao/dms-toolbar:ram")
            self.assertEqual(output["ram"]["actions"]["left"], "panel-toggle control-center system")
            self.assertEqual(output["disk"]["type"], "aragao/dms-toolbar:disk")
            self.assertEqual(output["disk"]["actions"]["left"], "panel-toggle control-center system")
            self.assertEqual(output["download"]["visualization"], "none")
            self.assertEqual(output["download"]["stat"], "net_rx")
            self.assertEqual(output["upload"]["visualization"], "none")
            self.assertEqual(output["upload"]["stat"], "net_tx")
            self.assertEqual(output["network"], {"show_label": False, "vpn_status": "both"})
            self.assertEqual(output["inlineVolume"], "aragao/dms-toolbar:volume")
            self.assertEqual(output["recorder"], "aragao/dms-toolbar:recorder")
            self.assertEqual(output["plugins"], ["aragao/dms-toolbar"])
            self.assertEqual(output["bluetooth"], {"hide_when_adapter_off": True})
            self.assertEqual(output["privacy"], {"hide_inactive": True})
            self.assertEqual(output["panel"]["launcher_placement"], "floating")
            self.assertEqual(output["panel"]["control_center_placement"], "floating")
            self.assertEqual(output["panel"]["control_center_position"], "auto")
            self.assertTrue(output["panel"]["open_near_click_control_center"])
            self.assertEqual(output["notification"], "top_center")

    @unittest.skipIf(os.environ.get("NOCTALIA_TOOLBAR_LUAU_ONLY") == "1", "Luau-only sandbox check")
    def test_bar_font_is_noto_sans_medium(self):
        settings = pathlib.Path(__file__).with_name("noctalia-settings.nix")
        lock = json.loads(settings.parents[2].joinpath("flake.lock").read_text())
        locked = lock["nodes"][lock["nodes"]["root"]["inputs"]["nixpkgs"]]["locked"]
        nixpkgs = f"github:{locked['owner']}/{locked['repo']}/{locked['rev']}"
        expression = r'''
let
  lib = (builtins.getFlake __NIXPKGS__).lib;
  cfg = import __SETTINGS__ {
    inherit lib;
    pkgs = { };
    wallpapers = "/unused";
    displays = { dp2 = "DP-2"; };
    personalOnly = false;
    lockScreen = false;
    preview = true;
  };
  planeKeys = [
    "background_opacity"
    "border"
    "border_width"
    "margin_edge"
    "capsule"
    "capsule_fill"
    "capsule_opacity"
    "capsule_radius"
    "capsule_border"
    "capsule_thickness"
    "compositor_blur"
  ];
  monitor = name: cfg.bar.main.monitor.${name};
in {
  fontFamily = cfg.bar.main.font_family;
  fontWeight = cfg.bar.main.font_weight;
  fontScale = cfg.bar.main.font_scale;
  shellFont = cfg.shell.font_family;
  thickness = cfg.bar.main.thickness;
  radius = cfg.bar.main.radius;
  scale = cfg.bar.main.scale;
  widgetSpacing = cfg.bar.main.widget_spacing;
  capsulePadding = cfg.bar.main.capsule_padding;
  position = cfg.bar.main.position;
  backgroundOpacity = cfg.bar.main.background_opacity;
  borderWidth = cfg.bar.main.border_width;
  borderSet = cfg.bar.main ? border;
  marginEdge = cfg.bar.main.margin_edge;
  compositorBlur = cfg.bar.main.compositor_blur;
  shadow = cfg.bar.main.shadow;
  capsule = cfg.bar.main.capsule;
  capsuleFill = cfg.bar.main.capsule_fill;
  capsuleOpacity = cfg.bar.main.capsule_opacity;
  capsuleRadiusSet = cfg.bar.main ? capsule_radius;
  capsuleBorderSet = cfg.bar.main ? capsule_border;
  capsuleThicknessSet = cfg.bar.main ? capsule_thickness;
  start = cfg.bar.main.start;
  center = cfg.bar.main.center;
  end = cfg.bar.main.end;
  members = (builtins.head cfg.bar.main.capsule_group).members;
  portrait = {
    match = (monitor "portrait").match;
    start = (monitor "portrait").start;
    center = (monitor "portrait").center;
    end = (monitor "portrait").end;
    overridesPlane = builtins.any (name: builtins.hasAttr name (monitor "portrait")) planeKeys;
  };
  right = {
    match = (monitor "right").match;
    start = (monitor "right").start;
    center = (monitor "right").center;
    end = (monitor "right").end;
    overridesPlane = builtins.any (name: builtins.hasAttr name (monitor "right")) planeKeys;
  };
  third = {
    match = (monitor "third").match;
    start = (monitor "third").start;
    center = (monitor "third").center;
    end = (monitor "third").end;
    overridesPlane = builtins.any (name: builtins.hasAttr name (monitor "third")) planeKeys;
  };
  cpu = cfg.widget.cpu;
  ram = cfg.widget.ram.type;
  disk = cfg.widget.disk.type;
  download = cfg.widget.download;
  upload = cfg.widget.upload;
}
'''.replace("__NIXPKGS__", json.dumps(nixpkgs)).replace("__SETTINGS__", json.dumps(str(settings)))
        result = subprocess.run(
            [
                "nix",
                "eval",
                "--offline",
                "--impure",
                "--option",
                "allow-import-from-derivation",
                "false",
                "--json",
                "--expr",
                expression,
            ],
            check=True,
            capture_output=True,
            text=True,
        )
        rendered = json.loads(result.stdout)
        primary = [
            "launcher",
            "workspaces",
            "notifications",
            "privacy",
            "cpu",
            "ram",
            "disk",
            "download",
            "upload",
            "recorder",
            "volume",
            "battery",
            "control-center",
            "tray",
            "clock",
            "session",
        ]
        self.assertEqual(
            {
                key: rendered[key]
                for key in (
                    "fontFamily",
                    "fontWeight",
                    "fontScale",
                    "shellFont",
                    "thickness",
                    "radius",
                    "scale",
                    "widgetSpacing",
                    "capsulePadding",
                )
            },
            {
                "fontFamily": "Noto Sans",
                "fontWeight": 500,
                "fontScale": 1,
                "shellFont": "Noto Sans",
                "thickness": 40,
                "radius": 16,
                "scale": 0.825,
                "widgetSpacing": 5,
                "capsulePadding": 4.5,
            },
        )
        self.assertEqual(
            {
                key: rendered[key]
                for key in (
                    "position",
                    "backgroundOpacity",
                    "borderWidth",
                    "borderSet",
                    "marginEdge",
                    "compositorBlur",
                    "shadow",
                    "capsule",
                    "capsuleFill",
                    "capsuleOpacity",
                    "capsuleRadiusSet",
                    "capsuleBorderSet",
                    "capsuleThicknessSet",
                )
            },
            {
                "position": "top",
                "backgroundOpacity": 0,
                "borderWidth": 0,
                "borderSet": False,
                "marginEdge": 10,
                "compositorBlur": False,
                "shadow": False,
                "capsule": False,
                "capsuleFill": "surface_container",
                "capsuleOpacity": 1,
                "capsuleRadiusSet": False,
                "capsuleBorderSet": False,
                "capsuleThicknessSet": True,
            },
        )
        self.assertEqual(rendered["start"], [])
        self.assertEqual(rendered["center"], ["group:console"])
        self.assertEqual(rendered["end"], [])
        self.assertEqual(rendered["members"], primary)
        self.assertNotIn("network", rendered["end"])
        for output in (rendered["portrait"], rendered["right"], rendered["third"]):
            self.assertFalse(output["overridesPlane"])
            self.assertEqual(output["start"], [])
            self.assertEqual(output["center"], ["group:console"])
            self.assertEqual(output["end"], [])
            self.assertNotIn("network", output["end"])
        self.assertEqual(rendered["portrait"]["match"], "DP-2")
        self.assertEqual(rendered["right"]["match"], "DP-4")
        self.assertEqual(rendered["third"]["match"], "Virtual-3")
        self.assertEqual(
            rendered["cpu"],
            {
                "type": "sysmon",
                "capsule_band": "surface_container_high",
                "stat": "cpu_usage",
                "visualization": "none",
                "label_min_width": 28,
            },
        )
        self.assertEqual(rendered["ram"], "aragao/dms-toolbar:ram")
        self.assertEqual(rendered["disk"], "aragao/dms-toolbar:disk")
        self.assertEqual(rendered["download"]["visualization"], "none")
        self.assertEqual(rendered["download"]["stat"], "net_rx")
        self.assertEqual(rendered["upload"]["visualization"], "none")
        self.assertEqual(rendered["upload"]["stat"], "net_tx")


if __name__ == "__main__":
    if len(sys.argv) > 1 and not sys.argv[1].startswith("-"):
        LUAU = sys.argv.pop(1)
    unittest.main()
