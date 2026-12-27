--!strict
-- Tern Agent HUD host half: serves native `#widgetbar` telemetry widgets
-- (`hud/context`, `hud/cache`, `hud/throughput`, `hud/session`) from the host
-- daemon so every attached client (local Linux, iPad, and remote Macs) gets
-- live metrics and hover cards with zero client-side plugin files.

local POLL_MS = 1000
local MAX_JSON_BYTES = 256 * 1024
local STALE_MS = 12 * 60 * 60 * 1000

local focusedPaneKey: string? = nil
local currentSnap: { [string]: any }? = nil
local currentRaw: string = ""
local currentKey: string = ""

local function paneIdKey(paneId: number): string
	return string.format("%.0f", paneId)
end

local function sanitizePaneId(paneKey: string): string
	local s = string.gsub(paneKey, "[^A-Za-z0-9._-]+", "_")
	s = string.sub(s, 1, 80)
	if s == "" then
		return "pane"
	end
	return s
end

local function panesDir(): string?
	local stateHome = tern.getenv("XDG_STATE_HOME")
	local resolved: string
	if stateHome and stateHome ~= "" then
		resolved = stateHome
	else
		local home = tern.getenv("HOME")
		if not home or home == "" then
			return nil
		end
		resolved = home .. "/.local/state"
	end
	return resolved .. "/tern-hud/panes"
end

local function readSnapshotFile(path: string, nowMs: number): ({ [string]: any }?, string?)
	if not tern.fs.exists(path) then
		return nil, nil
	end
	local ok, raw = pcall(function()
		return tern.fs.read(path, MAX_JSON_BYTES)
	end)
	if not ok or type(raw) ~= "string" or raw == "" then
		return nil, nil
	end
	local dok, parsed = pcall(function()
		return tern.json.decode(raw)
	end)
	if not dok or type(parsed) ~= "table" or parsed.v ~= 1 then
		return nil, nil
	end
	if type(parsed.updatedAtMs) == "number" and (nowMs - parsed.updatedAtMs) > STALE_MS then
		return nil, nil
	end
	return parsed, raw
end

