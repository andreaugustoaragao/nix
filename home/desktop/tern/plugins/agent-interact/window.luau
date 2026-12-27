--!strict
-- Tern Agent Interact window half: subscribes to the host queue and opens an
-- ephemeral `tern-interact-tsp ui --request <id>` drawer directly BELOW the
-- Outline pane whenever Codex, Antigravity (agy), or Cursor needs approval or
-- masked secret entry. Closes automatically when the TSP process exits 0 and
-- returns focus to the originating agent pane.

local OUTLINE_BLOCK_KIND = "outline.panel"
local DRAWER_OUTLINE_TOP_RATIO = 0.56
local DRAWER_FALLBACK_AGENT_RATIO = 0.65
local WAIT_TIMEOUT_MS = 25000
local RETRY_BACKOFF_MS = 1500
local RATIO_TOLERANCE = 0.08

local watcherActive = false
local unloaded = false
local lastWindowCx: WindowCx? = nil
local retryTimer: TimerHandle? = nil
local drawerOwnerByPane: { [number]: number } = {}
local spawnedRequestIds: { [string]: boolean } = {}

type PendingReq = {
	id: string,
	pane: string,
	agent: string?,
	kind: string?,
	title: string?,
}

local function isEligibleAgent(agent: string?): boolean
	if type(agent) ~= "string" then
		return true
	end
	local lower = string.lower(agent)
	-- OMP and Pi already use native in-TUI overlays; never spawn a sidecar drawer for them.
	if lower == "omp" or lower == "pi" then
		return false
	end
	return true
end

local function textMatchesOutline(s: any): boolean
	if type(s) ~= "string" or s == "" then
		return false
	end
	return string.find(s, "pi%-outline%-tsp") ~= nil or string.find(s, "Pi Outline") ~= nil
end

local function isOutlinePane(cx: WindowCx, pinfo: PaneInfo): boolean
	if pinfo.block == OUTLINE_BLOCK_KIND then
		return true
	end
	if textMatchesOutline(pinfo.program) or textMatchesOutline(pinfo.title) then
		return true
	end
	if type(pinfo.running) == "table" and textMatchesOutline(pinfo.running.line) then
		return true
	end
	local ok, surf = pcall(function()
		return cx.session:surface(pinfo.pane)
	end)
	if ok and type(surf) == "table" and type(surf.surface) == "table" then
		local meta = surf.surface
		if meta.title == "Outline" and meta.mode == "inline" then
			return true
		end
	end
	return false
end

local function findOutlineInTab(cx: WindowCx, tab: number): number?
	for _, p in cx.session:panes() do
		if p.tab == tab and not p.parked and isOutlinePane(cx, p) then
			return p.pane
		end
	end
	return nil
end

local function findParentSplit(node: TabTree, paneId: number, dir: string): { id: number, ratio: number }?
	local first = node[1]
	local second = node[2]
	if not first or not second then
		return nil
	end
	if node.split == dir and second.pane == paneId and type(node.id) == "number" and type(node.ratio) == "number" then
		return { id = node.id, ratio = node.ratio }
	end
	return findParentSplit(first, paneId, dir) or findParentSplit(second, paneId, dir)
end

local function shellQuote(s: string): string
	return "'" .. string.gsub(s, "'", "'\\''") .. "'"
end

local function openDrawerForRequest(cx: WindowCx, req: PendingReq)
	if type(req.id) ~= "string" or req.id == "" then
		return
	end
	if spawnedRequestIds[req.id] then
		return
	end
	if not isEligibleAgent(req.agent) then
		return
	end
	spawnedRequestIds[req.id] = true

	local agentPane = tonumber(req.pane)
	local agentInfo = if agentPane ~= nil then cx.session:pane(agentPane) else nil
	if not agentInfo or agentInfo.tab == nil then
		local focused = cx.session:focused()
		if focused ~= nil then
			agentPane = focused
			agentInfo = cx.session:pane(focused)
		end
	end
	if not agentInfo or agentInfo.tab == nil or agentPane == nil then
		return
	end

	local tab = agentInfo.tab
	local outlinePane = findOutlineInTab(cx, tab)
	local cmd = "tern-interact-tsp ui --request " .. shellQuote(req.id)

	local drawerPane: number? = nil
	local splitDir: string
	local desiredRatio: number

	if outlinePane ~= nil then
		-- Preferred placement: directly below the Outline pane in the right column.
		splitDir = "down"
		desiredRatio = DRAWER_OUTLINE_TOP_RATIO
		drawerPane = cx.layout:split(outlinePane, "down", { command = cmd })
	else
		-- Fallback when Outline is closed: open beside the agent pane on the right.
		splitDir = "right"
		desiredRatio = DRAWER_FALLBACK_AGENT_RATIO
		drawerPane = cx.layout:split(agentPane, "right", { command = cmd })
	end

	if drawerPane == nil then
		cx:toast("error", "Agent Interact", "Could not open interaction drawer for " .. req.id)
		return
	end

	drawerOwnerByPane[drawerPane] = agentPane

	local layout = cx.session:layout(tab)
	if layout and layout.root then
		local split = findParentSplit(layout.root, drawerPane, splitDir)
		if split and math.abs(split.ratio - 0.5) <= RATIO_TOLERANCE then
			cx.layout:set_ratio(tab, split.id, desiredRatio)
		end
	end

	cx.layout:focus(drawerPane)
end

local function pollNext(cx: WindowCx)
	if unloaded or watcherActive then
		return
	end
	watcherActive = true
	lastWindowCx = cx

	cx.hosts:send(nil, { op = "wait_next" }, { timeout_ms = WAIT_TIMEOUT_MS }):next(function(answer, err, freshCx)
		watcherActive = false
		if unloaded then
			return
		end
		local useCx = freshCx or lastWindowCx
		if useCx then
			lastWindowCx = useCx
		end
		if not err and type(answer) == "table" and type(answer.requests) == "table" and useCx then
			for _, req in answer.requests do
				if type(req) == "table" then
					openDrawerForRequest(useCx, req :: PendingReq)
				end
			end
		end

		if err or (type(answer) == "table" and answer.ok == false) then
			if retryTimer then
				retryTimer:cancel()
			end
			retryTimer = tern.timer(RETRY_BACKOFF_MS, function(tcx)
				retryTimer = nil
				local nextCx = tcx or lastWindowCx
				if nextCx and not unloaded then
					pollNext(nextCx)
				end
			end)
			return
		end

		if useCx then
			pollNext(useCx)
		end
	end)
end

local function ensureWatcher(cx: WindowCx?)
	if cx == nil or unloaded then
		return
	end
	lastWindowCx = cx
	if not watcherActive and retryTimer == nil then
		pollNext(cx)
	end
end

tern.on("window_start", function(cx: WindowCx?)
	ensureWatcher(cx)
end)

tern.on("focus", function(_ev, cx: WindowCx?)
	ensureWatcher(cx)
end)

tern.on("pane_created", function(_ev, cx: WindowCx?)
	ensureWatcher(cx)
end)

tern.on("pane_closed", function(ev, cx: WindowCx?)
	if cx ~= nil then
		lastWindowCx = cx
	end
	if type(ev.pane) ~= "number" then
		return
	end
	local owner = drawerOwnerByPane[ev.pane]
	if owner ~= nil then
		drawerOwnerByPane[ev.pane] = nil
		if cx ~= nil and cx.session:pane(owner) ~= nil then
			cx.layout:focus(owner)
		end
	end
end)

tern.on("unload", function(_cx)
	unloaded = true
	watcherActive = false
	if retryTimer then
		retryTimer:cancel()
		retryTimer = nil
	end
end)
