{ lib, ... }:

# AC power policy for mac-work.
#
# Goal: keep the Mac awake on AC so the development VM (Parallels)
# — which hosts an agent reachable remotely over Telegram and
# Matrix — stays responsive with the lid closed. AC clamshell system
# sleep is blocked 24/7 by `net.faragao.caffeinate-ac-system`, while
# displays and the session lock follow the 08:00–18:00 schedule in
# `net.faragao.caffeinate-ac` (`darwin/caffeinate.nix`).
#
# Battery behavior is intentionally left untouched. Stock macOS
# defaults (sleep ~1 min, displaysleep ~2 min) keep the laptop from
# draining when unplugged. If you need the VM reachable on battery
# too, plug it in.
#
# Why not nix-darwin's `power.sleep.computer = "never"`?
#   Upstream's modules/power/sleep.nix drives `systemsetup
#   -setComputerSleep`, which writes the same value to every power
#   source (AC, battery, UPS). That would disable battery sleep too
#   and shorten battery life dramatically. We need AC-only
#   granularity, and only `pmset -c` exposes it — so we extend the
#   existing `power` activation script with mkAfter rather than
#   introducing a new key under system.activationScripts (custom
#   keys aren't wired into the master activator in
#   modules/system/activation-scripts.nix).
{
  system.activationScripts.power.text = lib.mkAfter ''
    /usr/bin/pmset -c sleep 0
    # Disable Wake for network access on AC (already 0 on battery).
    # sleep 0 already keeps AC awake; suppressing DarkWake/WoL churn
    # mitigates M5 Max (T6050) PMC0 rail:DCS transition latency panics.
    /usr/bin/pmset -c womp 0
    # High Power Mode on AC only (2 = high power, 0 = automatic on battery)
    # for sustained Metal inference, builds, and VM throughput.
    /usr/bin/pmset -c powermode 2
  '';
}
