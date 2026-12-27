--!strict
-- Tern Agent Interact host half: long-polls the host's 0700 interaction queue
-- via `tern-interact-tsp watch-queue` and wakes attached windows the instant
-- Codex, Antigravity (agy), or Cursor needs interactive approval/auth.
-- Zero secrets ever cross into Luau — only non-secret request IDs and pane IDs.

local WATCH_TIMEOUT_MS = 15000
local PROC_TIMEOUT_MS = 20000

local unloaded = false
local watchRunning = false
local waiters: { MessageEvent } = {}

local function replyAll(payload: { [string]: any })
	local batch = waiters
	waiters = {}
	for _, ev in batch do
		pcall(function()
			ev:reply(payload)
		end)
	end
end

local function pumpWatch()
	if unloaded or watchRunning or #waiters == 0 then
		return
	end
	watchRunning = true
	local ok = pcall(function()
		tern.process.run(
			{ "tern-interact-tsp", "watch-queue", "--timeout-ms", tostring(WATCH_TIMEOUT_MS) },
			{ timeout_ms = PROC_TIMEOUT_MS },
			function(res)
				watchRunning = false
				if unloaded then
					replyAll({ ok = false, unloaded = true, requests = {} })
					return
				end
				if res.status == 0 and type(res.stdout) == "string" and res.stdout ~= "" then
					local dok, decoded = pcall(function()
						return tern.json.decode(res.stdout)
					end)
					if dok and type(decoded) == "table" and type(decoded.requests) == "table" then
						replyAll({ ok = true, requests = decoded.requests })
						return
					end
				end
				replyAll({ ok = true, requests = {} })
			end
		)
	end)
	if not ok then
		watchRunning = false
		replyAll({ ok = false, error = "tern-interact-tsp not available on host", requests = {} })
	end
end

tern.on("message", function(ev, _cx): any
	local data = ev.data
	if type(data) ~= "table" then
		return { ok = false, error = "invalid payload" }
	end
	if data.op == "wait_next" then
		if unloaded then
			return { ok = false, unloaded = true, requests = {} }
		end
		table.insert(waiters, ev)
		pumpWatch()
		return nil
	end
	return { ok = false, error = "unknown op" }
end)

tern.on("unload", function()
	unloaded = true
	replyAll({ ok = false, unloaded = true, requests = {} })
end)
