--!strict
-- Tern Outline window half: manages the `outline.panel` beside block per tab,
-- tracks the active Pi/omp pane, reads Pi per-pane JSON snapshots or omp
-- transcripts via cx.agents:transcript(), and pushes diffs to host.luau.

local BLOCK_KIND = "outline.panel"
local DEFAULT_RATIO = 0.30
local POLL_MS = 1500
local MAX_TRANSCRIPT_MESSAGES = 200
local MAX_PI_JSON_BYTES = 2 * 1024 * 1024

local lastTargetByTab: { [number]: number } = {}
local savedRatioByTab: { [number]: number } = {}
local lastSignatureByBlock: { [number]: string } = {}
local pollTimer: TimerHandle? = nil
local lastWindowCx: WindowCx? = nil

local function trim(s: string): string
	return (string.gsub(string.gsub(s, "^%s+", ""), "%s+$", ""))
end

local function truncate(s: string, maxLen: number): string
	if #s <= maxLen then
		return s
	end
	return string.sub(s, 1, maxLen - 1) .. "…"
end

local function sanitizePaneId(paneId: string): string
	local s = string.gsub(paneId, "[^A-Za-z0-9._-]+", "_")
	s = string.sub(s, 1, 80)
	if s == "" then
		return "pane"
	end
	return s
end

local function getPiPanePath(paneId: number): string?
	local stateHome = tern.getenv("XDG_STATE_HOME")
	if not stateHome or stateHome == "" then
		local home = tern.getenv("HOME")
		if not home or home == "" then
			return nil
		end
		stateHome = home .. "/.local/state"
	end
	return stateHome .. "/pi-outline/panes/" .. sanitizePaneId(tostring(paneId)) .. ".json"
end

