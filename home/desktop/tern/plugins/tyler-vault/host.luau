--!strict
-- Tern Tyler Vault host half: polls `automation-personal` and `automation-work`
-- via `tyler-vault-ctl`, serves the native `#widgetbar` status widget with
-- interactive card controls, and renders the non-secret `tyler-vault.panel` block.
-- Secret operations (unlock, decide_request, save_item) are NEVER implemented
-- in Luau — they always delegate to an interactive TTY split.

local PROFILES = { "automation-personal", "automation-work" }
local POLL_MS = 4000
local CMD_TIMEOUT_MS = 5000

type ProfileState = {
	profile: string,
	loaded: boolean,
	ok: boolean,
	err: string?,
	exists: boolean,
	locked: boolean,
	screenLocked: boolean,
	unattendedUnlocked: boolean,
	blindFillReady: boolean,
	mode: string,
	items: { { [string]: any } },
	grants: { { [string]: any } },
	agents: { { [string]: any } },
	requests: { { [string]: any } },
	paused: { { [string]: any } },
	activity: { { [string]: any } },
	sudoTasks: { { [string]: any } },
	sudoGrants: { { [string]: any } },
	sudoPending: { { [string]: any } },
}

type BlockState = {
	profile: string,
	confirmLockdown: boolean,
}

type ActiveBlock = {
	state: BlockState,
	cx: BlockCx,
}

local ui = tern.ui
local activeBlocks: { [number]: ActiveBlock } = {}
local selectedWidgetProfile = "automation-work"
local pollTimer: TimerHandle? = nil
local unloaded = false
local refreshInFlight = false
local refreshPending = false
local lastSignature = ""
local function makeEmptyProfile(profile: string): ProfileState
	return {
		profile = profile,
		loaded = false,
		ok = false,
		err = nil,
		exists = false,
		locked = true,
		screenLocked = false,
		unattendedUnlocked = false,
		blindFillReady = false,
		mode = "unknown",
		items = {},
		grants = {},
		agents = {},
		requests = {},
		paused = {},
		activity = {},
		sudoTasks = {},
		sudoGrants = {},
		sudoPending = {},
	}
end

local profileStates: { [string]: ProfileState } = {
	["automation-personal"] = makeEmptyProfile("automation-personal"),
	["automation-work"] = makeEmptyProfile("automation-work"),
}

local function isValidProfile(p: string?): boolean
	return p == "automation-personal" or p == "automation-work"
end

local function profileLabel(p: string): string
	if p == "automation-personal" then
		return "Personal"
	elseif p == "automation-work" then
		return "Work"
	end
	return p
end

local function decodeJson(raw: string): { [string]: any }?
	if raw == "" then
		return nil
	end
	local ok, parsed = pcall(function()
		return tern.json.decode(raw)
	end)
	if ok and type(parsed) == "table" then
		return parsed
	end
	return nil
end

local function runCtl(profile: string, args: { string }, stdin: string?, cb: (ProcessResult) -> ())
	local argv: { string } = { "tyler-vault-ctl", "--profile", profile }
	for _, a in args do
		table.insert(argv, a)
	end
	local opts: ProcessOptions = { timeout_ms = CMD_TIMEOUT_MS }
	if stdin ~= nil then
		opts.stdin = stdin
	end
	local ok = pcall(function()
		tern.process.run(argv, opts, function(res)
			cb(res)
		end)
	end)
	if not ok then
		cb({ status = -1, stdout = "", stderr = "failed to spawn tyler-vault-ctl", timed_out = false })
	end
end

local function renderAllBlocks()
	for _, entry in activeBlocks do
		entry.cx:render()
	end
end

local function totalPending(ps: ProfileState): number
	return #ps.requests + #ps.paused + #ps.sudoPending
end

local function totalSudoLeases(ps: ProfileState): number
	return #ps.sudoTasks + #ps.sudoGrants
end

local function formatRemainingTtl(expiresAt: any): string
	if type(expiresAt) ~= "number" then
		return ""
	end
	local rem = math.floor(expiresAt - os.time())
	if rem <= 0 then
		return "expiring"
	elseif rem < 60 then
		return string.format("%ds left", rem)
	end
	return string.format("%dm left", math.ceil(rem / 60))
