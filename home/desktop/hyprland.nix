{
  config,
  pkgs,
  appearance,
  unstable-pkgs,
  lib,
  personalOnly,
  hostName,
  useNoctalia ? false,
  useFulcrumV2 ? false,
  useTyler ? false,
  lockScreen ? false,
  isVm ? false,
  displays,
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
  # On Parallels, "preferred" can be 1024x768 until the guest agent resizes
  # the output. Keep the negotiated mode and position across config reloads.
  virtualMonitor =
    output:
    if hostName == "prl-dev-vm" then
      {
        _args = [
          (mkLuaInline ''
            (function()
              local rule = { output = ${toLua output}, mode = "preferred", position = "auto", scale = 1.25 }
              local m = hl.get_monitor(rule.output)
              if m and m.enabled and m.width > 0 and m.height > 0 then
                rule.mode = string.format("%dx%d@%.3f", m.width, m.height, m.refresh_rate)
                rule.position = string.format("%dx%d", m.x, m.y)
                if m.scale and m.scale > 0 then
                  rule.scale = m.scale
                end
              end
              return rule
            end)()
          '')
        ];
      }
    else
      {
        inherit output;
        mode = "preferred";
        position = "auto";
        scale = "2.0";
      };
  # Daily-driver terminal selection (see ./default-terminal.nix). VMs
  # fall back to kitty because ghostty's OpenGL renderer needs a GL
  # version the guest 3D driver doesn't expose.
  term = import ./default-terminal.nix { inherit isVm; };
  browserProfiles = import ../../pkgs/browser-profiles.nix;

  inherit (lib.generators) mkLuaInline;
  toLua = lib.generators.toLua { };
  dsp = mkLuaInline;
  exec = cmd: dsp "hl.dsp.exec_cmd(${toLua cmd})";
  closeWindow = dsp "hl.dsp.window.close()";
  exitHyprland = dsp "hl.dsp.exit()";
  floatToggle = dsp "hl.dsp.window.float()";
  fullscreenMode = mode: dsp "hl.dsp.window.fullscreen({ mode = ${toLua mode} })";
  layoutMsg = msg: dsp "hl.dsp.layout(${toLua msg})";
  focusDirection = direction: dsp "hl.dsp.focus({ direction = ${toLua direction} })";
  moveDirection = direction: dsp "hl.dsp.window.move({ direction = ${toLua direction} })";
  focusMonitor = direction: dsp "hl.dsp.focus({ monitor = ${toLua direction} })";
  moveMonitor = direction: dsp "hl.dsp.window.move({ monitor = ${toLua direction} })";
  workspaceLiteral =
    workspace: if builtins.isString workspace then toLua workspace else toString workspace;
  focusWorkspace = workspace: dsp "hl.dsp.focus({ workspace = ${workspaceLiteral workspace} })";
  moveWorkspace = workspace: dsp "hl.dsp.window.move({ workspace = ${workspaceLiteral workspace} })";
  groupToggle = dsp "hl.dsp.group.toggle()";
  groupNext = dsp "hl.dsp.group.next()";
  groupPrev = dsp "hl.dsp.group.prev()";
  leaveGroup = dsp "hl.dsp.window.move({ out_of_group = true })";
  resizeActive =
    x: y: dsp "hl.dsp.window.resize({ x = ${toString x}, y = ${toString y}, relative = true })";
  dragWindow = dsp "hl.dsp.window.drag()";
  resizeWindow = dsp "hl.dsp.window.resize()";
  direction = {
    l = "left";
    r = "right";
    u = "up";
    d = "down";
  };
  keyExpr =
    {
      main ? false,
      mods ? [ ],
      key,
    }:
    let
      tail = lib.concatStringsSep " + " (mods ++ [ key ]);
    in
    if main then mkLuaInline ''mainMod .. " + ${tail}"'' else tail;
  bind =
    {
      main ? false,
      mods ? [ ],
      key,
      dispatcher,
      flags ? null,
    }:
    {
      _args = [
        (keyExpr { inherit main mods key; })
        dispatcher
      ]
      ++ lib.optional (flags != null) flags;
    };
  repeating = {
    repeating = true;
  };
  locked = {
    locked = true;
  };
  repeatingLocked = {
    repeating = true;
    locked = true;
  };
  mouseDrag = {
    mouse = true;
  };
  envPair = name: value: {
    _args = [
      name
      value
    ];
  };
  bezier = name: points: {
    _args = [
      name
      {
        type = "bezier";
        points = [
          (lib.take 2 points)
          (lib.drop 2 points)
        ];
      }
    ];
  };
  animation =
    leaf: speed: curve: style:
    {
      inherit leaf speed;
      enabled = true;
      bezier = curve;
    }
    // lib.optionalAttrs (style != null) { inherit style; };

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

  tylerTaskWindow = import ./tyler-task-window.nix { inherit pkgs; };

  # Park on creation. The shortcut moves individual clients to regular workspaces.
  tylerAutoWindowRules = lib.optionals useTyler [
    {
      name = "tyler_automation";
      match = {
        class = "^tyler-(automation(-host)?|task-(work|personal)-.*)$";
      };
      workspace = "special:tyler-auto silent";
      no_initial_focus = true;
      suppress_event = "activate activatefocus";
      render_unfocused = true;
      float = true;
      size = "monitor_w*0.76 monitor_h*0.80";
      center = true;
    }
  ];

  powerMenuCommand = if useNoctalia then "${noctalia} msg panel-toggle session" else "wlogout";

  notepadCommand = if personalOnly then "codium" else "notes";

  # Lock binding (only when lockScreen is enabled).
  lockBind = lib.optionals lockScreen [
    (bind {
      main = true;
      mods = [ "CTRL" ];
      key = "L";
      dispatcher = exec (if useNoctalia then "${noctalia} msg session lock" else "swaylock -f");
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
        (bind {
          main = true;
          key = "Tab";
          dispatcher = exec "${noctalia} msg window-switcher hold";
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "Tab";
          dispatcher = exec "${noctalia} msg window-switcher hold reverse";
        })
      ]
    else
      [ ];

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

  # Keep each set of ten slots attached to its connector across hotplug.
  # The current Parallels layout is center Virtual-1, left Virtual-3, right Virtual-2.
  workspaceOutputs =
    if hostName == "workstation" then
      [
        displays.dp1
        displays.dp2
        displays.dp3
      ]
    else if hostName == "prl-dev-vm" then
      [
        "Virtual-1"
        "Virtual-3"
        "Virtual-2"
      ]
    else
      [ ];
  perMonitorWorkspaces = workspaceOutputs != [ ];
  workspacesPerMonitor = 10;
  workspaceBases = builtins.listToAttrs (
    lib.imap0 (
      index: monitor: lib.nameValuePair monitor (index * workspacesPerMonitor)
    ) workspaceOutputs
  );
  workspaceRules = lib.concatMap (
    monitor:
    lib.genList (
      n:
      {
        workspace = toString (workspaceBases.${monitor} + n + 1);
        inherit monitor;
        persistent = true;
      }
      // lib.optionalAttrs (n == 0) { default = true; }
    ) workspacesPerMonitor
  ) workspaceOutputs;

  dropdownWorkspaceCommands =
    lib.optionalAttrs hasVitals {
      "special:vitals" = "vitals";
    }
    // {
      "special:vereda" = fileManager;
      "special:bitwarden" = "bitwarden";
      "special:agent-browser-accounts" = "agent-browser-viewer --view-only accounts";
    }
    // builtins.listToAttrs (
      map (app: lib.nameValuePair "special:${app.key}" (webAppCommand app)) webDropdowns
    );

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

  # Long-lived shells can inherit a stale HYPRLAND_INSTANCE_SIGNATURE after a
  # compositor restart, causing `hyprctl -j` to emit plain-text IPC errors to
  # stdout. Resolve the live socket signature before execing hyprctl.
  hyprctlWrapper = pkgs.writeShellApplication {
    name = "hyprctl";
    runtimeInputs = [ pkgs.systemd ];
    text = ''
      runtime_dir="''${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
      if [ -z "''${HYPRLAND_INSTANCE_SIGNATURE:-}" ] || [ ! -S "$runtime_dir/hypr/$HYPRLAND_INSTANCE_SIGNATURE/.socket.sock" ]; then
        live_sig="$(systemctl --user show-environment 2>/dev/null | sed -n 's/^HYPRLAND_INSTANCE_SIGNATURE=//p' || true)"
        if [ -n "$live_sig" ] && [ -S "$runtime_dir/hypr/$live_sig/.socket.sock" ]; then
          export HYPRLAND_INSTANCE_SIGNATURE="$live_sig"
        elif [ -d "$runtime_dir/hypr" ]; then
          newest_sock="$(find "$runtime_dir/hypr" -maxdepth 2 -name .socket.sock -printf '%T@ %h\n' 2>/dev/null | sort -rn | head -n 1 | cut -d' ' -f2- || true)"
          if [ -n "$newest_sock" ]; then
            export HYPRLAND_INSTANCE_SIGNATURE="''${newest_sock##*/}"
          fi
        fi
      fi
      exec ${pkgs.hyprland}/bin/hyprctl "$@"
    '';
  };

  # Resolve focus at keypress time. Hyprland moves unplugged displays' workspaces
  # to a remaining monitor, so wrap Tab within its own ten slots even then.
  monitorWorkspace = mkLuaInline ''
    function(action, slot, step)
      local bases = ${toLua workspaceBases}
      return function()
        local monitor = hl.get_active_monitor()
        if not monitor then return end
        local base = bases[monitor.name] or 0
        local target = slot
        if step then
          local current = monitor.active_workspace
          if not current then return end
          target = (current.id - base - 1 + step) % ${toString workspacesPerMonitor} + 1
        end
        hl.dispatch(action({ workspace = base + target }))
      end
    end
  '';
  cycleWorkspace =
    step:
    if perMonitorWorkspaces then
      dsp "monitorWorkspace(hl.dsp.focus, nil, ${toString step})"
    else
      focusWorkspace (if step == 1 then "e+1" else "e-1");

  workspaceSlotKeys = lib.genList (n: {
    key = if n + 1 == workspacesPerMonitor then "0" else toString (n + 1);
    slot = n + 1;
  }) workspacesPerMonitor;

  workspaceFocusBinds = map (
    { key, slot }:
    bind {
      main = true;
      inherit key;
      dispatcher =
        if perMonitorWorkspaces then
          dsp "monitorWorkspace(hl.dsp.focus, ${toString slot})"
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
        if perMonitorWorkspaces then
          dsp "monitorWorkspace(hl.dsp.window.move, ${toString slot})"
        else
          moveWorkspace slot;
    }
  ) workspaceSlotKeys;

  startupCommands = [
    "${pkgs.uwsm}/bin/uwsm finalize"
    "uwsm app -- ${pkgs.hyprpolkitagent}/libexec/hyprpolkitagent"
  ]
  ++ lib.optionals (hostName == "workstation") [
    "${pkgs.xrandr}/bin/xrandr --output ${displays.dp1} --primary"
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

      monitorWorkspace._var = monitorWorkspace;

      # Monitor configuration (mirrors home/desktop/niri.nix output blocks).
      # On workstation via the TESmart DKS203-M24 KVM:
      # - dp2 (DP-5): Dell S2725QC portrait on the left (transform=3 == niri "270")
      # - dp1 (DP-3): 32M2V landscape in the center (transform=0)
      # - dp3 (DP-4): Dell S2725QS portrait on the right (transform=3 == niri "270")
      # Logical sizes: dp2 1440×2560 (1.5x), dp1 3072×1728 (1.25x), dp3 1440×2560 (1.5x).
      # Wildcard preserves auto-detection for any other attached outputs.
      monitor =
        lib.optionals (hostName == "workstation") [
          {
            output = displays.dp1;
            mode = "3840x2160@144";
            position = "1440x0";
            scale = 1.25;
            transform = 0;
          }
          {
            output = displays.dp2;
            mode = "3840x2160@120";
            position = "0x0";
            scale = 1.5;
            transform = 3;
          }
          {
            output = displays.dp3;
            mode = "3840x2160@120";
            position = "4512x0";
            scale = 1.5;
            transform = 3;
          }
        ]
        ++ map virtualMonitor [
          "Virtual-1"
          "Virtual-2"
          "Virtual-3"
        ]
        ++ [
          {
            output = "";
            mode = "preferred";
            position = "auto";
            scale = "auto";
          }
        ];

      workspace_rule = workspaceRules;

      # Startup applications (others handled by systemd user services).
      # hyprpolkitagent is launched unconditionally even when DMS owns
      # the shell — DMS 1.4.6's PolkitAuthModal logs "Polkit not
      # available — authentication prompts disabled" and registers
      # nothing against polkit. Drop this once Quickshell exposes
      # polkit primitives. Mirrors home/desktop/niri.nix.
      # DMS is started as a systemd user unit bound to graphical-session.target
      # (see home/desktop/quickshell.nix), so no exec entry is needed here.
      on = [
        {
          _args = [
            "hyprland.start"
            (mkLuaInline (
              "function()\n"
              + lib.concatMapStrings (cmd: "  hl.exec_cmd(${toLua cmd})\n") startupCommands
              + lib.optionalString (
                hostName == "workstation"
              ) "  hl.dispatch(hl.dsp.focus({ monitor = ${toLua displays.dp1} }))\n"
              + "end"
            ))
          ];
        }
        {
          _args = [
            "workspace.created"
            (mkLuaInline ''
              function(ws)
                if not (ws and ws.is_empty) then return end
                local commands = ${toLua dropdownWorkspaceCommands}
                local cmd = commands[ws.name]
                if cmd ~= nil then
                  hl.exec_cmd(cmd, { workspace = ws.name .. " silent" })
                end
              end
            '')
          ];
        }
      ];

      # Environment variables (optimized for memory)
      env = [
        (envPair "XCURSOR_SIZE" "24")
        (envPair "HYPRCURSOR_SIZE" "24")
        (envPair "QT_QPA_PLATFORM" "wayland")
        (envPair "QT_SCALE_FACTOR_ROUNDING_POLICY" "PassThrough")
        (envPair "QML_DISABLE_DISTANCEFIELD" "1")
        (envPair "FREETYPE_PROPERTIES" "cff:no-stem-darkening=0 type1:no-stem-darkening=0 t1cid:no-stem-darkening=0 autofitter:no-stem-darkening=0 cff:darkening-parameters=500,325,1000,250,1667,200,2333,0 autofitter:darkening-parameters=500,325,1000,250,1667,200,2333,0")
        (envPair "SDL_VIDEODRIVER" "wayland")
        (envPair "XDG_SESSION_TYPE" "wayland")
        (envPair "NIXOS_OZONE_WL" "1")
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
          # Allow a restarted lockscreen client (e.g. noctalia restarted by Home
          # Manager while locked) to re-acquire the session lock instead of
          # leaving Hyprland stuck on the dead-lock fallback screen.
          allow_session_lock_restore = true;
          # Let Home Manager own reloads via xdg.configFile."hypr/hyprland.lua".onChange
          # after linkGeneration finishes; Hyprland's inotify autoreload has been
          # observed failing with ENOENT during symlink updates.
          disable_autoreload = true;
          disable_hyprland_logo = true;
          disable_splash_rendering = true;
          focus_on_activate = false;
          key_press_enables_dpms = true;
          mouse_move_enables_dpms = true;
          # Disable VRR globally: per-monitor vrr=0 in Hyprland 0.57.2 does not override
          # misc.vrr=2, DP-3 is not VRR-capable anyway, and DP-4/DP-5 (Dell S2725Q* behind
          # the TESmart KVM at 4K@120Hz+DSC) drop sync when VRR_ENABLED flips on fullscreen.
          vrr = 0;
        };

        # Prevent automatic fullscreen HDR InfoFrame/modeset switches that can
        # blank displays (e.g. DP-5 Dell S2725QC behind the TESmart KVM).
        render = {
          cm_auto_hdr = 0;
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

      # Hyprland 0.57 named window rules. Order matches the previous
      # hyprlang rules: tag rules run before the rules that match those tags.
      window_rule = [
        {
          name = "suppress_maximize";
          match = {
            class = ".*";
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
          # The clipboard helper must not reveal the scratchpad: new apps would
          # otherwise open there and cover every normal workspace switch.
          workspace = "special:hidden silent";
          no_initial_focus = true;
          suppress_event = "activate activatefocus";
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
      ++ browserWindowRules
      ++ tylerAutoWindowRules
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
        bind {
          main = true;
          key = app.dropdownKey;
          dispatcher = exec "${hyprDropdown}/bin/hypr-dropdown --special ${app.key} --class '^${webDropdownClass app}$'";
        }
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
          key = "F10";
          dispatcher = exec "${tylerTaskWindow}/bin/tyler-task-window";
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
      ++ map (
        step:
        bind {
          main = true;
          key = step;
          dispatcher = focusDirection step;
        }
      ) focusDirs
      # h/l/k/j follow the old l/r/u/d dispatch, not the letter itself.
      ++ [
        (bind {
          main = true;
          key = "h";
          dispatcher = focusDirection direction.l;
        })
        (bind {
          main = true;
          key = "l";
          dispatcher = focusDirection direction.r;
        })
        (bind {
          main = true;
          key = "k";
          dispatcher = focusDirection direction.u;
        })
        (bind {
          main = true;
          key = "j";
          dispatcher = focusDirection direction.d;
        })

        # Window groups (tabbed stack inside any tiled split).
        (bind {
          main = true;
          key = "c";
          dispatcher = groupToggle;
        })
        (bind {
          main = true;
          key = "bracketleft";
          dispatcher = groupPrev;
        })
        (bind {
          main = true;
          key = "bracketright";
          dispatcher = groupNext;
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "bracketleft";
          dispatcher = leaveGroup;
        })
      ]
      ++ map (
        step:
        bind {
          main = true;
          mods = [ "SHIFT" ];
          key = step;
          dispatcher = moveDirection step;
        }
      ) focusDirs
      ++ [
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "h";
          dispatcher = moveDirection direction.l;
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "l";
          dispatcher = moveDirection direction.r;
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "k";
          dispatcher = moveDirection direction.u;
        })
        (bind {
          main = true;
          mods = [ "SHIFT" ];
          key = "j";
          dispatcher = moveDirection direction.d;
        })
      ]
      # Multi-monitor (arrows only — Mod+Ctrl+L collides with lock).
      ++ map (
        step:
        bind {
          main = true;
          mods = [ "CTRL" ];
          key = step;
          dispatcher = focusMonitor step;
        }
      ) focusDirs
      ++ map (
        step:
        bind {
          main = true;
          mods = [
            "CTRL"
            "SHIFT"
          ];
          key = step;
          dispatcher = moveMonitor step;
        }
      ) focusDirs
      ++ workspaceFocusBinds
      ++ workspaceMoveBinds
      ++ [
        (bind {
          main = !useNoctalia;
          mods = lib.optionals useNoctalia [ "ALT" ];
          key = "Tab";
          dispatcher = cycleWorkspace 1;
        })
        (bind {
          main = !useNoctalia;
          mods = (lib.optionals useNoctalia [ "ALT" ]) ++ [ "SHIFT" ];
          key = "Tab";
          dispatcher = cycleWorkspace (-1);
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

        # Native Wayland layer-shell screensaver (FIORAGAO/AVAYA + subtle clock).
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

  assertions = [
    {
      assertion =
        !(lockScreen && useNoctalia)
        || (config.wayland.windowManager.hyprland.settings.config.misc.allow_session_lock_restore or false);
      message = "home/desktop/hyprland.nix: misc.allow_session_lock_restore must be true when lockScreen && useNoctalia are enabled so a restarted noctalia service can re-acquire the Wayland session lock.";
    }
  ];

  home.packages = [
    (lib.hiPrio hyprctlWrapper)
    hyprDropdown
  ]
  ++ lib.optional useTyler tylerTaskWindow;
}
