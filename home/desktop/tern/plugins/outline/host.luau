--!strict
-- Tern Outline host half: renders a native `outline.panel` beside block
-- driven by Pi per-pane JSON snapshots or omp transcripts pushed by window.luau.

type OutlineToolError = {
	id: string?,
	tool: string?,
	target: string?,
	args: string?,
	snippet: string?,
	output: string?,
}

type OutlineTurn = {
	i: number,
	id: string,
	topic: string,
	bullets: { string }?,
	prompt: string?,
	response: string?,
	files: { string }?,
	tools: number?,
	err: boolean?,
	toolErrors: { OutlineToolError }?,
	time: string?,
	durMs: number?,
	dur: string?,
	gap: string?,
	tok: string?,
	cache: string?,
	cost: string?,
}

type OutlinePayload = {
	source: string?,
	pane: string?,
	title: string?,
	state: string?,
	model: string?,
	cwd: string?,
	updated: string?,
	count: number?,
	toolErrorCount: number?,
	timing: string?,
	turns: { OutlineTurn }?,
}

type BlockState = {
	targetPane: string?,
	compact: boolean,
	errorsOnly: boolean,
	expandedId: string?,
	selectedIndex: number,
	payload: OutlinePayload?,
	syncRequested: boolean,
}

type ActiveBlock = {
	state: BlockState,
	cx: BlockCx,
}

local ui = tern.ui
local activeBlocks: { [number]: ActiveBlock } = {}

local function safeKey(raw: string, fallback: string): string
	local s = string.gsub(raw, "[^A-Za-z0-9_-]", "_")
	if s == "" then
		return fallback
	end
	return string.sub(s, 1, 64)
end

local function trim(s: string): string
	return (string.gsub(string.gsub(s, "^%s+", ""), "%s+$", ""))
end

local function sanitizePaneId(paneId: string): string
	local s = string.gsub(paneId, "[^A-Za-z0-9._-]+", "_")
	s = string.sub(s, 1, 80)
	if s == "" then
		return "pane"
	end
	return s
end

local function getPiPanePath(paneId: string): string?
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
	return resolved .. "/pi-outline/panes/" .. sanitizePaneId(paneId) .. ".json"
end

local function readPiSnapshot(paneId: string): OutlinePayload?
	local path = getPiPanePath(paneId)
	if not path or not tern.fs.exists(path) then
		return nil
	end
	local ok, raw = pcall(function()
		return tern.fs.read(path, 2 * 1024 * 1024)
	end)
	if not ok or type(raw) ~= "string" or raw == "" then
		return nil
	end
	local dok, parsed = pcall(function()
		return tern.json.decode(raw)
	end)
	if not dok or type(parsed) ~= "table" or parsed.v ~= 1 then
		return nil
	end
	return parsed :: OutlinePayload
end

local function getTurns(state: BlockState): { OutlineTurn }
	local payload = state.payload
	if payload and type(payload.turns) == "table" then
		return payload.turns
	end
	return {}
end

local function clampSelection(state: BlockState)
	local turns = getTurns(state)
	if #turns == 0 then
		state.selectedIndex = 0
		return
	end
	if state.selectedIndex < 1 then
		state.selectedIndex = 1
	elseif state.selectedIndex > #turns then
		state.selectedIndex = #turns
	end
end

