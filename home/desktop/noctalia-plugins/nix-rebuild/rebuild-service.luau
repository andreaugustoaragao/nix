local ACTIVE_POLL_MS = 2000
local IDLE_POLL_MS = 15000

local state = nil
local polling = false
local refreshQueued = false
local lastPoll = 0
local seq = 0

local poll

local function publish(nextState)
    polling = false
    state = nextState
    seq += 1
    noctalia.state.set("rebuildState", { state = state, seq = seq })
    if refreshQueued then
        refreshQueued = false
        poll()
    end
end

poll = function(explicit)
    if polling then
        if explicit then refreshQueued = true end
        return
    end
    polling = true
    lastPoll = noctalia.nowMs()
    local accepted = noctalia.runAsync({ "noctalia-nix-rebuild", "status" }, function(result)
        local ok, decoded = false, nil
        if result.exitCode == 0 and not result.timedOut and not result.stdoutTruncated then
            ok, decoded = pcall(noctalia.json.decode, result.stdout or "")
        end
        publish((result.exitCode == 0 and ok and type(decoded) == "table") and decoded or nil)
    end)
    if not accepted then
        publish(nil)
    end
end

noctalia.state.watch("rebuildRefresh", function()
    poll(true)
end)

function onIpc(event)
    if event == "refresh" then
        poll(true)
    end
end

function update()
    if polling then return end
    local interval = (type(state) == "table" and state.busy == true) and ACTIVE_POLL_MS or IDLE_POLL_MS
    if noctalia.nowMs() - lastPoll >= interval then
        poll()
    end
end

noctalia.setUpdateInterval(ACTIVE_POLL_MS)
poll()
