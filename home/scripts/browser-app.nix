{
  useTyler ? false,
  pkgs,
  ...
}:

{
  home.packages = [
    (pkgs.writeShellScriptBin "browser-app" (
      if useTyler then
        ''
          #!/usr/bin/env bash
          set -euo pipefail

          # Usage:
          #   browser-app [--class=CLASS] <url>            # defaults to personal profile
          #   browser-app [--class=CLASS] <profile> <url>  # explicit profile (Personal/Work or personal/work)
          #
          # --class sets Tyler's per-window Wayland app_id (--app-id), giving each
          # web app its own WM class/StartupWMClass while sharing the profile's
          # cookies, vault, and config (ADR-0003).
          class=""
          browser=""
          while [[ $# -gt 0 ]]; do
            case "$1" in
              --class=*)
                class="''${1#--class=}"
                shift
                ;;
              --browser=*)
                browser="''${1#--browser=}"
                shift
                ;;
              *)
                break
                ;;
            esac
          done

          if [[ $# -ge 2 ]]; then
            profile="$1"
            url="$2"
          else
            profile="personal"
            url="$1"
          fi

          if [[ "$browser" == "chrome" ]]; then
            chrome_dir="''${XDG_CONFIG_HOME:-$HOME/.config}/google-chrome"
            chrome_profile=""
            if [[ -d "$chrome_dir/$profile" ]]; then
              chrome_profile="$profile"
            elif [[ "$profile" == "Work" && -f "$chrome_dir/Local State" ]]; then
              chrome_profile=$(${pkgs.jq}/bin/jq -r '
                (.profile.info_cache // {}) | to_entries[]
                | select(((.value.user_name // "") | endswith("@avaya.com")) or ((.value.name // "") == "avaya.com"))
                | .key
              ' "$chrome_dir/Local State" | head -n 1)
            fi
            args=(--app="$url")
            [[ -n "$chrome_profile" ]] && args+=(--profile-directory="$chrome_profile")
            [[ -n "$class" ]] && args+=(--class="$class")
            exec google-chrome "''${args[@]}"
          fi

          profile="''${profile,,}"
          args=(--profile="$profile")
          if [[ -n "$class" ]]; then
            args+=(--app-id="$class")
          else
            args+=(--new-window --hide-chrome)
          fi
          exec tyler "''${args[@]}" "$url"
        ''
      else
        ''
          #!/usr/bin/env bash
          set -euo pipefail

          # Usage:
          #   browser-app [--class=CLASS] <url>            # defaults to Personal profile
          #   browser-app [--class=CLASS] <profile> <url>  # explicit profile (Personal/Work)
          #
          # --class sets Brave's Wayland app_id (and X11 WM_CLASS). Without it,
          # `--app=<url>` windows get an auto-generated app_id like
          # `brave-meet.google.com__-Default`, which has no matching desktop
          # entry — so the bar/taskbar shows that raw id instead of a friendly
          # name. Passing a stable class that a .desktop entry's StartupWMClass
          # matches lets the shell resolve it to the app's display name + icon.
          class=""
          browser=""
          while [[ $# -gt 0 ]]; do
            case "$1" in
              --class=*)
                class="''${1#--class=}"
                shift
                ;;
              --browser=*)
                browser="''${1#--browser=}"
                shift
                ;;
              *)
                break
                ;;
            esac
          done

          if [[ $# -ge 2 ]]; then
            profile="$1"
            url="$2"
          else
            profile="Personal"
            url="$1"
          fi

          if [[ "$browser" == "chrome" ]]; then
            chrome_dir="''${XDG_CONFIG_HOME:-$HOME/.config}/google-chrome"
            chrome_profile=""
            if [[ -d "$chrome_dir/$profile" ]]; then
              chrome_profile="$profile"
            elif [[ "$profile" == "Work" && -f "$chrome_dir/Local State" ]]; then
              chrome_profile=$(${pkgs.jq}/bin/jq -r '
                (.profile.info_cache // {}) | to_entries[]
                | select(((.value.user_name // "") | endswith("@avaya.com")) or ((.value.name // "") == "avaya.com"))
                | .key
              ' "$chrome_dir/Local State" | head -n 1)
            fi
            args=(--app="$url")
            [[ -n "$chrome_profile" ]] && args+=(--profile-directory="$chrome_profile")
            [[ -n "$class" ]] && args+=(--class="$class")
            exec google-chrome "''${args[@]}"
          fi

          args=(--profile-directory="$profile" --app="$url")
          [[ -n "$class" ]] && args+=(--class="$class")
          exec brave "''${args[@]}"
        ''
    ))
  ];
}
