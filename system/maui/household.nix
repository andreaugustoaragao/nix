{ pkgs, ... }:
let
  account = "household01";
  root = "/data/household";
  volumes = [
    "history"
    "files"
  ];
  # The image size bounds each share without enabling quotas on the whole pool.
  # Provision the two ext4 images once, offline. Never format on boot.
  volume = name: {
    what = "${root}/images/${name}.img";
    where = "${root}/${name}";
    type = "ext4";
    options = "loop,nosuid,nodev,noexec,noatime,discard";
    requires = [ "data.mount" ];
    after = [ "data.mount" ];
    before = [ "samba-smbd.service" ];
    wantedBy = [ "multi-user.target" ];
  };
  share = name: {
    # The writable directory only exists inside the mounted volume.
    path = "${root}/${name}/content";
    "valid users" = account;
    "guest ok" = "no";
    browseable = "no";
    "read only" = "no";
    "smb encrypt" = "required";
    # Keep stream handling consistent across shares on this Samba server.
    "vfs objects" = "catia fruit streams_xattr";
    "follow symlinks" = "no";
    "create mask" = "0600";
    "directory mask" = "0700";
  };
  mounts = map (name: "data-household-${name}.mount") volumes;
  repository = "rclone:teka:infra-backups/household-01";
  restic = "/run/current-system/sw/bin/maui-backup-restic -r ${repository}";
in
{
  users.groups.${account}.gid = 1004;
  users.users.${account} = {
    uid = 1004;
    isSystemUser = true;
    group = account;
    hashedPassword = "!";
    shell = "${pkgs.shadow}/bin/nologin";
  };

  systemd.mounts = map volume volumes;
  services.samba.settings = {
    "pc-history" = share "history";
    "private-files" = share "files";
  };

  # Use the existing root-only recovery credentials. The SMB account cannot
  # access this repository. Never initialize or forget snapshots unattended.
  systemd.services.household-backup = {
    description = "Back up PC history and private files to encrypted storage on Teka";
    after = mounts ++ [ "network-online.target" ];
    requires = mounts;
    wants = [ "network-online.target" ];
    environment.RESTIC_CACHE_DIR = "/var/cache/household-backup";
    serviceConfig = {
      Type = "oneshot";
      UMask = "0077";
      Nice = 10;
      IOWeight = 20;
      CacheDirectory = "household-backup";
      CacheDirectoryMode = "0700";
      NoNewPrivileges = true;
      PrivateTmp = true;
      ProtectHome = true;
      ProtectSystem = "strict";
      ExecStartPre = map (name: "${pkgs.util-linux}/bin/mountpoint -q ${root}/${name}") volumes;
      ExecStart = [
        "${restic} backup --quiet --one-file-system --host maui --tag household ${root}/history/content ${root}/files/content"
        "${restic} check --quiet"
      ];
    };
  };
  systemd.timers.household-backup = {
    description = "Nightly encrypted household recovery point";
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnCalendar = "*-*-* 01:10:00 America/Denver";
      Persistent = true;
    };
  };
}
