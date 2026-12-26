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
  allowEmptyPassword ? false,
}:
let
  uiFont = if appearance != null && appearance ? fonts then appearance.fonts.sans else "Inter";
  barScale = 0.825;
  portraitBarScale = barScale * 1.1;
  readoutInset = 10.0;
  clockWidth = 380.0;
  weatherWidth = 360.0;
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
      allow_empty_password = allowEmptyPassword;
    };
    idle.behavior.lock = {
      enabled = lockScreen;
      timeout = 1200;
      action = "lock";
    };
    hooks = lib.optionalAttrs (!preview) {
      theme_mode_changed = "${lib.getExe pkgs.darkman} set \"$NOCTALIA_THEME_MODE\"";
    };
  })
  (
    lib.recursiveUpdate
      (import ./noctalia-toolbar.nix {
        inherit
          lib
          displays
          personalOnly
          showTemperatures
          ;
      })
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
