{
  config,
  lib,
  appearance,
  ...
}:

# AeroSpace tiling-WM config, mirroring the niri keymap from
# home/desktop/niri.nix as closely as an i3-style tiler permits.
#
# Key differences from niri (impossible to mirror exactly):
#   - niri is *scrollable*-tiling (columns slide horizontally, infinite
#     row); AeroSpace is BSP/tiles. There is no analog for
#     consume-or-expel, switch-preset-column-width, or
#     toggle-column-tabbed-display. We approximate `Mod+c` with
#     `layout accordion horizontal` (collapses siblings into a tab-like
#     strip).
#   - niri uses `Mod` = Super (the macOS Cmd key). On macOS, Cmd
#     conflicts heavily with system shortcuts (Cmd+W closes app,
#     Cmd+Q quits, Cmd+Space is Spotlight). We use **Alt (Option)** as
#     the mod so Cmd-based shortcuts in apps keep working unchanged.
#     If you want a Super-like feel, change `alt-` to `cmd-` below and
#     accept the conflicts.
#   - macOS reserves Mission Control / Mac workspaces; AeroSpace
#     advises disabling "Automatically rearrange Spaces based on most
#     recent use" in System Settings → Desktop & Dock before use.

let
  # AeroSpace launches under launchd at login with a sparse PATH
  # (`/usr/bin:/bin:/usr/sbin:/sbin`). nix-installed scripts live in
  # `/etc/profiles/per-user/<user>/bin/`, which is NOT on that PATH, so
  # bare `aerospace-window-switcher` / `app-launcher` resolved to
  # nothing. Reference the user's home-manager profile directly so the
  # exec-and-forget bindings hit the real store path on every launch.
  homeDir = config.home.homeDirectory;
  binPath = "${config.home.profileDirectory}/bin";
