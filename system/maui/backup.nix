{
  config,
  lib,
  pkgs,
  ...
}:
let
  rcloneWrapper = pkgs.writeShellApplication {
    name = "maui-backup-restic";
    runtimeInputs = [
      pkgs.restic
      pkgs.rclone
    ];
    text = ''
      set -euo pipefail
      if [[ -r /run/secrets/maui_backup_env ]]; then
        # shellcheck source=/dev/null
        source /run/secrets/maui_backup_env
        # shellcheck disable=SC2154
        export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY RESTIC_PASSWORD
        export AWS_DEFAULT_REGION="''${AWS_DEFAULT_REGION:-auto}"
      fi
      if [[ -r /run/secrets/maui_backup_rclone ]]; then
        export RCLONE_CONFIG=/run/secrets/maui_backup_rclone
      fi
      exec restic "$@"
    '';
  };

  backupScript = pkgs.writeShellApplication {
    name = "maui-backup-run";
    runtimeInputs = [
      pkgs.btrfs-progs
      pkgs.coreutils
      pkgs.curl
      pkgs.findutils
      pkgs.gawk
      pkgs.gnugrep
      pkgs.gnused
      pkgs.jq
      pkgs.rclone
      pkgs.restic
      config.services.postgresql.package
      pkgs.rsync
      pkgs.sqlite
      pkgs.systemd
      pkgs.util-linux
    ];
    text = ''
      export VW_VERSION=${lib.escapeShellArg pkgs.vaultwarden.version}
      export PALPO_LIVE=${lib.boolToString config.services.faragao-palpo.publish}
      export MATRIX_OAUTH=${
        lib.boolToString (
          config.services.faragao-palpo.publish && config.services.faragao-palpo.matrixOAuth
        )
      }
      export MATRIX_VERSION=${
        lib.escapeShellArg (
          if config.services.faragao-palpo.publish then
            (pkgs.callPackage ../../pkgs/palpo.nix { }).version
          else
            pkgs.matrix-continuwuity.version
        )
      }
      export GRAFANA_VERSION=${lib.escapeShellArg pkgs.grafana.version}
      ${builtins.readFile ./backup.sh}
    '';
  };

  maintScript = pkgs.writeShellApplication {
    name = "maui-backup-maint";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.curl
      pkgs.gawk
      pkgs.jq
      pkgs.rclone
      pkgs.restic
      pkgs.util-linux
    ];
    text = builtins.readFile ./backup-maint.sh;
  };

  tekaArchiveBackupScript = pkgs.writeShellApplication {
    name = "maui-teka-archive-backup";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.procps
      pkgs.restic
      pkgs.util-linux
    ];
    text = ''
      set -euo pipefail
      umask 077

      source_root=/data/personal-archive
      repo=/data/backups/teka-nas-only-restic

      if pgrep -u adm -f 'write-edition\.sh|pack-volume\.sh' >/dev/null; then
        echo "refusing Teka archive backup while an edition writer or packer is active" >&2
        exit 75
      fi

      if [[ "$(findmnt -n -o FSTYPE --mountpoint /data 2>/dev/null || true)" != "btrfs" ]]; then
        echo "/data is not mounted as Btrfs" >&2
        exit 1
      fi
      if [[ ! -d "$source_root" ]]; then
        echo "archive source is missing: $source_root" >&2
        exit 1
      fi

      # shellcheck source=/dev/null
      source "$CREDENTIALS_DIRECTORY/maui_backup_env"
      export RESTIC_PASSWORD
      unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_DEFAULT_REGION

      install -d -o root -g root -m 0700 "$repo"
      export RESTIC_REPOSITORY="$repo"
      export RESTIC_CACHE_DIR=/var/cache/maui-teka-archive-backup

      if [[ ! -f "$repo/config" ]]; then
        restic init
      fi

      restic backup \
        --host maui \
        --tag teka-nas-only \
        --pack-size 64 \
        --compression auto \
        --exclude /data/personal-archive/.staging \
        --exclude /data/personal-archive/.building \
        --exclude /data/personal-archive/.restore-tests \
        --exclude /data/personal-archive/.verification-tests \
        --exclude '/data/personal-archive/stage-transfer-v*' \
        --exclude '/data/personal-archive/restore-nas-v*' \
        "$source_root"
      restic forget --keep-weekly 8 --keep-monthly 12 --prune
      restic check
      printf '{"completed_at":"%s","repo":"%s","status":"ok"}\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$repo" > /var/lib/maui-teka-archive-backup/last-run.json
    '';
  };
