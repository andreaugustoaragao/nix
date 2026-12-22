local recording = require("./recording.luau")

local PANEL_ID = "aragao/dms-toolbar:recorder-panel"
local MAX_SCAN_DIRS = 6
local MAX_RECENT_CALLS = 4
local MAX_TRANSCRIPT_LINES = 200

local isOpen = false
local state = nil
local busy = false
local commandError = nil
local commandErrorAction = nil
local commandErrorRecordingId = nil
local copyFeedback = nil
local confirmCancel = false
local autoScroll = true
local filterQuery = ""

local selectedDir = nil
local recentCalls = {}
local backgroundJobs = {}
local manifestCache = {}
local bgStatusCache = {}
local bgStatusInFlight = {}
local lastDirScanMs = 0
local DIR_SCAN_INTERVAL_MS = 2000

local loadedPath = nil
local loadedSig = nil
local loadingPath = nil
local loadingSig = nil
local rawTranscript = ""
local cachedParsedRaw = nil
local cachedParsedFilter = nil
local cachedParsed = { lines = {}, total = 0, truncated = false }
local transcriptSourceLabel = nil
local transcriptErr = nil
local scrollRev = 0

local fetchBgStatusAsync
local render
local function parentDir(path)
    if type(path) ~= "string" then return nil end
    local trimmed = string.gsub(path, "/+$", "")
    local parent = string.match(trimmed, "^(.+)/[^/]+$")
    return parent
end

local function baseName(path)
    if type(path) ~= "string" then return "" end
    local trimmed = string.gsub(path, "/+$", "")
    return string.match(trimmed, "([^/]+)$") or trimmed
end

local function recordingsRoot()
    if type(state) == "table" and type(state.outputDir) == "string" and state.outputDir ~= "" then
        local p = parentDir(state.outputDir)
        if p and p ~= "" then return p end
    end
    return "~/recordings/calls"
end

local function decodeJsonFile(path)
    local raw = noctalia.readFile(path)
    if type(raw) ~= "string" or raw == "" then return nil end
    local ok, decoded = pcall(noctalia.json.decode, raw)
    if ok and type(decoded) == "table" then return decoded end
    return nil
end

local function isProcessing(manifest, st)
    if type(manifest) ~= "table" then return false end
    if manifest.status == "finalizing" or manifest.status == "diarizing" then return true end
    if type(st) == "table" and type(st.diarization) == "table" and st.diarization.status == "running" then
        return true
    end
    return false
end

local function effectiveTargetDir()
    if type(selectedDir) == "string" and selectedDir ~= "" then
        return selectedDir
    end
    if type(state) == "table" and type(state.outputDir) == "string" and state.outputDir ~= "" then
        return state.outputDir
    end
    if #recentCalls > 0 then
        return recentCalls[1].dir
    end
    return nil
end

local function pickTranscriptFile(dir, diarStatus)
    local _ = diarStatus
    if type(dir) ~= "string" or dir == "" then return nil, nil end
    local diarPath = dir .. "/transcript.diarized.turns.txt"
    local diarInfo = noctalia.fileInfo(diarPath)
    if diarInfo and (tonumber(diarInfo.size) or 0) > 0 then
        return diarPath, "Diarized"
    end
    local livePath = dir .. "/transcript.txt"
    if noctalia.fileExists(livePath) then
        return livePath, "Live"
    end
    return nil, nil
end

local function readManifestCached(dir)
    local path = dir .. "/recording.json"
    local info = noctalia.fileInfo(path)
    if not info then return nil end
    local sig = tostring(info.mtime or 0) .. ":" .. tostring(info.size or 0)
    local cached = manifestCache[dir]
    if cached and cached.sig == sig then
        return cached.data
    end
    local decoded = decodeJsonFile(path)
    manifestCache[dir] = { sig = sig, data = decoded }
    return decoded
end