in
{
  xdg.configFile."aerospace/aerospace.toml".text = appearance.render ''
    # Config schema v2 — explicit persistent-workspaces replaces v1's implicit
    # inference from workspace keybindings and eliminates the reload warning.
    config-version = 2
    persistent-workspaces = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "10"]

    # Managed by Home Manager LaunchAgent (`org.nix-home.aerospace`, KeepAlive)
    # below so AeroSpace recovers from crashes and Homebrew cask upgrades
    # without racing macOS's SMAppService login item.
    start-at-login = false

    # macOS "Spaces" interferes with multi-monitor focus. AeroSpace
    # docs recommend disabling the corresponding system setting; this
    # flag avoids fighting it when it's on.
    #
    # Also launches JankyBorders (`borders`, from FelixKratz/formulae,
    # declared in machines.toml/darwin/homebrew.nix) — a tiny daemon
    # that paints a colored outline around the focused window. Tying
    # it to AeroSpace startup means borders comes up and goes down
    # with the WM; no separate LaunchAgent to manage.
    #
    # Colors track `appearance` via `appearance.render` (Gruvbox Dark on
    # mac-work; Catppuccin Mocha fallback): active = lavender, inactive = surface1.
    after-startup-command = [
      'exec-and-forget /opt/homebrew/bin/borders active_color=0xffb4befe inactive_color=0xff45475a width=4.0 style=round hidpi=on'
    ]

    # Push workspace switches straight into SketchyBar so workspace pills stay
    # event-driven. Uses the immutable system profile path because AeroSpace runs
    # under launchd with a minimal PATH.
    exec-on-workspace-change = [
      '/bin/bash', '-c',
      '/run/current-system/sw/bin/sketchybar --trigger aerospace_workspace_change FOCUSED_WORKSPACE=$AEROSPACE_FOCUSED_WORKSPACE || true'
    ]

    # Smart gaps roughly approximating niri's column spacing.
    [gaps]
    inner.horizontal = 16
    inner.vertical   = 16
    outer.left       = 8
    outer.bottom     = 8
    # On the notched Built-in Retina Display, macOS already reserves 38pt above
    # visibleFrame and SketchyBar lives inside that notch band; external displays
    # need 40pt (34pt bar + 6pt margin) so tiled windows sit cleanly below it.
    outer.top        = [{ monitor."built-in" = 8 }, 40]
    outer.right      = 8

    # Niri-style: new windows become a new column to the right of focus.
    # AeroSpace's nearest equivalent — new windows are placed as a
    # sibling of the focused window in the parent container.
    [mode.main.binding]

    # --- Launching apps (parity with niri Mod+Return / Mod+Shift+* /
    #     Mod+Space) ---
    alt-enter        = "exec-and-forget /Applications/Ghostty.app/Contents/MacOS/ghostty"
    alt-space        = "exec-and-forget open -b com.abueammar.tinycast 'tinycast://search'"
    alt-d            = "exec-and-forget open -b com.abueammar.tinycast 'tinycast://search'"

    # Bitwarden — niri's Mod+Backslash equivalent (see
    # home/desktop/niri.nix). The brew cask installs Bitwarden.app
    # under /Applications; `open -a Bitwarden` foregrounds the
    # existing window if it's already running, otherwise launches it.
    alt-backslash    = "exec-and-forget open -a Bitwarden"

    # Window switcher — niri's Mod+s equivalent. Built on
    # `aerospace list-windows --all` + choose-gui as the fuzzy picker.
    # Script ships from home/cli/aerospace-window-switcher.nix.
    # Note: cmd-s globally would shadow every app's Save shortcut, so
    # we stick with the alt- mod used by the rest of this config.
    alt-s            = "exec-and-forget ${binPath}/aerospace-window-switcher"

    # Screenshot chords (Option+Shift+S = Capture & annotate, Control+Option+S =
    # Quick capture) are registered globally by Gridshot.app
    # (home/cli/gridshot-macos.nix); macOS symbolic hotkey #29 is disabled in
    # darwin/macos-defaults.nix so it doesn't race Gridshot.

    # --- Window actions ---
    alt-w            = "close"
    alt-shift-q      = "reload-config"
    alt-f            = "fullscreen"
    alt-f9           = "fullscreen"

    # Floating toggle — niri's Mod+V → toggle-window-floating.
    alt-v            = "layout floating tiling"

    # Tabbed column emulation — niri's Mod+c
    # (toggle-column-tabbed-display).
    alt-c            = "layout accordion horizontal"

    # --- Focus (Mod+hjkl and Mod+arrows) ---
    # Horizontal focus spills into the prev/next workspace when you
    # hit the workspace boundary. `focus --boundaries-action fail`
    # returns non-zero on the edge; the shell `||` then fires
    # `workspace --wrap-around (next|prev)`. On any non-edge window
    # `focus` succeeds and the fallback never runs — strict superset
    # of `focus left|right`. Absolute path because exec-and-forget
    # runs under launchd's sparse PATH (see binPath note above).
    # Vertical (j/k/up/down) stays as plain `focus` since workspaces
    # are a linear 1..10 list; there's no "workspace below" to spill
    # into.
    alt-h            = "exec-and-forget /opt/homebrew/bin/aerospace focus --boundaries-action fail left  || /opt/homebrew/bin/aerospace workspace --wrap-around prev"
    alt-j            = "focus down"
    alt-k            = "focus up"
    alt-l            = "exec-and-forget /opt/homebrew/bin/aerospace focus --boundaries-action fail right || /opt/homebrew/bin/aerospace workspace --wrap-around next"
    alt-left         = "exec-and-forget /opt/homebrew/bin/aerospace focus --boundaries-action fail left  || /opt/homebrew/bin/aerospace workspace --wrap-around prev"
    alt-down         = "focus down"
    alt-up           = "focus up"
    alt-right        = "exec-and-forget /opt/homebrew/bin/aerospace focus --boundaries-action fail right || /opt/homebrew/bin/aerospace workspace --wrap-around next"

    # --- Move windows (Mod+Shift+hjkl / Mod+Shift+arrows) ---
    alt-shift-h      = "move left"
    alt-shift-j      = "move down"
    alt-shift-k      = "move up"
    alt-shift-l      = "move right"
    alt-shift-left   = "move left"
    alt-shift-down   = "move down"
    alt-shift-up     = "move up"
    alt-shift-right  = "move right"

    # --- Workspaces 1..10 (Mod+1..0) ---
    alt-1            = "workspace 1"
    alt-2            = "workspace 2"
    alt-3            = "workspace 3"
    alt-4            = "workspace 4"
    alt-5            = "workspace 5"
    alt-6            = "workspace 6"
    alt-7            = "workspace 7"
    alt-8            = "workspace 8"
    alt-9            = "workspace 9"
    alt-0            = "workspace 10"

    # --- Move container to workspace (Mod+Shift+1..0) ---
    alt-shift-1      = "move-node-to-workspace 1"
    alt-shift-2      = "move-node-to-workspace 2"
    alt-shift-3      = "move-node-to-workspace 3"
    alt-shift-4      = "move-node-to-workspace 4"
    alt-shift-5      = "move-node-to-workspace 5"
    alt-shift-6      = "move-node-to-workspace 6"
    alt-shift-7      = "move-node-to-workspace 7"
    alt-shift-8      = "move-node-to-workspace 8"
    alt-shift-9      = "move-node-to-workspace 9"
    alt-shift-0      = "move-node-to-workspace 10"

    # --- Workspace cycling (Mod+Tab / Mod+Shift+Tab) ---
    alt-tab          = "workspace-back-and-forth"
    alt-shift-tab    = "workspace-back-and-forth"

    # --- Monitor focus (Mod+Ctrl+arrows) ---
    alt-ctrl-left    = "focus-monitor --wrap-around left"
    alt-ctrl-right   = "focus-monitor --wrap-around right"
    alt-ctrl-up      = "focus-monitor --wrap-around up"
    alt-ctrl-down    = "focus-monitor --wrap-around down"

    # --- Move column to other monitor (Mod+Ctrl+Shift+arrows) ---
    alt-ctrl-shift-left  = "move-node-to-monitor --wrap-around left"
    alt-ctrl-shift-right = "move-node-to-monitor --wrap-around right"
    alt-ctrl-shift-up    = "move-node-to-monitor --wrap-around up"
    alt-ctrl-shift-down  = "move-node-to-monitor --wrap-around down"

    # --- Resize (Mod+Minus / Mod+Equal / Mod+Shift+Minus / Mod+Shift+Equal) ---
    alt-minus            = "resize smart -50"
    alt-equal            = "resize smart +50"
    alt-shift-minus      = "resize height -50"
    alt-shift-equal      = "resize height +50"

    # Reset to even split (niri's Mod+R → switch-preset-column-width)
    alt-r            = "balance-sizes"

    # Sublayout toggles — accordion (tab-like) vs tiles vertical/horizontal.
    # No niri analog beyond Mod+c (above); these are AeroSpace idioms.
    alt-leftSquareBracket  = "layout tiles horizontal vertical"
    alt-rightSquareBracket = "layout accordion horizontal vertical"

    # --- Workspace bindings: pin each workspace to a specific display.
    #     Match by display model name (case-insensitive, glob-aware) so
    #     the assignment is stable even when macOS reshuffles display
    #     ordinals after unplug/replug. Physical layout left-to-right:
    #       DELL S2725QC  →  32M2V (center, 32")  →  DELL S2725QS
    #     If a listed display is not connected at the moment, AeroSpace
    #     falls back to the macOS main display for that workspace.
    [workspace-to-monitor-force-assignment]
    1  = "DELL S2725QC"
    2  = "DELL S2725QC"
    3  = "DELL S2725QC"
    4  = "32M2V"
    5  = "32M2V"
    6  = "32M2V"
    7  = "DELL S2725QS"
    8  = "DELL S2725QS"
    9  = "DELL S2725QS"
    10 = "DELL S2725QS"
  '';

  # Supervise AeroSpace via a user LaunchAgent (`KeepAlive = true`) so it
  # starts at login, recovers automatically from crashes (e.g. SIGSEGV), and
  # restarts after Homebrew cask upgrades. Invokes the bundle executable
  # directly so macOS Accessibility TCC attributes permissions to AeroSpace.app.
  launchd.agents.aerospace = {
    enable = true;
    config = {
      Label = "org.nix-home.aerospace";
      ProgramArguments = [ "/Applications/AeroSpace.app/Contents/MacOS/AeroSpace" ];
      RunAtLoad = true;
      KeepAlive = true;
      ThrottleInterval = 5;
      ProcessType = "Interactive";
      LimitLoadToSessionType = "Aqua";
      StandardOutPath = "${homeDir}/Library/Logs/aerospace.log";
      StandardErrorPath = "${homeDir}/Library/Logs/aerospace.log";
    };
  };

  # Tell the running AeroSpace daemon to re-read ~/.config/aerospace/
  # aerospace.toml after linkGeneration updates the symlink and
  # setupLaunchAgents ensures the LaunchAgent is loaded. If AeroSpace is not
  # responding yet, kickstart the LaunchAgent so it comes up cleanly.
  home.activation.aerospaceReload = lib.hm.dag.entryAfter [ "linkGeneration" "setupLaunchAgents" ] ''
    if /opt/homebrew/bin/aerospace list-modes >/dev/null 2>&1; then
      $DRY_RUN_CMD /opt/homebrew/bin/aerospace reload-config || true
    elif [ -z "''${DRY_RUN:-}" ]; then
      /bin/launchctl kickstart "gui/$(id -u)/org.nix-home.aerospace" >/dev/null 2>&1 || true
    fi
  '';
}
