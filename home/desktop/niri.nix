{
  config,
  pkgs,
  unstable-pkgs,
  lib,
  hostName,
  personalOnly,
  appearance,
  isVm ? false,
  isWorkstation ? false,
  lockScreen ? false,
  useDms ? false,
  useNoctalia ? false,
  useFulcrumV2 ? false,
  useTyler ? false,
  ...
}:

let
  fileManager =
    if config.programs.vereda.enable then lib.getExe config.programs.vereda.package else "thunar";
  fileManagerAppId =
    if config.programs.vereda.enable then
      "^io\\\\.github\\\\.andrearagao\\\\.vereda$"
    else
      "(?i)^thunar$";
  hasVitals = hostName == "prl-dev-vm" || hostName == "workstation";
  hasHerdr = hostName == "prl-dev-vm" || hostName == "workstation";
  herdrFocus = lib.getExe (pkgs.callPackage ../../pkgs/herdr-focus.nix { });
  webDropdowns = lib.optionals (!personalOnly) (
    builtins.filter (app: app ? dropdownKey && (app.key != "fulcrum" || useFulcrumV2)) (
      import ./web-apps-data.nix
    )
  );
  webAppClass = app: if useTyler then "tyler-${app.key}" else "brave-${app.key}";
  webDropdownClass =
    app:
    let
      base = webAppClass app;
    in
    if app.separateDropdown or false then "${base}-dropdown" else base;
  webAppSpawnArgs =
    app:
    let
      profileArg = if useTyler then (app.tylerProfile or (lib.toLower app.profile)) else app.profile;
    in
    ''"browser-app" "--class=${webDropdownClass app}" "${profileArg}" "${app.url}"'';
  hasVoxtype = hostName == "prl-dev-vm" || hostName == "workstation";
  voxtypeBin = lib.getExe (if hostName == "workstation" then pkgs.voxtype-vulkan else pkgs.voxtype);
  noctalia = lib.getExe unstable-pkgs.noctalia;
  # Canonical dp1 (landscape) / dp2 (portrait) slot metadata — typed
  # my.displays.* options declared in ./display-options.nix, values
  # resolved per-host in flake.nix. dp2Dimensions computes the dp1
  # output's x-offset so dp1 sits flush to the right of dp2.
  inherit (config.my) displays;
  inherit (config.my.displays) dp2Dimensions;
  useStaticVirtualPositions = hostName != "prl-dev-vm";
  # prl-dev-vm renders at twice the Mac's logical resolution (Retina).
  # Use 150% scaling on the work VM with Retina enabled.
  virtualOutputScale = if hostName == "prl-dev-vm" then "1.5" else "2.0";
  startGraphicalSession = pkgs.writeShellScript "start-niri-graphical-session" ''
    set -euo pipefail
    systemctl="${pkgs.systemd}/bin/systemctl"
    niri="${unstable-pkgs.niri}/bin/niri"

    # Do not hijack the primary session's systemd/D-Bus environment when a nested
    # niri instance starts alongside an already-live compositor.
    if "$systemctl" --user is-active --quiet niri-graphical-session.service; then
      existing_socket="$("$systemctl" --user show-environment | ${pkgs.gnused}/bin/sed -n 's/^NIRI_SOCKET=//p')"
      if [ -n "$existing_socket" ] && [ "$existing_socket" != "''${NIRI_SOCKET:-}" ] && [ -S "$existing_socket" ] \
        && NIRI_SOCKET="$existing_socket" "$niri" msg version >/dev/null 2>&1; then
        exit 0
      fi
    fi

    : "''${XDG_CURRENT_DESKTOP:=niri}"
    : "''${XDG_SESSION_DESKTOP:=niri}"
    : "''${XDG_SESSION_TYPE:=wayland}"
    export XDG_CURRENT_DESKTOP XDG_SESSION_DESKTOP XDG_SESSION_TYPE

    ${pkgs.dbus}/bin/dbus-update-activation-environment --systemd WAYLAND_DISPLAY NIRI_SOCKET XDG_CURRENT_DESKTOP XDG_SESSION_DESKTOP XDG_SESSION_TYPE DISPLAY
    "$systemctl" --user start niri-graphical-session.service
    # Reload any portal already D-Bus-activated before env/graphical-session.target were ready.
    "$systemctl" --user reset-failed xdg-desktop-portal.service xdg-desktop-portal-gnome.service xdg-desktop-portal-gtk.service 2>/dev/null || true
    "$systemctl" --user try-restart xdg-desktop-portal.service
  '';
  niriPolkitAgent = lib.getExe (pkgs.callPackage ../../pkgs/niri-polkit-agent.nix { });

  # Daily-driver terminal (see ./default-terminal.nix for selection
  # logic and per-consumer string forms).
  term = import ./default-terminal.nix { inherit isVm; };
  browserProfiles = import ../../pkgs/browser-profiles.nix;
  browserWindowRules =
    lib.concatStringsSep "\n" (
      lib.mapAttrsToList (role: _: ''
        window-rule {
            match app-id="(?i)^vncviewer$" title="^agent-browser-${role} - TigerVNC"
            open-floating true
            default-column-width { proportion 0.72; }
            default-window-height { proportion 0.78; }
            open-on-output "current"
            opacity 1.0
        }
      '') browserProfiles
    )
    + lib.optionalString useTyler ''

      window-rule {
          match app-id="^tyler-automation$"
          open-floating true
          open-focused false
          default-column-width { proportion 0.76; }
          default-window-height { proportion 0.80; }
          opacity 1.0
      }
    '';

  quakeTerminal = pkgs.writeShellApplication {
    name = "quake-terminal";
    runtimeInputs = [ pkgs.kitty ];
    text = ''
      cd "$HOME"
      exec kitten panel \
        --edge=top \
        --layer=top \
        --lines=28 \
        --focus-policy=exclusive \
        --override-exclusive-zone \
        --exclusive-zone=0 \
        --app-id=quake-terminal \
        --single-instance \
        --instance-group=quake-terminal \
        --detach \
        --toggle-visibility
    '';
  };

  niriDropdown = pkgs.writeShellApplication {
    name = "niri-dropdown";
    runtimeInputs = [ pkgs.python3 ];
    text = ''
      exec python3 ${./niri-dropdown.py} "$@"
    '';
  };
  niriWorkspace = pkgs.writeShellApplication {
    name = "niri-workspace";
    runtimeInputs = [ pkgs.python3 ];
    text = ''
      exec python3 ${./niri-workspace.py} "$@"
    '';
  };

  workspaceSlotBinds =
    if isWorkstation || isVm then
      lib.concatMapStringsSep "\n" (n: ''
        Mod+${toString n} { spawn "${niriWorkspace}/bin/niri-workspace" "focus" "${toString n}"; }
      '') (lib.range 1 9)
    else
      lib.concatMapStringsSep "\n" (n: ''
        Mod+${toString n} { focus-workspace ${toString n}; }
      '') (lib.range 1 9);

  workspaceMoveSlotBinds =
    if isWorkstation || isVm then
      lib.concatMapStringsSep "\n" (n: ''
        Mod+Shift+${toString n} { spawn "${niriWorkspace}/bin/niri-workspace" "move" "${toString n}"; }
      '') (lib.range 1 9)
    else
      lib.concatMapStringsSep "\n" (n: ''
        Mod+Shift+${toString n} { move-column-to-workspace ${toString n}; }
      '') (lib.range 1 9);

  # Per-output workspaces. Only the workstation has a fixed three-monitor
  # layout (landscape dp1 + portrait dp2 + portrait HDMI-A-1) worth pinning
  # workspaces to, so it gets explicit per-output sets: Mod+1..9 land on
  # "1".."9" on dp1, "p1".."p9" on dp2, and "r1".."r9" on HDMI-A-1
  # (focus-workspace is per-output and index-based).
  #
  # The laptop (single eDP-1) emits NO workspace block and uses niri's
  # built-in dynamic workspaces — the on-screen set follows the live output
  # and grows on demand.
  #
  # Each VM display gets six persistent workspaces. Distinct names keep
  # the sets independent; Mod+1..6 selects by index on the focused output.
  mkPinnedWorkspaces =
    output: prefix: count:
    lib.concatMapStringsSep "\n" (n: ''
      workspace "${prefix}${toString n}" {
          open-on-output "${output}"
      }'') (lib.range 1 count);

  workspaceBlock =
    if isWorkstation then
      ''
        ${mkPinnedWorkspaces displays.dp1 "" 9}
        ${mkPinnedWorkspaces displays.dp2 "p" 9}
        ${mkPinnedWorkspaces "HDMI-A-1" "r" 9}
      ''
    else if isVm then
      ''
        ${mkPinnedWorkspaces displays.dp1 "" 6}
        ${mkPinnedWorkspaces displays.dp2 "p" 6}
        ${mkPinnedWorkspaces "Virtual-3" "v" 6}
      ''
    else
      "";
  scratchWorkspaceBlock =
    if isWorkstation || isVm then
      ''
        workspace "scratch" {
            open-on-output "${displays.dp1}"
        }
      ''
    else
      ''
        workspace "scratch"
      '';

  animationsBlock =
    if isVm then
      ''
        // VM: instant transitions — less compositor work through virgl.
        animations {
            off
        }
      ''
    else
      ''
        // Animations (simplified like Hyprland config)
        animations {
            slowdown 1.0

            window-open {
                duration-ms 150
                curve "ease-out-quad"
            }
            window-close {
                duration-ms 100
                curve "ease-out-quad"
            }
            workspace-switch {
                duration-ms 200
                curve "ease-out-quad"
            }
        }
      '';
