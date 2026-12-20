{
  config,
  inputs,
  osConfig,
  pkgs,
  lib,
  appearance,
  ...
}:

let
  niriEnabled = osConfig.programs.niri.enable or false;
  waylandDesktop = config.wayland.windowManager.hyprland.enable || niriEnabled;
  cfg = config.my.gridshot;
  tomlFormat = pkgs.formats.toml { };
  defaultDarkTheme = if appearance.isGruvbox then "gruvbox-dark" else "catppuccin";
  defaultLightTheme = if appearance.isGruvbox then "gruvbox-light" else "catppuccin-latte";
  renderedSettings = tomlFormat.generate "gridshot-settings.toml" {
    capture = {
      inherit (cfg.settings.capture)
        auto_edit
        default_mode
        col_keys
        row_keys
        copy_on_confirm
        save_on_confirm
        ;
    };
    output = {
      inherit (cfg.settings.output) filename_format;
    }
    // lib.optionalAttrs (cfg.settings.output.directory != null) {
      inherit (cfg.settings.output) directory;
    };
    editor = {
      inherit (cfg.settings.editor)
        default_tool
        default_color
        stroke_width
        ;
    };
    appearance = {
      inherit (cfg.settings.appearance)
        mode
        theme
        dark_theme
        light_theme
        ;
    };
  };
