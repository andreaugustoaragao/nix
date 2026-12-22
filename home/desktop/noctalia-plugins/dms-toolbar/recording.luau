local M = {}
local phases = { idle = true, starting = true, recording = true, finalizing = true,
    diarizing = true, ready = true, incomplete = true }
local failures = {
    asr_exit = "Speech recognition failed", asr_timeout = "Speech recognition timed out",
    invalid_asr_output = "Speech recognition returned an unusable result",
    incomplete_audio_coverage = "Recording has missing audio",
    recording_owner_lost = "Recorder stopped before completion",
    capture_end_unknown = "Recording ended unexpectedly", turns_failed = "Transcript formatting failed",
    legacy_recording_state = "An older recording needs attention",
}

local function epoch(value)
    if type(value) ~= "string" or string.sub(value, -1) ~= "Z" then return nil end
    local year, month, day, hour, minute, second = string.match(value, "^(%d+)%-(%d+)%-(%d+)T(%d+):(%d+):(%d+)")
    if not year then return nil end
    year, month, day = tonumber(year), tonumber(month), tonumber(day)
    year -= month <= 2 and 1 or 0
    local era = math.floor(year / 400)
    local y = year - era * 400
    local m = month + (month > 2 and -3 or 9)
    local days = era * 146097 + y * 365 + math.floor(y / 4) - math.floor(y / 100)
        + math.floor((153 * m + 2) / 5) + day - 1 - 719468
    return days * 86400 + tonumber(hour) * 3600 + tonumber(minute) * 60 + tonumber(second)
end

local function elapsed(startedAt, now)
    local started = epoch(startedAt)
    if not started then return "Recording" end
    local seconds = math.max(0, math.floor(now - started))
    local hours = math.floor(seconds / 3600)
    local minutes = math.floor(seconds / 60) % 60
    if hours > 0 then return string.format("%d:%02d:%02d", hours, minutes, seconds % 60) end
    return string.format("%02d:%02d", minutes, seconds % 60)
end

M.epoch = epoch
M.elapsed = elapsed

function M.formatShortTimestamp(name, startedAt)
    local ts = epoch(startedAt)
    if not ts and type(name) == "string" then
        local y, mo, d, h, mi, s = string.match(name, "^(%d%d%d%d)(%d%d)(%d%d)%-(%d%d)(%d%d)(%d%d)")
        if y then
            ts = epoch(string.format("%s-%s-%sT%s:%s:%sZ", y, mo, d, h, mi, s))
        end
    end
    if ts and type(os) == "table" and type(os.date) == "function" then
        return os.date("%H:%M", ts)
    end
    if type(name) ~= "string" then return tostring(name or "") end
    local hour, minute = string.match(name, "^%d%d%d%d%d%d%d%d%-(%d%d)(%d%d)%d%d")
    if hour and minute then return hour .. ":" .. minute end
    return name
end

local function trimSpan(s, startPos, endPos)
    while startPos <= endPos do
        local b = string.byte(s, startPos)
        if b ~= 32 and b ~= 9 and b ~= 13 and b ~= 10 then break end
        startPos += 1
    end
    while endPos >= startPos do
        local b = string.byte(s, endPos)
        if b ~= 32 and b ~= 9 and b ~= 13 and b ~= 10 then break end
        endPos -= 1
    end
    return startPos, endPos
end

local function parseLineEntry(line)
    local ts, rest
    if string.byte(line, 1) == 91 then
        ts, rest = string.match(line, "^%[([^%]]+)%]%s*(.*)$")
    end
    local body = rest or line
    local speaker, text
    local colonPos = string.find(body, ":", 1, true)
    if colonPos and colonPos > 1 and colonPos < 64 then
        speaker, text = string.match(body, "^([A-Za-z0-9 _%-]+):%s+(.+)$")
    end
    if not speaker then text = body end
    return {
        raw = line,
        ts = ts,
        speaker = speaker,
        text = text,
    }
end