end

local function stateSummary(ps: ProfileState): string
	if not ps.loaded then
		return "Loading…"
	end
	if not ps.ok then
		return "Unavailable"
	end
	if not ps.exists then
		return "Not created"
	end
	if ps.screenLocked then
		return "Screen locked"
	end
	if ps.locked then
		if ps.unattendedUnlocked then
			return "Locked (unattended)"
		end
		return "Locked"
	end
	if ps.mode ~= "" and ps.mode ~= "unknown" then
		return "Unlocked (" .. ps.mode .. ")"
	end
	return "Unlocked"
end

local function shortProfileMark(tag: string, ps: ProfileState): string
	if not ps.loaded then
		return tag .. "…"
	end
	if not ps.ok or not ps.exists then
		return tag .. "—"
	end
	if ps.screenLocked then
		return tag .. "🔒"
	end
	if ps.locked then
		return tag .. "🔒"
	end
	return tag .. "✓"
end

local function computeSignature(): string
	local parts: { string } = { selectedWidgetProfile }
	for _, p in PROFILES do
		local ps = profileStates[p]
		table.insert(
			parts,
			string.format(
				"%s:%s:%s:%s:%s:%d:%d:%d:%d:%d:%d:%d",
				tostring(ps.loaded),
				tostring(ps.ok),
				tostring(ps.exists),
				tostring(ps.locked),
				tostring(ps.screenLocked),
				#ps.items,
				#ps.grants,
				#ps.requests,
				#ps.paused,
				#ps.sudoTasks,
				#ps.sudoGrants,
				#ps.activity
			)
		)
	end
	return table.concat(parts, "|")
end

local function notifyViews(force: boolean)
	local sig = computeSignature()
	if force or sig ~= lastSignature then
		lastSignature = sig
		tern.chrome.refresh()
		renderAllBlocks()
	end
end

local function fetchProfile(profile: string, done: () -> ())
	local nextState = makeEmptyProfile(profile)

	runCtl(profile, { "status" }, nil, function(res)
		local data = if res.status == 0 then decodeJson(res.stdout) else nil
		if data then
			nextState.ok = true
			nextState.exists = data.exists == true
			nextState.locked = data.locked ~= false
			nextState.screenLocked = data.screen_locked == true
			nextState.unattendedUnlocked = data.unattended_unlocked == true
			nextState.blindFillReady = data.blind_fill_ready == true
			if type(data.mode) == "string" then
				nextState.mode = data.mode
			end
		else
			nextState.ok = false
			nextState.err = if res.stderr ~= "" then res.stderr else "status failed"
		end

		if not (nextState.ok and nextState.exists and not nextState.locked) then
			nextState.loaded = true
			profileStates[profile] = nextState
			done()
			return
		end

		local remaining = 5
		local function stepDone()
			remaining -= 1
			if remaining <= 0 then
				nextState.loaded = true
				profileStates[profile] = nextState
				done()
			end
		end

		runCtl(profile, { "list" }, nil, function(r)
			local d = if r.status == 0 then decodeJson(r.stdout) else nil
			if d and type(d.items) == "table" then
				nextState.items = d.items
			end
			stepDone()
		end)

		runCtl(profile, { "agents" }, nil, function(r)
			local d = if r.status == 0 then decodeJson(r.stdout) else nil
			if d then
				if type(d.grants) == "table" then
					nextState.grants = d.grants
				end
				if type(d.agents) == "table" then
					nextState.agents = d.agents
				end
			end
			stepDone()
		end)

		runCtl(profile, { "requests" }, nil, function(r)
			local d = if r.status == 0 then decodeJson(r.stdout) else nil
			if d then
				if type(d.requests) == "table" then
					nextState.requests = d.requests
				end
				if type(d.paused) == "table" then
					nextState.paused = d.paused
				end
			end
			stepDone()
		end)

		runCtl(profile, { "activity" }, nil, function(r)
			local d = if r.status == 0 then decodeJson(r.stdout) else nil
			if d and type(d.activity) == "table" then
				nextState.activity = d.activity
			end
			stepDone()
		end)

		-- Optional sudo_leases check: older binaries may reject it as disallowed;
		-- handle failure silently as empty leases.
		runCtl(profile, { "call", "sudo_leases" }, "{}", function(r)
			if r.status == 0 then
				local d = decodeJson(r.stdout)
				if d then
					if type(d.tasks) == "table" then
						nextState.sudoTasks = d.tasks
					end
					if type(d.grants) == "table" then
						nextState.sudoGrants = d.grants
					end
					if type(d.pending) == "table" then
						nextState.sudoPending = d.pending
					end
				end
			end
			stepDone()
		end)
	end)
