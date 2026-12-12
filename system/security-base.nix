{
  config,
  pkgs,
  lib,
  ...
}:

{
  security = {
    apparmor = {
      enable = lib.mkDefault true;
      packages = [ pkgs.apparmor-profiles ];
      killUnconfinedConfinables = lib.mkDefault true;
    };

    # AppArmor profile loading inside Parallels guests trips audit_log_subj_ctx.
    auditd = {
      enable = lib.mkDefault (!(config.hardware.parallels.enable or false));
      settings = {
        max_log_file = 16;
        num_logs = 4;
        max_log_file_action = "ROTATE";
        space_left = 100;
        admin_space_left = 50;
      };
    };
    audit.enable = lib.mkDefault (!(config.hardware.parallels.enable or false));

    protectKernelImage = true;
    forcePageTableIsolation = true;

    pam.loginLimits = [
      {
        domain = "*";
        type = "soft";
        item = "core";
        value = "0";
      }
      {
        domain = "*";
        type = "hard";
        item = "core";
        value = "0";
      }
    ];
  };

  services.fail2ban = lib.mkIf config.services.openssh.enable {
    enable = lib.mkDefault true;
    maxretry = 3;
    bantime = "24h";
    bantime-increment = {
      enable = true;
      multipliers = "1 2 4 8 16 32 64";
      maxtime = "168h";
      overalljails = true;
    };
    ignoreIP = [
      "127.0.0.0/8"
      "::1"
    ];
  };

  boot = {
    kernel.sysctl = {
      "kernel.dmesg_restrict" = 1;
      "kernel.kptr_restrict" = 2;
      "kernel.yama.ptrace_scope" = lib.mkDefault 2;
      "kernel.unprivileged_bpf_disabled" = 1;

      "net.ipv4.conf.all.rp_filter" = lib.mkDefault 1;
      "net.ipv4.conf.default.rp_filter" = lib.mkDefault 1;
      "net.ipv4.conf.all.send_redirects" = 0;
      "net.ipv4.conf.default.send_redirects" = 0;
      "net.ipv4.conf.all.accept_redirects" = 0;
      "net.ipv4.conf.default.accept_redirects" = 0;
      "net.ipv4.conf.all.accept_source_route" = 0;
      "net.ipv4.conf.default.accept_source_route" = 0;
      "net.ipv4.tcp_syncookies" = 1;
      "net.ipv4.tcp_timestamps" = 0;
      "net.ipv4.icmp_echo_ignore_broadcasts" = 1;
      "net.ipv4.icmp_ignore_bogus_error_responses" = 1;
      "net.ipv4.conf.all.log_martians" = 0;
      "net.ipv4.conf.default.log_martians" = 0;

      "net.ipv6.conf.all.accept_redirects" = 0;
      "net.ipv6.conf.default.accept_redirects" = 0;
      "net.ipv6.conf.all.accept_source_route" = 0;
      "net.ipv6.conf.default.accept_source_route" = 0;

      "fs.protected_hardlinks" = 1;
      "fs.protected_symlinks" = 1;
      "fs.protected_fifos" = 2;
      "fs.protected_regular" = 2;
    };

    specialFileSystems."/proc".options = [ "hidepid=2" ];
  };

  systemd = {
    coredump.enable = false;
    settings.Manager.DefaultLimitCORE = "0";
    user.settings.Manager.DefaultLimitCORE = "0";
  };
}
