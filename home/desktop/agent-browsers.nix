{
  config,
  inputs,
  lib,
  pkgs,
  unstable-pkgs,
  isDualWorkstation ? false,
  ...
}:

let
  profiles = import ../../pkgs/browser-profiles-role.nix {
    inherit isDualWorkstation;
    inherit (config.my.role) isWork;
  };
  defaultRole = if profiles ? accounts then "accounts" else "development";
  validRolesPattern = builtins.concatStringsSep "|" (builtins.attrNames profiles);
  browserTask = pkgs.callPackage ../../pkgs/browser-task.nix {
    profilesData = profiles;
    browser-task-unwrapped =
      inputs.browser-task.packages.${pkgs.stdenv.hostPlatform.system}.browser-task;
  };
  gwsPkg = inputs.google-ws-tools.lib.mkGws {
    inherit pkgs;
    browser-task = browserTask;
  };
  browserAssist = pkgs.callPackage ../../pkgs/browser-assist.nix {
    zig = unstable-pkgs.zig_0_17;
    browser-task = browserTask;
  };
  chromium = import ../../pkgs/chromium-ahead.nix {
    inherit (pkgs) lib;
    inherit (unstable-pkgs) chromium;
  };

  openboxConfig = pkgs.writeText "agent-browser-openbox.xml" ''
    <?xml version="1.0" encoding="UTF-8"?>
    <openbox_config xmlns="http://openbox.org/3.4/rc">
      <applications>
        <application type="normal">
          <decor>no</decor>
          <maximized>yes</maximized>
        </application>
      </applications>
    </openbox_config>
  '';

  launch =
    role: profile:
    if profile.headless then
      pkgs.writeShellScript "agent-browser-${role}" ''
        set -eu
        data_home="''${XDG_DATA_HOME:-$HOME/.local/share}"
        profile_dir="$data_home/agent-browsers/${role}"
        ${pkgs.coreutils}/bin/install -d -m 0700 "$profile_dir"
        exec ${chromium}/bin/chromium \
          --headless \
          --hide-crash-restore-bubble \
          --password-store=gnome-libsecret \
          --no-first-run \
          --no-default-browser-check \
          --user-data-dir="$profile_dir" \
          --remote-debugging-address=127.0.0.1 \
          --remote-debugging-port=${toString profile.port} \
          about:blank
      ''
    else
      pkgs.writeShellScript "agent-browser-${role}" ''
        set -eu
        data_home="''${XDG_DATA_HOME:-$HOME/.local/share}"
        profile_dir="$data_home/agent-browsers/${role}"
        runtime_dir="''${XDG_RUNTIME_DIR:?A desktop user session is required}/agent-browsers/${role}"
        vnc_sock="$runtime_dir/vnc.sock"
        xauth_file="$runtime_dir/Xauthority"
        ${pkgs.coreutils}/bin/install -d -m 0700 "$profile_dir" "$runtime_dir"
        ${pkgs.coreutils}/bin/rm -f "$vnc_sock" "$xauth_file"

        xvnc_pid=""
        ob_pid=""
        vc_pid=""
        chrome_pid=""
        cleanup() {
          for pid in "$chrome_pid" "$vc_pid" "$ob_pid" "$xvnc_pid"; do
            if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
              kill "$pid" 2>/dev/null || true
            fi
          done
          ${pkgs.coreutils}/bin/rm -f "$vnc_sock" "$xauth_file"
        }
        trap cleanup EXIT INT TERM

        cookie=$(${pkgs.util-linux}/bin/mcookie)
        disp_num=""
        exec 9>"/tmp/.agent-browser-xvnc-$(${pkgs.coreutils}/bin/id -u).lock"
        ${pkgs.util-linux}/bin/flock -x 9
        for cand in $(${pkgs.coreutils}/bin/seq 40 99); do
          if [ -e "/tmp/.X11-unix/X$cand" ] || [ -e "/tmp/.X$cand-lock" ]; then
            continue
          fi
          : > "$xauth_file"
          ${pkgs.coreutils}/bin/chmod 0600 "$xauth_file"
          ${pkgs.xauth}/bin/xauth -f "$xauth_file" add ":$cand" . "$cookie"
          ${pkgs.tigervnc}/bin/Xvnc \
            ":$cand" \
            -auth "$xauth_file" \
            -desktop "agent-browser-${role}" \
            -geometry 1440x900 \
            -dpms \
            -s 0 \
            -nolisten tcp \
            -rfbport -1 \
            -SecurityTypes None \
            -AlwaysShared=1 \
            -rfbunixpath "$vnc_sock" \
            -rfbunixmode 0600 9>&- &
          xvnc_pid=$!
          ready=0
          for _ in $(${pkgs.coreutils}/bin/seq 1 50); do
            if ! kill -0 "$xvnc_pid" 2>/dev/null; then
              break
            fi
            if [ -S "$vnc_sock" ] && [ -S "/tmp/.X11-unix/X$cand" ]; then
              ready=1
              break
            fi
            ${pkgs.coreutils}/bin/sleep 0.1
          done
          if [ "$ready" -eq 1 ]; then
            disp_num="$cand"
            break
          fi
          kill "$xvnc_pid" 2>/dev/null || true
          wait "$xvnc_pid" 2>/dev/null || true
          xvnc_pid=""
        done
        exec 9>&-
        if [ -z "$disp_num" ]; then
          echo "agent-browser-${role}: failed to start private Xvnc display" >&2
          exit 1
        fi

        export DISPLAY=":$disp_num"
        export XAUTHORITY="$xauth_file"
        unset WAYLAND_DISPLAY

        ${pkgs.openbox}/bin/openbox --config-file ${openboxConfig} &
        ob_pid=$!
        ${pkgs.tigervnc}/bin/vncconfig -nowin &
        vc_pid=$!

        ${chromium}/bin/chromium \
          --ozone-platform=x11 \
          --class=${profile.appId} \
          --disable-backgrounding-occluded-windows \
          --disable-renderer-backgrounding \
          --hide-crash-restore-bubble \
          --password-store=gnome-libsecret \
          --no-first-run \
          --no-default-browser-check \
          --user-data-dir="$profile_dir" \
          --remote-debugging-address=127.0.0.1 \
          --remote-debugging-port=${toString profile.port} \
          about:blank &
        chrome_pid=$!
        wait "$chrome_pid"
      '';

  browserMode = pkgs.writeShellApplication {
    name = "agent-browser-mode";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.jq
      pkgs.systemd
      pkgs.util-linux
    ];
    text = ''
      if [[ $# != 2 ]]; then
        echo "Usage: agent-browser-mode ${validRolesPattern} visible|headless" >&2
        exit 2
      fi
      mode=$2
      case "$role:$mode" in
        ${lib.concatStringsSep "\n" (
          lib.concatMap (
            role:
            map
              (
                mode:
                let
                  isDefault = (mode == "headless") == profiles.${role}.headless;
                  profile = profiles.${role} // {
                    headless = mode == "headless";
                  };
                  modeProfiles = profiles // {
                    ${role} = profile;
                  };
                in
                ''
                  ${role}:${mode})
                    is_default=${lib.boolToString isDefault}
                    launcher=${launch role profile}
                    profile_config=${pkgs.writeText "browser-profiles-${role}-${mode}.json" (builtins.toJSON modeProfiles)}
                    ;;
                ''
              )
              [
                "visible"
                "headless"
              ]
          ) (builtins.attrNames profiles)
        )}
        *) echo "Expected ${validRolesPattern} and visible|headless" >&2; exit 2 ;;
      esac
      : "''${XDG_RUNTIME_DIR:?A desktop user session is required}"
      umask 077
      mode_dir="$XDG_RUNTIME_DIR/agent-browser-mode/$role"
      unit="agent-browser-$role.service"
      override_dir="$XDG_RUNTIME_DIR/systemd/user/$unit.d"
      override="$override_dir/90-agent-browser-mode.conf"
      install -d -m 0700 "$mode_dir" "$override_dir"
      exec 9>"$mode_dir/lock"
      flock 9

      restarted=true
      if systemctl --user is-active --quiet "$unit" &&
        [[ $(systemctl --user show --property=ExecStart --value "$unit") == *"path=$launcher ;"* ]]; then
        restarted=false
      fi

      if [[ $is_default == true ]]; then
        rm -f "$override"
        rmdir --ignore-fail-on-non-empty "$override_dir" 2>/dev/null || true
      else
        pending=$(mktemp "$override_dir/.browser-mode.XXXXXX")
        trap 'rm -f "$pending"' EXIT
        printf '[Service]\nExecStart=\nExecStart=%s\n' "$launcher" > "$pending"
        mv "$pending" "$override"
      fi
      install -m 0600 "$profile_config" "$mode_dir/profiles.json"
      systemctl --user daemon-reload
      if [[ $restarted == true ]]; then
        systemctl --user restart "$unit"
      fi
      jq -cn --arg profile "$role" --arg mode "$mode" \
        --arg config "$mode_dir/profiles.json" --argjson restarted "$restarted" \
        '{profile: $profile, mode: $mode, config: $config, restarted: $restarted}'
    '';
  };

  browserViewer = pkgs.writeShellApplication {
    name = "agent-browser-viewer";
    runtimeInputs = [
      browserTask
      pkgs.coreutils
      pkgs.jq
      pkgs.systemd
      pkgs.tigervnc
      pkgs.util-linux
    ];
    text = ''
      view_only=0
      want_mode="interactive"
      if [ "''${1:-}" = "--view-only" ]; then
        view_only=1
        want_mode="view-only"
        shift
      fi
      role="''${1:-${defaultRole}}"
      case "$role" in
        ${validRolesPattern}) ;;
        *) echo "Usage: agent-browser-viewer [--view-only] [${validRolesPattern}]" >&2; exit 2 ;;
      esac
      runtime_dir="$XDG_RUNTIME_DIR/agent-browsers/$role"
      vnc_sock="$runtime_dir/vnc.sock"
      pid_file="$runtime_dir/viewer.pid"
      mode_file="$runtime_dir/viewer.mode"
      gate_file="$runtime_dir/viewer-gate.lock"
      mkdir -p "$runtime_dir"
      chmod 700 "$runtime_dir"
      exec 9>"$runtime_dir/viewer.lock"
      if ! flock -n 9; then
        cur_mode=$(cat "$mode_file" 2>/dev/null || true)
        if [ "$cur_mode" = "$want_mode" ]; then
          exit 0
        fi
        old_pid=$(cat "$pid_file" 2>/dev/null || true)
        if [ -n "$old_pid" ] && [ -r "/proc/$old_pid/cmdline" ]; then
          cmdline=$(tr '\0' ' ' < "/proc/$old_pid/cmdline" 2>/dev/null || true)
          case "$cmdline" in
            *vncviewer*"$vnc_sock"*|*agent-browser-viewer*"$role"*)
              kill "$old_pid" 2>/dev/null || true
              ;;
          esac
        fi
        if ! flock -w 2 9; then
          exit 0
        fi
      fi
      systemctl --user start "agent-browser-$role.service"
      ready=0
      for _ in $(seq 1 100); do
        if [ -S "$vnc_sock" ]; then
          ready=1
          break
        fi
        sleep 0.1
      done
      if [ "$ready" -ne 1 ]; then
        echo "Timed out waiting for $vnc_sock (is $role running in visible mode?)" >&2
        exit 1
      fi
      # Serialize admission with browser-task assist_begin under viewer-gate.lock; fail closed on unknown state.
      exec 8>"$gate_file"
      if ! flock -x -w 5 8; then
        echo "Timed out waiting for viewer gate on $role" >&2
        exit 1
      fi
      if ! tasks_json=$(browser-task list); then
        echo "Cannot verify task state for $role; refusing to open viewer" >&2
        exit 1
      fi
      if ! printf '%s' "$tasks_json" | jq -e 'type == "array" and all(.[]; type == "object" and (.error == null) and (.profile | type == "string") and (.state | type == "string"))' >/dev/null 2>&1; then
        echo "Incomplete or busy task state for $role; refusing to open viewer" >&2
        exit 1
      fi
      if printf '%s' "$tasks_json" | jq -e --arg role "$role" 'any(.[]; .profile == $role and (.state == "assisting" or .assistance != null))' >/dev/null 2>&1; then
        echo "Private browser-assist session is active on $role; finish or cancel assistance before opening the profile viewer" >&2
        exit 1
      fi
      umask 077
      printf '%s\n' "$$" > "$pid_file"
      printf '%s\n' "$want_mode" > "$mode_file"
      exec 8>&-
      if [ "$view_only" -eq 1 ]; then
        exec vncviewer \
          -Shared=1 \
          -ViewOnly=1 \
          -AcceptClipboard=0 \
          -SendClipboard=0 \
          -ReconnectOnError=0 \
          -RemoteResize=1 \
          -PreferredEncoding=Raw \
          "$vnc_sock"
      else
        exec vncviewer \
          -Shared=1 \
          -AcceptClipboard=1 \
          -SendClipboard=1 \
          -ReconnectOnError=0 \
          -RemoteResize=1 \
          -PreferredEncoding=Raw \
          "$vnc_sock"
      fi
    '';
  };

  browserToggle = pkgs.writeShellApplication {
    name = "agent-browser-toggle";
    runtimeInputs = [
      browserTask
      browserViewer
      pkgs.coreutils
      pkgs.jq
      pkgs.util-linux
    ];
    text = ''
      role="''${1:-${defaultRole}}"
      case "$role" in
        ${validRolesPattern}) ;;
        *) echo "Usage: agent-browser-toggle [${validRolesPattern}]" >&2; exit 2 ;;
      esac
      runtime_dir="$XDG_RUNTIME_DIR/agent-browsers/$role"
      vnc_sock="$runtime_dir/vnc.sock"
      pid_file="$runtime_dir/viewer.pid"
      mode_file="$runtime_dir/viewer.mode"
      gate_file="$runtime_dir/viewer-gate.lock"
      mkdir -p "$runtime_dir"
      chmod 700 "$runtime_dir"
      exec 8>"$gate_file"
      if ! flock -x -w 5 8; then
        echo "Timed out waiting for viewer gate on $role" >&2
        exit 1
      fi
      if ! tasks_json=$(browser-task list); then
        echo "Cannot verify task state for $role; refusing to toggle viewer" >&2
        exit 1
      fi
      if ! printf '%s' "$tasks_json" | jq -e 'type == "array" and all(.[]; type == "object" and (.error == null) and (.profile | type == "string") and (.state | type == "string"))' >/dev/null 2>&1; then
        echo "Incomplete or busy task state for $role; refusing to toggle viewer" >&2
        exit 1
      fi
      if printf '%s' "$tasks_json" | jq -e --arg role "$role" 'any(.[]; .profile == $role and (.state == "assisting" or .assistance != null))' >/dev/null 2>&1; then
        echo "Private browser-assist session is active on $role; profile viewer is suppressed" >&2
        exit 1
      fi
      # Never adopt or re-show an existing interactive viewer on Mod+F10; replace it with view-only.
      cur_mode=$(cat "$mode_file" 2>/dev/null || true)
      if [ "$cur_mode" != "view-only" ]; then
        old_pid=$(cat "$pid_file" 2>/dev/null || true)
        if [ -n "$old_pid" ] && [ -r "/proc/$old_pid/cmdline" ]; then
          cmdline=$(tr '\0' ' ' < "/proc/$old_pid/cmdline" 2>/dev/null || true)
          case "$cmdline" in
            *vncviewer*"$vnc_sock"*|*agent-browser-viewer*"$role"*)
              kill "$old_pid" 2>/dev/null || true
              for _ in $(seq 1 20); do
                kill -0 "$old_pid" 2>/dev/null || break
                sleep 0.1
              done
              rm -f "$pid_file" "$mode_file"
              ;;
          esac
        fi
      fi
      exec 8>&-
      if command -v niri-dropdown >/dev/null 2>&1 && [ -n "''${NIRI_SOCKET:-}" ]; then
        exec niri-dropdown \
          --app-id '(?i)^vncviewer$' \
          --title "^agent-browser-$role - TigerVNC" \
          --width-pct 72 \
          --height-pct 78 \
          -- agent-browser-viewer --view-only "$role"
      fi
      if command -v hypr-dropdown >/dev/null 2>&1 && [ -n "''${HYPRLAND_INSTANCE_SIGNATURE:-}" ]; then
        exec hypr-dropdown \
          --special "agent-browser-$role" \
          --class '(?i)^vncviewer$' \
          --title "^agent-browser-$role - TigerVNC" \
          --width-pct 72 \
          --height-pct 78
      fi
      exec agent-browser-viewer --view-only "$role"
    '';
  };

  service = role: profile: {
    Unit = {
      Description = "Agent browser (${role})";
      After = [ "graphical-session.target" ];
      PartOf = [ "graphical-session.target" ];
      ConditionEnvironment = "WAYLAND_DISPLAY";
    };
    Service = {
      Slice = "background.slice";
      OOMScoreAdjust = 300;
      ExecStart = "${launch role profile}";
      Restart = "always";
      RestartSec = 2;
    };
    Install.WantedBy = [ "graphical-session.target" ];
  };
