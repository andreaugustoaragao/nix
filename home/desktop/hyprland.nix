{
  config,
  pkgs,
  appearance,
  unstable-pkgs,
  lib,
  personalOnly,
  hostName,
  useDms ? false,
  useNoctalia ? false,
  useFulcrumV2 ? false,
  useTyler ? false,
  lockScreen ? false,
  isVm ? false,
  ...
}:

let
  fileManager =
    if config.programs.vereda.enable then lib.getExe config.programs.vereda.package else "thunar";
  fileManagerClass =
    if config.programs.vereda.enable then "^io[.]github[.]andrearagao[.]vereda$" else "(?i)^thunar$";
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
  webAppCommand =
    app:
    let
      profileArg = if useTyler then (app.tylerProfile or (lib.toLower app.profile)) else app.profile;
    in
    "browser-app --class=${webDropdownClass app} ${
      lib.escapeShellArgs [
        profileArg
        app.url
      ]
    }";
  hasVoxtype = hostName == "prl-dev-vm" || hostName == "workstation";
  voxtypeBin = lib.getExe (if hostName == "workstation" then pkgs.voxtype-vulkan else pkgs.voxtype);
  noctalia = lib.getExe unstable-pkgs.noctalia;
  virtualOutputScale = if hostName == "prl-dev-vm" then "1.5" else "2.0";
  # Daily-driver terminal selection (see ./default-terminal.nix). VMs
  # fall back to kitty because ghostty's OpenGL renderer needs a GL
  # version the guest 3D driver doesn't expose.
  term = import ./default-terminal.nix { inherit isVm; };
  browserProfiles = import ../../pkgs/browser-profiles.nix;
  browserWindowRules = lib.mapAttrsToList (role: _: {
    name = "agent_browser_${role}";
    "match:class" = "(?i)^vncviewer$";
    "match:title" = "^agent-browser-${role} - TigerVNC";
    workspace = "special:agent-browser-${role}";
    float = true;
    size = "monitor_w*0.72 monitor_h*0.78";
    center = true;
  }) browserProfiles;

  # DMS Settings window: float + size to match the Niri equivalent.
  dmsWindowRules = lib.optionals useDms [
    {
      name = "dms_settings";
      "match:class" = "^(org.quickshell)$";
      "match:title" = "^(Settings)$";
      float = true;
      center = true;
      size = "1200 800";
    }
  ];

  # Frosted-glass on the DMS bar (matches niri layer-rule namespace=dms:bar).
  # DMS handles its own backdrop blur for popouts/control-center, so we only
  # need the compositor blur for the bar itself.
  dmsLayerRules = lib.optionals useDms [
    {
      name = "dms_bar";
      "match:namespace" = "dms:bar";
      blur = true;
    }
  ];

  powerMenuBind =
    if useNoctalia then
      "$mainMod, Escape, exec, ${noctalia} msg panel-toggle session"
    else if useDms then
      "$mainMod, Escape, exec, dms ipc call powermenu toggle"
    else
      "$mainMod, Escape, exec, wlogout";

  notepadBind =
    if useNoctalia then
      "$mainMod, N, exec, ${if personalOnly then "codium" else "notes"}"
    else if useDms || personalOnly then
      "$mainMod, N, exec, dms ipc call notepad toggle"
    else
      "$mainMod, N, exec, notes";

  # Lock binding (only when lockScreen is enabled).
  lockBind = lib.optionals lockScreen [
    (
      if useNoctalia then
        "$mainMod CTRL, L, exec, ${noctalia} msg session lock"
      else if useDms then
        "$mainMod CTRL, L, exec, dms ipc call lock lock"
      else
        "$mainMod CTRL, L, exec, swaylock -f"
    )
  ];

  # DMS surface toggles. Theme toggle pairs with darkman so the
  # xdg-desktop-portal color-scheme reflects the new mode (DMS skips
  # the gsettings write when matugen is active — see niri.nix).
  shellSurfaceBinds =
    if useNoctalia then
      [
        "$mainMod, comma, exec, ${noctalia} msg settings-toggle"
        "$mainMod, period, exec, ${noctalia} msg panel-toggle control-center"
        "$mainMod SHIFT, D, exec, ${noctalia} msg theme-mode-toggle"
        "$mainMod ALT, V, exec, ${noctalia} msg panel-toggle clipboard"
        "$mainMod SHIFT, semicolon, exec, ${noctalia} msg notification-dnd-toggle"
        "$mainMod CTRL, semicolon, exec, ${noctalia} msg notification-clear-active"
        "$mainMod SHIFT, I, exec, ${noctalia} msg caffeine-toggle"
        "$mainMod ALT, N, exec, ${noctalia} msg nightlight-toggle"
      ]
    else
      lib.optionals useDms [
        "$mainMod, comma, exec, dms ipc call dash toggle overview"
        "$mainMod, period, exec, dms ipc call control-center toggle"
        "$mainMod SHIFT, D, exec, sh -c 'dms ipc call theme toggle; darkman toggle'"
      ];

  # Media keys: DMS shows its own OSD via pipewire monitoring, so call
  # wpctl/brightnessctl directly. Without DMS, route through SwayOSD.
  mediaBindel =
    if useNoctalia then
      [
        ", XF86AudioRaiseVolume, exec, ${noctalia} msg volume-up"
        ", XF86AudioLowerVolume, exec, ${noctalia} msg volume-down"
        ", XF86AudioMute, exec, ${noctalia} msg volume-mute"
        ", XF86AudioMicMute, exec, ${noctalia} msg mic-mute"
        ", XF86MonBrightnessUp, exec, ${noctalia} msg brightness-up"
        ", XF86MonBrightnessDown, exec, ${noctalia} msg brightness-down"
        "ALT, XF86AudioRaiseVolume, exec, ${noctalia} msg volume-up 1"
        "ALT, XF86AudioLowerVolume, exec, ${noctalia} msg volume-down 1"
        "ALT, XF86MonBrightnessUp, exec, brightnessctl set +1%"
        "ALT, XF86MonBrightnessDown, exec, brightnessctl set 1%-"
      ]
    else if useDms then
      [
        ", XF86AudioRaiseVolume, exec, wpctl set-volume -l 1.5 @DEFAULT_AUDIO_SINK@ 5%+"
        ", XF86AudioLowerVolume, exec, wpctl set-volume @DEFAULT_AUDIO_SINK@ 5%-"
        ", XF86AudioMute, exec, wpctl set-mute @DEFAULT_AUDIO_SINK@ toggle"
        ", XF86AudioMicMute, exec, wpctl set-mute @DEFAULT_AUDIO_SOURCE@ toggle"
        ", XF86MonBrightnessUp, exec, brightnessctl set 5%+"
        ", XF86MonBrightnessDown, exec, brightnessctl set 5%-"
        "ALT, XF86AudioRaiseVolume, exec, pamixer -i 1"
        "ALT, XF86AudioLowerVolume, exec, pamixer -d 1"
        "ALT, XF86MonBrightnessUp, exec, brightnessctl set +1%"
        "ALT, XF86MonBrightnessDown, exec, brightnessctl set 1%-"
      ]
    else
      [
        ", XF86AudioRaiseVolume, exec, swayosd-client --output-volume raise"
        ", XF86AudioLowerVolume, exec, swayosd-client --output-volume lower"
        ", XF86AudioMute, exec, swayosd-client --output-volume mute-toggle"
        ", XF86AudioMicMute, exec, pamixer --default-source -t"
        ", XF86MonBrightnessUp, exec, swayosd-client --brightness raise"
        ", XF86MonBrightnessDown, exec, swayosd-client --brightness lower"
        "ALT, XF86AudioRaiseVolume, exec, pamixer -i 1"
        "ALT, XF86AudioLowerVolume, exec, pamixer -d 1"
        "ALT, XF86MonBrightnessUp, exec, brightnessctl set +1%"
        "ALT, XF86MonBrightnessDown, exec, brightnessctl set 1%-"
      ];

  # Hyprland workspaces are global by default — one "workspace 1" shared
  # across all monitors. Pin 10 persistent workspaces per output (mirrors
  # niri.nix open-on-output) and map Mod+1..0 to the focused monitor.
  workspacesPerMonitor = 10;

  genPinnedWorkspaceRules =
    {
      monitor,
      startId,
    }:
    lib.genList (
      n:
      let
        id = startId + n;
        extra = lib.optionalString (n == 0) "default:true, ";
      in
      "${toString id}, monitor:${monitor}, ${extra}persistent:true"
    ) workspacesPerMonitor;

  workstationWorkspaceRules =
    (genPinnedWorkspaceRules {
      monitor = "DP-1";
      startId = 1;
    })
    ++ (genPinnedWorkspaceRules {
      monitor = "DP-2";
      startId = 11;
    });

  dropdownWorkspaceRules =
    lib.optional hasVitals "special:vitals, on-created-empty:vitals"
    ++ [
      "special:vereda, on-created-empty:${fileManager}"
      "special:bitwarden, on-created-empty:bitwarden"
      "special:agent-browser-accounts, on-created-empty:agent-browser-viewer --view-only accounts"
    ]
    ++ map (app: "special:${app.key}, on-created-empty:${webAppCommand app}") webDropdowns;
  workspaceRules =
    lib.optionals (hostName == "workstation") workstationWorkspaceRules ++ dropdownWorkspaceRules;

  hyprDropdown = pkgs.writeShellApplication {
    name = "hypr-dropdown";
    runtimeInputs = [
      pkgs.hyprland
      pkgs.python3
    ];
    text = ''
      exec python3 ${./hypr-dropdown.py} "$@"
    '';
  };

  # Mod+1..0 should land on workspace N of the *focused* monitor, not the
  # global workspace id. DP-1 → 1..10, DP-2 → 11..20; single-output
  # hosts fall back to 1..10.
  hyprMonitorWorkspace = pkgs.writeShellScript "hypr-monitor-workspace" ''
    set -euo pipefail

    slot="''${1:?usage: hypr-monitor-workspace <1-10> [focus|move]}"
    action="''${2:-focus}"

    if ! [[ "$slot" =~ ^([1-9]|10)$ ]]; then
      echo "hypr-monitor-workspace: slot must be 1..10, got: $slot" >&2
      exit 1
    fi

    monitor="$(${pkgs.hyprland}/bin/hyprctl activemonitor | ${pkgs.gawk}/bin/awk 'NR==1 { print $2 }')"

    base=0
    case "$monitor" in
      DP-1) base=0 ;;
      DP-2) base=10 ;;
    esac

    ws=$((base + slot))

    if [[ "$action" == "move" ]]; then
      ${pkgs.hyprland}/bin/hyprctl dispatch movetoworkspace "$ws"
    else
      ${pkgs.hyprland}/bin/hyprctl dispatch workspace "$ws"
    fi
  '';

  workspaceSlotKeys = [
    {
      key = "1";
      slot = 1;
    }
    {
      key = "2";
      slot = 2;
    }
    {
      key = "3";
      slot = 3;
    }
    {
      key = "4";
      slot = 4;
    }
    {
      key = "5";
      slot = 5;
    }
    {
      key = "6";
      slot = 6;
    }
    {
      key = "7";
      slot = 7;
    }
    {
      key = "8";
      slot = 8;
    }
    {
      key = "9";
      slot = 9;
    }
    {
      key = "0";
      slot = 10;
    }
  ];

  workspaceFocusBinds = map (
    {
      key,
      slot,
    }:
    if hostName == "workstation" then
      "$mainMod, ${key}, exec, ${hyprMonitorWorkspace} ${toString slot}"
    else
      "$mainMod, ${key}, workspace, ${toString slot}"
  ) workspaceSlotKeys;

  workspaceMoveBinds = map (
    {
      key,
      slot,
    }:
    if hostName == "workstation" then
      "$mainMod SHIFT, ${key}, exec, ${hyprMonitorWorkspace} ${toString slot} move"
    else
      "$mainMod SHIFT, ${key}, movetoworkspace, ${toString slot}"
  ) workspaceSlotKeys;
