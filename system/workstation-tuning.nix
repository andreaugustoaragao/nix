{
  lib,
  ...
}:
{
  boot.tmp = {
    useTmpfs = lib.mkForce false;
    # /tmp stays on btrfs, so avoid blocking boot on synchronous unlinks;
    # systemd-tmpfiles-clean.timer expires old entries on schedule.
    cleanOnBoot = lib.mkForce false;
  };

  systemd.slices.user.sliceConfig = {
    CPUWeight = 1000;
    IOWeight = 1000;
    MemoryLow = "16G";
  };

  systemd.services.nix-daemon.serviceConfig = {
    CPUQuota = "1200%";
    MemoryHigh = "16G";
    MemoryMax = "24G";
    CPUWeight = 100;
    IOWeight = 50;
  };
}
