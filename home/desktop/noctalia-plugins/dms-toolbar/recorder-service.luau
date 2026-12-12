local ACTIVE_POLL_MS = 2000
local IDLE_POLL_MS = 10000

local state = nil
local polling = false
local refreshQueued = false
local lastPoll = 0
local seq = 0

local function isActive(value)
    if type(value) ~= "table" then return false end
    local s = value.status
    return s == "starting" or s == "recording" or s == "finalizing" or s == "diarizing"
end

local poll

local function publish(nextState)
    polling = false
    state = nextState
    seq += 1
    noctalia.state.set("recorderState", { state = state, seq = seq })
    if refreshQueued and noctalia.state.get("recorderSubscribed") then
        refreshQueued = false
        poll()
    else
        refreshQueued = false
    end
end

poll = function(explicit)
    if not noctalia.state.get("recorderSubscribed") then
        refreshQueued = false
        return
    end
    if polling then
        if explicit then refreshQueued = true end
        return
    end
    polling = true
    lastPoll = noctalia.nowMs()
    local accepted = noctalia.runAsync({ "noctalia-record-call", "status", "--json" }, function(result)
        local ok, decoded = false, nil
        if result.exitCode == 0 and not result.timedOut and not result.stdoutTruncated then
            ok, decoded = pcall(noctalia.json.decode, result.stdout or "")
        end
        publish(ok and type(decoded) == "table" and decoded or nil)
    end)
    if not accepted then
        publish(nil)
    end
end
noctalia.state.watch("recorderSubscribed", function(subscribed)
    if subscribed then poll() end
end)

noctalia.state.watch("recorderRefresh", function()
    poll(true)
end)

function onIpc(event)
    if event == "refresh" then
        poll(true)
    end
end

function update()
    if polling or not noctalia.state.get("recorderSubscribed") then return end
    local interval = isActive(state) and ACTIVE_POLL_MS or IDLE_POLL_MS
    if noctalia.nowMs() - lastPoll >= interval then
        poll()
    end
end

noctalia.setUpdateInterval(ACTIVE_POLL_MS)
if noctalia.state.get("recorderSubscribed") then
    poll()
end