local function readPiSnapshot(paneId: number): { [string]: any }?
	local path = getPiPanePath(paneId)
	if not path or not tern.fs.exists(path) then
		return nil
	end
	local ok, raw = pcall(function()
		return tern.fs.read(path, MAX_PI_JSON_BYTES)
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
	return parsed
end

local function extractTopic(text: string): string
	for line in string.gmatch(text .. "\n", "([^\n]*)\n") do
		local cleaned = trim(line)
		cleaned = string.gsub(cleaned, "^#+%s*", "")
		cleaned = string.gsub(cleaned, "^[-*+]%s+", "")
		cleaned = string.gsub(cleaned, "`", "")
		if cleaned ~= "" then
			return truncate(cleaned, 56)
		end
	end
	return "Turn"
end

local function extractBullets(responseText: string, files: { string }, toolsCount: number): { string }
	local bullets: { string } = {}
	for line in string.gmatch(responseText .. "\n", "([^\n]*)\n") do
		local cleaned = trim(line)
		if string.match(cleaned, "^[-*+]%s+") or string.match(cleaned, "^%d+%.%s+") then
			cleaned = string.gsub(cleaned, "^[-*+]%s+", "")
			cleaned = string.gsub(cleaned, "^%d+%.%s+", "")
			cleaned = string.gsub(cleaned, "%*%*", "")
			if #cleaned >= 6 then
				table.insert(bullets, truncate(cleaned, 96))
				if #bullets >= 3 then
					return bullets
				end
			end
		end
	end
	-- Fallback: first meaningful non-code lines
	local inFence = false
	for line in string.gmatch(responseText .. "\n", "([^\n]*)\n") do
		local trimmed = trim(line)
		if string.sub(trimmed, 1, 3) == "```" then
			inFence = not inFence
		elseif not inFence and trimmed ~= "" and string.sub(trimmed, 1, 1) ~= "#" then
			local cleaned = string.gsub(trimmed, "%*%*", "")
			if #cleaned >= 8 then
				table.insert(bullets, truncate(cleaned, 96))
				if #bullets >= 3 then
					return bullets
				end
			end
		end
	end
	if #bullets == 0 and toolsCount > 0 then
		if #files > 0 then
			table.insert(bullets, tostring(toolsCount) .. " tool call(s) across " .. tostring(#files) .. " file(s)")
		else
			table.insert(bullets, tostring(toolsCount) .. " tool call(s)")
		end
	end
	return bullets
end

local function toolHasError(tool: { [string]: any }): boolean
	if tool.isError == true or tool.is_error == true or tool.error == true then
		return true
	end
	if type(tool.status) == "string" then
		local st = string.lower(tool.status)
		if st == "error" or st == "failed" or st == "cancelled" then
			return true
		end
	end
	return false
end

local function toolTargetPath(tool: { [string]: any }): string?
	local target = tool.target or tool.path
	if type(target) == "string" and target ~= "" then
		return target
	end
	if type(tool.args) == "table" and type(tool.args.path) == "string" and tool.args.path ~= "" then
		return tool.args.path
	end
	return nil
end

local function buildOmpSnapshot(cx: WindowCx, targetPane: number, info: PaneInfo?): { [string]: any }?
	local ok, messages = pcall(function()
		return cx.agents:transcript(targetPane, { last = MAX_TRANSCRIPT_MESSAGES })
	end)
	if not ok or type(messages) ~= "table" or #messages == 0 then
		return nil
	end

	local agentMeta: AgentBlock? = nil
	local listOk, agents = pcall(function()
		return cx.agents:list()
	end)
	if listOk and type(agents) == "table" then
		for _, a in agents do
			if a.pane == targetPane then
				agentMeta = a
				break
			end
		end
	end

	local turns: { { [string]: any } } = {}
	local current: { [string]: any }? = nil
	local seenFiles: { [string]: boolean } = {}

	local function flushCurrent()
		if not current then
			return
		end
		local resp = table.concat(current._responses, "\n\n")
		current.response = resp
		current.bullets = extractBullets(resp, current.files, current.tools)
		current._responses = nil
		table.insert(turns, current)
		current = nil
		seenFiles = {}
	end

	for idx, msg in messages do
		if msg.role == "user" then
			flushCurrent()
			local prompt = if type(msg.text) == "string" then trim(msg.text) else ""
			current = {
				i = #turns + 1,
				id = "omp-" .. tostring(idx) .. "-" .. tostring(#turns + 1),
				topic = extractTopic(prompt),
				prompt = prompt,
				_responses = {},
				files = {},
				tools = 0,
				err = false,
				bullets = {},
			}
		elseif msg.role == "assistant" then
			if not current then
				current = {
					i = #turns + 1,
					id = "omp-" .. tostring(idx) .. "-" .. tostring(#turns + 1),
					topic = "Assistant",
					prompt = "",
					_responses = {},
					files = {},
					tools = 0,
					err = false,
					bullets = {},
				}
			end
			if type(msg.text) == "string" and trim(msg.text) ~= "" then
				table.insert(current._responses, trim(msg.text))
			end
			if type(msg.tools) == "table" then
				for _, tool in msg.tools do
					current.tools += 1
					if type(tool) == "table" then
						if toolHasError(tool) then
							current.err = true
						end
						local p = toolTargetPath(tool)
						if p and not seenFiles[p] then
							seenFiles[p] = true
							table.insert(current.files, p)
						end
					end
				end
			end
		end
	end
	flushCurrent()

	local model: string? = nil
	if agentMeta and type(agentMeta.model) == "string" and agentMeta.model ~= "" then
		model = agentMeta.model
	end
	local state: string? = nil
	if agentMeta and type(agentMeta.state) == "string" and agentMeta.state ~= "" then
		state = agentMeta.state
	end
	local cwd: string? = if info and info.cwd ~= "" then info.cwd else nil
	if not cwd and agentMeta and type(agentMeta.cwd) == "string" and agentMeta.cwd ~= "" then
		cwd = agentMeta.cwd
	end

	return {
		source = "omp",
		pane = tostring(targetPane),
		title = if info and info.title ~= "" then info.title else "omp",
		state = state,
		model = model,
		cwd = cwd,
		count = #turns,
		turns = turns,
	}
end

local function findAgentState(cx: WindowCx, paneId: number): AgentBlock?
	local ok, agents = pcall(function()
		return cx.agents:list()
	end)
	if not ok or type(agents) ~= "table" then
		return nil
	end
	for _, a in agents do
		if a.pane == paneId then
			return a
		end
	end
	return nil
end

local function buildPayloadForPane(cx: WindowCx, targetPane: number?): { [string]: any }
	if not targetPane then
		return { source = "none", count = 0, turns = {} }
	end
	local info = cx.session:pane(targetPane)
	local agentMeta = findAgentState(cx, targetPane)

	-- 1. Prefer Pi's rich per-pane JSON snapshot (LLM summaries, timing, gaps, usage).
	local piSnap = readPiSnapshot(targetPane)
	if piSnap then
		local out: { [string]: any } = {
			source = "pi",
			pane = tostring(targetPane),
			title = if info and info.title ~= "" then info.title else "pi",
			cwd = if type(piSnap.cwd) == "string" and piSnap.cwd ~= "" then piSnap.cwd elseif info then info.cwd else nil,
			updated = piSnap.updated,
			count = piSnap.count,
			timing = piSnap.timing,
			turns = piSnap.turns or {},
		}
		if agentMeta and type(agentMeta.state) == "string" then
			out.state = agentMeta.state
		elseif info and info.busy then
			out.state = "working"
		end
		return out
	end

	-- 2. Otherwise read omp's live TSP chat transcript directly.
	local ompSnap = buildOmpSnapshot(cx, targetPane, info)
	if ompSnap then
		return ompSnap
	end

	-- 3. Fallback empty state showing which pane is tracked.
	local fallbackSource = if agentMeta then "agent" else "shell"
	return {
		source = fallbackSource,
		pane = tostring(targetPane),
		title = if info and info.title ~= "" then info.title else nil,
		state = if agentMeta and type(agentMeta.state) == "string" then agentMeta.state elseif info and info.busy then "working" else nil,
		model = if agentMeta and type(agentMeta.model) == "string" then agentMeta.model else nil,
		cwd = if info and info.cwd ~= "" then info.cwd else nil,
		count = 0,
		turns = {},
	}
end

local function findOutlineBlocksInTab(cx: WindowCx, tab: number): { PaneInfo }
	local out: { PaneInfo } = {}
	for _, p in cx.session:panes() do
		if p.tab == tab and p.block == BLOCK_KIND then
			table.insert(out, p)
		end
	end
	return out
end

local function findAllOutlineBlocks(cx: WindowCx): { PaneInfo }
	local out: { PaneInfo } = {}
	for _, p in cx.session:panes() do
		if p.block == BLOCK_KIND and not p.parked then
			table.insert(out, p)
		end
	end
	return out
end

local function isOutlineSourcePane(cx: WindowCx, paneId: number): boolean
	local piPath = getPiPanePath(paneId)
	if piPath and tern.fs.exists(piPath) then
		return true
	end
	if findAgentState(cx, paneId) ~= nil then
		return true
	end
	return false
end

local function resolveTargetForTab(cx: WindowCx, tab: number): number?
	local remembered = lastTargetByTab[tab]
	local rememberedValid = false
	local rememberedIsSource = false
	if remembered then
		local rinfo = cx.session:pane(remembered)
		if rinfo and rinfo.tab == tab and rinfo.block ~= BLOCK_KIND then
			rememberedValid = true
			rememberedIsSource = isOutlineSourcePane(cx, remembered)
		end
	end

	local focused = cx.session:focused()
	if focused then
		local finfo = cx.session:pane(focused)
		if finfo and finfo.tab == tab and finfo.block ~= BLOCK_KIND then
			if isOutlineSourcePane(cx, focused) or not rememberedIsSource then
				lastTargetByTab[tab] = focused
				return focused
			end
			return remembered
		end
	end

	if rememberedValid and rememberedIsSource then
		return remembered
	end
	for _, p in cx.session:panes() do
		if p.tab == tab and p.block ~= BLOCK_KIND and isOutlineSourcePane(cx, p.pane) then
			lastTargetByTab[tab] = p.pane
			return p.pane
		end
	end
	if rememberedValid then
		return remembered
	end
	for _, p in cx.session:panes() do
		if p.tab == tab and p.block ~= BLOCK_KIND then
			lastTargetByTab[tab] = p.pane
			return p.pane
		end
	end
	return nil
end

local function findSplitRatioForPane(node: TabTree, paneId: number): number?
	local first = node[1]
	local second = node[2]
	if not first or not second or node.split ~= "right" then
		return nil
	end
	if second.pane == paneId and type(node.ratio) == "number" then
		return math.max(0.15, math.min(0.60, 1 - node.ratio))
	end
	return findSplitRatioForPane(first, paneId) or findSplitRatioForPane(second, paneId)
end

local function signatureOf(targetPane: number?, payload: { [string]: any }): string
	local ok, encoded = pcall(function()
		return tern.json.encode(payload)
	end)
	local body = if ok then encoded else ""
	return tostring(targetPane or "") .. "|" .. body
end

local function pushBlockUpdate(cx: WindowCx, blockPane: number, targetPane: number?, force: boolean)
	local payload = buildPayloadForPane(cx, targetPane)
	local sig = signatureOf(targetPane, payload)
	if not force and lastSignatureByBlock[blockPane] == sig then
		return
	end
	lastSignatureByBlock[blockPane] = sig
	cx.hosts:send(nil, {
		op = "update",
		blockPane = blockPane,
		targetPane = if targetPane then tostring(targetPane) else nil,
		payload = payload,
	}):next(function(_answer, err, _freshCx)
		if err then
			lastSignatureByBlock[blockPane] = nil
		end
	end)
end

local function syncAll(cx: WindowCx, force: boolean)
	local blocks = findAllOutlineBlocks(cx)
	if #blocks == 0 then
		return
	end
	for _, blk in blocks do
		if blk.tab then
			local target = resolveTargetForTab(cx, blk.tab)
			pushBlockUpdate(cx, blk.pane, target, force)
		end
	end
end

local function schedulePoll()
	if pollTimer then
		return
	end
	pollTimer = tern.timer(POLL_MS, function(freshCx)
		pollTimer = nil
		local cx = freshCx or lastWindowCx
		if not cx then
			return
		end
		lastWindowCx = cx
		local blocks = findAllOutlineBlocks(cx)
		if #blocks == 0 then
			return
		end
		cx.hosts:send(nil, { op = "poll" }):next(function(answer, _err, postCx)
			local useCx = postCx or cx
			local forceSet: { [number]: boolean } = {}
			if type(answer) == "table" and type(answer.requested) == "table" then
				for _, pid in answer.requested do
					forceSet[pid] = true
				end
			end
			for _, blk in findAllOutlineBlocks(useCx) do
				if blk.tab then
					local target = resolveTargetForTab(useCx, blk.tab)
					pushBlockUpdate(useCx, blk.pane, target, forceSet[blk.pane] == true)
				end
			end
		end)
		schedulePoll()
	end)
end

tern.command({
	id = "toggle",
	title = "Toggle beside panel",
	icon = "list",
	keys = { "ctrl+alt+o" },
	run = function(cx)
		lastWindowCx = cx
		local focused = cx.session:focused()
		if not focused then
			cx:toast("warning", "Outline", "No focused pane")
			return
		end
		local finfo = cx.session:pane(focused)
		if not finfo or not finfo.tab then
			return
		end
		local tab = finfo.tab
		local existing = findOutlineBlocksInTab(cx, tab)
		if #existing > 0 then
			local layout = cx.session:layout(tab)
			for _, blk in existing do
				if layout then
					local ratio = findSplitRatioForPane(layout.root, blk.pane)
					if ratio then
						savedRatioByTab[tab] = ratio
					end
				end
				lastSignatureByBlock[blk.pane] = nil
				cx.layout:close(blk.pane)
			end
			return
		end

		local target = resolveTargetForTab(cx, tab)
		if not target then
			cx:toast("warning", "Outline", "No target pane in this tab")
			return
		end
		local ratio = savedRatioByTab[tab] or DEFAULT_RATIO
		local args = { tostring(target) }
		local blkPane = cx:new_block(BLOCK_KIND, args, "beside", {
			target = target,
			dir = "right",
			ratio = ratio,
			focus = false,
		})
		if not blkPane then
			cx:toast("error", "Outline", "Could not open outline block")
			return
		end
		lastSignatureByBlock[blkPane] = nil
		pushBlockUpdate(cx, blkPane, target, true)
		schedulePoll()
	end,
})

tern.command({
	id = "refresh",
	title = "Refresh",
	icon = "repeat",
	run = function(cx)
		lastWindowCx = cx
		syncAll(cx, true)
		schedulePoll()
	end,
})

tern.on("focus", function(ev, cx)
	lastWindowCx = cx
	local finfo = cx.session:pane(ev.pane)
	if not finfo or not finfo.tab then
		return
	end
	if finfo.block == BLOCK_KIND then
		local target = resolveTargetForTab(cx, finfo.tab)
		pushBlockUpdate(cx, ev.pane, target, false)
		schedulePoll()
		return
	end
	local target = resolveTargetForTab(cx, finfo.tab)
	local blocks = findOutlineBlocksInTab(cx, finfo.tab)
	for _, blk in blocks do
		pushBlockUpdate(cx, blk.pane, target, false)
	end
	if #blocks > 0 then
		schedulePoll()
	end
end)

tern.on("pane_created", function(ev, cx)
	lastWindowCx = cx
	local pinfo = cx.session:pane(ev.pane)
	if not pinfo or not pinfo.tab or pinfo.block ~= BLOCK_KIND then
		return
	end
	local target = resolveTargetForTab(cx, pinfo.tab)
	pushBlockUpdate(cx, ev.pane, target, true)
	schedulePoll()
end)

tern.on("agent_state", function(ev, cx)
	lastWindowCx = cx
	local pinfo = cx.session:pane(ev.pane)
	if not pinfo or not pinfo.tab then
		return
	end
	local blocks = findOutlineBlocksInTab(cx, pinfo.tab)
	for _, blk in blocks do
		if lastTargetByTab[pinfo.tab] == ev.pane then
			pushBlockUpdate(cx, blk.pane, ev.pane, false)
		end
	end
end)

tern.on("agent_finished", function(ev, cx)
	lastWindowCx = cx
	local pinfo = cx.session:pane(ev.pane)
	if not pinfo or not pinfo.tab then
		return
	end
	local blocks = findOutlineBlocksInTab(cx, pinfo.tab)
	for _, blk in blocks do
		if lastTargetByTab[pinfo.tab] == ev.pane then
			pushBlockUpdate(cx, blk.pane, ev.pane, true)
		end
	end
end)

tern.on("pane_closed", function(ev, cx)
	lastWindowCx = cx
	lastSignatureByBlock[ev.pane] = nil
	for tab, tid in lastTargetByTab do
		if tid == ev.pane then
			lastTargetByTab[tab] = nil
		end
	end
end)

tern.on("window_start", function(cx)
	lastWindowCx = cx
	if #findAllOutlineBlocks(cx) > 0 then
		syncAll(cx, true)
		schedulePoll()
	end
end)

tern.on("unload", function(_cx)
	if pollTimer then
		pollTimer:cancel()
		pollTimer = nil
	end
end)
