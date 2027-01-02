{
  config,
  lib,
  owner,
  ...
}:
let
  sudo = config.security.sudo;
  passwordRequired = command: !(builtins.isAttrs command && builtins.elem "NOPASSWD" command.options);
  storageStage = config.my.workstationStorage.stage or "legacy";
  isEncrypted = storageStage != "legacy";
  requiresSecureBoot = builtins.elem storageStage [
    "encrypted-secureboot"
    "encrypted-full"
  ];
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
      # NixOS leaves active sockets open; tmpfiles applies permissions immediately.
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
        !(config.networking.wireless.networks ? faragao_mgmt)
        || (
          config.networking.wireless.secretsFile == "/run/secrets/wifi_env_workstation"
          && (config.sops.secrets ? wifi_mgmt_env)
          && lib.hasSuffix "/secrets/netadmin.yaml" (toString config.sops.secrets.wifi_mgmt_env.sopsFile)
        );
      message = "Workstation faragao_mgmt Wi-Fi must use wifi_env_workstation backed by secrets/netadmin.yaml, not shared secrets/secrets.yaml.";
    }
    {
      assertion =
        !(lib.hasSuffix "/secrets/work.yaml" (toString config.sops.defaultSopsFile))
        && !(lib.any (
          name:
          builtins.elem name [
            "litellm_api_key"
            "litellm_base_url"
            "open_ai_key"
            "gpg_key_work"
            "gpg_passphrase_work"
            "git_email_work"
          ]
          || lib.hasInfix "litellm" (lib.toLower name)
          || lib.hasInfix "webai" (lib.toLower name)
          || lib.hasSuffix "/secrets/work.yaml" (toString config.sops.secrets.${name}.sopsFile)
        ) (builtins.attrNames config.sops.secrets));
      message = "Workstation must not provision corporate LiteLLM/WebAI/OpenAI/work-GPG secrets or reference secrets/work.yaml.";
    }
    {
      assertion =
        !isEncrypted
        || (
          config.boot.initrd.systemd.tpm2.enable
          && (config.boot.initrd.luks.devices ? cryptroot)
          && !(config.boot.loader.systemd-boot.editor or true)
        );
      message = "Encrypted workstation must enable initrd TPM2, cryptroot LUKS2, and disable systemd-boot cmdline editor.";
    }
    {
      assertion =
        !isEncrypted
        || lib.all (
          s: lib.hasPrefix "/dev/vg0/" s.device || lib.hasPrefix "/dev/mapper/" s.device
        ) config.swapDevices;
      message = "Encrypted workstation prohibits raw unencrypted swap devices; swap must live inside LUKS2/LVM.";
    }
    {
      assertion = !requiresSecureBoot || config.boot.lanzaboote.enable;
      message = "Workstation in encrypted-secureboot/encrypted-full stage must keep lanzaboote Secure Boot enabled.";
    }
  ];
}
