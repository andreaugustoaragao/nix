--!strict
-- Tern Agent HUD window half: forwards focused pane IDs to `host.luau` so
-- multi-pane desktop windows track the focused OMP pane while `host.luau`
-- serves the 4 native `#widgetbar` widgets to local, iPad, and remote clients.

local lastSentPane: string? = nil

local function paneIdKey(paneId: number): string
	return string.format("%.0f", paneId)
end

local function notifyFocus(cx: WindowCx, paneId: number?)
	if type(paneId) ~= "number" then
		return
	end
	local key = paneIdKey(paneId)
	if key == lastSentPane then
		return
	end
	lastSentPane = key
	cx.hosts:send(nil, { op = "focus", pane = key }):next(function(_answer, err, _freshCx)
		if err then
			lastSentPane = nil
		end
	end)
end

tern.on("window_start", function(cx)
	local focused = cx.session:focused()
	if type(focused) == "number" then
		notifyFocus(cx, focused)
	end
end)

tern.on("focus", function(ev, cx)
	if type(ev.pane) == "number" then
		notifyFocus(cx, ev.pane)
	end
end)
