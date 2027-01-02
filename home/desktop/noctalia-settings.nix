{
  lib,
  pkgs,
  wallpapers,
  displays,
  personalOnly,
  lockScreen,
  appearance ? null,
  homeDirectory ? null,
  preview ? false,
  showTemperatures ? false,
  showLargeReadouts ? false,
  landscapeWidth ? 3072.0,
  landscapeHeight ? 1728.0,
  portraitWidth ? 1440.0,
  portraitHeight ? 2560.0,
  allowEmptyPassword ? false,
  weatherLocation ? {
    autoLocate = false;
    latitude = 39.9403995;
    longitude = -105.0520800;
  },
}:
let
  uiFont = if appearance != null && appearance ? fonts then appearance.fonts.sans else "Inter";
  barScale = 0.825;
  portraitBarScale = barScale * 1.1;
  readoutInset = 10.0;
  clockWidth = 380.0;
  weatherWidth = 360.0;
  toolbarCfg = import ./noctalia-toolbar.nix {
    inherit
      lib
      displays
      personalOnly
      showTemperatures
      weatherLocation
      ;
  };
  mkScreensaverWidget = output: width: height: {
    type = "aragao/screensaver:canvas";
    inherit output;
    cx = width / 2.0;
    cy = height / 2.0;
    box_width = width;
    box_height = height;
    placement_width = width;
    placement_height = height;
    rotation = 0.0;
    enabled = true;
    settings = {
      background = false;
      socket = "";
      width = builtins.floor width;
      height = builtins.floor height;
    };
  };
  mkLoginBoxWidget = output: width: height: {
    type = "login_box";
    inherit output;
    cx = width / 2.0;
    cy = height - 196.0 / 2.0 - 84.0;
    box_width = 810.0;
    box_height = 196.0;
    placement_width = width;
    placement_height = height;
    rotation = 0.0;
    enabled = true;
    settings = {
      background_color = "surface_container";
      background_opacity = 0.88;
      background_radius = 12.0;
      center_password_text = false;
      input_opacity = 1.0;
      input_radius = 6.0;
      layout = "regular";
      show_caps_lock = true;
      show_keyboard_layout = true;
      show_login_button = true;
      show_media = true;
      show_media_controls = true;
      show_password_reveal = true;
      show_session_buttons = true;
      show_unlock_hint = true;
      show_weather = true;
    };
  };
  hasDp1 = (displays.dp1 or null) != null;
  hasDp2 = (displays.dp2 or null) != null;
  hasDp3 = (displays.dp3 or null) != null;
  lockscreenWidgetEntries =
    lib.optionalAttrs hasDp1 {
      "screensaver-dp1" = mkScreensaverWidget displays.dp1 landscapeWidth landscapeHeight;
      "lockscreen-login-box@${displays.dp1}" =
        mkLoginBoxWidget displays.dp1 landscapeWidth
          landscapeHeight;
    }
    // lib.optionalAttrs hasDp2 {
      "screensaver-dp2" = mkScreensaverWidget displays.dp2 portraitWidth portraitHeight;
      "lockscreen-login-box@${displays.dp2}" = mkLoginBoxWidget displays.dp2 portraitWidth portraitHeight;
    }
    // lib.optionalAttrs hasDp3 {
      "screensaver-dp3" = mkScreensaverWidget displays.dp3 portraitWidth portraitHeight;
      "lockscreen-login-box@${displays.dp3}" = mkLoginBoxWidget displays.dp3 portraitWidth portraitHeight;
    };
  lockscreenWidgetOrder =
    lib.optionals hasDp1 [ "screensaver-dp1" ]
    ++ lib.optionals hasDp2 [ "screensaver-dp2" ]
    ++ lib.optionals hasDp3 [ "screensaver-dp3" ]
    ++ lib.optionals hasDp1 [ "lockscreen-login-box@${displays.dp1}" ]
    ++ lib.optionals hasDp2 [ "lockscreen-login-box@${displays.dp2}" ]
    ++ lib.optionals hasDp3 [ "lockscreen-login-box@${displays.dp3}" ];
  readout = {
    output = displays.dp1;
    # Noctalia saves back the entire widget layout when it first learns the
    # output size, which would make those copies override future Nix changes.
    placement_width = landscapeWidth;
    placement_height = landscapeHeight;
    cy = 30.0;
    box_height = 60.0;
    settings = {
      background = false;
      color = "#282828";
      shadow = false;
    };
  };