function M.parseTranscriptLines(raw, filterQuery, maxLines)
    local lines = {}
    if type(raw) ~= "string" or raw == "" then
        return { lines = lines, total = 0, truncated = false }
    end
    local needle = ""
    if type(filterQuery) == "string" and filterQuery ~= "" then
        local ns, ne = trimSpan(filterQuery, 1, #filterQuery)
        if ns <= ne then
            needle = string.lower(string.sub(filterQuery, ns, ne))
        end
    end
    local limit = tonumber(maxLines) or 200
    if limit < 1 then limit = 1 end

    local ringStart = {}
    local ringEnd = {}
    local ringPos = 0
    local total = 0
    local rawLen = #raw
    local pos = 1
    local hasNeedle = needle ~= ""

    while pos <= rawLen do
        local nl = string.find(raw, "\n", pos, true)
        local lineEnd = nl and (nl - 1) or rawLen
        local s, e = trimSpan(raw, pos, lineEnd)
        if s <= e then
            local matched = true
            if hasNeedle then
                local sub = string.sub(raw, s, e)
                matched = string.find(string.lower(sub), needle, 1, true) ~= nil
            end
            if matched then
                total += 1
                ringPos = (ringPos % limit) + 1
                ringStart[ringPos] = s
                ringEnd[ringPos] = e
            end
        end
        if not nl then break end
        pos = nl + 1
    end

    local count = math.min(total, limit)
    if count > 0 then
        local firstSlot = total > limit and ((ringPos % limit) + 1) or 1
        for i = 0, count - 1 do
            local slot = ((firstSlot - 1 + i) % limit) + 1
            local line = string.sub(raw, ringStart[slot], ringEnd[slot])
            table.insert(lines, parseLineEntry(line))
        end
    end

    return {
        lines = lines,
        total = total,
        truncated = total > limit,
    }
end

function M.view(state, now)
    if type(state) ~= "table" or not phases[state.status] then
        return { label = "Rec!", tooltip = "Recorder status is unavailable", color = "error" }
    end
    local phase = state.status
    local finalization = type(state.finalization) == "table" and state.finalization or {}
    local failure = type(state.failure) == "table" and state.failure or {}
    local output = type(state.outputDir) == "string" and string.sub(state.outputDir, 1, 1) == "/" and state.outputDir or nil
    if phase == "incomplete" and state.transcriptReadyWithoutCoverageWarning == true then phase = "ready" end
    if phase == "finalizing" and finalization.stage == "diarizing" then phase = "diarizing" end
    local recording = phase == "recording"
    local canStart = state.canStartRecording == true
    local result = { label = "Rec", tooltip = "Start call recording", color = "on_surface", phase = phase }
    if failure.code ~= "legacy_recording_state" and failure.code ~= "status_unavailable" and (recording or canStart) then
        if phase == "incomplete" and state.salvageable == true and output then
            result.left = { "salvage", output }
        elseif phase == "incomplete" and failure.retryable == true and output then
            result.left = { "retry", output }
        else
            result.left = { recording and "stop" or "start" }
        end
        if not recording then result.right = { "start" } end
    end
    if recording then
        result.label = elapsed(state.startedAt, now)
        result.tooltip = "Recording " .. result.label .. " — click to stop"
        result.color = "error"
    elseif phase == "starting" then
        result.label, result.tooltip = "Starting", "Starting call recording"
    elseif phase == "finalizing" then
        local total = tonumber(finalization.totalWindows) or 0
        local done = tonumber(finalization.completedWindows) or 0
        local progress = total > 0 and string.format(" %d%%", math.clamp(math.floor(done * 100 / total), 0, 100)) or ""
        result.label, result.tooltip = "Finalizing" .. progress, "Finalizing transcript" .. progress
    elseif phase == "diarizing" then
        result.label, result.tooltip = "Speakers", "Identifying call participants"
    elseif phase == "ready" then
        local diarization = type(state.diarization) == "table" and state.diarization or {}
        result.tooltip = diarization.status == "ready" and "Speaker-labeled transcript ready" or "Transcript ready"
        if diarization.status == "partial" then result.tooltip ..= "; uncertain speakers are marked Unknown speaker" end
    elseif phase == "incomplete" then
        result.label = "Rec!"
        result.color = "error"
        result.tooltip = failures[failure.code] or "Recording could not be completed"
    end
    local warnings = {}
    for _, issue in ipairs(type(state.captureIssues) == "table" and state.captureIssues or {}) do
        if issue.side == "call" or issue.side == "mic" then table.insert(warnings, issue.side .. " capture interrupted") end
    end
    if type(state.routingWarning) == "string" and state.routingWarning ~= "" then
        table.insert(warnings, state.routingWarning == "browser_stream_missing" and "No browser audio stream detected" or "Browser audio routing warning")
    end
    if type(state.micSourceWarning) == "string" and state.micSourceWarning ~= "" then table.insert(warnings, "Microphone source warning") end
    local coverage = type(state.coverage) == "table" and state.coverage or {}
    if coverage.acceptedMinorGaps and not state.transcriptReadyWithoutCoverageWarning then table.insert(warnings, "Brief audio gaps; some speech may be missing") end
    for side, info in pairs(type(coverage.sides) == "table" and coverage.sides or {}) do
        local shortfall = type(info) == "table" and tonumber(info.sampleClockShortfallMs) or nil
        if shortfall and shortfall > 0 then table.insert(warnings, string.format("%s: %.1f s unverified audio time; position unknown", side, shortfall / 1000)) end
    end
    if #warnings > 0 then
        result.tooltip ..= "\n" .. table.concat(warnings, "\n")
        if recording then result.label ..= " !" end
    end
    result.warnings = warnings
    if result.left then
        local action = result.left[1]
        if action == "salvage" then result.tooltip ..= "\nClick to recover retained audio as a partial transcript"
        elseif action == "retry" then result.tooltip ..= "\nClick to retry transcription"
        elseif action == "start" then result.tooltip ..= "\nClick to start another recording" end
    end
    if result.right then result.tooltip ..= "\nRight-click to start a new recording" end
    if phase == "incomplete" and type(state.source) == "table" and state.source.transcript then
        result.tooltip ..= "\nA partial transcript is available"
    end
    if failure.code == "legacy_recording_state" then result.left, result.right = nil, nil end
    return result
end

return M
