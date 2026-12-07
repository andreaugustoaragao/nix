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
    match = {
      class = "(?i)^vncviewer$";
      title = "^agent-browser-${role} - TigerVNC";
    };
    workspace = "special:agent-browser-${role}";
    float = true;
    size = "monitor_w*0.72 monitor_h*0.78";
    center = true;
  }) browserProfiles;

  # DMS Settings window: float + size to match the Niri equivalent.
  dmsWindowRules = lib.optionals useDms [
    {
      name = "dms_settings";
      match = {
        class = "^(org.quickshell)$";
        title = "^(Settings)$";
      };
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
      match = {
        namespace = "dms:bar";
      };
      blur = true;
    }
  ];

  powerMenuCommand =
    if useNoctalia then
      "${noctalia} msg panel-toggle session"
    else if useDms then
      "dms ipc call powermenu toggle"
    else
      "wlogout";

  notepadCommand =
    if useNoctalia then
      if personalOnly then "codium" else "notes"
    else if useDms || personalOnly then
      "dms ipc call notepad toggle"
    else
      "notes";

  # Lock binding (only when lockScreen is enabled).
  lockBind = lib.optionals lockScreen [
    (bind {
      main = true;
      mods = [ "CTRL" ];
      key = "L";
      dispatcher = exec (
        if useNoctalia then
          "${noctalia} msg session lock"
        else if useDms then
          "dms ipc call lock lock"
        else
          "swaylock -f"
      );
    })
  ];

  # DMS surface toggles. Theme toggle pairs with darkman so the
  # xdg-desktop-portal color-scheme reflects the new mode (DMS skips
  # the gsettings write when matugen is active — see niri.nix).
  shellSurfaceBinds =
    if useNoctalia then
      [
        (bind {
          main = true;
          key = "comma";
          dispatcher = exec "${noctalia} msg settings-toggle";
        })
        (bind {
          main = true;
          key = "period";
          dispatcher = exec "${noctalia} msg panel-toggle control-center";
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "D";
          dispatcher = exec "${noctalia} msg theme-mode-toggle";
        })
        (bind {
          main = true;
          mods = [ "ALT" ];
          key = "V";
          dispatcher = exec "${noctalia} msg panel-toggle clipboard";
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "semicolon";
          dispatcher = exec "${noctalia} msg notification-dnd-toggle";
        })
        (bind {
          main = true;
          mods = [ "CTRL" ];
          key = "semicolon";
          dispatcher = exec "${noctalia} msg notification-clear-active";
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "I";
          dispatcher = exec "${noctalia} msg caffeine-toggle";
        })
        (bind {
          main = true;
          mods = [ "ALT" ];
          key = "N";
          dispatcher = exec "${noctalia} msg nightlight-toggle";
        })
      ]
    else
      lib.optionals useDms [
        (bind {
          main = true;
          key = "comma";
          dispatcher = exec "dms ipc call dash toggle overview";
        })
        (bind {
          main = true;
          key = "period";
          dispatcher = exec "dms ipc call control-center toggle";
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "D";
          dispatcher = exec "sh -c 'dms ipc call theme toggle; darkman toggle'";
        })
      ];

  # Media keys: DMS shows its own OSD via pipewire monitoring, so call
  # wpctl/brightnessctl directly. Without DMS, route through SwayOSD.
  # bindel = repeat while held, and still fire on the lock screen.
  mediaBind =
    mods: key: cmd:
    bind {
      inherit mods key;
      dispatcher = exec cmd;
      flags = repeatingLocked;
    };
  mediaBindel =
    if useNoctalia then
      [
        (mediaBind [ ] "XF86AudioRaiseVolume" "${noctalia} msg volume-up")
        (mediaBind [ ] "XF86AudioLowerVolume" "${noctalia} msg volume-down")
        (mediaBind [ ] "XF86AudioMute" "${noctalia} msg volume-mute")
        (mediaBind [ ] "XF86AudioMicMute" "${noctalia} msg mic-mute")
        (mediaBind [ ] "XF86MonBrightnessUp" "${noctalia} msg brightness-up")
        (mediaBind [ ] "XF86MonBrightnessDown" "${noctalia} msg brightness-down")
        (mediaBind [ "ALT" ] "XF86AudioRaiseVolume" "${noctalia} msg volume-up 1")
        (mediaBind [ "ALT" ] "XF86AudioLowerVolume" "${noctalia} msg volume-down 1")
        (mediaBind [ "ALT" ] "XF86MonBrightnessUp" "brightnessctl set +1%")
        (mediaBind [ "ALT" ] "XF86MonBrightnessDown" "brightnessctl set 1%-")
      ]
    else if useDms then
      [
        (mediaBind [ ] "XF86AudioRaiseVolume" "wpctl set-volume -l 1.5 @DEFAULT_AUDIO_SINK@ 5%+")
        (mediaBind [ ] "XF86AudioLowerVolume" "wpctl set-volume @DEFAULT_AUDIO_SINK@ 5%-")
        (mediaBind [ ] "XF86AudioMute" "wpctl set-mute @DEFAULT_AUDIO_SINK@ toggle")
        (mediaBind [ ] "XF86AudioMicMute" "wpctl set-mute @DEFAULT_AUDIO_SOURCE@ toggle")
        (mediaBind [ ] "XF86MonBrightnessUp" "brightnessctl set 5%+")
        (mediaBind [ ] "XF86MonBrightnessDown" "brightnessctl set 5%-")
        (mediaBind [ "ALT" ] "XF86AudioRaiseVolume" "pamixer -i 1")
        (mediaBind [ "ALT" ] "XF86AudioLowerVolume" "pamixer -d 1")
        (mediaBind [ "ALT" ] "XF86MonBrightnessUp" "brightnessctl set +1%")
        (mediaBind [ "ALT" ] "XF86MonBrightnessDown" "brightnessctl set 1%-")
      ]
    else
      [
        (mediaBind [ ] "XF86AudioRaiseVolume" "swayosd-client --output-volume raise")
        (mediaBind [ ] "XF86AudioLowerVolume" "swayosd-client --output-volume lower")
        (mediaBind [ ] "XF86AudioMute" "swayosd-client --output-volume mute-toggle")
        (mediaBind [ ] "XF86AudioMicMute" "pamixer --default-source -t")
        (mediaBind [ ] "XF86MonBrightnessUp" "swayosd-client --brightness raise")
        (mediaBind [ ] "XF86MonBrightnessDown" "swayosd-client --brightness lower")
        (mediaBind [ "ALT" ] "XF86AudioRaiseVolume" "pamixer -i 1")
        (mediaBind [ "ALT" ] "XF86AudioLowerVolume" "pamixer -d 1")
        (mediaBind [ "ALT" ] "XF86MonBrightnessUp" "brightnessctl set +1%")
        (mediaBind [ "ALT" ] "XF86MonBrightnessDown" "brightnessctl set 1%-")
      ];

  # Hyprland workspaces are global by default — one "workspace 1" shared
  # across all monitors. Pin 10 persistent workspaces per output (mirrors
  # niri.nix open-on-output) and map Mod+1..0 to the focused monitor.
  workspacesPerMonitor = 10;

  genPinnedWorkspaceRules =
    { monitor, startId }:
    lib.genList (
      n:
      {
        workspace = toString (startId + n);
        inherit monitor;
        persistent = true;
      }
      // lib.optionalAttrs (n == 0) { default = true; }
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
    lib.optional hasVitals {
      workspace = "special:vitals";
      on_created_empty = "vitals";
    }
    ++ [
      {
        workspace = "special:vereda";
        on_created_empty = fileManager;
      }
      {
        workspace = "special:bitwarden";
        on_created_empty = "bitwarden";
      }
      {
        workspace = "special:agent-browser-accounts";
        on_created_empty = "agent-browser-viewer --view-only accounts";
      }
    ]
    ++ map (app: {
      workspace = "special:${app.key}";
      on_created_empty = webAppCommand app;
    }) webDropdowns;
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

    monitor="$(${pkgs.hyprland}/bin/hyprctl -j monitors | ${pkgs.jq}/bin/jq -r '.[] | select(.focused) | .name')"

    base=0
    case "$monitor" in
      DP-1) base=0 ;;
      DP-2) base=10 ;;
    esac

    ws=$((base + slot))

    # Hyprland 0.57 dispatch arguments are Lua dispatcher expressions.
    if [[ "$action" == "move" ]]; then
      ${pkgs.hyprland}/bin/hyprctl dispatch "hl.dsp.window.move({ workspace = $ws })"
    else
      ${pkgs.hyprland}/bin/hyprctl dispatch "hl.dsp.focus({ workspace = $ws })"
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
    { key, slot }:
    bind {
      main = true;
      inherit key;
      dispatcher =
        if hostName == "workstation" then
          exec "${hyprMonitorWorkspace} ${toString slot}"
        else
          focusWorkspace slot;
    }
  ) workspaceSlotKeys;

  workspaceMoveBinds = map (
    { key, slot }:
    bind {
      main = true;
      mods = [ "SHIFT" ];
      inherit key;
      dispatcher =
        if hostName == "workstation" then
          exec "${hyprMonitorWorkspace} ${toString slot} move"
        else
          moveWorkspace slot;
    }
  ) workspaceSlotKeys;

  startupCommands = [
    "${pkgs.uwsm}/bin/uwsm finalize"
    "uwsm app -- ${pkgs.hyprpolkitagent}/libexec/hyprpolkitagent"
  ]
  ++ lib.optional config.programs.alacritty.enable "uwsm app -- alacritty --daemon";

  focusDirs = map (step: direction.${step}) [
    "l"
    "r"
    "u"
    "d"
  ];