in
lib.recursiveUpdate
  (lib.recursiveUpdate (builtins.fromTOML (builtins.readFile ./noctalia-personal.toml)) {
    shell = {
      font_family = uiFont;
      # The compositor's existing auth agent owns the graphical logind session.
      polkit_agent = false;
      launch_apps_as_systemd_services = !preview;
      niri_overview_type_to_launch_enabled = true;
      niri_overview_close_on_launch_enabled = true;
      readline_shortcuts = true;
      launcher = {
        layout = "simple";
        categories = false;
        compact = true;
        show_app_origin_indicator = false;
      };
      window_switcher = {
        style = "carousel";
        mru = true;
      };
      screenshot = {
        annotate = true;
        copy_to_clipboard = true;
        save_to_file = true;
        freeze_screen = true;
        show_region_dimensions = true;
        show_region_hint = true;
        close_on_copy = true;
        close_on_save = true;
      }
      // lib.optionalAttrs (homeDirectory != null) {
        directory = "${homeDirectory}/pictures/screenshots";
      };
    }
    // lib.optionalAttrs (homeDirectory != null) {
      avatar_path = "${homeDirectory}/.face";
    };
    theme = {
      builtin = if appearance != null && appearance.isGruvbox then "Gruvbox" else "Catppuccin";
      sync_color_scheme = !preview;
      templates = {
        enable_builtin_templates = false;
        enable_community_templates = false;
      };
    };
    bar.main = {
      font_family = uiFont;
      font_weight = 500;
      thickness = 40;
      radius = 16;
      scale = barScale;
      monitor = {
        portrait.scale = portraitBarScale;
        right.scale = portraitBarScale;
        third.scale = portraitBarScale;
      };
      font_scale = 1.0;
      widget_spacing = 5;
      capsule_padding = 4.5;
      # Only the centered console paints a background; the rest passes clicks through.
      background_opacity = 0.0;
      border_width = 0.0;
      margin_edge = 10;
      dead_zone.click_through = true;
      capsule = false;
      capsule_thickness = 1.0;
      capsule_fill = "surface_container";
      capsule_opacity = 1.0;
    };
    osd = {
      position = "bottom_center";
      position_vertical = "bottom_center";
      monitors = [ displays.dp1 ];
      follow_focused_output = false;
    };
    dock.reserve_space = false;
    wallpaper = {
      directory = "${wallpapers}/share/wallpapers";
      default.path = "${wallpapers}/share/wallpapers/fuji-pagoda-sunset.jpg";
      fill_mode = "crop";
      transition = [ ];
      automation.enabled = false;
    };
    lockscreen = {
      enabled = lockScreen;
      lock_before_suspend = lockScreen;
      hide_login_until_input = lockScreen;
      login_hide_after_seconds = 10;
      allow_empty_password = allowEmptyPassword;
    };
    # hypridle (Hyprland) and swayidle (Niri) own the unified idle sequence and
    # claim org.freedesktop.ScreenSaver for DBus idle inhibits, avoiding a
    # competing lock timer or DBus owner conflict.
    idle = {
      dbus_screensaver = false;
      behavior.lock = {
        enabled = false;
        timeout = 1200;
        action = "lock";
      };
    };
    hooks = lib.optionalAttrs (!preview) {
      theme_mode_changed = "${lib.getExe pkgs.darkman} set \"$NOCTALIA_THEME_MODE\"";
    };
  })
  (
    lib.recursiveUpdate
      (lib.recursiveUpdate toolbarCfg (
        lib.optionalAttrs lockScreen {
          plugins.enabled = toolbarCfg.plugins.enabled ++ [ "aragao/screensaver" ];
          lockscreen_widgets = {
            enabled = true;
            schema_version = 2;
            widget_order = lockscreenWidgetOrder;
            widget = lockscreenWidgetEntries;
          };
        }
      ))
      (
        lib.optionalAttrs showLargeReadouts {
          weather = {
            enabled = true;
            unit = "metric";
          };
          # Independent, non-reserving Wayland surfaces for the 3072 px logical
          # landscape output. The 60 px strip is the existing 50 px toolbar
          # reservation plus the compositor's 10 px top gap.
          desktop_widgets = {
            enabled = true;
            schema_version = 2;
            widget_order = [
              "top-clock"
              "top-weather"
            ];
            widget.top-clock = readout // {
              type = "clock";
              cx = readoutInset + clockWidth / 2.0;
              box_width = clockWidth;
              settings = readout.settings // {
                format = "{:%-I:%M %p}";
                center_text = false;
              };
            };
            widget.top-weather = readout // {
              type = "weather";
              cx = landscapeWidth - readoutInset - weatherWidth / 2.0;
              box_width = weatherWidth;
              settings = readout.settings // {
                show_forecast = false;
                align_right = true;
              };
            };
          };
        }
      )
  )
