{
  config,
  lib,
  owner,
  workUser,
  ...
}:
let
  sudo = config.security.sudo;
  passwordRequired = command: !(builtins.isAttrs command && builtins.elem "NOPASSWD" command.options);
  workHome = config.home-manager.users.${workUser};
  personalHome = config.home-manager.users.${owner.name};
in
{
  # Rex Mobile needs the standard SHA-256 MAC for its SSH connection.
  services.openssh.settings.Macs = [
    "hmac-sha2-512-etm@openssh.com"
    "hmac-sha2-256-etm@openssh.com"
    "umac-128-etm@openssh.com"
    "hmac-sha2-256"
  ];

  systemd = {
    sockets.docker = lib.mkIf config.virtualisation.docker.enable {
      socketConfig = {
        SocketMode = lib.mkForce "0600";
        SocketGroup = lib.mkForce "root";
      };
    };
    tmpfiles.rules = lib.mkIf (!config.virtualisation.docker.enable) [
      "r /run/docker.sock - - - -"
    ];
    user.services.docker.serviceConfig.LimitCORE = lib.mkForce 0;
  };

  assertions = [
    {
      assertion = !config.virtualisation.docker.enable;
      message = "Workstation Docker workloads must use the unprivileged daemon.";
    }
    {
      assertion =
        sudo.wheelNeedsPassword
        && !(lib.hasInfix "NOPASSWD" sudo.extraConfig)
        && !(lib.hasInfix "!authenticate" sudo.extraConfig)
        && lib.all (rule: lib.all passwordRequired rule.commands) sudo.extraRules;
      message = "Workstation sudo must require authentication; passwordless rules are prohibited.";
    }
    {
      assertion = !config.system.autoUpgrade.enable;
      message = "Workstation system activation requires an authenticated operator, including remote Git updates.";
    }
    {
      assertion = !(builtins.elem "docker" config.users.users.${owner.name}.extraGroups);
      message = "Workstation development uses rootless Docker; the desktop user must not control the rootful socket.";
    }
    {
      assertion =
        !(builtins.elem "wheel" config.users.users.${workUser}.extraGroups)
        && !(builtins.elem "docker" config.users.users.${workUser}.extraGroups)
        && !(builtins.elem "vault-access" config.users.users.${workUser}.extraGroups);
      message = "Workstation work user must remain unprivileged (no wheel, docker, or vault-access membership).";
    }
    {
      assertion = config.security.pki.certificateFiles == [ ];
      message = "Workstation system PKI must not install corporate MITM CAs globally.";
    }
    {
      assertion =
        !(config.services.howdy.enable or false)
        && !(personalHome.my.noctalia.allowEmptyPassword or false)
        && !(workHome.my.noctalia.allowEmptyPassword or false);
      message = "Workstation lockscreens must disable Howdy RGB webcam unlock and allow_empty_password.";
    }
  ];
}
