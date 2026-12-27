--!strict
-- Tern Tyler Vault window half: registers palette commands for opening/floating
-- the `tyler-vault.panel` block, launching interactive TTY unlock splits, and
-- locking all profiles via the host half.

local BLOCK_KIND = "tyler-vault.panel"

local function findPanelInCurrentTab(cx: WindowCx): number?
	local focused = cx.session:focused()
	local focusedInfo = if focused ~= nil then cx.session:pane(focused) else nil
	local activeTab = if focusedInfo ~= nil then focusedInfo.tab else nil
	for _, pane in cx.session:panes() do
		if pane.block == BLOCK_KIND and (activeTab == nil or pane.tab == activeTab) then
			return pane.pane
		end
	end
	return nil
end

local function openPanel(cx: WindowCx)
	local existing = findPanelInCurrentTab(cx)
	if existing ~= nil then
		cx.layout:focus(existing)
		return
	end
	local focused = cx.session:focused()
	if focused ~= nil then
		cx.layout:split(focused, "right", { block = BLOCK_KIND })
	else
		cx.layout:new_tab({ block = BLOCK_KIND })
	end
end

local function floatPanel(cx: WindowCx)
	local existing = findPanelInCurrentTab(cx)
	if existing ~= nil then
		cx.layout:float(existing)
		return
	end
	local pane = cx:new_block(BLOCK_KIND, nil, "beside")
	if pane == nil then
		local focused = cx.session:focused()
		pane = if focused ~= nil
			then cx.layout:split(focused, "right", { block = BLOCK_KIND })
			else cx.layout:new_tab({ block = BLOCK_KIND })
	end
	if pane ~= nil then
		cx.layout:float(pane)
	end
end

local function openUnlockSplit(cx: WindowCx, profile: string)
	local focused = cx.session:focused()
	local cmd = "tyler-vault-ctl --profile " .. profile .. " --auto-spawn --tty prompt unlock"
	if focused ~= nil then
		cx.layout:split(focused, "right", { command = cmd })
	else
		cx.layout:new_tab({ command = cmd })
	end
end

tern.command({
	id = "open",
	title = "Tyler Vault: Open Panel",
	run = function(cx)
		openPanel(cx)
	end,
})

tern.command({
	id = "float",
	title = "Tyler Vault: Float Panel (PiP)",
	run = function(cx)
		floatPanel(cx)
	end,
})

tern.command({
	id = "unlock-personal",
	title = "Tyler Vault: Unlock Personal (TTY)",
	run = function(cx)
		openUnlockSplit(cx, "automation-personal")
	end,
})

tern.command({
	id = "unlock-work",
	title = "Tyler Vault: Unlock Work (TTY)",
	run = function(cx)
		openUnlockSplit(cx, "automation-work")
	end,
})

tern.command({
	id = "lock-all",
	title = "Tyler Vault: Lock All Profiles",
	run = function(cx)
		cx.hosts:send(nil, { op = "lock_all" }):next(function(_answer, err, freshCx)
			if not freshCx then
				return
			end
			if err then
				freshCx:toast("error", "Tyler Vault", "Failed to lock all profiles: " .. err)
			else
				freshCx:toast("info", "Tyler Vault", "Locked Personal and Work profiles")
			end
		end)
	end,
})