in
{
  # Always install hyprpolkitagent. DMS 1.4.6 ships a PolkitAuthModal
  # but it logs "Polkit not available — authentication prompts disabled.
  # This requires a newer version of Quickshell." and registers nothing
  # against polkit. Until Quickshell exposes polkit primitives, we run
  # hyprpolkitagent on DMS hosts too. Drop this once DMS's PolkitService
  # actually owns the auth-agent slot.
  home.packages = [
    pkgs.hyprpolkitagent
    quakeTerminal
    niriDropdown
    niriWorkspace
  ];

  # Niri configuration with Hyprland-like keybindings
  xdg.configFile."niri/config.kdl".text = appearance.render ''
    ${workspaceBlock}
    ${scratchWorkspaceBlock}

    // Monitor/Output configuration. Virtual-* scaling accounts for both
    // the hypervisor's Retina rendering and the desired on-screen size;
    // bare-metal DP-* outputs use per-monitor scale below. niri silently
    // skips output blocks for absent connectors, so these blocks are
    // harmless on hosts without the matching displays.
    //
    // Parallels can swap its portrait scanout numbers between sessions.
    // prl-display-layout positions these outputs from the host layout;
    // other hosts retain their static positions.
    output "Virtual-3" {
        scale ${virtualOutputScale}
        ${lib.optionalString useStaticVirtualPositions "position x=0 y=0"}
    }

    output "Virtual-1" {
        scale ${virtualOutputScale}
        ${lib.optionalString useStaticVirtualPositions "position x=${toString dp2Dimensions.width} y=0"}
    }

    output "Virtual-2" {
        scale ${virtualOutputScale}
    }

    // DP-5: Dell S2725QS, 27" 4K, mounted in portrait to the left of DP-4.
    // Logical size after scale=1.5 + 90° rotation = 1440 wide x 2560 tall.
    // Flip transform to "90" if the image lands upside-down.
    output "DP-5" {
        mode "3840x2160@120.000"
        scale 1.5
        transform "270"
        position x=0 y=0
    }

    // DP-4: Guangxi 32M2V, 32" 4K, landscape, right of DP-5.
    // Logical 3072x1728 at scale=1.25; placed flush right of DP-5.
    output "DP-4" {
        mode "3840x2160@144.000"
        scale 1.25
        position x=1440 y=0
    }

    // HDMI-A-1: Dell S2725QC, 27" 4K, portrait, right of DP-4 (x=1440+3072=4512).
    // Cabled to the R9700's HDMI-A-1 (was the iGPU's HDMI-A-4, limited to 60 Hz).
    output "HDMI-A-1" {
        mode "3840x2160@120.000"
        scale 1.5
        transform "90"
        position x=4512 y=0
    }

    ${lib.optionalString isWorkstation ''
      // Pin niri rendering to the RX 7900 GRE (07:00.0) instead of the
      // 2-CU Radeon 610M iGPU (boot_vga=1). by-path avoids renderD* drift.
      debug {
          render-drm-device "/dev/dri/by-path/pci-0000:07:00.0-render"
      }
    ''}

    // Spawn programs on startup (others managed by systemd user services).
    // The polkit auth agent must be spawned by niri itself (not via
    // systemd user service) so it lands in the graphical logind session's
    // cgroup. The agent's logind D-Bus fallback resolves that same session
    // when hidepid prevents libsystemd's /proc-based lookup.
    //
    // DMS is *not* spawned here. It runs as a systemd user service bound
    // to graphical-session.target (see programs.dank-material-shell.systemd
    // in home/desktop/quickshell.nix), which gives it Restart=on-failure
    // and journal logging that a spawn-at-startup launch cannot.
    spawn-at-startup "${niriPolkitAgent}" "--agent" "${pkgs.hyprpolkitagent}/libexec/hyprpolkitagent"
    // niri runs in the logind session scope (not niri.service), so the
    // user-systemd graphical-session.target is never armed and any unit
    // with Requisite=graphical-session.target (e.g. xdg-desktop-portal-gnome)
    // refuses to start — which breaks screen sharing in browsers.
    // graphical-session.target itself has RefuseManualStart=yes, so we
    // can't pull it up directly; instead we start niri-graphical-session
    // (defined in system/desktop.nix) which BindsTo+Before the target
    // and pulls it active for the duration of the niri session.
    // Import the Niri socket before starting services that use its IPC.
    spawn-at-startup "${startGraphicalSession}"
    // hardware.parallels starts prlcc.service; another copy would hold its session lock.


    // Environment variables
    environment {
        QT_QPA_PLATFORM "wayland"
        QT_QPA_PLATFORMTHEME "${if appearance.isGruvbox then "qt5ct" else "qt6ct"}"
        QT_WAYLAND_DISABLE_WINDOWDECORATION "1"
        GDK_BACKEND "wayland,x11"
        NIXOS_OZONE_WL "1"
        MOZ_ENABLE_WAYLAND "1"
        XCURSOR_SIZE "24"
    }

    cursor {
        xcursor-size 24
        hide-when-typing
        hide-after-inactive-ms 3000
    }

    // Input configuration (similar to Hyprland input)
    input {
        focus-follows-mouse max-scroll-amount="0%"
        ${lib.optionalString (hostName != "prl-dev-vm") ''
          // Keep the cursor cue for keyboard-driven monitor focus on other hosts.
          warp-mouse-to-focus mode="center-xy"
        ''}
        keyboard {
            xkb {
                layout "us"
                variant "mac"
                options "compose:caps"
            }
            repeat-delay 600
            repeat-rate 40
        }
        
        mouse {
            // natural-scroll
            accel-speed 0.5
            scroll-factor 0.4
        }
    }

    // Layout configuration (similar to Hyprland dwindle)
    layout {
        gaps 10
        
        default-column-width { proportion 0.5; }

        preset-column-widths {
            proportion 0.25
            proportion 0.5
            proportion 0.75
            proportion 1.0
        }

        focus-ring {
            width 6
            active-color "#cdd6f4"  // Catppuccin Mocha text
            inactive-color "#595959"
        }
        
        border {
            off  // Using focus ring instead
        }
        
        // Disable struts (reserved spaces) for cleaner look
        struts {
            left 0
            right 0
            top 0
            bottom 0
        }
        // Tab indicator at the top of windows within columns
        tab-indicator {
            position "top"
            place-within-column
            width 8
            gap 8
            length total-proportion=1.0
        }
    }

    // Window rules (similar to Hyprland windowrule)
    ${browserWindowRules}
    // Global rounded corners for all windows
    window-rule {
        geometry-corner-radius 12
        clip-to-geometry true
    }

    // Transparency: focused fully opaque, unfocused dimmed
    window-rule {
        match is-active=true
        opacity 1.0
    }

    window-rule {
        match is-active=false
        opacity 0.92
        ${lib.optionalString (!isVm) ''
          background-effect {
              blur true
          }
        ''}
    }

    // Keep browser, video playback, and capture windows opaque when unfocused
    window-rule {
        match app-id=r#"^(brave|tyler-|agent-browser-|mpv|com\.obsproject\.Studio)"#
        opacity 1.0
    }

    window-rule {
        match app-id="${term.appId}"
        default-column-width { proportion 0.5; }
    }

    // Vereda file-chooser portal picker opens floating and centered on the active output.
    window-rule {
        match app-id="^io\\.github\\.andrearagao\\.vereda\\.Picker$"
        open-floating true
        default-column-width { fixed 1000; }
        default-window-height { fixed 680; }
    }

    // Portal dialogs may have no parent; new floating windows open centered.
    window-rule {
        match app-id="^xdg-desktop-portal-(gtk|gnome)$"
        open-floating true
        default-column-width { fixed 960; }
        default-window-height { fixed 680; }
    }

    window-rule {
        match app-id="org.pulseaudio.pavucontrol"
        open-floating true
        default-column-width { fixed 800; }
        open-on-output "current"
    }

    window-rule {
        match app-id="(?i)^bitwarden$"
        open-floating true
        default-column-width { proportion 0.65; }
        default-window-height { proportion 0.65; }
        open-on-output "current"
    }

    ${lib.optionalString hasVitals ''
      window-rule {
          match title="^Vitals — System Monitor$"
          open-floating true
          default-column-width { proportion 0.65; }
          default-window-height { proportion 0.65; }
          open-on-output "current"
      }
    ''}

    window-rule {
        match app-id="${fileManagerAppId}"
        open-floating true
        default-column-width { proportion 0.65; }
        default-window-height { proportion 0.65; }
        open-on-output "current"
    }

    ${lib.concatMapStringsSep "\n" (app: ''
      window-rule {
          match app-id="^${webDropdownClass app}$"
          open-floating true
          default-column-width { proportion 0.65; }
          default-window-height { proportion 0.65; }
          open-on-output "current"
      }
    '') webDropdowns}

    window-rule {
        match title="Parallels Shared Clipboard"
        open-floating true
        opacity 0.0
        default-column-width { fixed 1; }
    }

    // Chromium/Brave's screen-sharing notification bar opens as an unparented
    // Wayland toplevel without an app-id, so niri centers it over active
    // content. Anchor it at bottom-center without stealing focus.
    window-rule {
        match title=r#"^.+ is sharing (your screen|a window|a tab)( and audio)?( with .+)?\.$"#
        open-floating true
        open-focused false
        opacity 1.0
        default-floating-position x=0 y=16 relative-to="bottom"
    }

    window-rule {
        match title="MainPicker"
        open-floating true
        default-column-width { fixed 621; }
        open-on-output "current"
    }

    // Satty (screenshot annotation) opens via the `screenshot` /
    // `screenshot-niri` scripts. Without a rule it lands as a tiled
    // column, which on multi-monitor setups looks off-center. Floating
    // + open-on-output=current pins it to the display the user just
    // captured from, and niri centers floating windows by default.
    window-rule {
        match app-id="com.gabm.satty"
        open-floating true
        open-on-output "current"
    }

    ${lib.optionalString useDms ''
      window-rule {
          match app-id="org.quickshell" title="Settings"
          open-floating true
          default-column-width { fixed 1200; }
          open-on-output "current"
      }
    ''}

    window-rule {
        match is-window-cast-target=true

        focus-ring {
            active-color "#f38ba8"
            inactive-color "${if appearance.isGruvbox then appearance.dark.maroon else "#7d0d2d"}"
        }

        shadow {
            on
            softness 0
            offset x=0 y=0
            spread 4

            color "${if appearance.isGruvbox then "${appearance.dark.maroon}ff" else "#7d0d2dff"}"
        }

        tab-indicator {
            active-color "#f38ba8"
            inactive-color "${if appearance.isGruvbox then appearance.dark.maroon else "#7d0d2d"}"
        }
    }

    // Fullscreen animated branding screensaver — opens the terminal maximized.
    window-rule {
        match app-id="^org[.]aragao[.]Screensaver$"
        open-fullscreen true
    }

    ${lib.optionalString useDms ''
      // Frosted-glass effect on the DMS bar only. Earlier versions of
      // this rule matched layer="top"/"overlay" globally, but DMS
      // modals (DankModal.qml) spawn a fullscreen "*:clickcatcher"
      // layer-shell surface for click-outside-to-dismiss; with niri's
      // blur applied behind it, the rest of the screen visually
      // disappeared while a dialog was open. DMS handles its own
      // backdrop blur for popouts/control-center via blurEnabled, so
      // we only need niri's compositor blur for the bar itself.
      layer-rule {
          match namespace="dms:bar"
          background-effect {
              blur true
          }
      }
    ''}

    // Prefer no server-side decorations (clean look like Hyprland)
    prefer-no-csd

    // Screenshot path
    screenshot-path "~/pictures/screenshots/screenshot-%Y-%m-%d_%H-%M-%S.png"

    ${animationsBlock}

    hotkey-overlay{
       skip-at-startup
       hide-not-bound 
    }

    // Key bindings (matching Hyprland as closely as possible)
    binds {
        // Applications. Default terminal is host-dependent (see
        // ./default-terminal.nix); both ghostty and kitty are
        // configured single-instance so repeated Mod+Return reuses
        // the running process.
        Mod+Return { spawn ${term.spawnArgs}; }
        F8 repeat=false hotkey-overlay-title="Toggle drop-down terminal" { spawn "${quakeTerminal}/bin/quake-terminal"; }
        ${lib.optionalString hasVitals ''Mod+F1 repeat=false hotkey-overlay-title="Toggle Vitals" { spawn "${niriDropdown}/bin/niri-dropdown" "--title" "^Vitals — System Monitor$" "--" "vitals"; }''}
        Mod+F2 repeat=false hotkey-overlay-title="Toggle Vereda" { spawn "${niriDropdown}/bin/niri-dropdown" "--app-id" "${fileManagerAppId}" "--" "${fileManager}"; }
        Mod+F3 repeat=false hotkey-overlay-title="Toggle Bitwarden" { spawn "${niriDropdown}/bin/niri-dropdown" "--app-id" "(?i)^bitwarden$" "--" "bitwarden"; }
        ${lib.optionalString hasHerdr ''Mod+F5 repeat=false hotkey-overlay-title="Toggle Herdr focus" { spawn "${herdrFocus}" "niri"; }''}
        Mod+F10 repeat=false hotkey-overlay-title="Toggle Accounts Browser" { spawn "agent-browser-toggle"; }
        ${lib.optionalString useTyler ''Mod+Shift+F10 repeat=false hotkey-overlay-title="Toggle Tyler Automation Browser" { spawn "${niriDropdown}/bin/niri-dropdown" "--app-id" "^tyler-automation$" "--width-pct" "76" "--height-pct" "80" "--" "tyler" "--profile=automation" "--ephemeral-mcp" "--background"; }''}
        ${lib.concatMapStringsSep "\n" (app: ''
          Mod+${app.dropdownKey} repeat=false hotkey-overlay-title="Toggle ${app.name}" { spawn "${niriDropdown}/bin/niri-dropdown" "--app-id" "^${webDropdownClass app}$" "--" ${webAppSpawnArgs app}; }
        '') webDropdowns}
        Mod+Shift+T { spawn "${fileManager}"; }
        Mod+Shift+B { spawn "browser-default"; }
        ${lib.optionalString (!personalOnly) ''
          Mod+Shift+M { spawn "bookmarks"; }
          Mod+Shift+N { spawn "notes"; }
        ''}
        Mod+Backslash { spawn "bitwarden"; }
        Mod+Shift+A { spawn "browser-app" "--class=${
          if useTyler then "tyler-grok" else "brave-grok"
        }" "https://grok.com"; }
        Mod+Shift+X { spawn "browser-app" "--class=${
          if useTyler then "tyler-x-twitter" else "brave-x-twitter"
        }" "https://x.com"; }
        Mod+S { spawn "window-switcher"; }

        // Menu and launcher
        ${
          if useNoctalia then
            ''
              Mod+Space { spawn "${noctalia}" "msg" "panel-toggle" "launcher"; }
              Mod+D { spawn "${noctalia}" "msg" "panel-toggle" "launcher"; }
            ''
          else
            ''
              Mod+Space { spawn "fuzzel"; }
              Mod+D { spawn "fuzzel"; }
            ''
        }
        ${
          if useNoctalia then
            ''Mod+Escape { spawn "${noctalia}" "msg" "panel-toggle" "session"; }''
          else if useDms then
            ''Mod+Escape { spawn "dms" "ipc" "call" "powermenu" "toggle"; }''
          else
            ''Mod+Escape { spawn "wlogout"; }''
        }

        // Window management
        Mod+W { close-window; }
        Mod+Shift+Q { quit; }
        Mod+F9 { fullscreen-window; }
        Mod+Ctrl+F {fullscreen-window; }
        Mod+F { maximize-column; }
        Mod+V { toggle-window-floating; }
        Mod+Shift+V { switch-focus-between-floating-and-tiling; }
        Mod+O repeat=false { toggle-overview; }
        Mod+Shift+C { center-column; }
        Mod+Shift+Slash { show-hotkey-overlay; }

        // Focus movement (arrow keys and vim keys). Horizontal motion
        // falls through to the neighboring monitor when at the edge.
        Mod+Left repeat=true { focus-column-or-monitor-left; }
        Mod+Right repeat=true { focus-column-or-monitor-right; }
        Mod+Up repeat=true { focus-window-or-workspace-up; }
        Mod+Down repeat=true { focus-window-or-workspace-down; }
        Mod+h repeat=true { focus-column-or-monitor-left; }
        Mod+l repeat=true { focus-column-or-monitor-right; }
        Mod+k repeat=true { focus-window-or-workspace-up; }
        Mod+j repeat=true { focus-window-or-workspace-down; }

        Mod+c {toggle-column-tabbed-display; }

        // Window movement (vim keys and arrows). Horizontal motion
        // carries the column across to the neighboring monitor at the
        // edge.
        Mod+Shift+Left repeat=true { move-column-left-or-to-monitor-left; }
        Mod+Shift+Right repeat=true { move-column-right-or-to-monitor-right; }
        Mod+Shift+Up repeat=true { move-window-up-or-to-workspace-up; }
        Mod+Shift+Down repeat=true { move-window-down-or-to-workspace-down; }
        Mod+Shift+H repeat=true { move-column-left-or-to-monitor-left; }
        Mod+Shift+L repeat=true { move-column-right-or-to-monitor-right; }
        Mod+Shift+K repeat=true { move-window-up-or-to-workspace-up; }
        Mod+Shift+J repeat=true { move-window-down-or-to-workspace-down; }

        // Consume or expel window (bracket keys)
        Mod+BracketLeft { consume-or-expel-window-left; }
        Mod+BracketRight { consume-or-expel-window-right; }

        // Multi-monitor: focus and send windows across outputs.
        // Arrow-only because Mod+Ctrl+L collides with the lock binding.
        Mod+Ctrl+Left  { focus-monitor-left; }
        Mod+Ctrl+Right { focus-monitor-right; }
        Mod+Ctrl+Up    { focus-monitor-up; }
        Mod+Ctrl+Down  { focus-monitor-down; }
        Mod+Ctrl+Shift+Left  { move-column-to-monitor-left; }
        Mod+Ctrl+Shift+Right { move-column-to-monitor-right; }
        Mod+Ctrl+Shift+Up    { move-column-to-monitor-up; }
        Mod+Ctrl+Shift+Down  { move-column-to-monitor-down; }

        // Workspace switching (using number keys)
        ${workspaceSlotBinds}
        Mod+0 { focus-workspace 10; }

        // Move window to workspace
        ${workspaceMoveSlotBinds}
        Mod+Shift+0 { move-column-to-workspace 10; }
        // Tab between workspaces  
        Mod+Tab { focus-workspace-down; }
        Mod+Shift+Tab { focus-workspace-up; }

        // Jump to first/last column in current workspace
        Mod+Home { focus-column-first; }
        Mod+End { focus-column-last; }

        // Column width adjustment (similar to Hyprland resize)
        Mod+R { switch-preset-column-width; }
        Mod+Minus repeat=true { set-column-width "-100"; }
        Mod+Equal repeat=true { set-column-width "+100"; }
        Mod+Shift+Minus repeat=true { set-window-height "-100"; }
        Mod+Shift+Equal repeat=true { set-window-height "+100"; }

        // Screenshots
        // Mod+Shift+S → gridshot --edit (region capture → built-in annotation editor).
        // Mod+Alt+S   → gridshot (quick region capture; press `e` in Refine to annotate).
        // Mod+Shift+F → focused-output fullscreen capture.
        Mod+Shift+S { spawn "gridshot" "--edit"; }
        Mod+Alt+S { spawn "gridshot"; }
        ${
          if useNoctalia then
            ''
              Mod+Shift+F { spawn "${noctalia}" "msg" "screenshot-fullscreen"; }
            ''
          else
            ''
              Mod+Shift+F { spawn "screenshot-niri" "output"; }
            ''
        }
        
        ${lib.optionalString lockScreen (
          if useNoctalia then
            ''Mod+Ctrl+L { spawn "${noctalia}" "msg" "session" "lock"; }''
          else if useDms then
            ''
              // Lock screen via DMS (dms-settings.json owns the timeouts).
              Mod+Ctrl+L { spawn "dms" "ipc" "call" "lock" "lock"; }
            ''
          else
            ''
              // Lock screen via swaylock (lockscreen.nix configures it).
              Mod+Ctrl+L { spawn "swaylock" "-f"; }
            ''
        )}

        // Screensaver toggle — runs branding text effects in a fullscreen terminal.
        Mod+Ctrl+S { spawn "screensaver"; }

        // Notification control
        ${
          if useNoctalia then
            ''
              Mod+Semicolon { spawn "${noctalia}" "msg" "panel-toggle" "notifications"; }
              Mod+Y { spawn "${noctalia}" "msg" "bar-toggle"; }
              Mod+Shift+Y { spawn "${noctalia}" "msg" "desktop-widgets-toggle"; }
            ''
          else
            ''
              Mod+Semicolon { spawn "makoctl" "restore"; }
              Mod+Y { spawn "sh" "-c" "systemctl --user is-active --quiet wl-waybar && systemctl --user stop wl-waybar || systemctl --user start wl-waybar"; }
              Mod+Shift+Y { spawn "sh" "-c" "systemctl --user is-active --quiet wl-eww && systemctl --user stop wl-eww || systemctl --user start wl-eww"; }
            ''
        }
        ${lib.optionalString useDms ''
          // DMS surface toggles
          // Theme toggle does two things in sequence:
          //   1. `dms ipc call theme toggle` flips DMS's isLightMode,
          //      which fires SessionData.syncWallpaperForCurrentMode()
          //      → swaps wallpapers + regenerates matugen templates.
          //   2. `darkman toggle` writes gsettings color-scheme so the
          //      xdg-desktop-portal Settings value reflects the new
          //      mode. DMS itself skips that write when matugen is
          //      available (Theme.qml:1001-1003), leaving GTK/Qt apps
          //      that read from the portal out of sync — darkman fills
          //      that gap.
          Mod+Shift+D { spawn "sh" "-c" "dms ipc call theme toggle; darkman toggle"; }
          Mod+Comma   { spawn "dms" "ipc" "call" "dash" "toggle" "overview"; }
          Mod+Period  { spawn "dms" "ipc" "call" "control-center" "toggle"; }
          Mod+N       { spawn "dms" "ipc" "call" "notepad" "toggle"; }
        ''}
        ${lib.optionalString useNoctalia ''
          Mod+Shift+D { spawn "${noctalia}" "msg" "theme-mode-toggle"; }
          Mod+Comma { spawn "${noctalia}" "msg" "settings-toggle"; }
          Mod+Period { spawn "${noctalia}" "msg" "panel-toggle" "control-center"; }
          Mod+Alt+V { spawn "${noctalia}" "msg" "panel-toggle" "clipboard"; }
          Mod+Shift+Semicolon { spawn "${noctalia}" "msg" "notification-dnd-toggle"; }
          Mod+Ctrl+Semicolon { spawn "${noctalia}" "msg" "notification-clear-active"; }
          Mod+Shift+I { spawn "${noctalia}" "msg" "caffeine-toggle"; }
          Mod+Alt+N { spawn "${noctalia}" "msg" "nightlight-toggle"; }
          Mod+N { spawn "${if personalOnly then "codium" else "notes"}"; }
        ''}
        ${lib.optionalString hasVoxtype ''
          F9 repeat=false hotkey-overlay-title="Toggle voice dictation" { spawn "${voxtypeBin}" "record" "toggle"; }
        ''}

        // Media keys — SwayOSD when in waybar/eww mode, wpctl/brightnessctl
        // direct when DMS owns the OSD (DMS shows its own via pipewire monitoring).
        ${
          if useNoctalia then
            ''
              XF86AudioRaiseVolume { spawn "${noctalia}" "msg" "volume-up"; }
              XF86AudioLowerVolume { spawn "${noctalia}" "msg" "volume-down"; }
              XF86AudioMute { spawn "${noctalia}" "msg" "volume-mute"; }
              XF86AudioMicMute { spawn "${noctalia}" "msg" "mic-mute"; }
              XF86MonBrightnessUp { spawn "${noctalia}" "msg" "brightness-up"; }
              XF86MonBrightnessDown { spawn "${noctalia}" "msg" "brightness-down"; }
            ''
          else if useDms then
            ''
              XF86AudioRaiseVolume { spawn "wpctl" "set-volume" "-l" "1.5" "@DEFAULT_AUDIO_SINK@" "5%+"; }
              XF86AudioLowerVolume { spawn "wpctl" "set-volume" "@DEFAULT_AUDIO_SINK@" "5%-"; }
              XF86AudioMute { spawn "wpctl" "set-mute" "@DEFAULT_AUDIO_SINK@" "toggle"; }
              XF86AudioMicMute { spawn "wpctl" "set-mute" "@DEFAULT_AUDIO_SOURCE@" "toggle"; }
              XF86MonBrightnessUp { spawn "brightnessctl" "set" "5%+"; }
              XF86MonBrightnessDown { spawn "brightnessctl" "set" "5%-"; }
            ''
          else
            ''
              XF86AudioRaiseVolume { spawn "swayosd-client" "--output-volume" "raise"; }
              XF86AudioLowerVolume { spawn "swayosd-client" "--output-volume" "lower"; }
              XF86AudioMute { spawn "swayosd-client" "--output-volume" "mute-toggle"; }
              XF86AudioMicMute { spawn "pamixer" "--default-source" "-t"; }
              XF86MonBrightnessUp { spawn "swayosd-client" "--brightness" "raise"; }
              XF86MonBrightnessDown { spawn "swayosd-client" "--brightness" "lower"; }
            ''
        }

        // Precise media adjustments with Alt
        ${
          if useNoctalia then
            ''
              Alt+XF86AudioRaiseVolume { spawn "${noctalia}" "msg" "volume-up" "1"; }
              Alt+XF86AudioLowerVolume { spawn "${noctalia}" "msg" "volume-down" "1"; }
            ''
          else
            ''
              Alt+XF86AudioRaiseVolume { spawn "pamixer" "-i" "1"; }
              Alt+XF86AudioLowerVolume { spawn "pamixer" "-d" "1"; }
            ''
        }
        Alt+XF86MonBrightnessUp { spawn "brightnessctl" "set" "+1%"; }
        Alt+XF86MonBrightnessDown { spawn "brightnessctl" "set" "1%-"; }

        // Media control
        XF86AudioNext { spawn "playerctl" "next"; }
        XF86AudioPlay { spawn "playerctl" "play-pause"; }
        XF86AudioPause { spawn "playerctl" "play-pause"; }
        XF86AudioPrev { spawn "playerctl" "previous"; }
    }
    ${lib.optionalString useDms ''
      // DMS writes per-feature KDL snippets to ~/.config/niri/dms/ and
      // refuses to apply settings (cursor, matugen colors, alt-tab,
      // wallpaper blur) until they're included here. Placed last so DMS
      // overrides any earlier layout/colors set by Nix.
      include "dms/cursor.kdl"
      include "dms/colors.kdl"
      include "dms/alttab.kdl"
      include "dms/wpblur.kdl"
    ''}
    ${lib.optionalString hasVoxtype ''
      // Managed dynamically by voxtype-cancel-bind.service: binds bare Escape
      // only while dictation is actively recording and stays empty when idle.
      include optional=true "voxtype-cancel.kdl"
    ''}
  '';
}
