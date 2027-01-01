{
  owner,
  hostName,
  isServer ? false,
  lib,
  pkgs,
  personalOnly,
  ...
}:
let
  herdrApp = pkgs.callPackage ../pkgs/herdr-app.nix { };
in
{
  nix = {
    settings = {
      experimental-features = [
        "nix-command"
        "flakes"
      ];

      # Leave room for the graphical session on the Parallels VM, where
      # rebuilds run alongside Kubernetes and browser calls.
      cores =
        if hostName == "prl-dev-vm" || personalOnly then
          4
        else if hostName == "workstation" then
          8
        else
          0;
      max-jobs =
        if
          builtins.elem hostName [
            "prl-dev-vm"
            "workstation"
          ]
          || personalOnly
        then
          2
        else
          "auto";

      # Match darwin/nix.nix binary-cache throughput settings (keeps build caps intact).
      download-buffer-size = 268435456;
      http-connections = 50;

      # Hardlink-dedup identical files in /nix/store (complements btrfs zstd).
      auto-optimise-store = true;

      # Auto-GC during builds if free space dips below min-free, freeing up to max-free.
      min-free = lib.mkDefault (20 * 1024 * 1024 * 1024);
      max-free = lib.mkDefault (50 * 1024 * 1024 * 1024);
    };

    optimise = {
      automatic = true;
      dates = [ "weekly" ];
    };

    gc = {
      automatic = true;
      dates = "weekly";
      options = "--delete-older-than 7d";
    };
  };

  # Pin herdr-app's Ghostty zigDeps FOD on desktop/VM hosts so weekly 7d GC
  # does not evict it (re-fetching hits Codeberg 403 behind corporate proxies)
  # without turning on global keep-outputs across servers and k8s guests.
  system.extraDependencies =
    lib.optionals (!isServer && pkgs.stdenv.hostPlatform.isLinux && herdrApp ? zigDeps)
      [
        herdrApp.zigDeps
      ];

  # Bubble GC failures (lock contention, ENOSPC, /nix store inconsistency)
  # into the alert room. Without this you only learn the weekly GC bailed
  # by reading journalctl after disks fill.
  systemd.services.nix-gc.onFailure = lib.optionals (!personalOnly) [ "matrix-alert@nix-gc.service" ];

  nixpkgs.config = {
    allowUnfree = true;
  }
  // lib.optionalAttrs (hostName == "workstation") {
    android_sdk.accept_license = true;
  };

  # Allow root to treat the repo as safe when rebuilding from the system service
  programs.git = {
    enable = true;
    config = {
      safe = {
        directory = [ "/home/${owner.name}/projects/personal/nix" ];
      };
    };
  };

  # System-level auto-rebuild: watch the working tree and rebuild on
  # any .nix file change. Disabled — runs nixos-rebuild as root on any
  # write under the config dir, which is both a privilege-escalation
  # surface (anyone able to drop a .nix file there gets a root rebuild)
  # and an ergonomic hazard (every editor save triggers an activation).
  # Kept as a reference; re-enable by removing the /* */ wrapper.
  /*
    systemd.services.nixos-auto-rebuild = {
      description = "Watch Nix config and auto-rebuild system";
      wantedBy = [ "multi-user.target" ];
      after = [ "network-online.target" ];
      wants = [ "network-online.target" ];
      path = [
        pkgs.inotify-tools
        pkgs.libnotify
        pkgs.coreutils
        pkgs.util-linux
        pkgs.gnugrep
        pkgs.gawk
        pkgs.git
        pkgs.nixos-rebuild
        pkgs.nettools
      ];
      serviceConfig = {
        Type = "simple";
        Restart = "always";
        RestartSec = 5;
        StandardOutput = "journal";
        StandardError = "journal";
      };
      script = ''
        set -euo pipefail

        CONFIG_DIR="/home/${owner.name}/projects/personal/nix"
        FLAKE_NAME=$(hostname)

        log() {
          echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1"
        }

        # Send desktop notification to logged-in user via user DBus
        send_notification() {
          local title="$1"
          local message="$2"
          local urgency="''${3:-normal}"

          user="${owner.name}"
          uid=$(id -u "$user")
          user_bus="unix:path=/run/user/''${uid}/bus"

          if [ -S "/run/user/''${uid}/bus" ]; then
            runuser -u "$user" -- ${pkgs.coreutils}/bin/env DBUS_SESSION_BUS_ADDRESS="$user_bus" ${pkgs.libnotify}/bin/notify-send \
              --app-name="NixOS Auto-Rebuild" \
              --urgency="$urgency" \
              "$title" "$message" || true
          fi
        }

        trap 'log "Stopping auto-rebuild"; exit 0' INT TERM

        log "Starting auto-rebuild monitor for $CONFIG_DIR"
        while true; do
          # Wait for first change (blocking)
          log "Waiting for file changes..."
          inotifywait -r -q -e modify,create,delete,move --include='.*\.nix$' "$CONFIG_DIR" >/dev/null 2>&1

          # Now batch any additional changes with 2-second timeout
          log "Change detected, waiting for quiet period..."
          while timeout 2 inotifywait -r -q -e modify,create,delete,move --include='.*\.nix$' "$CONFIG_DIR" >/dev/null 2>&1; do
            : # Keep resetting timeout while more changes come
          done

          # 2s quiet period reached, rebuild now
          log "Rebuilding after 2s quiet period..."
          start=$(date +%s)
          if nixos-rebuild switch --flake "$CONFIG_DIR#$FLAKE_NAME" 2>&1; then
            dur=$(( $(date +%s) - start ))
            log "Rebuild complete in ''${dur}s"
            send_notification "✅ NixOS Rebuild Complete" "Updated successfully in ''${dur}s" normal
          else
            dur=$(( $(date +%s) - start ))
            log "Rebuild failed after ''${dur}s"
            send_notification "❌ NixOS Rebuild Failed" "Check journalctl -u nixos-auto-rebuild" critical
          fi
        done
      '';
    };
  */
}