local function pickActiveSnapshot(): ({ [string]: any }?, string, string)
	local dir = panesDir()
	if not dir or not tern.fs.exists(dir) then
		return nil, "", ""
	end
	local nowMs = os.time() * 1000

	-- Prefer the pane focused in a desktop window when it has a fresh snapshot.
	if focusedPaneKey ~= nil and focusedPaneKey ~= "" then
		local focusedPath = dir .. "/" .. sanitizePaneId(focusedPaneKey) .. ".json"
		local snap, raw = readSnapshotFile(focusedPath, nowMs)
		if snap ~= nil and raw ~= nil then
			return snap, raw, focusedPaneKey
		end
	end

	-- Otherwise (including iPad / remote clients), pick the most recently updated OMP pane.
	local ok, entries = pcall(function()
		return tern.fs.list(dir)
	end)
	if not ok or type(entries) ~= "table" then
		return nil, "", ""
	end

	local bestSnap: { [string]: any }? = nil
	local bestRaw = ""
	local bestKey = ""
	local bestUpdated = -1

	for _, name in ipairs(entries) do
		if type(name) == "string" and string.sub(name, -5) == ".json" then
			local snap, raw = readSnapshotFile(dir .. "/" .. name, nowMs)
			if snap ~= nil and raw ~= nil then
				local updated = if type(snap.updatedAtMs) == "number" then snap.updatedAtMs else 0
				if updated > bestUpdated then
					bestUpdated = updated
					bestSnap = snap
					bestRaw = raw
					bestKey = string.sub(name, 1, #name - 5)
				end
			end
		end
	end

	return bestSnap, bestRaw, bestKey
end

local function refreshSnapshot(forceRefresh: boolean)
	local snap, raw, key = pickActiveSnapshot()
	local changed = (raw ~= currentRaw) or (key ~= currentKey)
	currentSnap = snap
	currentRaw = raw
	currentKey = key
	local ticking = type(snap) == "table"
		and type(snap.session) == "table"
		and type(snap.session.activeSinceMs) == "number"
	if forceRefresh or changed or ticking then
		tern.chrome.refresh()
	end
end

local function formatTokens(n: number): string
	local abs = math.abs(n)
	if abs < 1000 then
		return string.format("%.0f", n)
	elseif abs < 10000 then
		return string.format("%.1fk", n / 1000)
	elseif abs < 1000000 then
		return string.format("%.0fk", n / 1000)
	elseif abs < 10000000 then
		return string.format("%.2fM", n / 1000000)
	else
		return string.format("%.1fM", n / 1000000)
	end
end

local function formatCost(usd: number): string
	if usd <= 0 then
		return "$0.00"
	elseif usd < 0.01 then
		return string.format("$%.4f", usd)
	elseif usd < 1 then
		return string.format("$%.3f", usd)
	else
		return string.format("$%.2f", usd)
	end
end

local function formatDuration(ms: number): string
	if ms < 1000 then
		return string.format("%.0fms", math.max(1, ms))
	elseif ms < 60000 then
		return string.format("%.0fs", ms / 1000)
	end
	local mins = math.floor(ms / 60000)
	local secs = math.floor((ms % 60000) / 1000)
	if mins < 60 then
		if secs > 0 then
			return string.format("%dm %02ds", mins, secs)
		end
		return string.format("%dm", mins)
	end
	local hrs = math.floor(mins / 60)
	return string.format("%dh %02dm", hrs, mins % 60)
end

local function clamp01(v: number): number
	if v < 0 then
		return 0
	elseif v > 1 then
		return 1
	end
	return v
end

-- Seed once before registering widgets so initial views are populated immediately.
currentSnap, currentRaw, currentKey = pickActiveSnapshot()

-- 1. Context gauge (`ring` / `bar` / `text`)
tern.chrome.widget("context", {
	name = "Agent Context",
	description = "Live context window usage, tokens, and compactions for active OMP panes",
	icon = "layers",
	styles = { "ring" :: WidgetStyle, "bar" :: WidgetStyle, "text" :: WidgetStyle },
	render = function()
		local snap = currentSnap
		if not snap then
			return nil
		end
		local ctx = snap.context
		if type(ctx) ~= "table" then
			return nil
		end

		local pct = if type(ctx.percent) == "number" then ctx.percent else nil
		local tokens = if type(ctx.tokens) == "number" then ctx.tokens else nil
		local win = if type(ctx.window) == "number" then ctx.window else nil
		local compactions = if type(ctx.compactions) == "number" then ctx.compactions else 0

		local ratio = if pct ~= nil then clamp01(pct / 100) else 0
		local tone: string? = nil
		if pct ~= nil then
			if pct >= 90 then
				tone = "error"
			elseif pct >= 70 then
				tone = "warn"
			end
		end

		local labelText = if pct ~= nil then string.format("%.0f%%", pct) else "—"
		if tokens ~= nil and tokens > 0 then
			labelText = labelText .. " · " .. formatTokens(tokens)
		end

		local card: { { [string]: any } } = {}
		local usageText = if pct ~= nil then string.format("%.1f%%", pct) else "unknown"
		if tokens ~= nil and win ~= nil and win > 0 then
			usageText = string.format("%s / %s (%s)", formatTokens(tokens), formatTokens(win), usageText)
		end
		table.insert(card, {
			label = "Context",
			text = usageText,
			tone = tone,
			meter = ratio,
		})
		if type(snap.model) == "string" and snap.model ~= "" then
			local modelLabel = snap.model
			if type(snap.provider) == "string" and snap.provider ~= "" then
				modelLabel = snap.provider .. "/" .. modelLabel
			end
			table.insert(card, { label = "Model", text = modelLabel })
		end
		if type(snap.thinkingLevel) == "string" and snap.thinkingLevel ~= "" then
			table.insert(card, { label = "Thinking", text = snap.thinkingLevel })
		end
		if compactions > 0 then
			table.insert(card, { label = "Compactions", text = tostring(compactions), tone = "muted" })
		end

		return {
			text = labelText,
			value = ratio,
			tone = tone,
			card = card,
		}
	end,
})

-- 2. Prompt Cache gauge (`bar` / `ring` / `text`)
tern.chrome.widget("cache", {
	name = "Prompt Cache",
	description = "Prompt cache hit rate, read/write breakdown, and savings for active OMP panes",
	icon = "database",
	styles = { "bar" :: WidgetStyle, "ring" :: WidgetStyle, "text" :: WidgetStyle },
	render = function()
		local snap = currentSnap
		if not snap then
			return nil
		end
		local cache = snap.cache
		if type(cache) ~= "table" then
			return nil
		end

		local hit = if type(cache.latestHit) == "number"
			then cache.latestHit
			elseif type(cache.overallHit) == "number" then cache.overallHit
			else nil
		if hit == nil then
			return {
				text = "cold",
				value = 0,
				tone = "muted",
				card = {
					{ label = "Cache", text = "No prompt turns recorded yet", tone = "muted" },
				},
			}
		end

		local ratio = clamp01(hit / 100)
		local tone: string? = nil
		if hit >= 80 then
			tone = "ok"
		elseif hit < 50 then
			tone = "warn"
		end

		local readTok = if type(cache.read) == "number" then cache.read else 0
		local writeTok = if type(cache.write) == "number" then cache.write else 0
		local uncachedTok = if type(cache.uncached) == "number" then cache.uncached else 0
		local savingsUsd = if type(cache.savingsUsd) == "number" then cache.savingsUsd else 0
		local overallHit = if type(cache.overallHit) == "number" then cache.overallHit else hit

		local card: { { [string]: any } } = {
			{
				label = "Latest hit",
				text = string.format("%.0f%%", hit),
				tone = tone,
				meter = ratio,
			},
			{
				label = "Session hit",
				text = string.format("%.0f%%", overallHit),
				meter = clamp01(overallHit / 100),
			},
			{ label = "Cache read", text = formatTokens(readTok), tone = "ok" },
			{ label = "Cache write", text = formatTokens(writeTok) },
			{ label = "Uncached in", text = formatTokens(uncachedTok), tone = "muted" },
		}
		if savingsUsd > 0 then
			table.insert(card, { label = "Est. savings", text = formatCost(savingsUsd), tone = "ok" })
		end

		if type(cache.recentHits) == "table" and #cache.recentHits >= 2 then
			local series: { { [string]: any } } = {}
			for i, h in ipairs(cache.recentHits) do
				if type(h) == "number" then
					local barTone = if h >= 80 then "ok" elseif h < 50 then "warn" else nil
					table.insert(series, {
						value = h,
						title = string.format("Turn %d: %.0f%% cache hit", i, h),
						tone = barTone,
					})
				end
			end
			if #series >= 2 then
				table.insert(card, {
					label = "Hit history",
					text = string.format("%d turns", #series),
					chart = {
						kind = "spark",
						series = series,
						min = 0,
						max = 100,
					},
				})
			end
		end

		return {
			text = string.format("%.0f%%", hit),
			value = ratio,
			tone = tone,
			card = card,
		}
	end,
})

-- 3. Token Throughput sparkline (`graph` / `text`)
tern.chrome.widget("throughput", {
	name = "Token Throughput",
	description = "Live tok/s sparkline and per-turn throughput equalizer for active OMP panes",
	icon = "activity",
	styles = { "graph" :: WidgetStyle, "text" :: WidgetStyle },
	render = function()
		local snap = currentSnap
		if not snap then
			return nil
		end
		local tp = snap.throughput
		if type(tp) ~= "table" then
			return nil
		end

		local streaming = tp.streaming == true
		local phase = if type(tp.phase) == "string" then tp.phase else "idle"
		local liveRate = if type(tp.liveTokPerSec) == "number" then tp.liveTokPerSec else nil
		local lastRate = if type(tp.lastTokPerSec) == "number" then tp.lastTokPerSec else nil
		local avgRate = if type(tp.avgTokPerSec) == "number" then tp.avgTokPerSec else nil
		local peakRate = if type(tp.peakTokPerSec) == "number" then tp.peakTokPerSec else nil
		local ttftMs = if type(tp.lastTtftMs) == "number" then tp.lastTtftMs else nil

		local shownRate = liveRate or lastRate
		local text = if shownRate ~= nil
			then string.format("%.1f tok/s", shownRate)
			elseif streaming then phase
			else "idle"
		local tone: string? = if streaming then "accent" elseif shownRate == nil then "muted" else nil

		local rawRates: { number } = {}
		if type(tp.recentRates) == "table" then
			for _, v in ipairs(tp.recentRates) do
				if type(v) == "number" and v > 0 then
					table.insert(rawRates, v)
				end
			end
		end
		if liveRate ~= nil and liveRate > 0 then
			table.insert(rawRates, liveRate)
		end

		local domainMax = 20
		for _, v in ipairs(rawRates) do
			if v > domainMax then
				domainMax = v
			end
		end

		local sparkSeries: { number } = {}
		for _, v in ipairs(rawRates) do
			table.insert(sparkSeries, clamp01(v / domainMax))
		end

		local card: { { [string]: any } } = {
			{
				label = if streaming then "Live" else "Last turn",
				text = if shownRate ~= nil then string.format("%.1f tok/s (%s)", shownRate, phase) else phase,
				tone = tone,
			},
		}
		if avgRate ~= nil and peakRate ~= nil then
			table.insert(card, {
				label = "Avg / Peak",
				text = string.format("%.1f / %.1f tok/s", avgRate, peakRate),
			})
		end
		if ttftMs ~= nil then
			table.insert(card, { label = "Last TTFT", text = formatDuration(ttftMs) })
		end

		if #rawRates > 0 then
			local barSeries: { { [string]: any } } = {}
			for i, v in ipairs(rawRates) do
				local isLiveBar = streaming and liveRate ~= nil and i == #rawRates
				table.insert(barSeries, {
					value = v,
					title = if isLiveBar
						then string.format("Live: %.1f tok/s", v)
						else string.format("Turn %d: %.1f tok/s", i, v),
					tone = if isLiveBar then "accent" else "ok",
				})
			end
			local marks: { { [string]: any } } = {}
			if avgRate ~= nil and #rawRates >= 2 then
				table.insert(marks, {
					value = avgRate,
					title = string.format("Average: %.1f tok/s", avgRate),
					tone = "muted",
				})
			end
			table.insert(card, {
				label = "Turn speeds",
				text = string.format("%d samples", #rawRates),
				chart = {
					kind = "bars",
					series = barSeries,
					marks = if #marks > 0 then marks else nil,
					min = 0,
					max = domainMax,
				},
			})
		end

		return {
			text = text,
			series = sparkSeries,
			tone = tone,
			card = card,
		}
	end,
})

-- 4. Session Spend & Active Duration (`text` / `bar`)
tern.chrome.widget("session", {
	name = "Session Spend",
	description = "Session cost, active duration, token I/O, and tool counts for active OMP panes",
	icon = "chart",
	styles = { "text" :: WidgetStyle, "bar" :: WidgetStyle },
	render = function()
		local snap = currentSnap
		if not snap then
			return nil
		end
		local sess = snap.session
		if type(sess) ~= "table" then
			return nil
		end

		local costUsd = if type(sess.costUsd) == "number" then sess.costUsd else 0
		local subagentCostUsd = if type(sess.subagentCostUsd) == "number" then sess.subagentCostUsd else 0
		local inputTok = if type(sess.input) == "number" then sess.input else 0
		local outputTok = if type(sess.output) == "number" then sess.output else 0
		local totalTok = if type(sess.totalTokens) == "number" then sess.totalTokens else 0
		local turns = if type(sess.turns) == "number" then sess.turns else 0
		local toolCalls = if type(sess.toolCalls) == "number" then sess.toolCalls else 0
		local toolErrors = if type(sess.toolErrors) == "number" then sess.toolErrors else 0
		local activeMs = if type(sess.activeMs) == "number" then sess.activeMs else nil
		local activeSinceMs = if type(sess.activeSinceMs) == "number" then sess.activeSinceMs else nil

		local elapsedMs: number? = nil
		if activeMs ~= nil then
			local liveAdd = if activeSinceMs ~= nil then math.max(0, os.time() * 1000 - activeSinceMs) else 0
			elapsedMs = activeMs + liveAdd
		elseif type(sess.startedAtMs) == "number" then
			elapsedMs = math.max(0, os.time() * 1000 - sess.startedAtMs)
		end

		local hero = if costUsd > 0
			then formatCost(costUsd)
			elseif totalTok > 0 then formatTokens(totalTok) .. " tok"
			else "$0.00"
		local text = if elapsedMs ~= nil and elapsedMs >= 1000 then hero .. " · " .. formatDuration(elapsedMs) else hero
		local ioTotal = inputTok + outputTok
		local outRatio = if ioTotal > 0 then clamp01(outputTok / ioTotal) else 0

		local card: { { [string]: any } } = {
			{ label = "Cost", text = formatCost(costUsd) },
		}
		if subagentCostUsd > 0 then
			table.insert(card, { label = "Subagents", text = formatCost(subagentCostUsd), tone = "muted" })
		end
		if elapsedMs ~= nil and elapsedMs >= 1000 then
			table.insert(card, { label = "Active time", text = formatDuration(elapsedMs) })
		end
		table.insert(card, { label = "Turns", text = tostring(turns) })
		table.insert(card, {
			label = "Output share",
			text = string.format("%s in · %s out", formatTokens(inputTok), formatTokens(outputTok)),
			meter = outRatio,
		})
		table.insert(card, { label = "Total tokens", text = formatTokens(totalTok), tone = "muted" })
		if toolCalls > 0 or toolErrors > 0 then
			local toolText = if toolErrors > 0
				then string.format("%d calls (%d errors)", toolCalls, toolErrors)
				else string.format("%d calls", toolCalls)
			table.insert(card, {
				label = "Tools",
				text = toolText,
				tone = if toolErrors > 0 then "warn" else nil,
			})
		end

		return {
			text = text,
			value = outRatio,
			tone = if toolErrors > 0 then "warn" else nil,
			card = card,
		}
	end,
})

tern.on("message", function(ev, _cx)
	if type(ev.data) == "table" and ev.data.op == "focus" then
		local p = ev.data.pane
		if type(p) == "string" and p ~= "" then
			if focusedPaneKey ~= p then
				focusedPaneKey = p
				refreshSnapshot(false)
			end
		end
		return { ok = true }
	end
	return { ok = false }
end)

tern.on("pane_exited", function(ev, _cx)
	if type(ev.pane) == "number" then
		local exited = paneIdKey(ev.pane)
		if focusedPaneKey == exited then
			focusedPaneKey = nil
		end
		refreshSnapshot(false)
	end
end)
local pollTimer: TimerHandle? = tern.timer(POLL_MS, function()
	refreshSnapshot(false)
end)

tern.on("unload", function()
	if pollTimer then
		pollTimer:cancel()
		pollTimer = nil
	end
end)