local function fetchBgStatusAsync(dir, nowMs)
    if bgStatusInFlight[dir] then return end
    local cached = bgStatusCache[dir]
    if cached and (nowMs - (cached.atMs or 0)) < DIR_SCAN_INTERVAL_MS then
        return
    end
    bgStatusInFlight[dir] = true
    local accepted = noctalia.runAsync({ "noctalia-record-call", "status", "--json", dir }, function(result)
        bgStatusInFlight[dir] = nil
        local ok, decoded = false, nil
        if result.exitCode == 0 and not result.timedOut and not result.stdoutTruncated then
            ok, decoded = pcall(noctalia.json.decode, result.stdout or "")
        end
        if ok and type(decoded) == "table" then
            bgStatusCache[dir] = { atMs = noctalia.nowMs(), data = decoded }
            if isOpen then
                render()
            end
        end
    end)
    if not accepted then
        bgStatusInFlight[dir] = nil
    end
end

render = function()
    if not isOpen then return end
    local now = noctalia.nowMs() / 1000
    local view = recording.view(state, now)
    local currentPhase = view.phase or "idle"
    local isRecording = type(state) == "table" and state.status == "recording"
    local canStart = type(state) == "table" and state.canStartRecording == true
    local targetDir = effectiveTargetDir()
    local targetStartedAt = nil
    for _, call in ipairs(recentCalls) do
        if call.dir == targetDir then targetStartedAt = call.startedAt; break end
    end
    if not targetStartedAt and type(state) == "table" and state.outputDir == targetDir then
        targetStartedAt = state.startedAt
    end
    local targetName = targetDir and recording.formatShortTimestamp(baseName(targetDir), targetStartedAt) or nil

    local headerRight = {
        ui.button({
            text = "Close",
            variant = "ghost",
            controlSize = "sm",
            onClick = "onCloseClicked",
        }),
    }

    local header = ui.row({ gap = 8, align = "center", justify = "space_between" }, {
        ui.row({ gap = 8, align = "center" }, {
            ui.glyph({
                name = "microphone",
                size = 16,
                color = commandError and "error" or view.color,
            }),
            ui.label({
                text = busy and "Updating..." or view.label,
                fontWeight = "bold",
                fontSize = 15,
                color = commandError and "error" or view.color,
            }),
            ui.label({
                text = isRecording and "Recording" or (currentPhase ~= "idle" and currentPhase or "Ready"),
                fontSize = 12,
                color = "on_surface_variant",
            }),
        }),
        ui.row({ gap = 4, align = "center" }, headerRight),
    })

    local actionButtons = {}
    if isRecording then
        table.insert(actionButtons, ui.button({
            text = "Finish",
            glyph = "player-stop",
            variant = "destructive",
            controlSize = "sm",
            enabled = not busy,
            onClick = "onStopClicked",
        }))
        table.insert(actionButtons, ui.button({
            text = "Re-route",
            glyph = "arrows-shuffle",
            variant = "outline",
            controlSize = "sm",
            enabled = not busy,
            onClick = "onRouteClicked",
        }))
    elseif view.left and (view.left[1] == "salvage" or view.left[1] == "retry") then
        local isSalvage = view.left[1] == "salvage"
        table.insert(actionButtons, ui.button({
            text = isSalvage and "Recover Audio" or "Retry Transcription",
            glyph = "refresh",
            variant = "primary",
            controlSize = "sm",
            enabled = not busy,
            onClick = "onRecoveryClicked",
        }))
    end
    if isRecording or currentPhase == "starting" then
        if confirmCancel then
            table.insert(actionButtons, ui.button({
                text = "Confirm Cancel",
                glyph = "trash",
                variant = "destructive",
                controlSize = "sm",
                enabled = not busy,
                onClick = "onConfirmCancelClicked",
            }))
            table.insert(actionButtons, ui.button({
                text = "Keep",
                variant = "ghost",
                controlSize = "sm",
                enabled = not busy,
                onClick = "onAbortCancelClicked",
            }))
        else
            table.insert(actionButtons, ui.button({
                text = "Cancel",
                glyph = "trash",
                variant = "ghost",
                controlSize = "sm",
                enabled = not busy,
                onClick = "onCancelClicked",
            }))
        end
    end
    if canStart then
        table.insert(actionButtons, ui.button({
            text = isRecording and "Start" or "Start New Recording",
            glyph = "player-record",
            variant = (currentPhase == "idle" or currentPhase == "ready") and "primary" or "secondary",
            controlSize = "sm",
            enabled = not busy,
            onClick = "onStartClicked",
        }))
    end

    local children = {
        header,
        ui.row({ gap = 8, align = "center" }, actionButtons),
    }

    if commandError then
        table.insert(children, ui.row({ padding = 8, radius = 8, fill = "error_container" }, {
            ui.label({ text = commandError, fontSize = 12, color = "on_error_container" }),
        }))
    end

    if type(view.warnings) == "table" and #view.warnings > 0 then
        table.insert(children, ui.column({ gap = 2, padding = 8, radius = 8, fill = "surface_container" }, {
            ui.label({
                text = table.concat(view.warnings, " · "),
                fontSize = 11,
                color = "error",
            }),
        }))
    end

    if #backgroundJobs > 0 then
        local jobRows = {
            ui.label({
                text = "Background processing",
                fontSize = 11,
                fontWeight = "semibold",
                color = "on_surface_variant",
            }),
        }
        for _, job in ipairs(backgroundJobs) do
            local labelText = recording.formatShortTimestamp(job.name, job.startedAt) .. " · " .. job.stageLabel
            if job.elapsedSec and job.elapsedSec >= 0 then
                labelText ..= string.format(" (%ds)", math.floor(job.elapsedSec))
            end
            local rowChildren = {
                ui.row({ gap = 8, align = "center", justify = "space_between" }, {
                    ui.label({ text = labelText, fontSize = 12, color = "on_surface" }),
                    ui.button({
                        text = "View",
                        variant = "ghost",
                        controlSize = "sm",
                        onClick = "onSelectCall_" .. job.slot,
                    }),
                }),
            }
            if job.progress then
                table.insert(rowChildren, ui.progress({ progress = job.progress, height = 4, radius = 2 }))
            end
            table.insert(jobRows, ui.column({ gap = 4 }, rowChildren))
        end
        table.insert(children, ui.column({ gap = 6, padding = 8, radius = 8, fill = "surface_container" }, jobRows))
    end

    if #recentCalls > 0 then
        local recentButtons = {
            ui.label({
                text = "Recent",
                fontSize = 11,
                fontWeight = "semibold",
                color = "on_surface_variant",
            }),
        }
        for idx, call in ipairs(recentCalls) do
            local label = recording.formatShortTimestamp(call.name, call.startedAt)
            if call.status == "recording" then
                label ..= " ●"
            elseif call.processing then
                label ..= " ⋯"
            end
            table.insert(recentButtons, ui.button({
                text = label,
                variant = (targetDir == call.dir) and "primary" or "outline",
                controlSize = "sm",
                onClick = "onSelectRecent_" .. idx,
            }))
        end
        table.insert(children, ui.row({ gap = 6, align = "center" }, recentButtons))
    end

    if cachedParsedRaw ~= rawTranscript or cachedParsedFilter ~= filterQuery then
        cachedParsed = recording.parseTranscriptLines(rawTranscript, filterQuery, MAX_TRANSCRIPT_LINES)
        cachedParsedRaw = rawTranscript
        cachedParsedFilter = filterQuery
    end
    local parsed = cachedParsed
    local transcriptHeaderLeft = {
        ui.label({
            text = "Transcript" .. (targetName and (" · " .. targetName) or "") .. (transcriptSourceLabel and (" (" .. transcriptSourceLabel .. ")") or ""),
            fontSize = 12,
            fontWeight = "semibold",
            color = "on_surface_variant",
        }),
    }
    local transcriptHeaderRight = {
        ui.label({ text = "Auto-scroll", fontSize = 11, color = "on_surface_variant" }),
        ui.toggle({ checked = autoScroll, onChange = "onAutoScrollChanged" }),
        ui.button({
            text = copyFeedback or "Copy",
            glyph = "copy",
            variant = "ghost",
            controlSize = "sm",
            enabled = rawTranscript ~= "",
            onClick = "onCopyClicked",
        }),
    }
    table.insert(children, ui.row({ gap = 6, align = "center", justify = "space_between" }, {
        ui.row({ gap = 6, align = "center" }, transcriptHeaderLeft),
        ui.row({ gap = 6, align = "center" }, transcriptHeaderRight),
    }))

    table.insert(children, ui.input({
        key = "transcript-filter",
        value = filterQuery,
        placeholder = "Filter transcript...",
        controlSize = "sm",
        onChange = "onFilterChanged",
    }))

    local lineNodes = {}
    if transcriptErr then
        table.insert(lineNodes, ui.label({ text = transcriptErr, fontSize = 12, color = "error" }))
    elseif #parsed.lines == 0 then
        local emptyText = filterQuery ~= "" and "No matching transcript lines." or (isRecording and "Listening for speech..." or "No transcript available yet.")
        table.insert(lineNodes, ui.label({ text = emptyText, fontSize = 12, color = "on_surface_variant" }))
    else
        if parsed.truncated then
            table.insert(lineNodes, ui.label({
                text = string.format("Showing latest %d of %d lines", #parsed.lines, parsed.total),
                fontSize = 11,
                color = "on_surface_variant",
            }))
        end
        for _, entry in ipairs(parsed.lines) do
            if entry.speaker then
                table.insert(lineNodes, ui.row({ gap = 6, align = "start" }, {
                    ui.label({
                        text = entry.speaker .. ":",
                        fontSize = 12,
                        fontWeight = "semibold",
                        color = "primary",
                    }),
                    ui.label({
                        text = entry.text,
                        fontSize = 12,
                        color = "on_surface",
                        flexGrow = 1,
                    }),
                }))
            else
                table.insert(lineNodes, ui.label({
                    text = entry.text,
                    fontSize = 12,
                    color = "on_surface",
                }))
            end
        end
    end

    table.insert(children, ui.scroll({
        gap = 4,
        padding = 8,
        radius = 8,
        fill = "surface_container",
        height = 380,
        stickToBottom = autoScroll,
        scrollToBottomRev = autoScroll and scrollRev or nil,
    }, lineNodes))

    panel.render(ui.column({ gap = 10, padding = 12 }, children))
end

local function refreshDirectoriesAndTranscript(forceScan)
    if not isOpen then return end
    local nowMs = noctalia.nowMs()
    local now = nowMs / 1000
    if forceScan or lastDirScanMs == 0 or (nowMs - lastDirScanMs) >= DIR_SCAN_INTERVAL_MS then
        lastDirScanMs = nowMs
        local root = recordingsRoot()
        local names = noctalia.listDir(root)
        recentCalls = {}
        backgroundJobs = {}
        if type(names) == "table" then
            table.sort(names, function(a, b) return a > b end)
            local scanned = 0
            for _, name in ipairs(names) do
                if scanned >= MAX_SCAN_DIRS then break end
                if string.match(name, "^%d%d%d%d%d%d%d%d%-%d%d%d%d%d%d") then
                    local dir = root .. "/" .. name
                    local manifest = readManifestCached(dir)
                    if manifest then
                        scanned += 1
                        local summary = nil
                        if type(state) == "table" and state.outputDir == dir then
                            summary = state
                        elseif manifest.status == "finalizing" or manifest.status == "diarizing" then
                            local cached = bgStatusCache[dir]
                            summary = cached and cached.data or nil
                            fetchBgStatusAsync(dir, nowMs)
                        end
                        local diar = type(summary) == "table" and type(summary.diarization) == "table" and summary.diarization or {}
                        local fin = type(summary) == "table" and type(summary.finalization) == "table" and summary.finalization
                            or (type(manifest.finalization) == "table" and manifest.finalization or {})
                        local proc = isProcessing(manifest, summary)
                        local item = {
                            dir = dir,
                            name = name,
                            startedAt = manifest.startedAt,
                            status = manifest.status,
                            processing = proc,
                            diarStatus = diar.status,
                        }
                        if #recentCalls < MAX_RECENT_CALLS then
                            table.insert(recentCalls, item)
                        end
                        if proc then
                            local stage = fin.stage or manifest.status
                            local stageLabel = "Finalizing"
                            local progress = nil
                            local elapsedSec = nil
                            if diar.status == "running" or stage == "diarizing" then
                                stageLabel = "Identifying speakers"
                                local started = recording.epoch(diar.startedAt)
                                if started then elapsedSec = math.max(0, now - started) end
                            elseif stage == "transcribing" then
                                stageLabel = "Transcribing"
                            end
                            local totalW = tonumber(fin.totalWindows) or 0
                            local doneW = tonumber(fin.completedWindows) or 0
                            if totalW > 0 then
                                progress = math.clamp(doneW / totalW, 0, 1)
                            end
                            table.insert(backgroundJobs, {
                                slot = #backgroundJobs + 1,
                                dir = dir,
                                name = name,
                                startedAt = manifest.startedAt,
                                stageLabel = stageLabel,
                                progress = progress,
                                elapsedSec = elapsedSec,
                            })
                        end
                    end
                end
            end
        end
    else
        -- Keep elapsed seconds ticking on already-discovered background jobs.
        for _, job in ipairs(backgroundJobs) do
            local summary = (type(state) == "table" and state.outputDir == job.dir) and state
                or (bgStatusCache[job.dir] and bgStatusCache[job.dir].data or nil)
            local diar = type(summary) == "table" and type(summary.diarization) == "table" and summary.diarization or {}
            local fin = type(summary) == "table" and type(summary.finalization) == "table" and summary.finalization or {}
            if diar.status == "running" or fin.stage == "diarizing" then
                job.stageLabel = "Identifying speakers"
                local started = recording.epoch(diar.startedAt)
                if started then job.elapsedSec = math.max(0, now - started) end
            end
            local totalW = tonumber(fin.totalWindows) or 0
            local doneW = tonumber(fin.completedWindows) or 0
            if totalW > 0 then
                job.progress = math.clamp(doneW / totalW, 0, 1)
            end
        end
    end

    local targetDir = effectiveTargetDir()
    if not targetDir then
        loadedPath, loadedSig, rawTranscript, transcriptSourceLabel, transcriptErr = nil, nil, "", nil, nil
        return
    end

    local diarStatus = nil
    for _, call in ipairs(recentCalls) do
        if call.dir == targetDir then
            diarStatus = call.diarStatus
            break
        end
    end
    if not diarStatus and type(state) == "table" and state.outputDir == targetDir and type(state.diarization) == "table" then
        diarStatus = state.diarization.status
    end

    local path, sourceLabel = pickTranscriptFile(targetDir, diarStatus)
    if not path then
        loadedPath, loadedSig, rawTranscript, transcriptSourceLabel, transcriptErr = nil, nil, "", nil, nil
        return
    end

    local info = noctalia.fileInfo(path)
    if not info then return end
    local sig = tostring(info.mtime or 0) .. ":" .. tostring(info.size or 0)
    if loadedPath == path and loadedSig == sig and transcriptSourceLabel == sourceLabel then
        return
    end
    if loadingPath == path and loadingSig == sig then
        return
    end

    loadingPath, loadingSig = path, sig
    transcriptSourceLabel = sourceLabel
    local accepted = noctalia.readFileAsync(path, function(contents, err)
        if loadingPath ~= path or loadingSig ~= sig then return end
        loadingPath, loadingSig = nil, nil
        if err then
            transcriptErr = "Could not read transcript"
        else
            loadedPath, loadedSig = path, sig
            rawTranscript = contents or ""
            transcriptErr = nil
            if autoScroll then scrollRev += 1 end
        end
        render()
    end)
    if not accepted then
        loadingPath, loadingSig = nil, nil
    end
end

local function requestRefresh()
    noctalia.state.set("recorderRefresh", (noctalia.state.get("recorderRefresh") or 0) + 1)
end

local function execute(action)
    if busy or not action then return end
    local argv = { "noctalia-record-call" }
    for _, value in ipairs(action) do table.insert(argv, value) end
    local actionName = action[1]
    local actionRecordingId = type(state) == "table" and state.recordingId or nil
    busy = true
    commandError = nil
    commandErrorAction = actionName
    commandErrorRecordingId = actionRecordingId
    if actionName == "start" then
        selectedDir = nil
    end
    render()
    local accepted = noctalia.runAsync(argv, function(result)
        busy = false
        if result.exitCode ~= 0 then
            commandError = "Recorder command failed: " .. string.sub(result.stderr or "", 1, 250)
            commandErrorAction = actionName
            commandErrorRecordingId = actionRecordingId
        else
            commandError = nil
            commandErrorAction = nil
            commandErrorRecordingId = nil
        end
        requestRefresh()
        refreshDirectoriesAndTranscript()
        render()
    end)
    if not accepted then
        busy = false
        commandError = "Could not run recorder command"
        render()
    end
end

local function selectCallDir(dir)
    if not dir then return end
    selectedDir = dir
    loadedPath, loadedSig, loadingPath, loadingSig = nil, nil, nil, nil
    rawTranscript = ""
    refreshDirectoriesAndTranscript()
    render()
end

local function selectCallSlot(i)
    local job = backgroundJobs[i]
    if job then selectCallDir(job.dir) end
end
local function selectRecentSlot(i)
    local call = recentCalls[i]
    if call then selectCallDir(call.dir) end
end

function onSelectCall_1() selectCallSlot(1) end
function onSelectCall_2() selectCallSlot(2) end
function onSelectCall_3() selectCallSlot(3) end
function onSelectCall_4() selectCallSlot(4) end
function onSelectCall_5() selectCallSlot(5) end
function onSelectCall_6() selectCallSlot(6) end

function onSelectRecent_1() selectRecentSlot(1) end
function onSelectRecent_2() selectRecentSlot(2) end
function onSelectRecent_3() selectRecentSlot(3) end
function onSelectRecent_4() selectRecentSlot(4) end

function onCloseClicked() panel.close() end
function onStopClicked() confirmCancel = false; execute({ "stop" }) end
function onCancelClicked() confirmCancel = true; render() end
function onAbortCancelClicked() confirmCancel = false; render() end
function onConfirmCancelClicked()
    confirmCancel = false
    local canceledDir = type(state) == "table" and state.outputDir or nil
    if selectedDir and canceledDir and selectedDir == canceledDir then
        selectedDir = nil
        loadedPath, loadedSig, loadingPath, loadingSig = nil, nil, nil, nil
        rawTranscript = ""
    end
    execute({ "cancel" })
end
function onStartClicked() confirmCancel = false; execute({ "start" }) end
function onRouteClicked() execute({ "route" }) end
function onRecoveryClicked()
    local view = recording.view(state, noctalia.nowMs() / 1000)
    if view.left and (view.left[1] == "salvage" or view.left[1] == "retry") then
        execute(view.left)
    end
end
function onCopyClicked()
    if rawTranscript ~= "" then
        if noctalia.copyToClipboard(rawTranscript, "text/plain") then
            copyFeedback = "Copied"
            render()
        end
    end
end
function onAutoScrollChanged(checked)
    autoScroll = checked == true
    if autoScroll then scrollRev += 1 end
    render()
end
function onFilterChanged(text)
    filterQuery = type(text) == "string" and text or ""
    render()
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
    if isOpen then
        refreshDirectoriesAndTranscript(true)
        render()
    end
end

function onOpen()
    isOpen = true
    copyFeedback = nil
    confirmCancel = false
    local snapshot = noctalia.state.get("recorderState")
    state = type(snapshot) == "table" and snapshot.state or nil
    noctalia.state.set("recorderSubscribed", true)
    panel.setWantsSecondTicks(true)
    refreshDirectoriesAndTranscript(true)
    render()
end

function onClose()
    isOpen = false
    confirmCancel = false
    panel.setWantsSecondTicks(false)
end

function update()
    if not isOpen then return end
    if copyFeedback then copyFeedback = nil end
    refreshDirectoriesAndTranscript()
    render()
end

noctalia.state.watch("recorderState", applySnapshot)
noctalia.state.set("recorderSubscribed", true)