in
{
  # Hyprland configuration. 0.57 reads only hyprland.lua.
  wayland.windowManager.hyprland = {
    enable = true;
    # UWSM owns graphical-session.target and its startup/shutdown lifecycle.
    systemd.enable = false;
    configType = "lua";

    settings = appearance.mapColors {
      # Referenced by key expressions as `mainMod .. " + ..."`.
      mainMod = {
        _var = "SUPER";
      };

      # Monitor configuration (mirrors home/desktop/niri.nix output blocks).
      # DP-2 is the Dell S2725QS in portrait (left of DP-1); DP-1 is the
      # 32M2V landscape. transform=3 == niri's transform "270" (counter-
      # clockwise 90°). Logical sizes: DP-2 1440×2560, DP-1 3072×1728.
      # Wildcard preserves auto-detection for hp-laptop's eDP-1, etc.
      monitor = [
        {
          output = "DP-2";
          mode = "3840x2160@120";
          position = "0x0";
          scale = 1.5;
          transform = 3;
        }
        {
          output = "DP-1";
          mode = "3840x2160@144";
          position = "1440x0";
          scale = 1.25;
        }
        {
          output = "Virtual-1";
          mode = "preferred";
          position = "auto";
          scale = virtualOutputScale;
        }
        {
          output = "Virtual-2";
          mode = "preferred";
          position = "auto";
          scale = virtualOutputScale;
        }
        {
          output = "Virtual-3";
          mode = "preferred";
          position = "auto";
          scale = virtualOutputScale;
        }
        {
          output = "";
          mode = "preferred";
          position = "auto";
          scale = "auto";
        }
      ];

      # 10 persistent workspaces per monitor on the workstation (1–10 on
      # DP-1, 11–20 on DP-2). Other hosts retain their existing workspaces.
      workspace_rule = workspaceRules;

      # Startup applications (others handled by systemd user services).
      # hyprpolkitagent is launched unconditionally even when DMS owns
      # the shell — DMS 1.4.6's PolkitAuthModal logs "Polkit not
      # available — authentication prompts disabled" and registers
      # nothing against polkit. Drop this once Quickshell exposes
      # polkit primitives. Mirrors home/desktop/niri.nix.
      # DMS is started as a systemd user unit bound to graphical-session.target
      # (see home/desktop/quickshell.nix), so no exec-once entry is needed here.

      # Environment variables (optimized for memory)
      env = [
        (envPair "XCURSOR_SIZE" "24")
        (envPair "HYPRCURSOR_SIZE" "24")
        (envPair "QT_QPA_PLATFORM" "wayland")
        (envPair "SDL_VIDEODRIVER" "wayland")
        (envPair "XDG_SESSION_TYPE" "wayland")
        (envPair "NIXOS_OZONE_WL" "1")
        (envPair "WLR_DRM_NO_MODIFIERS" "1")
        # Memory optimization environment variables
        (envPair "HYPRLAND_LOG_WLR" "1")
        (envPair "WLR_RENDERER" "vulkan")
      ]
      ++ lib.optionals (hostName != "prl-dev-vm" && hostName != "workstation") [
        # fcitx5 input method variables
        (envPair "INPUT_METHOD" "fcitx")
        (envPair "QT_IM_MODULE" "fcitx")
        (envPair "XMODIFIERS" "@im=fcitx")
        (envPair "SDL_IM_MODULE" "fcitx")
      ];

      # Input configuration (Enhanced Omarchy style)
      config = {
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
            natural_scroll = false;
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
          col = {
            active_border = "rgb(cdd6f4)"; # Catppuccin Mocha text
            inactive_border = "rgba(595959aa)";
          };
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
          enabled = !isVm;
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
      };

      curve = [
        (bezier "easeOutQuint" [
          0.23
          1
          0.32
          1
        ])
        (bezier "linear" [
          0
          0
          1
          1
        ])
      ];

      animation = [
        (animation "global" 8 "default" null)
        (animation "windows" 3 "easeOutQuint" null)
        (animation "windowsOut" 1 "linear" null)
        (animation "fade" 2 "linear" null)
        (animation "workspaces" 4 "easeOutQuint" "slide")
      ];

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
          suppress_event = "maximize";
        }
        {
          name = "xwayland_drag_helper";
          match = {
            class = "^$";
            title = "^$";
            xwayland = true;
            float = true;
            fullscreen = false;
            pin = false;
          };
          no_focus = true;
        }
        {
          name = "floating_window_tag";
          match = {
            class = "(blueberry[.]py|Impala|Wiremix|org[.]gnome[.]NautilusPreviewer|com[.]gabm[.]satty|Omarchy|About|TUI[.]float)";
          };
          tag = "+floating-window";
        }
        {
          name = "file_dialog_tag";
          match = {
            class = "(xdg-desktop-portal-gtk|sublime_text|DesktopEditors)";
            title = "^(Open.*Files?|Save.*Files?|Save.*As|All Files|Save)";
          };
          tag = "+floating-window";
        }
        {
          name = "chromium_tag";
          match = {
            class = "([cC]hrom(e|ium)|[bB]rave-browser|Microsoft-edge|Vivaldi-stable|^tyler-)";
          };
          tag = "+chromium-based-browser";
        }
        {
          name = "firefox_tag";
          match = {
            class = "(Firefox|librewolf)";
          };
          tag = "+firefox-based-browser";
        }
        {
          name = "floating_windows";
          match = {
            tag = "floating-window";
          };
          float = true;
          center = true;
          size = "800 600";
        }
        {
          name = "screensaver";
          match = {
            class = "^org[.]aragao[.]Screensaver$";
          };
          fullscreen = true;
        }
        {
          name = "media_opaque";
          match = {
            class = "^(zoom|vlc|mpv|org[.]kde[.]kdenlive|com[.]obsproject[.]Studio|com[.]github[.]PintaProject[.]Pinta|imv|org[.]gnome[.]NautilusPreviewer)$";
          };
          opacity = "1 1";
        }
        {
          name = "chromium_tiled";
          match = {
            tag = "chromium-based-browser";
          };
          tile = true;
        }
        {
          name = "chromium_opacity";
          match = {
            tag = "chromium-based-browser";
          };
          opacity = "1 1";
        }
        {
          name = "firefox_opacity";
          match = {
            tag = "firefox-based-browser";
          };
          opacity = "1 0.97";
        }
        {
          name = "video_opaque";
          match = {
            initial_title = "(youtube[.]com_/|app[.]zoom[.]us_/wc/home)";
          };
          opacity = "1.0 1.0";
        }
        {
          name = "steam";
          match = {
            class = "steam";
          };
          float = true;
          opacity = "1 1";
        }
        {
          name = "steam_main";
          match = {
            class = "steam";
            title = "Steam";
          };
          center = true;
          size = "1100 700";
        }
        {
          name = "steam_friends";
          match = {
            class = "steam";
            title = "Friends List";
          };
          size = "460 800";
        }
        {
          name = "bitwarden";
          match = {
            class = "(?i)^bitwarden$";
          };
          float = true;
          size = "monitor_w*0.65 monitor_h*0.65";
          center = true;
        }
      ]
      ++ lib.optional hasVitals {
        name = "vitals_dropdown";
        match = {
          title = "^Vitals — System Monitor$";
        };
        float = true;
        size = "monitor_w*0.65 monitor_h*0.65";
        center = true;
      }
      ++ [
        {
          name = "vereda_dropdown";
          match = {
            class = fileManagerClass;
          };
          float = true;
          size = "monitor_w*0.65 monitor_h*0.65";
          center = true;
        }
        {
          name = "hidden_parallels_clipboard";
          match = {
            title = "Parallels Shared Clipboard";
          };
          workspace = "special:hidden";
        }
        {
          name = "main_picker";
          match = {
            title = "^(MainPicker)$";
          };
          float = true;
          center = true;
        }
        {
          name = "vereda_file_chooser";
          match = {
            class = "^io[.]github[.]andrearagao[.]vereda[.]Picker$";
          };
          float = true;
          center = true;
          size = "1000 680";
        }
        {
          name = "gtk_file_chooser";
          match = {
            class = "^xdg-desktop-portal-(gtk|gnome)$";
          };
          float = true;
          center = true;
          size = "960 680";
        }
        {
          name = "pavucontrol";
          match = {
            class = "^(org[.]pulseaudio[.]pavucontrol)$";
          };
          float = true;
          center = true;
          size = "800 600";
        }
        # Chromium/Brave's screen-sharing notification bar opens as an
        # unparented Wayland toplevel with an empty app_id, so Hyprland
        # centers it over active content. Anchor it at bottom-center
        # without stealing focus and keep it visible across workspaces.
        {
          name = "screen_share_indicator";
          match = {
            title = "^.+ is sharing (your screen|a window|a tab)( and audio)?( with .+)?[.]$";
          };
          float = true;
          move = "((monitor_w-window_w)/2) (monitor_h-window_h-16)";
          no_initial_focus = true;
          pin = true;
        }
      ]
      ++ dmsWindowRules
      ++ browserWindowRules
      ++ map (app: {
        name = "web_dropdown_${app.key}";
        match = {
          class = "^${webDropdownClass app}$";
        };
        workspace = "special:${app.key}";
        float = true;
        center = true;
        size = "monitor_w*0.65 monitor_h*0.65";
      }) webDropdowns;

      # Layer-shell rules. Currently only used to apply blur to the DMS
      # bar — DMS handles its own backdrop blur for popouts/modals.
      layer_rule = dmsLayerRules;

      # Key bindings — mirror home/desktop/niri.nix so muscle memory
      # is identical across compositors. Niri-specific column/tiler
      # actions map to the closest Hyprland equivalent (group ops,
      # fullscreen modes); divergences are flagged inline.
      # binde/bindel/bindl/bindm are flags on hl.bind, not separate calls.
      bind = [
        # Applications
        (bind {
          main = true;
          key = "Return";
          dispatcher = exec term.command;
        })
        (bind {
          key = "F8";
          dispatcher = exec "quake-terminal";
        })
      ]
      ++ lib.optional hasVitals (bind {
        main = true;
        key = "F1";
        dispatcher = exec "${hyprDropdown}/bin/hypr-dropdown --special vitals --title '^Vitals — System Monitor$'";
      })
      ++ lib.optional hasHerdr (bind {
        main = true;
        key = "F5";
        dispatcher = exec "${herdrFocus} hyprland";
      })
      ++ map (
        app:
        "$mainMod, ${app.dropdownKey}, exec, ${hyprDropdown}/bin/hypr-dropdown --special ${app.key} --class '^${webDropdownClass app}$'"
      ) webDropdowns
      ++ [
        (bind {
          main = true;
          key = "F2";
          dispatcher = exec "${hyprDropdown}/bin/hypr-dropdown --special vereda --class '${fileManagerClass}'";
        })
        (bind {
          main = true;
          key = "F3";
          dispatcher = exec "${hyprDropdown}/bin/hypr-dropdown --special bitwarden --class '(?i)^bitwarden$'";
        })
        (bind {
          main = true;
          key = "F10";
          dispatcher = exec "agent-browser-toggle accounts";
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "T";
          dispatcher = exec fileManager;
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "B";
          dispatcher = exec "browser-default";
        })
        (bind {
          main = true;
          key = "backslash";
          dispatcher = exec "bitwarden";
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "A";
          dispatcher = exec "browser-app --class=${
            if useTyler then "tyler-grok" else "brave-grok"
          } https://grok.com";
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "X";
          dispatcher = exec "browser-app --class=${
            if useTyler then "tyler-x-twitter" else "brave-x-twitter"
          } https://x.com";
        })
        (bind {
          main = true;
          key = "S";
          dispatcher = exec "window-switcher";
        })
        (bind {
          main = true;
          key = "Space";
          dispatcher = exec (if useNoctalia then "${noctalia} msg panel-toggle launcher" else "fuzzel");
        })
        (bind {
          main = true;
          key = "D";
          dispatcher = exec (if useNoctalia then "${noctalia} msg panel-toggle launcher" else "fuzzel");
        })

        # Window management. Niri: Mod+F = maximize-column (keeps bar),
        # Mod+F9 / Mod+Ctrl+F = fullscreen-window (covers everything).
        # Hyprland: mode "maximized" keeps the bar, mode "fullscreen" covers it.
        (bind {
          main = true;
          key = "W";
          dispatcher = closeWindow;
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "Q";
          dispatcher = exitHyprland;
        })
        (bind {
          main = true;
          key = "F9";
          dispatcher = fullscreenMode "fullscreen";
        })
        (bind {
          main = true;
          mods = [ "CTRL" ];
          key = "F";
          dispatcher = fullscreenMode "fullscreen";
        })
        (bind {
          main = true;
          key = "F";
          dispatcher = fullscreenMode "maximized";
        })
        (bind {
          main = true;
          key = "V";
          dispatcher = floatToggle;
        })
        (bind {
          main = true;
          key = "R";
          dispatcher = layoutMsg "orientationcycle left top center";
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "C";
          dispatcher = layoutMsg "swapwithmaster";
        })
        (bind {
          main = true;
          mods = [ "ALT" ];
          key = "equal";
          dispatcher = layoutMsg "addmaster";
        })
        (bind {
          main = true;
          mods = [ "ALT" ];
          key = "minus";
          dispatcher = layoutMsg "removemaster";
        })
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
        (bind {
          main = true;
          key = "Tab";
          dispatcher = focusWorkspace (if hostName == "workstation" then "m+1" else "e+1");
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "Tab";
          dispatcher = focusWorkspace (if hostName == "workstation" then "m-1" else "e-1");
        })

        # Screenshots: keyboard-first region capture & built-in annotation via gridshot
        # (Mod+Shift+S opens Edit mode on confirm; Mod+Alt+S quick-captures directly),
        # keeping fullscreen capture on Noctalia / screenshot output (matching niri.nix).
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "S";
          dispatcher = exec "gridshot --edit";
        })
        (bind {
          main = true;
          mods = [ "ALT" ];
          key = "S";
          dispatcher = exec "gridshot";
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "F";
          dispatcher = exec (
            if useNoctalia then "${noctalia} msg screenshot-fullscreen" else "screenshot output"
          );
        })

        # Same fullscreen animated branding screensaver toggle as the Niri session.
        (bind {
          main = true;
          mods = [ "CTRL" ];
          key = "S";
          dispatcher = exec "screensaver";
        })
        (bind {
          main = true;
          key = "semicolon";
          dispatcher = exec (
            if useNoctalia then "${noctalia} msg panel-toggle notifications" else "makoctl restore"
          );
        })
        (bind {
          main = true;
          key = "Y";
          dispatcher = exec (
            if useNoctalia then
              "${noctalia} msg bar-toggle"
            else
              "sh -c 'systemctl --user is-active --quiet wl-waybar && systemctl --user stop wl-waybar || systemctl --user start wl-waybar'"
          );
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "Y";
          dispatcher = exec (
            if useNoctalia then
              "${noctalia} msg desktop-widgets-toggle"
            else
              "sh -c 'systemctl --user is-active --quiet wl-eww && systemctl --user stop wl-eww || systemctl --user start wl-eww'"
          );
        })

        # Power menu / notepad — swap targets when DMS owns the shell.
        (bind {
          main = true;
          key = "Escape";
          dispatcher = exec powerMenuCommand;
        })
        (bind {
          main = true;
          key = "N";
          dispatcher = exec notepadCommand;
        })
      ]
      ++ lib.optionals (!personalOnly) [
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "M";
          dispatcher = exec "bookmarks";
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "N";
          dispatcher = exec "notes";
        })
      ]
      ++ lockBind
      ++ shellSurfaceBinds
      ++ lib.optional hasVoxtype (bind {
        key = "F9";
        dispatcher = exec "${voxtypeBin} record toggle";
      })
      # Repeatable resize binds (formerly binde).
      ++ [
        (bind {
          main = true;
          key = "minus";
          dispatcher = resizeActive (-100) 0;
          flags = repeating;
        })
        (bind {
          main = true;
          key = "equal";
          dispatcher = resizeActive 100 0;
          flags = repeating;
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "minus";
          dispatcher = resizeActive 0 (-100);
          flags = repeating;
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "equal";
          dispatcher = resizeActive 0 100;
          flags = repeating;
        })
      ]
      ++ mediaBindel
      # Media control keys (formerly bindl: lock-screen, no repeat).
      ++ [
        (bind {
          key = "XF86AudioNext";
          dispatcher = exec "playerctl next";
          flags = locked;
        })
        (bind {
          key = "XF86AudioPause";
          dispatcher = exec "playerctl play-pause";
          flags = locked;
        })
        (bind {
          key = "XF86AudioPlay";
          dispatcher = exec "playerctl play-pause";
          flags = locked;
        })
        (bind {
          key = "XF86AudioPrev";
          dispatcher = exec "playerctl previous";
          flags = locked;
        })
        (bind {
          main = true;
          key = "mouse:272";
          dispatcher = dragWindow;
          flags = mouseDrag;
        })
        (bind {
          main = true;
          key = "mouse:273";
          dispatcher = resizeWindow;
          flags = mouseDrag;
        })
      ];
    };
  };

  # Home Manager reloads Hyprland when this file changes. 0.57 hyprctl can
  # still talk to a running 0.55 session, and that session cannot parse Lua.
  # Skip the reload until the compositor itself is 0.57 or newer.
  xdg.configFile."hypr/hyprland.lua".onChange = lib.mkForce ''
    (
      XDG_RUNTIME_DIR=''${XDG_RUNTIME_DIR:-/run/user/$(id -u)}
      if [[ ! -d /tmp/hypr && ! -d "$XDG_RUNTIME_DIR/hypr" ]]; then
        exit 0
      fi
      hyprctl=${pkgs.hyprland}/bin/hyprctl
      version="$("$hyprctl" version 2>/dev/null || true)"
      case "$version" in
        *"Hyprland 0.5"[0-6]*|*"Hyprland 0.4"*|*"Hyprland 0.3"*|"")
          exit 0
          ;;
      esac
      for i in $("$hyprctl" instances -j | ${pkgs.jq}/bin/jq -r '.[].instance'); do
        "$hyprctl" -i "$i" reload config-only
      done
    )
  '';

  home.packages = [ hyprDropdown ];
}
