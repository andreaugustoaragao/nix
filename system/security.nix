{
  config,
  pkgs,
  lib,
  isServer,
  ...
}:

{
  imports = [ ./security-base.nix ];

  security = {
    # rtkit grants realtime scheduling — only consumed by pipewire/pulse
    # on graphical hosts. Headless servers have no client.
    rtkit.enable = lib.mkDefault (!isServer);

    # polkit authorizes interactive privilege escalation (niri/Hyprland
    # auth-agents, GUI tools). Headless servers have no agent registered.
    polkit.enable = lib.mkDefault (!isServer);
    polkit.enablePkexecWrapper = lib.mkDefault (!isServer);

    # Raise the file-descriptor ceiling for sudo'd processes (PAM session
    # limits). Without this, `sudo nixos-rebuild switch` hits "Too many open
    # files" while evaluating the large flake closure.
    pam.loginLimits = [
      {
        domain = "*";
        type = "soft";
        item = "nofile";
        value = "524288";
      }
      {
        domain = "*";
        type = "hard";
        item = "nofile";
        value = "1048576";
      }
    ];
  };

  # Silence per-interface log_martians. Docker/k3s create veths during
  # service startup with log_martians=1 inherited from kernel defaults.
  services.udev.extraRules = ''
    SUBSYSTEM=="net", ACTION=="add", RUN+="${pkgs.bash}/bin/bash -c 'echo 0 > /proc/sys/net/ipv4/conf/%k/log_martians 2>/dev/null || true'"
  '';

  boot.tmp = {
    useTmpfs = true;
    tmpfsSize = "50%";
    cleanOnBoot = true;
  };

  systemd = {
    services.silence-log-martians = {
      description = "Disable log_martians on all host and container network namespaces";
      wantedBy = [ "multi-user.target" ];
      after = [
        "network-pre.target"
        "docker.service"
        "k3s.service"
      ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = lib.getExe (pkgs.callPackage ../pkgs/silence-log-martians.nix { });
      };
    };

    timers.silence-log-martians = {
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnBootSec = "1min";
        OnUnitActiveSec = "60s";
        Unit = "silence-log-martians.service";
      };
    };

    settings.Manager.DefaultLimitNOFILE = "1048576";
    user.settings.Manager.DefaultLimitNOFILE = "1048576";
  };

  assertions = [
    {
      assertion = !config.security.polkit.enable || (config.security.wrappers.pkexec.enable or false);
      message = "Graphical NixOS hosts with polkit enabled must enable security.wrappers.pkexec (security.polkit.enablePkexecWrapper) for noctalia-nix-rebuild and GUI privilege elevation.";
    }
  ];
}