in
{
  home.packages = [
    browserTask
    browserAssist
    browserMode
    browserViewer
    browserToggle
  ];

  systemd.user.services =
    lib.mapAttrs' (
      role: profile: lib.nameValuePair "agent-browser-${role}" (service role profile)
    ) profiles
    // {
      agent-browser-broker = {
        Unit = {
          Description = "Browser-task user broker daemon";
          After = [ "graphical-session.target" ];
          PartOf = [ "graphical-session.target" ];
        };
        Service = {
          Slice = "background.slice";
          OOMScoreAdjust = 200;
          UMask = "0077";
          ExecStart = "${browserTask}/bin/browser-task broker";
          Restart = "on-failure";
          RestartSec = 2;
        };
        Install.WantedBy = [ "graphical-session.target" ];
      };
      agent-browser-cleanup = {
        Unit.Description = "Clean completed agent browser tabs";
        Service = {
          Type = "oneshot";
          ExecStart = "${browserTask}/bin/browser-task cleanup";
        };
      };
    }
    // lib.optionalAttrs config.my.role.isWork {
      gws-session-prune = {
        Unit.Description = "Unload and retire idle gws warm browser tabs";
        Service = {
          Type = "oneshot";
          Slice = "background.slice";
          ExecStart = "${gwsPkg}/bin/gws session prune --idle 10m";
        };
      };
    };

  systemd.user.timers = {
    agent-browser-cleanup = {
      Unit.Description = "Clean completed agent browser tabs every minute";
      Timer = {
        OnCalendar = "minutely";
        Persistent = true;
      };
      Install.WantedBy = [ "timers.target" ];
    };
  }
  // lib.optionalAttrs config.my.role.isWork {
    gws-session-prune = {
      Unit.Description = "Prune idle gws warm browser tabs every 5 minutes";
      Timer = {
        OnCalendar = "*:0/5";
        Persistent = true;
      };
      Install.WantedBy = [ "timers.target" ];
    };
  };
  xdg.desktopEntries = {
    browser-assist = {
      name = "Browser assistance";
      exec = "${browserAssist}/bin/browser-assist";
      terminal = false;
      type = "Application";
      categories = [ "Network" ];
    };
  }
  // lib.mapAttrs' (
    role: profile:
    lib.nameValuePair "agent-browser-${role}" {
      name = "Agent Browser (${role})";
      exec = "${browserTask}/bin/browser-task show --profile ${role}";
      terminal = false;
      type = "Application";
      categories = [ "Network" ];
      settings.StartupWMClass = profile.appId;
    }
  ) (lib.filterAttrs (_: profile: !profile.headless) profiles);
}
