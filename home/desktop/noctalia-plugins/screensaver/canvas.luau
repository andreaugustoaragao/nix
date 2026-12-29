--!nonstrict
-- Lock screen canvas backed by wayland-screensaver --stream-socket.

local socketOverride = noctalia.getConfig("socket") or ""
local width = noctalia.getConfig("width") or 1920
local height = noctalia.getConfig("height") or 1080

local socketPath = socketOverride
if socketPath == "" then
  local runtimeDir = noctalia.getenv("XDG_RUNTIME_DIR")
  if type(runtimeDir) ~= "string" or runtimeDir == "" then
    return
  end
  local orientation = (height > width) and "portrait.sock" or "landscape.sock"
  socketPath = runtimeDir .. "/noctalia-screensaver/" .. orientation
end

desktopWidget.render(ui.pixelStream({
  key = "screensaver",
  path = socketPath,
  width = width,
  height = height,
  fit = "cover",
}))