in
{
  environment.systemPackages = [ rcloneWrapper ];

  systemd.services.maui-backup = {
    description = "TRK-34 nightly Btrfs CoW + encrypted 3-2-1 backup of maui crown jewels";
    environment.RESTIC_CACHE_DIR = "/var/cache/maui-backup";
    after = [
      "network-online.target"
      "time-sync.target"
      "data.mount"
      "vaultwarden.service"
      (if config.services.faragao-palpo.publish then "palpo.service" else "continuwuity.service")
      "grafana.service"
    ];
    wants = [
      "network-online.target"
      "time-sync.target"
    ];
    requires = [ "data.mount" ];
    serviceConfig = {
      Type = "oneshot";
      Restart = "no";
      UMask = "0077";
      CacheDirectory = "maui-backup";
      CacheDirectoryMode = "0700";
      StateDirectory = "maui-backup";
      StateDirectoryMode = "0700";
      LoadCredential = [
        "maui_backup_env:${config.sops.secrets."maui_backup_env".path}"
        "maui_backup_rclone:${config.sops.secrets."maui_backup_rclone".path}"
        "fleet_env:${config.sops.secrets."fleet_reporter_env".path}"
      ];
      ExecStart = lib.getExe backupScript;
    };
  };

  systemd.timers.maui-backup = {
    description = "Nightly encrypted 3-2-1 backup of maui crown jewels";
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnCalendar = "*-*-* 02:30:00 America/Denver";
      Persistent = true;
    };
  };

  systemd.services.maui-backup-maint = {
    description = "TRK-34 weekly repository check and retention prune for maui backups";
    environment.RESTIC_CACHE_DIR = "/var/cache/maui-backup";
    after = [
      "network-online.target"
      "time-sync.target"
      "data.mount"
    ];
    wants = [
      "network-online.target"
      "time-sync.target"
    ];
    serviceConfig = {
      Type = "oneshot";
      Restart = "no";
      UMask = "0077";
      CacheDirectory = "maui-backup";
      CacheDirectoryMode = "0700";
      StateDirectory = "maui-backup";
      StateDirectoryMode = "0700";
      LoadCredential = [
        "maui_backup_env:${config.sops.secrets."maui_backup_env".path}"
        "maui_backup_rclone:${config.sops.secrets."maui_backup_rclone".path}"
        "fleet_env:${config.sops.secrets."fleet_reporter_env".path}"
      ];
      ExecStart = lib.getExe maintScript;
    };
  };

  systemd.timers.maui-backup-maint = {
    description = "Weekly check & retention prune for maui restic repos";
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnCalendar = "Sun *-*-* 04:00:00 America/Denver";
      Persistent = true;
    };
  };

  systemd.services.maui-teka-archive-backup = {
    description = "Weekly encrypted, versioned backup of the Teka archive on Maui";
    environment.RESTIC_CACHE_DIR = "/var/cache/maui-teka-archive-backup";
    after = [ "data.mount" ];
    requires = [ "data.mount" ];
    serviceConfig = {
      Type = "oneshot";
      Restart = "no";
      UMask = "0077";
      Nice = 10;
      CPUWeight = 20;
      IOWeight = 20;
      IOSchedulingClass = "idle";
      CacheDirectory = "maui-teka-archive-backup";
      CacheDirectoryMode = "0700";
      StateDirectory = "maui-teka-archive-backup";
      StateDirectoryMode = "0700";
      LoadCredential = [
        "maui_backup_env:${config.sops.secrets."maui_backup_env".path}"
      ];
      ExecStart = lib.getExe tekaArchiveBackupScript;
    };
  };

  systemd.timers.maui-teka-archive-backup = {
    description = "Weekly encrypted Teka archive recovery point";
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnCalendar = "Sat *-*-* 03:15:00 America/Denver";
      Persistent = true;
      RandomizedDelaySec = "2h";
    };
  };
}