end

local function refreshAll(force: boolean?)
	if refreshInFlight then
		refreshPending = true
		return
	end
	refreshInFlight = true
	refreshPending = false
	local pending = #PROFILES
	for _, p in PROFILES do
		fetchProfile(p, function()
			pending -= 1
			if pending <= 0 then
				refreshInFlight = false
				notifyViews(force == true)
				if refreshPending then
					refreshPending = false
					refreshAll(false)
				end
			end
		end)
	end
end

local function openTtyPrompt(profile: string, action: string, windowKey: string?)
	local argv: { string } = { "tern", "split", "@focused", "right" }
	if windowKey ~= nil then
		table.insert(argv, "--window")
		table.insert(argv, windowKey)
	end
	table.insert(argv, "--")
	table.insert(argv, "tyler-vault-ctl")
	table.insert(argv, "--profile")
	table.insert(argv, profile)
	table.insert(argv, "--auto-spawn")
	table.insert(argv, "--tty")
	table.insert(argv, "prompt")
	table.insert(argv, action)
	pcall(function()
		tern.process.run(argv, { timeout_ms = CMD_TIMEOUT_MS }, function(_res) end)
	end)
end

local function performLock(profile: string, cx: EffectCx?)
	runCtl(profile, { "call", "lock" }, "{}", function(res)
		if cx then
			if res.status == 0 then
				cx:toast("info", "Tyler Vault", "Locked " .. profileLabel(profile))
			else
				cx:toast("error", "Tyler Vault", "Lock failed for " .. profileLabel(profile))
			end
		end
		refreshAll(true)
	end)
end

local function performLockdown(profile: string, cx: EffectCx?)
	runCtl(profile, { "call", "lockdown" }, "{}", function(res)
		if cx then
			if res.status == 0 then
				cx:toast("warning", "Tyler Vault", "Lockdown triggered for " .. profileLabel(profile))
			else
				cx:toast("error", "Tyler Vault", "Lockdown failed for " .. profileLabel(profile))
			end
		end
		refreshAll(true)
	end)
end

local function performSudoRevoke(profile: string, target: { task: string?, grant_id: string? }?, cx: EffectCx?)
	local body = if target then tern.json.encode(target) else "{}"
	runCtl(profile, { "call", "sudo_revoke" }, body, function(res)
		if cx then
			if res.status == 0 then
				cx:toast("info", "Tyler Vault", "Revoked sudo lease(s) for " .. profileLabel(profile))
			else
				cx:toast("error", "Tyler Vault", "Failed to revoke sudo lease(s)")
			end
		end
		refreshAll(true)
	end)
end

local function performGrantRevoke(profile: string, grantId: string, cx: EffectCx?)
	local body = tern.json.encode({ id = grantId })
	runCtl(profile, { "call", "revoke" }, body, function(res)
		if cx then
			if res.status == 0 then
				cx:toast("info", "Tyler Vault", "Revoked grant " .. grantId)
			else
				cx:toast("error", "Tyler Vault", "Failed to revoke grant")
			end
		end
		refreshAll(true)
	end)
end

