local recording = require("./recording")
local epoch = 1794189600 -- 2026-11-09T02:00:00Z
local function view(state, seconds)
    return recording.view(state, epoch + (seconds or 0))
end
local function state(phase)
    return { status = phase, canStartRecording = true, startedAt = "2026-11-09T02:00:00.000Z" }
end

assert(view(nil).left == nil)
assert(view({ status = "unknown", canStartRecording = true }).left == nil)
assert(view(state("idle")).left[1] == "start")
local active = view(state("recording"), 3661)
assert(active.label == "1:01:01", active.label)
assert(active.left[1] == "stop" and active.right == nil)
assert(view(state("recording"), -1).label == "00:00")
local starting = state("starting")
starting.canStartRecording = false
assert(view(starting).left == nil)
local finalizing = state("finalizing")
finalizing.canStartRecording = false
finalizing.finalization = { completedWindows = 2, totalWindows = 5 }
assert(view(finalizing).label == "Finalizing 40%")
assert(view(finalizing).left == nil)
finalizing.finalization.stage = "diarizing"
finalizing.canStartRecording = true
assert(view(finalizing).phase == "diarizing" and view(finalizing).left[1] == "start")
local failed = state("incomplete")
failed.outputDir = "/tmp/meeting with 'quotes' and $(literal)"
failed.failure = { code = "asr_exit", retryable = true }
assert(view(failed).left[1] == "retry")
assert(view(failed).left[2] == failed.outputDir)
assert(view(failed).right[1] == "start")
failed.salvageable = true
assert(view(failed).left[1] == "salvage")
failed.failure.code = "legacy_recording_state"
assert(view(failed).left == nil and view(failed).right == nil)
failed.failure.code = "status_unavailable"
assert(view(failed).left == nil)
failed.failure.code = "incomplete_audio_coverage"
failed.transcriptReadyWithoutCoverageWarning = true
assert(view(failed).phase == "ready" and view(failed).left[1] == "start")
local warning = state("recording")
warning.captureIssues = { { side = "call" } }
warning.routingWarning = "browser_stream_missing"
warning.micSourceWarning = "source_missing"
warning.coverage = { sides = { call = { sampleClockShortfallMs = 1500 } } }
local warned = view(warning, 12)
assert(warned.label == "00:12 !")
assert(string.find(warned.tooltip, "No browser audio", 1, true))
assert(string.find(warned.tooltip, "1.5 s unverified", 1, true))
assert(string.find(warned.tooltip, "Microphone source warning", 1, true))
assert(type(warned.warnings) == "table" and #warned.warnings == 4)

-- Helper tests: formatShortTimestamp & parseTranscriptLines
assert(recording.formatShortTimestamp("20261222-180756") == os.date("%H:%M", recording.epoch("2026-12-22T18:07:56Z")))
assert(recording.formatShortTimestamp("20261222-093001-transcribed") == os.date("%H:%M", recording.epoch("2026-12-22T09:30:01Z")))
assert(recording.formatShortTimestamp("custom-name", "2026-12-22T18:07:56Z") == os.date("%H:%M", recording.epoch("2026-12-22T18:07:56Z")))
assert(recording.formatShortTimestamp("custom-name") == "custom-name")
local parsed = recording.parseTranscriptLines(
    "[00:01] Speaker 1: Hello world\n\nYou: Hi there\nPlain line\n",
    "",
    10
)
assert(parsed.total == 3 and not parsed.truncated)
assert(parsed.lines[1].speaker == "Speaker 1" and parsed.lines[1].text == "Hello world")
assert(parsed.lines[2].speaker == "You" and parsed.lines[2].text == "Hi there")
assert(parsed.lines[3].speaker == nil and parsed.lines[3].text == "Plain line")
local filtered = recording.parseTranscriptLines(
    "Speaker 1: Deploy tomorrow\nYou: Sounds good\n",
    "deploy",
    10
)
assert(filtered.total == 1 and filtered.lines[1].text == "Deploy tomorrow")
local capped = recording.parseTranscriptLines("a\nb\nc\nd\n", "", 2)
assert(capped.total == 4 and capped.truncated and #capped.lines == 2 and capped.lines[1].text == "c")

-- Large transcript regression & CPU budget guardrail (5000 lines ~ 3h call)
local bigParts = {}
for i = 1, 5000 do
    table.insert(bigParts, string.format("[%02d:%02d] Me: Line %d with some words to simulate a long call", math.floor(i / 60), i % 60, i))
end
local bigRaw = table.concat(bigParts, "\n") .. "\n"
local t0 = os.clock()
local bigParsed = recording.parseTranscriptLines(bigRaw, "", 200)
local unfilteredSec = os.clock() - t0
assert(bigParsed.total == 5000 and bigParsed.truncated and #bigParsed.lines == 200)
assert(bigParsed.lines[1].speaker == "Me" and string.find(bigParsed.lines[1].text, "Line 4801", 1, true))
assert(bigParsed.lines[200].speaker == "Me" and string.find(bigParsed.lines[200].text, "Line 5000", 1, true))
assert(unfilteredSec < 0.05, string.format("parseTranscriptLines unfiltered took %.4fs (>50ms budget)", unfilteredSec))

local t1 = os.clock()
local bigFiltered = recording.parseTranscriptLines(bigRaw, "line 499", 200)
local filteredSec = os.clock() - t1
assert(bigFiltered.total == 11 and not bigFiltered.truncated)
assert(filteredSec < 0.05, string.format("parseTranscriptLines filtered took %.4fs (>50ms budget)", filteredSec))

print("Recorder controls passed: timing, start/stop, finalization, recovery, warnings, and blocked states.")
