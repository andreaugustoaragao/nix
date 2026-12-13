{ config, pkgs, ... }:
let
  matrixOps = pkgs.callPackage ../../pkgs/matrix-ops.nix { };
  hcPing = pkgs.writeShellScript "hc-ping" ''
    url=$(cat "$CREDENTIALS_DIRECTORY/hc-url")
    exec ${pkgs.curl}/bin/curl -fsS --retry 3 --max-time 10 "$url$1"
  '';

  # Record the currently active system profile symlink before nixos-upgrade runs so
  # upgradeReport can skip no-op runs when no new generation was activated.
  recordPrevGen = pkgs.writeShellScript "record-prev-gen" ''
    set -euo pipefail
    prev=$(${pkgs.coreutils}/bin/readlink /nix/var/nix/profiles/system || true)
    if [[ -n "$prev" && "$prev" != /* ]]; then
      prev="/nix/var/nix/profiles/$prev"
    fi
    if [[ -n "''${RUNTIME_DIRECTORY:-}" ]]; then
      printf '%s\n' "$prev" > "$RUNTIME_DIRECTORY/prev-gen"
    fi
  '';

  # Posts an `nvd diff` summary of the upgrade quietly (m.notice) to #ops-changes
  # when a new generation was actually activated. Non-fatal — failures here
  # don't fail the upgrade unit.
  upgradeReport = pkgs.writeShellScript "upgrade-report" ''
    set -euo pipefail

    curr=$(${pkgs.coreutils}/bin/readlink /nix/var/nix/profiles/system || true)
    if [[ -n "$curr" && "$curr" != /* ]]; then
      curr="/nix/var/nix/profiles/$curr"
    fi

    prev=""
    prev_file="''${RUNTIME_DIRECTORY:-}/prev-gen"
    if [[ -n "''${RUNTIME_DIRECTORY:-}" && -r "$prev_file" ]]; then
      prev=$(${pkgs.coreutils}/bin/cat "$prev_file")
    fi

    if [[ -n "$prev" && -n "$curr" ]]; then
      if [[ "$prev" == "$curr" ]] || [[ "$(${pkgs.coreutils}/bin/readlink -f "$prev" || true)" == "$(${pkgs.coreutils}/bin/readlink -f "$curr" || true)" ]]; then
        exit 0
      fi
      diff_text=$(NO_COLOR=1 ${pkgs.nvd}/bin/nvd diff "$prev" "$curr" 2>&1 || echo "(diff failed)")
    else
      gens=$(${pkgs.coreutils}/bin/ls -1 /nix/var/nix/profiles/ \
        | ${pkgs.gnugrep}/bin/grep -E '^system-[0-9]+-link$' \
        | ${pkgs.coreutils}/bin/sort -V \
        | ${pkgs.coreutils}/bin/tail -2)
      prev_gen=$(echo "$gens" | ${pkgs.coreutils}/bin/head -1)
      curr_gen=$(echo "$gens" | ${pkgs.coreutils}/bin/tail -1)
      if [[ -z "$prev_gen" || -z "$curr_gen" || "$prev_gen" == "$curr_gen" ]]; then
        exit 0
      fi
      diff_text=$(NO_COLOR=1 ${pkgs.nvd}/bin/nvd diff "/nix/var/nix/profiles/$prev_gen" "/nix/var/nix/profiles/$curr_gen" 2>&1 || echo "(diff failed)")
    fi

    # Matrix message size cap is generous but readers aren't — truncate
    # very long diffs.
    max=8000
    if (( ''${#diff_text} > max )); then
      diff_text="''${diff_text:0:$max}"$'\n'"...(truncated)"
    fi

    room=$(${pkgs.curl}/bin/curl -fsS --max-time 10 \
      "http://127.0.0.1:6167/_matrix/client/v3/directory/room/%23ops-changes%3Amatrix.faragao.net" \
      | ${pkgs.jq}/bin/jq -r '.room_id // empty' || true)
    if [[ -z "$room" ]]; then
      echo "warn: could not resolve #ops-changes:matrix.faragao.net; skipping upgrade report" >&2
      exit 0
    fi

    host=$(${pkgs.nettools}/bin/hostname)

    token=$(${pkgs.coreutils}/bin/cat ${config.sops.secrets.matrix_bot_token.path})
    txn=$(${pkgs.coreutils}/bin/date +%s%N)

    # Keep the full bounded comparison in the event for threaded explanations.
    body=$(printf "%s" "$diff_text" | ${matrixOps}/bin/matrix-ops upgrade-report "$host")

    exec ${pkgs.curl}/bin/curl -fsS --retry 3 --max-time 30 -X PUT \
      "http://127.0.0.1:6167/_matrix/client/v3/rooms/$room/send/m.room.message/$txn" \
      -H "Authorization: Bearer $token" \
      -H "Content-Type: application/json" \
      -d "$body"
  '';
in
{
  # libgit2 (used by nix flake fetchers) refuses to open repos whose
  # top-level dir is owned by a different user than the running process.
  # nixos-upgrade runs as root; the checkout is owned by adm.
  programs.git = {
    enable = true;
    config.safe.directory = "/home/adm/nix";
  };

  system.autoUpgrade = {
    enable = true;
    flake = "github:andreaugustoaragao/nix/main#maui";
    flags = [
      "--refresh"
      "--no-write-lock-file"
      "--override-input"
      "nixpkgs-maui"
      "github:NixOS/nixpkgs/nixos-26.11"
      "-L"
    ];
    operation = "switch";
    dates = "04:30";
    randomizedDelaySec = "15min";
    persistent = true;
  };

  systemd.services.nixos-upgrade = {
    serviceConfig = {
      RuntimeDirectory = "nixos-upgrade";
      LoadCredential = "hc-url:${config.sops.secrets.healthchecks_upgrade_url.path}";
      ExecStartPre = [
        "-${recordPrevGen}"
        "-${hcPing} /start"
      ];
      ExecStartPost = [
        "-${hcPing}"
        "-${upgradeReport}"
        # Record the read-only UI check in the upgrade journal without failing a completed switch.
        "-${pkgs.curl}/bin/curl --silent --show-error --fail-with-body --max-time 12 --retry 2 --retry-connrefused http://127.0.0.1:9099/internal/verify-matrix-ui"
      ];
    };
    onFailure = [
      "hc-ping-fail.service"
      "matrix-alert@nixos-upgrade.service"
    ];
  };

  systemd.services.hc-ping-fail = {
    description = "Ping healthchecks.io on nixos-upgrade failure";
    serviceConfig = {
      Type = "oneshot";
      LoadCredential = "hc-url:${config.sops.secrets.healthchecks_upgrade_url.path}";
      ExecStart = "${hcPing} /fail";
    };
  };
}