-- Register native #widgetbar status widget
tern.chrome.widget("status", {
	name = "Tyler Vault",
	description = "Live status and quick controls for Tyler Agent Vault profiles",
	icon = "shield",
	styles = { "text" :: WidgetStyle },
	render = function()
		local pState = profileStates["automation-personal"]
		local wState = profileStates["automation-work"]
		local totalPend = totalPending(pState) + totalPending(wState)
		local anyUnlocked = (pState.ok and pState.exists and not pState.locked)
			or (wState.ok and wState.exists and not wState.locked)
		local anyScreenLocked = pState.screenLocked or wState.screenLocked

		local tone = "muted"
		local text: string
		if totalPend > 0 then
			tone = "warn"
			text = string.format("Vault · %d pending", totalPend)
		elseif anyScreenLocked then
			tone = "warn"
			text = string.format("Vault · P%s W%s", shortProfileMark("", pState), shortProfileMark("", wState))
		elseif anyUnlocked then
			tone = "ok"
			text = string.format("Vault · P%s W%s", shortProfileMark("", pState), shortProfileMark("", wState))
		else
			text = string.format("Vault · P%s W%s", shortProfileMark("", pState), shortProfileMark("", wState))
		end

		local sel = profileStates[selectedWidgetProfile] or wState
		local unlocked = sel.ok and sel.exists and not sel.locked
		local pendCount = totalPending(sel)

		local sudoCount = totalSudoLeases(sel)
		local controls: { { [string]: any } } = {}
		if unlocked then
			table.insert(controls, { id = "lock", label = "Lock" })
			if sudoCount > 0 then
				table.insert(controls, { id = "sudo_revoke", label = "Revoke Sudo" })
			end
			table.insert(controls, { id = "refresh", label = "Refresh" })
		else
			table.insert(controls, { id = "unlock", label = "Unlock…" })
			table.insert(controls, { id = "refresh", label = "Refresh" })
		end

		local card: { { [string]: any } } = {
			{
				id = "profile",
				tabs = true,
				actions = {
					{
						id = "automation-personal",
						label = "Personal",
						selected = selectedWidgetProfile == "automation-personal",
					},
					{
						id = "automation-work",
						label = "Work",
						selected = selectedWidgetProfile == "automation-work",
					},
				},
			},
			{
				label = "State",
				text = stateSummary(sel),
				tone = if sel.screenLocked then "warn" elseif unlocked then "ok" else "muted",
			},
			{
				label = "Items",
				text = tostring(#sel.items),
			},
			{
				label = "Grants / Sudo",
				text = string.format("%d / %d", #sel.grants, sudoCount),
				tone = if sudoCount > 0 then "warn" else nil,
			},
			{
				label = "Pending",
				text = tostring(pendCount),
				tone = if pendCount > 0 then "warn" else "muted",
			},
			{
				id = "controls",
				label = "Actions",
				text = profileLabel(selectedWidgetProfile),
				actions = controls,
			},
		}

		if unlocked then
			table.insert(card, {
				id = "emergency",
				label = "Emergency",
				text = "Revoke sessions",
				tone = "warn",
				actions = {
					{ id = "lockdown", label = "Lockdown" },
				},
			})
		end
		return {
			text = text,
			icon = if totalPend > 0 then "shield-alert" else "shield",
			tone = tone,
			command = "plugin.tyler-vault.open",
			card = card,
		}
	end,
})

tern.on("widget_action", function(ev, cx)
	if ev.widget ~= "status" then
		return
	end
	local act = ev.act
	if ev.row == "profile" and type(act) == "string" and isValidProfile(act) then
		selectedWidgetProfile = act
		notifyViews(true)
		return
	end
	local profile = selectedWidgetProfile
	if act == "lock" then
		performLock(profile, cx)
	elseif act == "sudo_revoke" then
		performSudoRevoke(profile, nil, cx)
	elseif act == "lockdown" then
		performLockdown(profile, cx)
	elseif act == "refresh" then
		refreshAll(true)
	elseif act == "unlock" then
		openTtyPrompt(profile, "unlock", ev.window)
		if cx then
			cx:toast("info", "Tyler Vault", "Opening unlock TTY for " .. profileLabel(profile))
		end
	end
end)

tern.on("message", function(ev): any
	local data = ev.data
	if type(data) ~= "table" then
		return { error = "invalid message" }
	end
	local op = data.op
	if op == "status" then
		return {
			selected = selectedWidgetProfile,
			profiles = {
				["automation-personal"] = {
					exists = profileStates["automation-personal"].exists,
					locked = profileStates["automation-personal"].locked,
					pending = totalPending(profileStates["automation-personal"]),
				},
				["automation-work"] = {
					exists = profileStates["automation-work"].exists,
					locked = profileStates["automation-work"].locked,
					pending = totalPending(profileStates["automation-work"]),
				},
			},
		}
	elseif op == "refresh" then
		refreshAll(true)
		return { ok = true }
	elseif op == "lock" then
		local p = if type(data.profile) == "string" and isValidProfile(data.profile)
			then data.profile
			else selectedWidgetProfile
		performLock(p, nil)
		return { ok = true, profile = p }
	elseif op == "lock_all" then
		for _, p in PROFILES do
			performLock(p, nil)
		end
		return { ok = true }
	end
	return { error = "unknown op" }
end)

-- Panel block UI rendering
local function formatOrigins(origins: any): string
	if type(origins) ~= "table" or #origins == 0 then
		return "—"
	end
	local out: { string } = {}
	for i, o in origins do
		if type(o) == "string" and o ~= "" then
			table.insert(out, o)
		end
		if i >= 2 then
			if #origins > 2 then
				table.insert(out, string.format("+%d", #origins - 2))
			end
			break
		end
	end
	return if #out > 0 then table.concat(out, ", ") else "—"
end

local function formatFieldKeys(fields: any): string
	if type(fields) ~= "table" or #fields == 0 then
		return "—"
	end
	local out: { string } = {}
	for i, f in fields do
		if type(f) == "string" and f ~= "" then
			table.insert(out, f)
		end
		if i >= 4 then
			if #fields > 4 then
				table.insert(out, "…")
			end
			break
		end
	end
	return if #out > 0 then table.concat(out, ", ") else "—"
end

local function renderPanel(state: BlockState): BlockView
	local ps = profileStates[state.profile] or makeEmptyProfile(state.profile)
	local unlocked = ps.ok and ps.exists and not ps.locked
	local pendCount = totalPending(ps)

	-- Header
	local headerLeft: { Node } = {
		ui.text({ ui.span("Tyler Vault", "strong") }),
		ui.button("Personal", {
			key = "prof-personal",
			size = "sm",
			variant = if state.profile == "automation-personal" then "primary" else "quiet",
			on = state.profile == "automation-personal",
			actions = { click = "profile_personal" },
		}),
		ui.button("Work", {
			key = "prof-work",
			size = "sm",
			variant = if state.profile == "automation-work" then "primary" else "quiet",
			on = state.profile == "automation-work",
			actions = { click = "profile_work" },
		}),
	}

	local headerRight: { Node } = {
		ui.button("", {
			key = "refresh",
			icon = "repeat",
			size = "sm",
			variant = "quiet",
			title = "Refresh (r)",
			actions = { click = "refresh" },
		}),
	}
	if unlocked then
		table.insert(
			headerRight,
			ui.button("Lock", {
				key = "lock",
				icon = "lock",
				size = "sm",
				variant = "quiet",
				title = "Lock profile (l)",
				actions = { click = "lock" },
			})
		)
		table.insert(
			headerRight,
			ui.button("Lockdown", {
				key = "lockdown",
				icon = "shield-alert",
				size = "sm",
				variant = "danger",
				actions = { click = "confirm_lockdown" },
			})
		)
	else
		table.insert(
			headerRight,
			ui.button("Unlock…", {
				key = "unlock",
				icon = "key-round",
				size = "sm",
				variant = "primary",
				title = "Unlock in TTY split (u)",
				actions = { click = "unlock" },
			})
		)
	end

	local body: { Node } = {
		ui.node("row", { key = "header", justify = "between", align = "center", wrap = true, gap = "sm" }, {
			ui.node("row", { key = "h-left", align = "center", gap = "xs" }, headerLeft),
			ui.node("row", { key = "h-right", align = "center", gap = "xs" }, headerRight),
		}),
		ui.stats({
			{
				label = "State",
				value = stateSummary(ps),
				tone = if ps.screenLocked then "warning" elseif unlocked then "success" else "muted",
			},
			{
				label = "Items",
				value = tostring(#ps.items),
			},
			{
				label = "Grants / Leases",
				value = string.format("%d / %d", #ps.grants, totalSudoLeases(ps)),
				tone = if totalSudoLeases(ps) > 0 then "warning" else nil,
			},
			{
				label = "Pending",
				value = tostring(pendCount),
				tone = if pendCount > 0 then "warning" else "muted",
			},
		}),
	}

	-- Pending Requests section
	local pendingRows: { { [string]: any } } = {}
	for i, req in ps.requests do
		local id = if type(req.id) == "string" then req.id else tostring(i)
		local kind = if type(req.kind) == "string" then req.kind else "request"
		local summary = if type(req.origin) == "string" and req.origin ~= ""
			then req.origin
			elseif type(req.reason) == "string" and req.reason ~= "" then req.reason
			else kind
		table.insert(pendingRows, {
			id = "req-" .. id,
			cells = {
				kind = { badge = { text = kind, tone = "warning" } },
				summary = summary,
				act = { button = { text = "Decide in TTY…", act = "decide_tty", variant = "primary" } },
			},
		})
	end
	for i, req in ps.paused do
		local id = if type(req.id) == "string" then req.id else tostring(i)
		local summary = if type(req.reason) == "string" and req.reason ~= "" then req.reason else "Paused request"
		table.insert(pendingRows, {
			id = "paused-" .. id,
			cells = {
				kind = { badge = { text = "paused", tone = "warning" } },
				summary = summary,
				act = { button = { text = "Decide in TTY…", act = "decide_tty", variant = "primary" } },
			},
		})
	end
	if #pendingRows > 0 then
		table.insert(body, ui.text({ ui.span("Pending Requests", "strong") }))
		table.insert(
			body,
			ui.node("table", {
				key = "pending-table",
				cols = {
					{ id = "kind", head = "Kind" },
					{ id = "summary", head = "Summary", grow = 1 },
					{ id = "act", head = "Action", align = "end" },
				},
				rows = pendingRows,
			})
		)
	end

	-- Active Grants & Sudo Leases section
	local leaseRows: { { [string]: any } } = {}
	for i, g in ps.grants do
		local gid = if type(g.id) == "string" then g.id else tostring(i)
		local agent = if type(g.agent) == "string" and g.agent ~= "" then g.agent else "agent"
		local scope = if type(g.origin) == "string" and g.origin ~= ""
			then g.origin
			elseif type(g.item) == "string" and g.item ~= "" then g.item
			else gid
		table.insert(leaseRows, {
			id = gid,
			cells = {
				kind = { badge = { text = "grant", tone = "accent" } },
				target = agent .. " → " .. scope,
				act = { button = { text = "Revoke", act = "revoke_grant", variant = "danger" } },
			},
		})
	end
	for i, t in ps.sudoTasks do
		local tid = if type(t.task) == "string" and t.task ~= "" then t.task else tostring(i)
		local agent = if type(t.agent) == "string" and t.agent ~= "" then t.agent else "agent"
		local scopeParts: { string } = {}
		if type(t.scopes) == "table" then
			for _, sc in t.scopes do
				if type(sc) == "table" and type(sc.resource) == "string" and sc.resource ~= "" then
					table.insert(scopeParts, sc.resource)
				end
			end
		end
		local scopeText = if #scopeParts > 0 then table.concat(scopeParts, ", ") else tid
		local ttl = formatRemainingTtl(t.expires_at)
		local target = agent .. " → " .. scopeText .. (if ttl ~= "" then (" (" .. ttl .. ")") else "")
		table.insert(leaseRows, {
			id = "sudo-task:" .. tid,
			cells = {
				kind = { badge = { text = "sudo lease", tone = "warning" } },
				target = target,
				act = { button = { text = "Revoke", act = "revoke_sudo_task", variant = "danger" } },
			},
		})
	end
	for i, s in ps.sudoGrants do
		local sid = if type(s.id) == "string" and s.id ~= "" then s.id else tostring(i)
		local agent = if type(s.agent) == "string" and s.agent ~= "" then s.agent else "agent"
		local res = if type(s.resource) == "string" and s.resource ~= "" then s.resource else sid
		table.insert(leaseRows, {
			id = "sudo-grant:" .. sid,
			cells = {
				kind = { badge = { text = "sudo grant", tone = "warning" } },
				target = agent .. " → " .. res,
				act = { button = { text = "Revoke", act = "revoke_sudo_grant", variant = "danger" } },
			},
		})
	end
	table.insert(body, ui.text({ ui.span("Active Grants & Sudo Leases", "strong") }))
	if #leaseRows > 0 then
		table.insert(
			body,
			ui.node("table", {
				key = "leases-table",
				cols = {
					{ id = "kind", head = "Type" },
					{ id = "target", head = "Scope", grow = 1 },
					{ id = "act", head = "Action", align = "end" },
				},
				rows = leaseRows,
			})
		)
	else
		table.insert(body, ui.text({ ui.span("No active grants or sudo leases.", "muted") }))
	end

	-- Saved Items section (non-secret metadata only)
	table.insert(body, ui.text({ ui.span("Saved Items", "strong") }))
	if #ps.items > 0 then
		local itemRows: { { [string]: any } } = {}
		for i, item in ps.items do
			local id = if type(item.id) == "string" then item.id else tostring(i)
			local alias = if type(item.alias) == "string" and item.alias ~= "" then item.alias else id
			local kind = if type(item.kind) == "string" and item.kind ~= "" then item.kind else "login"
			table.insert(itemRows, {
				id = id,
				cells = {
					alias = alias,
					kind = { badge = { text = kind, tone = "neutral" } },
					origins = formatOrigins(item.origins),
					fields = formatFieldKeys(item.fields),
				},
			})
		end
		table.insert(
			body,
			ui.node("table", {
				key = "items-table",
				cols = {
					{ id = "alias", head = "Alias" },
					{ id = "kind", head = "Kind" },
					{ id = "origins", head = "Origins", grow = 1 },
					{ id = "fields", head = "Field Keys" },
				},
				rows = itemRows,
			})
		)
	else
		table.insert(body, ui.text({ ui.span("No saved items visible.", "muted") }))
	end

	-- Recent Activity section (last 10 audit entries)
	table.insert(body, ui.text({ ui.span("Recent Activity", "strong") }))
	if #ps.activity > 0 then
		local actNodes: { Node } = {}
		local startIdx = math.max(1, #ps.activity - 9)
		for i = #ps.activity, startIdx, -1 do
			local entry = ps.activity[i]
			if type(entry) == "table" then
				local what = if type(entry.action) == "string"
					then entry.action
					elseif type(entry.event) == "string" then entry.event
					else "event"
				local ts = if type(entry.timestamp) == "string"
					then entry.timestamp
					elseif type(entry.at) == "string" then entry.at
					else ""
				local line = if ts ~= "" then (ts .. " · " .. what) else what
				table.insert(actNodes, ui.text({ ui.span(line, "muted num") }))
			end
		end
		table.insert(body, ui.node("col", { key = "activity", gap = "none" }, actNodes))
	else
		table.insert(body, ui.text({ ui.span("No recent activity.", "muted") }))
	end

	local layer: Node? = nil
	if state.confirmLockdown then
		layer = ui.col({
			ui.node("overlay", {
				key = "lockdown",
				icon = "shield-alert",
				head = "Confirm Emergency Lockdown",
				size = "sm",
				modal = true,
				foot = "layer.lockdown.foot",
			}, {
				ui.text({
					ui.span(
						"Lock down " .. profileLabel(state.profile) .. "? This immediately locks the vault and revokes active access.",
						"warning"
					),
				}),
				ui.node("row", { key = "foot", justify = "end", gap = "sm" }, {
					ui.button("Cancel", {
						key = "cancel",
						size = "sm",
						variant = "quiet",
						keys = { "esc" },
						actions = { click = "cancel_lockdown" },
					}),
					ui.button("Confirm Lockdown", {
						key = "confirm",
						size = "sm",
						variant = "danger",
						actions = { click = "do_lockdown" },
					}),
				}),
			}),
		})
	end

	return {
		main = ui.node("col", { key = "root", gap = "md" }, body),
		layer = layer,
	}
end

tern.block.define("panel", {
	font = "sans",
	mode = "screen",
	init = function(cx, _args, saved)
		local profile = "automation-work"
		if type(saved) == "table" and isValidProfile(saved.profile) then
			profile = saved.profile
		end
		local state: BlockState = {
			profile = profile,
			confirmLockdown = false,
		}
		activeBlocks[cx.pane] = { state = state, cx = cx }
		refreshAll(false)
		return state
	end,
	title = function(state)
		return "Tyler Vault · " .. profileLabel(state.profile)
	end,
	view = function(state, _cx)
		return renderPanel(state)
	end,
	save = function(state)
		-- Persist ONLY the selected profile; never persist vault data.
		return { profile = state.profile }
	end,
	key = function(state, key, cx)
		local k = key.name
		if k == "escape" then
			if state.confirmLockdown then
				state.confirmLockdown = false
				return true
			end
			return false
		elseif k == "1" then
			state.profile = "automation-personal"
			state.confirmLockdown = false
			return true
		elseif k == "2" then
			state.profile = "automation-work"
			state.confirmLockdown = false
			return true
		elseif k == "r" then
			refreshAll(true)
			return true
		elseif k == "l" then
			performLock(state.profile, cx)
			return true
		elseif k == "u" then
			openTtyPrompt(state.profile, "unlock", nil)
			cx:toast("info", "Tyler Vault", "Opening unlock TTY for " .. profileLabel(state.profile))
			return true
		end
		return false
	end,
	event = function(state, ev, cx)
		local act = ev.act
		if act == "profile_personal" then
			state.profile = "automation-personal"
			state.confirmLockdown = false
		elseif act == "profile_work" then
			state.profile = "automation-work"
			state.confirmLockdown = false
		elseif act == "refresh" then
			refreshAll(true)
		elseif act == "lock" then
			performLock(state.profile, cx)
		elseif act == "unlock" then
			openTtyPrompt(state.profile, "unlock", ev.window)
			cx:toast("info", "Tyler Vault", "Opening unlock TTY for " .. profileLabel(state.profile))
		elseif act == "decide_tty" then
			openTtyPrompt(state.profile, "decide_request", ev.window)
			cx:toast("info", "Tyler Vault", "Opening request decision TTY for " .. profileLabel(state.profile))
		elseif act == "confirm_lockdown" then
			state.confirmLockdown = true
		elseif act == "cancel_lockdown" then
			state.confirmLockdown = false
		elseif act == "do_lockdown" then
			state.confirmLockdown = false
			performLockdown(state.profile, cx)
		elseif act == "revoke_grant" and type(ev.item) == "string" then
			performGrantRevoke(state.profile, ev.item, cx)
		elseif act == "revoke_sudo_task" and type(ev.item) == "string" then
			local tid = string.gsub(ev.item, "^sudo%-task:", "")
			performSudoRevoke(state.profile, { task = tid }, cx)
		elseif act == "revoke_sudo_grant" and type(ev.item) == "string" then
			local sid = string.gsub(ev.item, "^sudo%-grant:", "")
			performSudoRevoke(state.profile, { grant_id = sid }, cx)
		end
	end,
	unmount = function(_state, cx)
		activeBlocks[cx.pane] = nil
	end,
})

local function schedulePoll()
	if unloaded then
		return
	end
	pollTimer = tern.timer(POLL_MS, function()
		pollTimer = nil
		if unloaded then
			return
		end
		refreshAll(false)
		schedulePoll()
	end)
end

-- Initial poll and timer
refreshAll(true)
schedulePoll()

tern.on("unload", function()
	unloaded = true
	if pollTimer then
		pollTimer:cancel()
		pollTimer = nil
	end
end)
