{
  config,
  hostName,
  lib,
  pkgs,
  ...
}:
let
  rcloneWrapper = pkgs.writeShellApplication {
    name = "tala-backup-restic";
    runtimeInputs = [
      pkgs.restic
      pkgs.rclone
    ];
    text = ''
      set -euo pipefail
      if [[ -r /run/secrets/tala_backup_env ]]; then
        # shellcheck source=/dev/null
        source /run/secrets/tala_backup_env
        # shellcheck disable=SC2154
        export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY RESTIC_PASSWORD
        export AWS_DEFAULT_REGION="''${AWS_DEFAULT_REGION:-auto}"
      fi
      if [[ -r /run/secrets/tala_backup_rclone ]]; then
        export RCLONE_CONFIG=/run/secrets/tala_backup_rclone
      fi
      exec restic "$@"
    '';
  };

  backupScript = pkgs.writeShellApplication {
    name = "tala-backup-run";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.curl
      pkgs.gawk
      pkgs.gnugrep
      pkgs.jq
      pkgs.rclone
      pkgs.restic
      pkgs.rsync
      pkgs.util-linux
      config.services.postgresql.package
    ];
    text = ''
      export AUTHENTIK_VERSION=${lib.escapeShellArg config.services.faragao-authentik.version}
      export FORGEJO_VERSION=${lib.escapeShellArg config.services.forgejo.package.version}
      ${builtins.readFile ./backup.sh}
    '';
  };

  maintScript = pkgs.writeShellApplication {
    name = "tala-backup-maint";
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
in
{
  config = lib.mkIf (hostName == "tala") {
    sops.secrets."tala_backup_env" = {
      sopsFile = ../../secrets/tala.yaml;
      owner = "root";
      group = "root";
      mode = "0400";
    };

    sops.secrets."tala_backup_rclone" = {
      sopsFile = ../../secrets/tala.yaml;
      owner = "root";
      group = "root";
      mode = "0400";
    };

    environment.systemPackages = [ rcloneWrapper ];

    systemd.services.tala-backup = {
      description = "TRK-34 nightly encrypted 3-2-1 backup of tala Authentik and netwatch state";
      environment.RESTIC_CACHE_DIR = "/var/cache/tala-backup";
      after = [
        "network-online.target"
        "time-sync.target"
        "postgresql.service"
        "forgejo.service"
        "netwatch.service"
      ];
      wants = [
        "network-online.target"
        "time-sync.target"
        "netwatch.service"
      ];
      requires = [ "postgresql.service" ];
      serviceConfig = {
        Type = "oneshot";
        Restart = "no";
        UMask = "0077";
        CacheDirectory = "tala-backup";
        CacheDirectoryMode = "0700";
        StateDirectory = "tala-backup";
        StateDirectoryMode = "0700";
        LoadCredential = [
          "tala_backup_env:${config.sops.secrets."tala_backup_env".path}"
          "tala_backup_rclone:${config.sops.secrets."tala_backup_rclone".path}"
          "netwatch_env:${config.sops.secrets."netwatch_env".path}"
        ];
        ExecStart = lib.getExe backupScript;
      };
    };

    systemd.timers.tala-backup = {
      description = "Nightly encrypted backup of tala Authentik and netwatch state";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnCalendar = "*-*-* 02:45:00 America/Denver";
        Persistent = true;
      };
    };

    systemd.services.tala-backup-maint = {
      description = "TRK-34 weekly repository check and retention prune for tala backups";
      environment.RESTIC_CACHE_DIR = "/var/cache/tala-backup";
      after = [
        "network-online.target"
        "time-sync.target"
        "netwatch.service"
      ];
      wants = [
        "network-online.target"
        "time-sync.target"
        "netwatch.service"
      ];
      serviceConfig = {
        Type = "oneshot";
        Restart = "no";
        UMask = "0077";
        CacheDirectory = "tala-backup";
        CacheDirectoryMode = "0700";
        StateDirectory = "tala-backup";
        StateDirectoryMode = "0700";
        LoadCredential = [
          "tala_backup_env:${config.sops.secrets."tala_backup_env".path}"
          "tala_backup_rclone:${config.sops.secrets."tala_backup_rclone".path}"
          "netwatch_env:${config.sops.secrets."netwatch_env".path}"
        ];
        ExecStart = lib.getExe maintScript;
      };
    };

    systemd.timers.tala-backup-maint = {
      description = "Weekly check & retention prune for tala restic repos";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnCalendar = "Sun *-*-* 04:20:00 America/Denver";
        Persistent = true;
      };
    };
  };
}
