{
  pkgs,
  unstable-pkgs,
  lib,
  personalOnly,
  appearance,
  # wallpapers is exposed via _module.args by home/desktop/wallpapers.nix,
  # which is only loaded on graphical hosts. On tala (server) and mac-work
  # (darwin), the desktop module is skipped, so wallpapers is absent —
  # wide terminals fall back to the built-in distro logo on those hosts.
  wallpapers ? null,
  ...
}:

let
  fastfetchPkg = unstable-pkgs.fastfetch;

  # Logos to rotate through on each invocation. Each entry carries its
  # own width/height so portrait and landscape sources render at the
  # right aspect ratio — terminal cells are roughly 2× taller than wide.
  logos = lib.optionals (wallpapers != null) (
    [
      {
        # Kameido Plum Park — portrait ukiyo-e (~2041×3000).
        path = "${wallpapers}/share/wallpapers/kameido-plum-park.jpg";
        width = 38;
        height = 28;
      }
    ]
    ++ lib.optionals (!personalOnly) [
      {
        # Avaya HQ — landscape photo (1168×880).
        path = "${wallpapers}/share/wallpapers/avaya-hq.png";
        width = 50;
        height = 19;
      }
    ]
  );

  logoEntries = builtins.concatStringsSep "\n    " (
    map (l: "'${l.path}|${toString l.width}|${toString l.height}'") logos
  );

  wideThreshold = if wallpapers != null then "105" else "95";

  # Wrapper exposed as `fastfetch` on PATH. Adapts logo selection to the
  # current terminal width so narrow panes (Herdr tabs, Hyprland splits)
  # don't wrap art across module lines:
  #   < 80 cols:              --logo none (module text fits in ~46 cols)
  #   80 .. wideThreshold-1:  --logo-type small (~65 cols total)
  #   >= wideThreshold (or non-TTY): random wallpaper logo on graphical
  #                           hosts, stock built-in distro logo elsewhere.
  # Explicit user logo flags in "$@" bypass automatic logo selection.
  fastfetchWrapper = pkgs.writeShellApplication {
    name = "fastfetch";
    runtimeInputs = [ pkgs.coreutils ];
    text = ''
      for arg in "$@"; do
        case "$arg" in
          -l|--logo|--logo=*|--logo-type|--logo-type=*|--file|--file=*|--file-raw|--file-raw=*|--data|--data=*|--data-raw|--data-raw=*|--raw|--raw=*|--sixel|--sixel=*|--kitty|--kitty=*|--kitty-direct|--kitty-direct=*|--kitty-icat|--kitty-icat=*|--iterm|--iterm=*|--chafa|--chafa=*)
            exec ${fastfetchPkg}/bin/fastfetch "$@"
            ;;
        esac
      done

      cols=""
      if [ -t 1 ] && { read -r _ cols < <(stty size <&3 2>/dev/null); } 3>&1; then
        :
      elif [ -t 0 ] && read -r _ cols < <(stty size 2>/dev/null); then
        :
      elif [ -n "''${COLUMNS:-}" ]; then
        cols="$COLUMNS"
      fi

      if [[ "$cols" =~ ^[0-9]+$ ]] && [ "$cols" -gt 0 ]; then
        if [ "$cols" -lt 80 ]; then
          exec ${fastfetchPkg}/bin/fastfetch --logo none "$@"
        elif [ "$cols" -lt ${wideThreshold} ]; then
          exec ${fastfetchPkg}/bin/fastfetch --logo-type small --logo-padding-right 3 "$@"
        fi
      fi

      ${
        if wallpapers != null then
          ''
            LOGOS=(
              ${logoEntries}
            )
            IFS='|' read -r logo_path logo_width logo_height <<<"''${LOGOS[$((RANDOM % ''${#LOGOS[@]}))]}"
            exec ${fastfetchPkg}/bin/fastfetch \
              --logo "$logo_path" \
              --logo-width "$logo_width" \
              --logo-height "$logo_height" \
              "$@"
          ''
        else
          ''
            exec ${fastfetchPkg}/bin/fastfetch "$@"
          ''
      }
    '';
  };