local function renderHeader(state: BlockState): Node
	local payload = state.payload
	local turns = getTurns(state)
	local count = #turns
	local source = if payload and type(payload.source) == "string" and payload.source ~= "" then payload.source else nil
	local timing = if payload and type(payload.timing) == "string" and payload.timing ~= "" then payload.timing else nil
	local agentState = if payload and type(payload.state) == "string" and payload.state ~= "" then payload.state else nil

	local titleSpans: { Span | string } = {
		ui.span("Outline", "strong"),
		ui.span(" "),
		ui.span("(" .. tostring(count) .. ")", "muted num"),
	}

	local leftItems: { Node } = {
		ui.text(titleSpans),
	}
	if source then
		local sourceTone = if source == "omp"
			then "accent"
			elseif source == "pi" or source == "cursor" then "info"
			elseif source == "codex" then "success"
			elseif source == "agy" then "warning"
			else "neutral"
		table.insert(leftItems, ui.badge(source, sourceTone))
	end
	if agentState and agentState ~= "idle" then
		local stTone = if agentState == "working"
			then "warning"
			elseif agentState == "waiting_input" then "accent"
			elseif agentState == "exited" then "error"
			else "neutral"
		local stLabel = string.gsub(agentState, "_", " ")
		table.insert(leftItems, ui.badge(stLabel, stTone))
	end

	local rightItems: { Node } = {}
	if timing then
		table.insert(rightItems, ui.text({ ui.span(timing, "muted num") }))
	end
	local toolErrTotal = if payload and type(payload.toolErrorCount) == "number" then payload.toolErrorCount else 0
	if toolErrTotal > 0 then
		table.insert(
			rightItems,
			ui.button("Errors (" .. tostring(toolErrTotal) .. ")", {
				key = "errors",
				size = "sm",
				variant = if state.errorsOnly then "danger" else "quiet",
				on = state.errorsOnly,
				actions = { click = "toggle_errors" },
			})
		)
	end
	table.insert(
		rightItems,
		ui.button("Compact", {
			key = "compact",
			size = "sm",
			variant = if state.compact then "primary" else "quiet",
			on = state.compact,
			actions = { click = "compact" },
		})
	)
	table.insert(
		rightItems,
		ui.button("", {
			key = "refresh",
			icon = "repeat",
			size = "sm",
			variant = "quiet",
			title = "Refresh outline (r)",
			actions = { click = "refresh" },
		})
	)

	local children: { Node } = {
		ui.node("row", { key = "top", justify = "between", align = "center", wrap = true, gap = "sm" }, {
			ui.node("row", { key = "left", align = "center", gap = "xs" }, leftItems),
			ui.node("row", { key = "right", align = "center", gap = "xs" }, rightItems),
		}),
	}

	local subtitleParts: { string } = {}
	if payload and type(payload.title) == "string" and trim(payload.title) ~= "" then
		table.insert(subtitleParts, trim(payload.title))
	elseif state.targetPane and state.targetPane ~= "" then
		table.insert(subtitleParts, "Pane " .. state.targetPane)
	end
	if payload and type(payload.model) == "string" and payload.model ~= "" then
		table.insert(subtitleParts, payload.model)
	end
	if payload and type(payload.updated) == "string" and payload.updated ~= "" then
		table.insert(subtitleParts, "updated " .. payload.updated)
	end
	if #subtitleParts > 0 then
		table.insert(children, ui.text({ ui.span(table.concat(subtitleParts, " · "), "muted") }))
	end

	return ui.node("col", { key = "header", gap = "xs" }, children)
end

