local recording = require("./recording.luau")
local snapshot = noctalia.state.get("recorderState")
local state = type(snapshot) == "table" and snapshot.state or nil
local busy = false
local commandError = nil
local commandErrorAction = nil
local commandErrorRecordingId = nil
local view = recording.view(nil, 0)

local function render()
    view = recording.view(state, noctalia.nowMs() / 1000)
    barWidget.setGlyph("microphone")
    barWidget.setText(busy and "Updating" or view.label)
    barWidget.setColor(commandError and "error" or view.color)
    barWidget.setGlyphColor(commandError and "error" or view.color)
    barWidget.setTooltip((commandError or view.tooltip) .. "\nClick for panel · Right-click for quick start/stop")
end

local function requestRefresh()
    noctalia.state.set("recorderRefresh", (noctalia.state.get("recorderRefresh") or 0) + 1)
end

local function applySnapshot(nextSnapshot)
    state = type(nextSnapshot) == "table" and nextSnapshot.state or nil
    if commandErrorAction == "stop" and type(state) == "table"
        and (state.status == "ready" or state.status == "incomplete")
        and (commandErrorRecordingId == nil or state.recordingId == commandErrorRecordingId)
    then
        commandError = nil
        commandErrorAction = nil
        commandErrorRecordingId = nil
    end
    render()
end

local function execute(action)
    if busy or not action then return end
    local argv = { "noctalia-record-call" }
    for _, value in ipairs(action) do table.insert(argv, value) end
    local actionName = action[1]
    local actionRecordingId = type(state) == "table" and state.recordingId or nil
    busy = true
    commandError = nil
    commandErrorAction = nil
    commandErrorRecordingId = nil
    render()
    local accepted = noctalia.runAsync(argv, function(result)
        busy = false
        if result.exitCode ~= 0 then
            commandError = "Recorder command failed: " .. string.sub(result.stderr or "", 1, 250)
            commandErrorAction = actionName
            commandErrorRecordingId = actionRecordingId
        end
        requestRefresh()
        render()
    end)
    if not accepted then busy = false; commandError = "Could not run recorder command"; render() end
end

function onClick()
    noctalia.togglePanel("aragao/dms-toolbar:recorder-panel")
end
function onRightClick()
    if type(state) == "table" and state.status == "recording" then
        execute(view.left)
    else
        execute(view.right or view.left)
    end
end
function onIpc(event) if event == "refresh" then requestRefresh() end end
function update()
    if type(state) == "table" and state.status == "recording" then
        render()
    end
end

noctalia.setUpdateInterval(1000)
noctalia.state.watch("recorderState", applySnapshot)
noctalia.state.set("recorderSubscribed", true)
render()
