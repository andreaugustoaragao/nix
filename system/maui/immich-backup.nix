{ config, pkgs, ... }:
let
  credentials = ../../secrets/immich-backup-maui.yaml;
  secret = key: {
    inherit key;
    sopsFile = credentials;
    mode = "0400";
  };
  restic = pkgs.writeShellApplication {
    name = "immich-restic";
    runtimeInputs = [
      pkgs.restic
      pkgs.rclone
    ];
    text = ''
      export RESTIC_PASSWORD_FILE="${config.sops.secrets.immich-backup-password.path}"
      export RCLONE_CONFIG="${config.sops.secrets.immich-backup-rclone.path}"
      export RESTIC_REPOSITORY="''${RESTIC_REPOSITORY:-rclone:teka:immich-backups/restic}"
      exec restic "$@"
    '';
  };
  capture = pkgs.writeShellApplication {
    name = "immich-backup-capture";
    runtimeInputs = [
      pkgs.btrfs-progs
      pkgs.coreutils
      pkgs.gnused
      pkgs.gnugrep
      pkgs.gawk
      pkgs.findutils
      pkgs.jq
      pkgs.openssh
      pkgs.postgresql_16
      pkgs.util-linux
      restic
    ];
    text = builtins.readFile ./immich-backup.sh;
  };
  metricsDir = "/var/lib/node_exporter/textfile";
  result = pkgs.writeShellApplication {
    name = "immich-backup-result";
    runtimeInputs = [ pkgs.coreutils ];
    text = ''
      tmp=$(mktemp "${metricsDir}/.immich-backup.XXXXXXXX")
      trap 'rm -f "$tmp"' EXIT
      ok=0
      [[ $SERVICE_RESULT != success ]] || ok=1
      echo "immich_backup_last_run_ok $ok" > "$tmp"
      chmod 0644 "$tmp"
      mv -f "$tmp" "${metricsDir}/immich_backup_result.prom"
    '';
  };
in
{
  sops.secrets = {
    immich-backup-rclone = secret "rclone_config";
    immich-backup-password = secret "restic_password";
    immich-backup-dump-key = secret "dump_key";
  };
  environment.systemPackages = [
    restic
    pkgs.rclone
  ];
  systemd.services.immich-backup = {
    description = "Back up the Immich database and media to teka";
    environment.RESTIC_CACHE_DIR = "/var/cache/immich-backup";
    after = [
      "network-online.target"
      "data.mount"
    ];
    wants = [ "network-online.target" ];
    requires = [ "data.mount" ];
    startLimitIntervalSec = 7200;
    startLimitBurst = 3;
    serviceConfig = {
      Type = "oneshot";
      PrivateMounts = true;
      CacheDirectory = "immich-backup";
      CacheDirectoryMode = "0700";
      StateDirectory = "immich-backup";
      StateDirectoryMode = "0700";
      UMask = "0077";
      Environment = "TALA_HOST_KEYS=${pkgs.writeText "immich-tala-host-key" "192.168.40.10 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAINzWD81HmPh7Sh4cQwsg1sLrbOnp7oRqlhfmaRAUQZFT\n"}";
      ExecStart = "${capture}/bin/immich-backup-capture";
      ExecStopPost = "${result}/bin/immich-backup-result";
      Restart = "on-failure";
      RestartSec = "15min";
      TimeoutStartSec = "12h";
    };
  };
  systemd.timers.immich-backup = {
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnCalendar = "*-*-* 03:30:00 America/Denver";
      Persistent = true;
    };
  };
  systemd.services.immich-backup-check = {
    description = "Check the Immich recovery repository and preview retention";
    environment.RESTIC_CACHE_DIR = "/var/cache/immich-backup";
    path = [
      pkgs.coreutils
      restic
    ];
    serviceConfig = {
      Type = "oneshot";
      CacheDirectory = "immich-backup";
      CacheDirectoryMode = "0700";
      UMask = "0077";
    };
    script = ''
      set -euo pipefail
      week=$(date +%V)
      part=$((10#$week % 4 + 1))
      immich-restic check --read-data-subset="$part/4"
      immich-restic forget --dry-run --host maui --tag immich --keep-daily 30 --keep-weekly 8 --keep-monthly 12
    '';
  };
  systemd.timers.immich-backup-check = {
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnCalendar = "Sun *-*-* 12:30:00 America/Denver";
      Persistent = true;
    };
  };
}