local function buildMetaEndNode(turn: OutlineTurn, parentId: string): (Node, string)
	local items: { Node } = {}
	local toolsCount = if type(turn.tools) == "number" then turn.tools else 0
	if toolsCount > 0 then
		table.insert(items, ui.badge(tostring(toolsCount) .. "t", "neutral"))
	end
	if turn.toolErrors and #turn.toolErrors > 0 then
		table.insert(items, ui.badge("✗" .. tostring(#turn.toolErrors) .. " err", "error"))
	elseif turn.err then
		table.insert(items, ui.badge("err", "error"))
	end
	if type(turn.dur) == "string" and turn.dur ~= "" then
		table.insert(items, ui.text({ ui.span(turn.dur, "muted num") }))
	end
	if type(turn.time) == "string" and turn.time ~= "" then
		table.insert(items, ui.text({ ui.span(turn.time, "dim num") }))
	end
	local node = ui.node("row", { key = "end", align = "center", gap = "xs" }, items)
	return node, parentId .. ".end"
end

local function renderTurnCard(state: BlockState, turn: OutlineTurn, index: number, usedKeys: { [string]: number }): Node
	local rawId = if type(turn.id) == "string" and turn.id ~= "" then turn.id else tostring(turn.i or index)
	local baseKey = "t-" .. safeKey(rawId, tostring(index))
	local seen = usedKeys[baseKey] or 0
	usedKeys[baseKey] = seen + 1
	local cardKey = if seen == 0 then baseKey else baseKey .. "-" .. tostring(seen)
	local cardNodeId = "main.turns." .. cardKey

	local expanded = state.expandedId == rawId
	local selected = state.selectedIndex == index
	local numTone = if turn.err then "error" elseif selected then "accent" else "warning"
	local cardTone = if turn.err then "error" elseif selected then "accent" else nil

	local endNode, endId = buildMetaEndNode(turn, cardNodeId)
	local headSpans: { Span | string } = {
		ui.span(tostring(turn.i or index), "strong num " .. numTone),
		ui.span("  "),
		ui.span(if type(turn.topic) == "string" and turn.topic ~= "" then turn.topic else ("Turn " .. tostring(index)), "strong"),
	}

	local body: { Node } = { endNode }

	if not state.compact and type(turn.bullets) == "table" then
		local bulletNodes: { Node } = {}
		for bi, b in turn.bullets do
			if type(b) == "string" and trim(b) ~= "" then
				table.insert(
					bulletNodes,
					ui.text({
						ui.span("• ", "dim"),
						ui.span(b, "muted"),
					})
				)
			end
		end
		if #bulletNodes > 0 then
			table.insert(body, ui.node("col", { key = "bullets", gap = "none" }, bulletNodes))
		end
	end

	if expanded then
		local detailNodes: { Node } = {}
		local extraMeta: { string } = {}
		if type(turn.tok) == "string" and turn.tok ~= "" then
			table.insert(extraMeta, turn.tok .. " tok")
		end
		if type(turn.cache) == "string" and turn.cache ~= "" then
			table.insert(extraMeta, turn.cache)
		end
		if type(turn.cost) == "string" and turn.cost ~= "" then
			table.insert(extraMeta, turn.cost)
		end
		if #extraMeta > 0 then
			table.insert(detailNodes, ui.text({ ui.span(table.concat(extraMeta, " · "), "muted num") }))
		end

		if type(turn.prompt) == "string" and trim(turn.prompt) ~= "" then
			table.insert(detailNodes, ui.text({ ui.span("Prompt", "strong muted") }))
			local promptText = if #turn.prompt > 1200 then string.sub(turn.prompt, 1, 1200) .. "\n…" else turn.prompt
			table.insert(detailNodes, ui.text(promptText))
		end

		if type(turn.toolErrors) == "table" and #turn.toolErrors > 0 then
			table.insert(detailNodes, ui.text({ ui.span("Tool Errors (" .. tostring(#turn.toolErrors) .. ")", "strong error") }))
			for ei, err in turn.toolErrors do
				local errHead = "✗ " .. (if type(err.tool) == "string" then err.tool else "tool")
				if type(err.target) == "string" and err.target ~= "" then
					errHead = errHead .. " · " .. err.target
				end
				table.insert(detailNodes, ui.text({ ui.span(errHead, "strong error") }))
				local errBody = if type(err.output) == "string" and err.output ~= "" then err.output else (if type(err.snippet) == "string" then err.snippet else "")
				if errBody ~= "" then
					local clipped = if #errBody > 1200 then string.sub(errBody, 1, 1200) .. "\n…" else errBody
					table.insert(detailNodes, ui.text({ ui.span(clipped, "error") }))
				end
			end
		end

		if type(turn.response) == "string" and trim(turn.response) ~= "" then
			table.insert(detailNodes, ui.text({ ui.span("Response", "strong muted") }))
			local respText = if #turn.response > 1600 then string.sub(turn.response, 1, 1600) .. "\n…" else turn.response
			table.insert(detailNodes, ui.text(respText))
		end

		if type(turn.files) == "table" and #turn.files > 0 then
			local fileSpans: { Span | string } = {}
			local cwd = if state.payload and type(state.payload.cwd) == "string" then state.payload.cwd else nil
			local cap = math.min(#turn.files, 12)
			for fi = 1, cap do
				local f = turn.files[fi]
				if type(f) == "string" and f ~= "" then
					if fi > 1 then
						table.insert(fileSpans, ui.span("  "))
					end
					table.insert(fileSpans, ui.path(f, cwd))
				end
			end
			if #turn.files > cap then
				table.insert(fileSpans, ui.span("  +" .. tostring(#turn.files - cap) .. " more", "dim"))
			end
			table.insert(detailNodes, ui.text({ ui.span("Files", "strong muted") }))
			table.insert(detailNodes, ui.text(fileSpans))
		end

		if type(turn.prompt) == "string" and trim(turn.prompt) ~= "" then
			table.insert(
				detailNodes,
				ui.node("row", { key = "detail-actions", gap = "xs" }, {
					ui.button("Copy prompt", {
						key = "copy",
						size = "sm",
						variant = "quiet",
						actions = { click = "copy=" .. rawId },
					}),
					ui.button("Collapse", {
						key = "collapse",
						size = "sm",
						variant = "quiet",
						actions = { click = "toggle=" .. rawId },
					}),
				})
			)
		end

		if #detailNodes > 0 then
			table.insert(body, ui.rule(""))
			table.insert(body, ui.node("col", { key = "detail", gap = "xs" }, detailNodes))
		end
	end

	local props: { [string]: any } = {
		key = cardKey,
		head = headSpans,
		["end"] = endId,
		actions = { click = "toggle=" .. rawId },
	}
	if cardTone then
		props.tone = cardTone
	end
	return ui.node("card", props, body)
end

local function renderEmpty(state: BlockState): Node
	local payload = state.payload
	local source = if payload and type(payload.source) == "string" then payload.source else nil
	local hint: string
	if not state.targetPane or state.targetPane == "" then
		hint = "Focus a Pi or omp pane in this tab to populate the outline."
	elseif source == "shell" then
		hint = "Start Pi or omp in the focused pane to see conversation turns."
	else
		hint = "No conversation turns yet. Updates arrive automatically as you chat."
	end
	return ui.node("card", { key = "empty", head = "Waiting for turns" }, {
		ui.text({ ui.span(hint, "muted") }),
	})
end

local function findTurnById(state: BlockState, id: string): OutlineTurn?
	for _, turn in getTurns(state) do
		local tid = if type(turn.id) == "string" then turn.id else tostring(turn.i or "")
		if tid == id then
			return turn
		end
	end
	return nil
end

local def: BlockDef<BlockState> = {
	font = "sans",

	init = function(cx, args, saved)
		local targetPane: string? = nil
		if args and type(args[1]) == "string" and args[1] ~= "" then
			targetPane = args[1]
		elseif type(saved) == "table" and type(saved.targetPane) == "string" then
			targetPane = saved.targetPane
		end

		local compact = false
		if type(saved) == "table" and saved.compact == true then
			compact = true
		end

		local payload: OutlinePayload? = nil
		if type(saved) == "table" and type(saved.payload) == "table" then
			payload = saved.payload :: OutlinePayload
		end
		if targetPane and (not payload or payload.source == "pi") then
			local freshPi = readPiSnapshot(targetPane)
			if freshPi then
				payload = freshPi
			end
		end

		local state: BlockState = {
			targetPane = targetPane,
			compact = compact,
			errorsOnly = false,
			expandedId = nil,
			selectedIndex = 0,
			payload = payload,
			syncRequested = false,
		}
		clampSelection(state)
		activeBlocks[cx.pane] = { state = state, cx = cx }
		return state
	end,

	unmount = function(_state, cx)
		activeBlocks[cx.pane] = nil
	end,

	title = function(state)
		local count = #getTurns(state)
		if count > 0 then
			return "Outline (" .. tostring(count) .. ")"
		end
		return "Outline"
	end,

	view = function(state, _cx)
		local turns = getTurns(state)
		local mainChildren: { Node } = {
			renderHeader(state),
		}

		if #turns == 0 then
			table.insert(mainChildren, renderEmpty(state))
		else
			local turnNodes: { Node } = {}
			local usedKeys: { [string]: number } = {}
			for i, turn in turns do
				local hasToolErr = type(turn.toolErrors) == "table" and #turn.toolErrors > 0
				if not state.errorsOnly or turn.err or hasToolErr then
					if type(turn.gap) == "string" and turn.gap ~= "" then
						table.insert(
							turnNodes,
							ui.node("rule", { key = "gap-" .. tostring(i), label = turn.gap .. " later" })
						)
					end
					table.insert(turnNodes, renderTurnCard(state, turn, i, usedKeys))
				end
			end
			table.insert(mainChildren, ui.node("col", { key = "turns", gap = "sm" }, turnNodes))
		end

		local dockChildren: { Node } = {
			ui.node("row", { key = "foot", justify = "between", align = "center", gap = "sm" }, {
				ui.text({ ui.span("↑↓ move · ⏎ expand · c compact · r refresh", "dim") }),
				ui.button(if state.expandedId then "Collapse" else "Latest", {
					key = "jump",
					size = "sm",
					variant = "quiet",
					actions = { click = if state.expandedId then "collapse_all" else "select_last" },
				}),
			}),
		}

		return {
			main = ui.node("col", { key = "root", gap = "sm" }, mainChildren),
			dock = ui.node("col", { key = "dock", gap = "xs" }, dockChildren),
		}
	end,

	event = function(state, ev, cx)
		if ev.ev ~= "action" then
			return
		end
		local act = ev.act
		if act == "compact" then
			state.compact = not state.compact
		elseif act == "toggle_errors" then
			state.errorsOnly = not state.errorsOnly
		elseif act == "refresh" then
			if state.targetPane then
				local freshPi = readPiSnapshot(state.targetPane)
				if freshPi then
					state.payload = freshPi
					clampSelection(state)
				end
			end
			state.syncRequested = true
		elseif act == "toggle" and type(ev.value) == "string" then
			if state.expandedId == ev.value then
				state.expandedId = nil
			else
				state.expandedId = ev.value
				for i, turn in getTurns(state) do
					local tid = if type(turn.id) == "string" then turn.id else tostring(turn.i or i)
					if tid == ev.value then
						state.selectedIndex = i
						break
					end
				end
			end
		elseif act == "collapse_all" then
			state.expandedId = nil
		elseif act == "select_last" then
			local turns = getTurns(state)
			if #turns > 0 then
				state.selectedIndex = #turns
				local last = turns[#turns]
				state.expandedId = if type(last.id) == "string" then last.id else tostring(last.i or #turns)
			end
		elseif act == "copy" and type(ev.value) == "string" then
			local turn = findTurnById(state, ev.value)
			if turn and type(turn.prompt) == "string" and turn.prompt ~= "" then
				cx:copy(turn.prompt)
				cx:toast("info", "Copied prompt")
			end
		end
	end,

	key = function(state, key, cx)
		local turns = getTurns(state)
		if key.name == "c" then
			state.compact = not state.compact
			return true
		elseif key.name == "e" then
			state.errorsOnly = not state.errorsOnly
			return true
		elseif key.name == "r" then
			if state.targetPane then
				local freshPi = readPiSnapshot(state.targetPane)
				if freshPi then
					state.payload = freshPi
					clampSelection(state)
				end
			end
			state.syncRequested = true
			return true
		elseif (key.name == "j" or key.name == "down") and #turns > 0 then
			state.selectedIndex = math.min(#turns, math.max(1, state.selectedIndex + 1))
			return true
		elseif (key.name == "k" or key.name == "up") and #turns > 0 then
			state.selectedIndex = math.max(1, state.selectedIndex - 1)
			return true
		elseif key.name == "g" and #turns > 0 then
			state.selectedIndex = 1
			return true
		elseif key.name == "G" and #turns > 0 then
			state.selectedIndex = #turns
			return true
		elseif (key.name == "enter" or key.name == "space") and #turns > 0 then
			clampSelection(state)
			local turn = turns[state.selectedIndex]
			if turn then
				local tid = if type(turn.id) == "string" then turn.id else tostring(turn.i or state.selectedIndex)
				if state.expandedId == tid then
					state.expandedId = nil
				else
					state.expandedId = tid
				end
			end
			return true
		elseif key.name == "escape" and state.expandedId ~= nil then
			state.expandedId = nil
			return true
		elseif key.name == "y" and state.expandedId ~= nil then
			local turn = findTurnById(state, state.expandedId)
			if turn and type(turn.prompt) == "string" and turn.prompt ~= "" then
				cx:copy(turn.prompt)
				cx:toast("info", "Copied prompt")
			end
			return true
		end
		return false
	end,

	save = function(state)
		return {
			targetPane = state.targetPane,
			compact = state.compact,
			payload = state.payload,
		}
	end,
}

tern.block.define("panel", def)

tern.on("message", function(ev, _cx): any
	local data = ev.data
	if type(data) ~= "table" then
		return { ok = false, error = "invalid payload" }
	end

	if data.op == "update" then
		local blockPane = tonumber(data.blockPane)
		local targetPane = if data.targetPane ~= nil then tostring(data.targetPane) else nil
		local updated = 0
		if blockPane and activeBlocks[blockPane] then
			local entry = activeBlocks[blockPane]
			entry.state.targetPane = targetPane or entry.state.targetPane
			entry.state.payload = data.payload
			entry.state.syncRequested = false
			clampSelection(entry.state)
			entry.cx:render()
			updated += 1
		end
		return { ok = true, updated = updated }
	elseif data.op == "poll" then
		local requested: { number } = {}
		for paneId, entry in activeBlocks do
			if entry.state.syncRequested then
				table.insert(requested, paneId)
				entry.state.syncRequested = false
			end
		end
		return { ok = true, requested = requested }
	elseif data.op == "sync_agent" then
		local agentKind = if type(data.agent) == "string" then data.agent else ""
		local targetPane = if data.targetPane ~= nil then tostring(data.targetPane) else ""
		local cwd = if type(data.cwd) == "string" then data.cwd else ""
		if agentKind == "" or targetPane == "" then
			return { ok = false, error = "missing agent or targetPane" }
		end
		local argv: { string } = {
			"tern-interact-tsp",
			"outline-sync",
			"--agent",
			agentKind,
			"--pane",
			targetPane,
		}
		if cwd ~= "" then
			table.insert(argv, "--cwd")
			table.insert(argv, cwd)
		end
		local ok = pcall(function()
			tern.process.run(argv, { timeout_ms = 5000 }, function(res)
				local updated = res.status == 0
				ev:reply({ ok = updated })
			end)
		end)
		if not ok then
			return { ok = false, error = "failed to spawn tern-interact-tsp" }
		end
		return nil
	end

	return { ok = false, error = "unknown op" }
end)
