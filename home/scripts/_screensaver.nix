{
  pkgs,
  isWorkMachine ? false,
  ...
}:

let
  brand = if isWorkMachine then "avaya" else "fioragao";
  plymouthTheme = pkgs.callPackage ../../pkgs/fioragao-plymouth.nix { inherit brand; };

  screensaverVideo =
    pkgs.runCommand "${brand}-screensaver.mp4" { nativeBuildInputs = [ pkgs.ffmpeg-headless ]; }
      ''
        ffmpeg -v error \
          -framerate 30 \
          -i "${plymouthTheme}/share/plymouth/themes/${brand}/throbber-%04d.png" \
          -filter_complex "color=c=#282828:s=1120x290:r=30[bg];[bg][0:v]overlay=shortest=1,format=yuv420p" \
          -c:v libx264 -crf 18 -preset slow -pix_fmt yuv420p -movflags +faststart \
          "$out"
      '';

  mpvInputConf = pkgs.writeText "screensaver-mpv-input.conf" ''
    ANY_UNICODE quit
    ESC quit
    ENTER quit
    SPACE quit
    BS quit
    TAB quit
    UP quit
    DOWN quit
    LEFT quit
    RIGHT quit
    MBTN_LEFT quit
    MBTN_RIGHT quit
    MBTN_MID quit
    WHEEL_UP quit
    WHEEL_DOWN quit
  '';

  # Dismiss on pointer movement after a short startup grace period so initial
  # Wayland surface enter/focus events do not close the screensaver immediately.
  mpvQuitOnMove = pkgs.writeText "screensaver-quit-on-move.lua" ''
    local armed = false
    local start_x, start_y = nil, nil
    mp.add_timeout(0.5, function()
      armed = true
    end)
    mp.observe_property("mouse-pos", "native", function(_, pos)
      if not armed or not pos then return end
      if start_x == nil then
        start_x, start_y = pos.x, pos.y
        return
      end
      if math.abs(pos.x - start_x) > 4 or math.abs(pos.y - start_y) > 4 then
        mp.command("quit")
      end
    end)
  '';

  # swayidle invokes this with PATH set to just bash — the home-manager
  # `services.swayidle` module hardcodes `Environment=PATH=<bash>/bin`, so
  # pin the must-have tools by store path; compositor IPC (niri/hyprctl)
  # comes from the system profile so it tracks the running compositor.
  binPath = pkgs.lib.makeBinPath [
    pkgs.coreutils
    pkgs.mpv
    pkgs.util-linux
  ];
in

# Fullscreen animated branding on every connected output. Any keyboard
# or mouse input closes the focused window and the launcher sweeps the rest.
pkgs.writeShellScript "screensaver" ''
  #!/usr/bin/env bash
  set -u

  export PATH="${binPath}:/run/current-system/sw/bin:''${PATH:-}"

  # Run inside a memory-bounded transient user scope so a compositor stall or
  # mpv buffer bug can never exhaust host RAM/swap and kill the Wayland session.
  if [ -z "''${SCREENSAVER_SCOPED:-}" ] && [ -n "''${XDG_RUNTIME_DIR:-}" ] && [ -S "$XDG_RUNTIME_DIR/bus" ]; then
    export SCREENSAVER_SCOPED=1
    exec ${pkgs.systemd}/bin/systemd-run --user --scope --quiet \
      -p MemoryMax=768M \
      -p MemorySwapMax=0 \
      -p OOMPolicy=kill \
      -- "$0" "$@"
  fi

  pids=()
  lockfile="''${XDG_RUNTIME_DIR:-/tmp}/screensaver.flock"
  exec {lock_fd}>"$lockfile"
  if ! ${pkgs.util-linux}/bin/flock -n "$lock_fd"; then
    exit 0
  fi
  cleanup() {
    for pid in "''${pids[@]}"; do
      kill -- "-$pid" 2>/dev/null || true
    done
  }
  trap cleanup EXIT
  trap 'exit 0' TERM INT

  outputs=()
  focus_output() { :; }
  screensaver_count() { echo 0; }

  if [ -n "''${NIRI_SOCKET:-}" ]; then
    mapfile -t outputs < <(
      niri msg --json outputs |
        ${pkgs.jq}/bin/jq -r 'to_entries[] | select(.value.current_mode != null) | .key'
    )
    focus_output() { niri msg action focus-monitor "$1" >/dev/null 2>&1 || true; }
    screensaver_count() {
      niri msg --json windows | ${pkgs.jq}/bin/jq '[.[] | select(.app_id == "org.aragao.Screensaver")] | length'
    }
  elif [ -n "''${HYPRLAND_INSTANCE_SIGNATURE:-}" ]; then
    mapfile -t outputs < <(
      hyprctl -j monitors | ${pkgs.jq}/bin/jq -r '.[].name'
    )
    focus_output() { hyprctl dispatch "hl.dsp.focus({ monitor = \"$1\" })" >/dev/null 2>&1 || true; }
    screensaver_count() {
      hyprctl -j clients | ${pkgs.jq}/bin/jq '[.[] | select(.class == "org.aragao.Screensaver" and .mapped)] | length'
    }
  fi

  if [ ''${#outputs[@]} -eq 0 ]; then
    outputs=(__current__)
  fi

  for out in "''${outputs[@]}"; do
    before=$(screensaver_count)
    if [ "$out" != "__current__" ] && [ ''${#outputs[@]} -gt 1 ]; then
      focus_output "$out"
      sleep 0.1
    fi
    (
      exec {lock_fd}>&-
      # Use --vo=gpu (Wayland EGL, bounded swapchain) rather than --vo=wlshm
      # (whose memfd buffer pool grows without bound when wl_buffer.release
      # stalls, causing multi-GiB shmem leaks) or --vo=gpu-next (libplacebo
      # frame drops/freezes on virgl).
      exec ${pkgs.util-linux}/bin/setsid ${pkgs.mpv}/bin/mpv \
        --no-config \
        --vo=gpu \
        --gpu-context=wayland \
        --profile=fast \
        --swapchain-depth=2 \
        --hwdec=no \
        --fullscreen \
        --video-unscaled=downscale-big \
        --loop-file=inf \
        --no-audio \
        --no-osc \
        --no-osd-bar \
        --osd-level=0 \
        --cursor-autohide=always \
        --stop-screensaver=no \
        --background-color='#282828' \
        --wayland-app-id=org.aragao.Screensaver \
        --input-conf=${mpvInputConf} \
        --script=${mpvQuitOnMove} \
        ${screensaverVideo}
    ) &
    pids+=("$!")
    if [ "$out" != "__current__" ]; then
      deadline=$((SECONDS + 10))
      while [ "$(screensaver_count)" -le "$before" ]; do
        if (( SECONDS >= deadline )); then
          echo "Screensaver window did not appear on $out within 10 seconds" >&2
          exit 1
        fi
        sleep 0.05
      done
    fi
  done

  # Closing one window dismisses all screensaver instances.
  wait -n "''${pids[@]}" 2>/dev/null || true
''