in
{
  # Hyprland configuration
  wayland.windowManager.hyprland = {
    enable = true;
    # UWSM owns graphical-session.target and its startup/shutdown lifecycle.
    systemd.enable = false;
    # 26.05 changed the default from "hyprlang" to "lua"; our config below
    # is written as a structured hyprlang attrset, so pin the old type.
    configType = "hyprlang";

    settings = appearance.mapColors {
      # Monitor configuration (mirrors home/desktop/niri.nix output blocks).
      # DP-2 is the Dell S2725QS in portrait (left of DP-1); DP-1 is the
      # 32M2V landscape. transform=3 == niri's transform "270" (counter-
      # clockwise 90°). Logical sizes: DP-2 1440×2560, DP-1 3072×1728.
      # Wildcard preserves auto-detection for hp-laptop's eDP-1, etc.
      monitor = [
        "DP-2, 3840x2160@120, 0x0, 1.5, transform, 3"
        "DP-1, 3840x2160@144, 1440x0, 1.25"
        "Virtual-1, preferred, auto, ${virtualOutputScale}"
        "Virtual-2, preferred, auto, ${virtualOutputScale}"
        "Virtual-3, preferred, auto, ${virtualOutputScale}"
        ", preferred, auto, auto"
      ];

      # 10 persistent workspaces per monitor on the workstation (1–10 on
      # DP-1, 11–20 on DP-2). Other hosts retain their existing workspaces.
      workspace = workspaceRules;

      # Startup applications (others handled by systemd user services).
      # hyprpolkitagent is launched unconditionally even when DMS owns
      # the shell — DMS 1.4.6's PolkitAuthModal logs "Polkit not
      # available — authentication prompts disabled" and registers
      # nothing against polkit. Drop this once Quickshell exposes
      # polkit primitives. Mirrors home/desktop/niri.nix.
      exec-once = [
        "${pkgs.uwsm}/bin/uwsm finalize"
        "uwsm app -- ${pkgs.hyprpolkitagent}/libexec/hyprpolkitagent"
      ]
      ++ lib.optional config.programs.alacritty.enable "uwsm app -- alacritty --daemon";
      # DMS is started as a systemd user unit bound to graphical-session.target
      # (see home/desktop/quickshell.nix), so no exec-once entry is needed here.

      # Environment variables (optimized for memory)
      env = [
        "XCURSOR_SIZE,24"
        "HYPRCURSOR_SIZE,24"
        "QT_QPA_PLATFORM,wayland"
        "SDL_VIDEODRIVER,wayland"
        "XDG_SESSION_TYPE,wayland"
        "NIXOS_OZONE_WL,1"
        "WLR_DRM_NO_MODIFIERS,1"
        # Memory optimization environment variables
        "HYPRLAND_LOG_WLR,1" # Enable WLR logging for debugging
        "WLR_RENDERER,vulkan" # Use Vulkan renderer for better memory management
      ]
      ++ lib.optionals (hostName != "prl-dev-vm" && hostName != "workstation") [
        # fcitx5 input method variables
        "INPUT_METHOD,fcitx"
        "QT_IM_MODULE,fcitx"
        "XMODIFIERS,@im=fcitx"
        "SDL_IM_MODULE,fcitx"
      ];

      # Input configuration (Enhanced Omarchy style)
      input = {
        kb_layout = "us";
        kb_variant = "mac";
        kb_model = "";
        kb_options = "compose:caps"; # Caps Lock as compose key (Omarchy default)
        kb_rules = "";

        # Omarchy keyboard timing (faster repeat)
        repeat_rate = 40;
        repeat_delay = 600;

        follow_mouse = 1;
        sensitivity = 0; # Can increase if needed (Omarchy suggests 0.35)

        touchpad = {
          natural_scroll = "no";
          scroll_factor = 0.4; # Omarchy's optimized scroll speed
        };
      };

      # Match niri's cursor hiding without abrupt 1s disappearances.
      cursor = {
        inactive_timeout = 3;
        hide_on_key_press = true;
      };
      # General settings (Omarchy + Catppuccin). Uses Hyprland's native
      # master layout (1 main pane + secondary stack).
      general = {
        gaps_in = 5;
        gaps_out = 10; # Omarchy style smaller outer gaps
        border_size = 6;
        "col.active_border" = "rgb(cdd6f4)"; # Catppuccin Mocha text
        "col.inactive_border" = "rgba(595959aa)";
        layout = "master";
        allow_tearing = true;
        resize_on_border = false;
      };

      # Decoration (Omarchy style)
      decoration = {
        rounding = 10; # Round borders

        shadow = {
          enabled = !isVm;
          range = 4;
          render_power = 3;
          color = "rgba(1a1a1aee)";
        };

        blur = {
          enabled = false; # Disabled to reduce memory usage
          size = 3;
          passes = 1;
          vibrancy = 0.1696;
        };
      };

      # VM: disable animations to spare virgl GPU work, matching home/desktop/niri.nix.
      animations = {
        enabled = if isVm then "no" else "yes";

        bezier = [
          "easeOutQuint, 0.23, 1, 0.32, 1"
          "linear, 0, 0, 1, 1"
        ];

        animation = [
          "global, 1, 8, default" # Reduced duration
          "windows, 1, 3, easeOutQuint" # Simplified
          "windowsOut, 1, 1, linear"
          "fade, 1, 2, linear" # Simplified fade
          "workspaces, 1, 4, easeOutQuint, slide" # Reduced duration
        ];
      };

      # Layout (BSP tree)
      dwindle = {
        preserve_split = true;
        force_split = 2; # Always split right/down
        smart_resizing = true;
      };

      master = {
        new_status = "slave";
        mfact = 0.55;
        smart_resizing = true;
      };

      # Match home/desktop/niri.nix: half-width columns, the same four width
      # presets, new columns growing right, and no wrapping at a tape edge.
      scrolling = {
        fullscreen_on_one_column = true;
        column_width = 0.5;
        focus_fit_method = 1;
        follow_focus = true;
        follow_min_visible = 0.4;
        explicit_column_widths = "0.25, 0.5, 0.75, 1.0";
        wrap_focus = false;
        wrap_swapcol = false;
        direction = "right";
      };

      misc = {
        disable_hyprland_logo = true;
        disable_splash_rendering = true;
        focus_on_activate = true;
        vrr = 1; # Enable VRR if supported
      };

      # Hyprland 0.55 moved VFR from misc to debug. Parallels windowed resizes
      # can report arbitrary widths/heights not cleanly divisible by 1.5.
      debug = {
        vfr = true;
        disable_scale_checks = hostName == "prl-dev-vm";
      };

      # Hyprland 0.55 uses named v3 rules. Keeping them declarative fixes
      # config verification while preserving the prior Omarchy/Niri behavior.
      windowrule =
        let
          rules = {
            suppress_maximize = {
              "match:class" = ".*";
              suppress_event = "maximize";
            };

            xwayland_drag_helper = {
              "match:class" = "^$";
              "match:title" = "^$";
              "match:xwayland" = "true";
              "match:float" = "true";
              "match:fullscreen" = "false";
              "match:pin" = "false";
              no_focus = true;
            };

            floating_windows = {
              "match:tag" = "floating-window";
              float = true;
              center = true;
              size = "800 600";
            };

            screensaver = {
              "match:class" = "^org[.]aragao[.]Screensaver$";
              fullscreen = true;
            };

            media_opaque = {
              "match:class" =
                "^(zoom|vlc|mpv|org[.]kde[.]kdenlive|com[.]obsproject[.]Studio|com[.]github[.]PintaProject[.]Pinta|imv|org[.]gnome[.]NautilusPreviewer)$";
              opacity = "1 1";
            };

            chromium_tiled = {
              "match:tag" = "chromium-based-browser";
              tile = true;
            };
            chromium_opacity = {
              "match:tag" = "chromium-based-browser";
              opacity = "1 1";
            };
            firefox_opacity = {
              "match:tag" = "firefox-based-browser";
              opacity = "1 0.97";
            };
            video_opaque = {
              "match:initial_title" = "(youtube[.]com_/|app[.]zoom[.]us_/wc/home)";
              opacity = "1.0 1.0";
            };

            steam = {
              "match:class" = "steam";
              float = true;
              opacity = "1 1";
            };
            steam_main = {
              "match:class" = "steam";
              "match:title" = "Steam";
              center = true;
              size = "1100 700";
            };
            steam_friends = {
              "match:class" = "steam";
              "match:title" = "Friends List";
              size = "460 800";
            };

            bitwarden = {
              "match:class" = "(?i)^bitwarden$";
              float = true;
              size = "monitor_w*0.65 monitor_h*0.65";
              center = true;
            };
            vitals_dropdown = {
              "match:title" = "^Vitals — System Monitor$";
              float = true;
              size = "monitor_w*0.65 monitor_h*0.65";
              center = true;
            };
            vereda_dropdown = {
              "match:class" = fileManagerClass;
              float = true;
              size = "monitor_w*0.65 monitor_h*0.65";
              center = true;
            };
            hidden_parallels_clipboard = {
              "match:title" = "Parallels Shared Clipboard";
              workspace = "special:hidden";
            };

            main_picker = {
              "match:title" = "^(MainPicker)$";
              float = true;
              center = true;
            };
            vereda_file_chooser = {
              "match:class" = "^io[.]github[.]andrearagao[.]vereda[.]Picker$";
              float = true;
              center = true;
              size = "1000 680";
            };
            gtk_file_chooser = {
              "match:class" = "^xdg-desktop-portal-(gtk|gnome)$";
              float = true;
              center = true;
              size = "960 680";
            };
            floating_window_tag = {
              "match:class" =
                "(blueberry[.]py|Impala|Wiremix|org[.]gnome[.]NautilusPreviewer|com[.]gabm[.]satty|Omarchy|About|TUI[.]float)";
              tag = "+floating-window";
            };
            file_dialog_tag = {
              "match:class" = "(xdg-desktop-portal-gtk|sublime_text|DesktopEditors)";
              "match:title" = "^(Open.*Files?|Save.*Files?|Save.*As|All Files|Save)";
              tag = "+floating-window";
            };
            chromium_tag = {
              "match:class" = "([cC]hrom(e|ium)|[bB]rave-browser|Microsoft-edge|Vivaldi-stable|^tyler-)";
              tag = "+chromium-based-browser";
            };
            firefox_tag = {
              "match:class" = "(Firefox|librewolf)";
              tag = "+firefox-based-browser";
            };
            pavucontrol = {
              "match:class" = "^(org[.]pulseaudio[.]pavucontrol)$";
              float = true;
              center = true;
              size = "800 600";
            };
          };
        in
        map (name: { inherit name; } // rules.${name}) [
          "suppress_maximize"
          "xwayland_drag_helper"
          "floating_window_tag"
          "file_dialog_tag"
          "chromium_tag"
          "firefox_tag"
          "floating_windows"
          "screensaver"
          "media_opaque"
          "chromium_tiled"
          "chromium_opacity"
          "firefox_opacity"
          "video_opaque"
          "steam"
          "steam_main"
          "steam_friends"
          "bitwarden"
        ]
        ++ lib.optional hasVitals ({ name = "vitals_dropdown"; } // rules.vitals_dropdown)
        ++ map (name: { inherit name; } // rules.${name}) [
          "vereda_dropdown"
          "hidden_parallels_clipboard"
          "main_picker"
          "vereda_file_chooser"
          "gtk_file_chooser"
          "pavucontrol"
        ]
        ++ dmsWindowRules
        ++ browserWindowRules
        ++ map (app: {
          name = "web_dropdown_${app.key}";
          "match:class" = "^${webDropdownClass app}$";
          workspace = "special:${app.key}";
          float = true;
          center = true;
          size = "monitor_w*0.65 monitor_h*0.65";
        }) webDropdowns;
      # Layer-shell rules. Currently only used to apply blur to the DMS
      # bar — DMS handles its own backdrop blur for popouts/modals.
      layerrule = dmsLayerRules;

      # Key bindings — mirror home/desktop/niri.nix so muscle memory
      # is identical across compositors. Niri-specific column/tiler
      # actions map to the closest Hyprland equivalent (group ops,
      # fullscreen modes); divergences are flagged inline.
      "$mainMod" = "SUPER";
      bind = [
        # Applications
        "$mainMod, Return, exec, ${term.command}"
        ", F8, exec, quake-terminal"
      ]
      ++ lib.optional hasVitals "$mainMod, F1, exec, ${hyprDropdown}/bin/hypr-dropdown --special vitals --title '^Vitals — System Monitor$'"
      ++ lib.optional hasHerdr "$mainMod, F5, exec, ${herdrFocus} hyprland"
      ++ map (
        app:
        "$mainMod, ${app.dropdownKey}, exec, ${hyprDropdown}/bin/hypr-dropdown --special ${app.key} --class '^${webDropdownClass app}$'"
      ) webDropdowns
      ++ [
        "$mainMod, F2, exec, ${hyprDropdown}/bin/hypr-dropdown --special vereda --class '${fileManagerClass}'"
        "$mainMod, F3, exec, ${hyprDropdown}/bin/hypr-dropdown --special bitwarden --class '(?i)^bitwarden$'"
        "$mainMod, F10, exec, agent-browser-toggle accounts"
        "$mainMod SHIFT, T, exec, ${fileManager}"
        "$mainMod SHIFT, B, exec, browser-default"
        "$mainMod, backslash, exec, bitwarden"
        "$mainMod SHIFT, A, exec, browser-app --class=${
          if useTyler then "tyler-grok" else "brave-grok"
        } https://grok.com"
        "$mainMod SHIFT, X, exec, browser-app --class=${
          if useTyler then "tyler-x-twitter" else "brave-x-twitter"
        } https://x.com"
        "$mainMod, S, exec, window-switcher"
        # Launcher
        (
          if useNoctalia then
            "$mainMod, Space, exec, ${noctalia} msg panel-toggle launcher"
          else
            "$mainMod, Space, exec, fuzzel"
        )
        (
          if useNoctalia then
            "$mainMod, D, exec, ${noctalia} msg panel-toggle launcher"
          else
            "$mainMod, D, exec, fuzzel"
        )

        # Window management. Niri: Mod+F = maximize-column (keeps bar),
        # Mod+F9 / Mod+Ctrl+F = fullscreen-window (covers everything).
        # Hyprland: fullscreen,1 = maximize, fullscreen,0 = true fs.
        "$mainMod, W, killactive,"
        "$mainMod SHIFT, Q, exit,"
        "$mainMod, F9, fullscreen, 0"
        "$mainMod CTRL, F, fullscreen, 0"
        "$mainMod, F, fullscreen, 1"
        "$mainMod, V, togglefloating,"
        "$mainMod, R, layoutmsg, orientationcycle left top center"
        "$mainMod SHIFT, C, layoutmsg, swapwithmaster"
        "$mainMod ALT, equal, layoutmsg, addmaster"
        "$mainMod ALT, minus, layoutmsg, removemaster"
        # Focus (arrows + hjkl).
        "$mainMod, left, movefocus, l"
        "$mainMod, right, movefocus, r"
        "$mainMod, up, movefocus, u"
        "$mainMod, down, movefocus, d"
        "$mainMod, h, movefocus, l"
        "$mainMod, l, movefocus, r"
        "$mainMod, k, movefocus, u"
        "$mainMod, j, movefocus, d"

        # Window groups (tabbed stack inside any tiled split).
        "$mainMod, c, togglegroup,"
        "$mainMod, bracketleft, changegroupactive, b"
        "$mainMod, bracketright, changegroupactive, f"
        "$mainMod SHIFT, bracketleft, moveoutofgroup,"

        # Move windows across the layout, into/out of groups, or across monitors.
        "$mainMod SHIFT, left, movewindow, l"
        "$mainMod SHIFT, right, movewindow, r"
        "$mainMod SHIFT, up, movewindow, u"
        "$mainMod SHIFT, down, movewindow, d"
        "$mainMod SHIFT, h, movewindow, l"
        "$mainMod SHIFT, l, movewindow, r"
        "$mainMod SHIFT, k, movewindow, u"
        "$mainMod SHIFT, j, movewindow, d"
        # Multi-monitor (arrows only — Mod+Ctrl+L collides with lock).
        "$mainMod CTRL, left, focusmonitor, l"
        "$mainMod CTRL, right, focusmonitor, r"
        "$mainMod CTRL, up, focusmonitor, u"
        "$mainMod CTRL, down, focusmonitor, d"
        "$mainMod CTRL SHIFT, left, movewindow, mon:l"
        "$mainMod CTRL SHIFT, right, movewindow, mon:r"
        "$mainMod CTRL SHIFT, up, movewindow, mon:u"
        "$mainMod CTRL SHIFT, down, movewindow, mon:d"

        # Workspaces 1..10 on the focused monitor (see hyprMonitorWorkspace).
        # Plain digit keys to match niri's layout-aware Mod+1..Mod+0.
      ]
      ++ workspaceFocusBinds
      ++ workspaceMoveBinds
      ++ [
        "$mainMod, Tab, workspace, ${if hostName == "workstation" then "m+1" else "e+1"}"
        "$mainMod SHIFT, Tab, workspace, ${if hostName == "workstation" then "m-1" else "e-1"}"
      ]
      # Screenshots: keyboard-first region capture & built-in annotation via gridshot
      # (Mod+Shift+S opens Edit mode on confirm; Mod+Alt+S quick-captures directly),
      # keeping fullscreen capture on Noctalia / screenshot output (matching niri.nix).
      ++ [
        "$mainMod SHIFT, S, exec, gridshot --edit"
        "$mainMod ALT, S, exec, gridshot"
      ]
      ++ (
        if useNoctalia then
          [
            "$mainMod SHIFT, F, exec, ${noctalia} msg screenshot-fullscreen"
          ]
        else
          [
            "$mainMod SHIFT, F, exec, screenshot output"
          ]
      )
      ++ [
        # Same fullscreen animated branding screensaver toggle as the Niri session.
        "$mainMod CTRL, S, exec, screensaver"

        # Notifications
        (
          if useNoctalia then
            "$mainMod, semicolon, exec, ${noctalia} msg panel-toggle notifications"
          else
            "$mainMod, semicolon, exec, makoctl restore"
        )

        # Bar toggles (systemd-managed, same scripts as niri.nix)
        (
          if useNoctalia then
            "$mainMod, Y, exec, ${noctalia} msg bar-toggle"
          else
            "$mainMod, Y, exec, sh -c 'systemctl --user is-active --quiet wl-waybar && systemctl --user stop wl-waybar || systemctl --user start wl-waybar'"
        )
        (
          if useNoctalia then
            "$mainMod SHIFT, Y, exec, ${noctalia} msg desktop-widgets-toggle"
          else
            "$mainMod SHIFT, Y, exec, sh -c 'systemctl --user is-active --quiet wl-eww && systemctl --user stop wl-eww || systemctl --user start wl-eww'"
        )
      ]
      ++ [
        # Power menu / notepad — swap targets when DMS owns the shell.
        powerMenuBind
        notepadBind
      ]
      ++ lib.optionals (!personalOnly) [
        "$mainMod SHIFT, M, exec, bookmarks"
        "$mainMod SHIFT, N, exec, notes"
      ]
      ++ lockBind
      ++ shellSurfaceBinds
      ++ lib.optional hasVoxtype ", F9, exec, ${voxtypeBin} record toggle";

      # Repeatable resize binds.
      binde = [
        "$mainMod, minus, resizeactive, -100 0"
        "$mainMod, equal, resizeactive, 100 0"
        "$mainMod SHIFT, minus, resizeactive, 0 -100"
        "$mainMod SHIFT, equal, resizeactive, 0 100"
      ];

      # Media keys: SwayOSD by default, direct wpctl/brightnessctl when
      # DMS owns the OSD (DMS shows its own via pipewire monitoring).
      bindel = mediaBindel;

      # Media control keys
      bindl = [
        ", XF86AudioNext, exec, playerctl next"
        ", XF86AudioPause, exec, playerctl play-pause"
        ", XF86AudioPlay, exec, playerctl play-pause"
        ", XF86AudioPrev, exec, playerctl previous"
      ];

      # Mouse bindings
      bindm = [
        "$mainMod, mouse:272, movewindow"
        "$mainMod, mouse:273, resizewindow"
      ];
    };
  };
  home.packages = [ hyprDropdown ];
}