in
{
  home.packages = [
    fastfetchWrapper
    pkgs.chafa
    pkgs.fortune
    pkgs.lolcat
  ];

  # Fastfetch configuration (Omarchy style adapted for NixOS)
  xdg.configFile."fastfetch/config.jsonc".text = ''
    {
      "$schema": "https://github.com/fastfetch-cli/fastfetch/raw/dev/doc/json_schema.json",
      "logo": {
        "type": "auto",
        "padding": {
          "top": 1,
          "right": 6,
          "left": 2
        }
      },
      "display": {
        "disableLinewrap": true
      },
      "modules": [
        "break",
        {
          "type": "custom",
          "format": "\u001b[90m──────────── Hardware ────────────"
        },
        {
          "type": "host",
          "key": "󰟀 PC",
          "keyColor": "green"
        },
        {
          "type": "cpu",
          "key": "󰍛 CPU",
          "showPeCoreCount": true,
          "keyColor": "green"
        },
        {
          "type": "gpu",
          "key": "󰢮 GPU",
          "detectionMethod": "pci",
          "keyColor": "green"
        },
        {
          "type": "display",
          "key": "󰍹 Display",
          "keyColor": "green"
        },
        {
          "type": "disk",
          "key": "󰋊 Disk",
          "keyColor": "green"
        },
        {
          "type": "memory",
          "key": "󰑭 Memory",
          "keyColor": "green"
        },
        {
          "type": "swap",
          "key": "󰾵 Swap",
          "keyColor": "green"
        },
        "break",
        {
          "type": "custom",
          "format": "\u001b[90m──────────── Software ────────────"
        },
        {
          "type": "os",
          "key": "󰣇 OS",
          "keyColor": "blue"
        },
        {
          "type": "kernel",
          "key": "󰌽 Kernel",
          "keyColor": "blue"
        },
        {
          "type": "wm",
          "key": "󰨇 WM",
          "keyColor": "blue"
        },
        {
          "type": "terminal",
          "key": "󰆍 Terminal",
          "keyColor": "blue"
        },
        {
          "type": "wmtheme",
          "key": "󰉼 Theme",
          "keyColor": "blue"
        },
        {
          "type": "custom",
          "key": "󰸌 Icons",
          "keyColor": "blue",
          "format": "${if appearance.isGruvbox then "Papirus-Dark" else "Catppuccin Mocha"}"
        },
        {
          "type": "terminalfont",
          "key": "󰛖 Font",
          "keyColor": "blue"
        },
        {
          "type": "shell",
          "key": "󱆃 Shell",
          "keyColor": "blue"
        },
        {
          "type": "editor",
          "key": "󰲹 Editor",
          "keyColor": "blue"
        },
        {
          "type": "locale",
          "key": "󰖷 Locale",
          "keyColor": "blue"
        },
         "break",
        {
          "type": "custom",
          "format": "\u001b[90m──────────── Status ────────────"
        },
        {
          "type": "command",
          "key": "󰅐 OS Age",
          "keyColor": "magenta",
          "text": "birth_install=$(stat -c %W / 2>/dev/null || stat -f %B /); current=$(date +%s); time_progression=$((current - birth_install)); days_difference=$((time_progression / 86400)); echo $days_difference days"
        },
        {
          "type": "uptime",
          "key": "󰔛 Uptime",
          "keyColor": "magenta"
        },
        {
          "type": "loadavg",
          "key": "󰔡 Load",
          "keyColor": "magenta"
        },
        {
          "type": "processes",
          "key": "󰙨 Procs",
          "keyColor": "magenta"
        },
        {
          "type": "datetime",
          "key": "󰃰 Date",
          "keyColor": "magenta",
          "format": "{year}-{month-pretty}-{day-pretty} {hour-pretty}:{minute-pretty}"
        },
        "break",
        {
          "type": "colors",
          "paddingLeft": 2,
          "symbol": "block"
        },
        "break"
      ]
    }
  '';
}