in
{
  options.my.gridshot = {
    enable = lib.mkOption {
      type = lib.types.bool;
      default = waylandDesktop;
      description = "Install and configure gridshot on Wayland desktop hosts.";
    };

    mutable = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = ''
        When true, seed ~/.config/gridshot/settings.toml on activation only if it does
        not exist yet so edits saved from the in-overlay Settings drawer (,) persist.
        When false, manage ~/.config/gridshot/settings.toml declaratively via Home Manager.
      '';
    };

    settings = {
      capture = {
        auto_edit = lib.mkOption {
          type = lib.types.bool;
          default = false;
          description = "Enter Edit/Annotate mode automatically when confirming a region.";
        };
        default_mode = lib.mkOption {
          type = lib.types.enum [
            "grid"
            "windows"
            "bisect"
          ];
          default = "grid";
          description = "Initial selection mode when launching gridshot.";
        };
        col_keys = lib.mkOption {
          type = lib.types.str;
          default = "asdfghjkl";
          description = "Column keys left-to-right for Grid Jump.";
        };
        row_keys = lib.mkOption {
          type = lib.types.str;
          default = "asdfjk";
          description = "Row keys top-to-bottom for Grid Jump.";
        };
        copy_on_confirm = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = "Copy cropped PNG to clipboard when pressing Enter.";
        };
        save_on_confirm = lib.mkOption {
          type = lib.types.bool;
          default = true;
          description = "Save cropped PNG to disk when pressing Enter.";
        };
      };

      output = {
        filename_format = lib.mkOption {
          type = lib.types.str;
          default = "screenshot-%Y-%m-%d_%H-%M-%S.png";
          description = "Local-time strftime template for auto-named PNG screenshots.";
        };
        directory = lib.mkOption {
          type = lib.types.nullOr lib.types.str;
          default = null;
          description = "Optional screenshot directory override (defaults to XDG_PICTURES_DIR/screenshots).";
        };
      };

      editor = {
        default_tool = lib.mkOption {
          type = lib.types.enum [
            "arrow"
            "rect"
            "line"
            "blur"
            "highlight"
            "text"
            "number"
          ];
          default = "arrow";
          description = "Default annotation tool when entering Edit mode.";
        };
        default_color = lib.mkOption {
          type = lib.types.ints.between 0 5;
          default = 0;
          description = "Default palette index (0..5) in Edit mode.";
        };
        stroke_width = lib.mkOption {
          type = lib.types.ints.between 2 24;
          default = 4;
          description = "Default annotation stroke width in pixels.";
        };
      };

      appearance = {
        mode = lib.mkOption {
          type = lib.types.enum [
            "auto"
            "fixed"
          ];
          default = "auto";
          description = "Follow OS dark/light mode via theme.json (auto) or pin one theme (fixed).";
        };
        theme = lib.mkOption {
          type = lib.types.str;
          default = defaultDarkTheme;
          description = "Theme preset used when appearance.mode = \"fixed\".";
        };
        dark_theme = lib.mkOption {
          type = lib.types.str;
          default = defaultDarkTheme;
          description = "Theme preset used when appearance.mode = \"auto\" and OS is dark.";
        };
        light_theme = lib.mkOption {
          type = lib.types.str;
          default = defaultLightTheme;
          description = "Theme preset used when appearance.mode = \"auto\" and OS is light.";
        };
      };
    };

    renderedSettings = lib.mkOption {
      type = lib.types.package;
      readOnly = true;
      internal = true;
      default = renderedSettings;
      description = "Generated gridshot settings.toml derivation for build-time schema checks.";
    };
  };

  config = {
    xdg.configFile."gridshot/settings.toml" = lib.mkIf (cfg.enable && !cfg.mutable) {
      source = renderedSettings;
    };

    home.activation.seedGridshotSettings = lib.mkIf (cfg.enable && cfg.mutable) (
      lib.hm.dag.entryAfter [ "writeBoundary" ] ''
        cfg_dir="${config.xdg.configHome}/gridshot"
        cfg_file="$cfg_dir/settings.toml"
        if [ ! -e "$cfg_file" ]; then
          run mkdir -p "$cfg_dir"
          run install -m 0644 ${renderedSettings} "$cfg_file"
        fi
      ''
    );

    home.packages =
      lib.optionals cfg.enable [
        inputs.gridshot.packages.${pkgs.stdenv.hostPlatform.system}.default
      ]
      ++ lib.optionals waylandDesktop [
        pkgs.wl-clipboard # Provides wl-copy and wl-paste for clipboard operations
        (pkgs.writeShellScriptBin "screenshot" ''
          # Omarchy-style screenshot script for NixOS (Wayland-only)
          # shellcheck source=/dev/null
          [[ -f ~/.config/user-dirs.dirs ]] && source ~/.config/user-dirs.dirs
          PICTURES_DIR="''${XDG_PICTURES_DIR:-$HOME/pictures}"
          OUTPUT_DIR="$PICTURES_DIR/screenshots"

          ${pkgs.coreutils}/bin/mkdir -p "$OUTPUT_DIR"
          ${pkgs.procps}/bin/pkill slurp || true

          MODE="''${1:-region}"
          if [ "$MODE" = "monitor" ]; then
            MODE="output"
          fi

          ACTIVE_ARGS=()
          if [ "$MODE" = "output" ]; then
            ACTIVE_ARGS=(-m active)
          fi

          ${pkgs.hyprshot}/bin/hyprshot -m "$MODE" "''${ACTIVE_ARGS[@]}" --raw | \
            ${pkgs.satty}/bin/satty --filename - \
              --output-filename "$OUTPUT_DIR/screenshot-$(${pkgs.coreutils}/bin/date +'%Y-%m-%d_%H-%M-%S').png" \
              --early-exit \
              --copy-command '${pkgs.wl-clipboard}/bin/wl-copy'
        '')
      ]
      ++ lib.optionals niriEnabled [
        # niri-native variant: capture comes from niri's IPC (`niri msg
        # action screenshot{,-screen,-window}`) so window bounds and
        # niri's own render effects (DMS panels, etc.) are honoured. The
        # interactive `ui` mode shows niri's overlay (Space cycles
        # region/output/window selection). Annotation still goes through
        # satty — coexists with `screenshot` rather than replacing it.
        (pkgs.writeShellScriptBin "screenshot-niri" ''
          set -euo pipefail

          # shellcheck source=/dev/null
          [[ -f ~/.config/user-dirs.dirs ]] && source ~/.config/user-dirs.dirs
          PICTURES_DIR="''${XDG_PICTURES_DIR:-$HOME/pictures}"
          OUTPUT_DIR="$PICTURES_DIR/screenshots"
          ${pkgs.coreutils}/bin/mkdir -p "$OUTPUT_DIR"
          OUTFILE="$OUTPUT_DIR/screenshot-$(${pkgs.coreutils}/bin/date +%Y-%m-%d_%H-%M-%S).png"

          MODE="''${1:-ui}"
          TMPDIR=$(${pkgs.coreutils}/bin/mktemp -d -t niri-screenshot.XXXXXX)
          trap '${pkgs.coreutils}/bin/rm -rf "$TMPDIR"' EXIT
          TMP="$TMPDIR/raw.png"

          case "$MODE" in
            -h|--help)
              echo "Usage: screenshot-niri [MODE]"
              echo
              echo "  ui (default)  niri's interactive overlay (Space cycles"
              echo "                region/output/window, Enter accepts, Esc cancels)."
              echo "  output        focused output, no UI."
              echo "  window        focused window, no UI."
              exit 0
              ;;
            ui|region)
              # niri's interactive action returns before the user finishes
              # selecting, so poll up to 5 min for the temp file to land
              # and stop growing. Esc/cancel → never written → time out.
              niri msg action screenshot --path "$TMP"
              last=-1
              for _ in $(${pkgs.coreutils}/bin/seq 1 3000); do
                if [[ -s "$TMP" ]]; then
                  sz=$(${pkgs.coreutils}/bin/stat -c %s "$TMP")
                  [[ "$sz" -eq "$last" ]] && break
                  last=$sz
                fi
                ${pkgs.coreutils}/bin/sleep 0.1
              done
              ;;
            output|monitor)
              niri msg action screenshot-screen --path "$TMP"
              ;;
            window)
              niri msg action screenshot-window --path "$TMP"
              ;;
            *)
              echo "screenshot-niri: unknown mode '$MODE' (use ui, output, or window)" >&2
              exit 1
              ;;
          esac

          if [[ ! -s "$TMP" ]]; then
            echo "screenshot-niri: cancelled or timed out" >&2
            exit 1
          fi

          ${pkgs.satty}/bin/satty --filename "$TMP" \
            --output-filename "$OUTFILE" \
            --early-exit \
            --copy-command '${pkgs.wl-clipboard}/bin/wl-copy'
        '')
      ];
  };
}
