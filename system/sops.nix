{
  config,
  pkgs,
  lib,
  owner,
  workUser,
  hostName,
  isPersonalRole,
  isWorkRole,
  isPersonalServer,
  isDualWorkstation,
  ...
}:

let
  hostSopsFile =
    if isPersonalServer then ../secrets/tala.yaml else ../secrets/hosts + "/${hostName}.yaml";
  personalOwner = owner.name;
  workOwner = if isDualWorkstation then workUser else owner.name;
  personalSecrets = lib.optionalAttrs (isPersonalRole || isDualWorkstation) {
    "ssh_key_github_personal" = {
      sopsFile = ../secrets/personal.yaml;
      owner = personalOwner;
      group = "users";
      mode = "0400";
      path = "/home/${personalOwner}/.ssh/id_rsa_personal";
    };
    "ssh_pubkey_github_personal" = {
      sopsFile = ../secrets/personal.yaml;
      owner = personalOwner;
      group = "users";
      mode = "0444";
      path = "/home/${personalOwner}/.ssh/id_rsa_personal.pub";
    };
    "ssh_passphrase_personal" = {
      sopsFile = ../secrets/personal.yaml;
      owner = personalOwner;
      group = "users";
      mode = "0400";
    };
    "gpg_key_personal" = {
      sopsFile = ../secrets/personal.yaml;
      owner = personalOwner;
      group = "users";
      mode = "0400";
    };
    "gpg_passphrase_personal" = {
      sopsFile = ../secrets/personal.yaml;
      owner = personalOwner;
      group = "users";
      mode = "0400";
    };
    "open_ai_key" = {
      sopsFile = ../secrets/personal.yaml;
      owner = personalOwner;
      group = "users";
      mode = "0400";
    };
    "anthropic_api_key" = {
      sopsFile = ../secrets/personal.yaml;
      owner = personalOwner;
      group = "users";
      mode = "0400";
    };
  };
  workSecrets = lib.optionalAttrs (isWorkRole || isDualWorkstation) {
    "ssh_key_github_work" = {
      sopsFile = ../secrets/work.yaml;
      owner = workOwner;
      group = "users";
      mode = "0400";
      path = "/home/${workOwner}/.ssh/id_rsa_work";
    };
    "ssh_pubkey_github_work" = {
      sopsFile = ../secrets/work.yaml;
      owner = workOwner;
      group = "users";
      mode = "0444";
      path = "/home/${workOwner}/.ssh/id_rsa_work.pub";
    };
    "ssh_passphrase_work" = {
      sopsFile = ../secrets/work.yaml;
      owner = workOwner;
      group = "users";
      mode = "0400";
    };
    "gpg_key_work" = {
      sopsFile = ../secrets/work.yaml;
      owner = workOwner;
      group = "users";
      mode = "0400";
    };
    "gpg_passphrase_work" = {
      sopsFile = ../secrets/work.yaml;
      owner = workOwner;
      group = "users";
      mode = "0400";
    };
    "litellm_api_key" = {
      sopsFile = ../secrets/work.yaml;
      owner = workOwner;
      group = "users";
      mode = "0400";
    };
    "litellm_base_url" = {
      sopsFile = ../secrets/work.yaml;
      owner = workOwner;
      group = "users";
      mode = "0400";
    };
    "git_email_work" = {
      sopsFile = ../secrets/work.yaml;
      owner = workOwner;
      group = "users";
      mode = "0400";
    };
    "vault_email_work" = {
      sopsFile = ../secrets/work.yaml;
      owner = workOwner;
      group = "users";
      mode = "0400";
    };
  };
  hostSecrets = {
    "user_password" = {
      sopsFile = hostSopsFile;
      owner = "root";
      group = "root";
      mode = "0400";
      neededForUsers = true;
    };
    "root_password" = {
      sopsFile = hostSopsFile;
      owner = "root";
      group = "root";
      mode = "0400";
      neededForUsers = true;
    };
  }
  // lib.optionalAttrs isDualWorkstation {
    "work_user_password" = {
      sopsFile = hostSopsFile;
      owner = "root";
      group = "root";
      mode = "0400";
      neededForUsers = true;
    };
  }
  // lib.optionalAttrs (isPersonalRole || isPersonalServer || isDualWorkstation) {
    "matrix/bot_token" = {
      sopsFile = hostSopsFile;
      owner = personalOwner;
      group = "users";
      mode = "0400";
    };
    "matrix/alert_room_id" = {
      sopsFile = hostSopsFile;
      owner = "root";
      group = "root";
      mode = "0400";
    };
  }
  // lib.optionalAttrs (isPersonalRole || isDualWorkstation) {
    "wifi_env" = {
      sopsFile = hostSopsFile;
      owner = if config.networking.wireless.enable then "wpa_supplicant" else "root";
      group = if config.networking.wireless.enable then "wpa_supplicant" else "root";
      mode = "0400";
      path = "/run/secrets/wifi_env";
      restartUnits = lib.mkIf config.networking.wireless.enable (
        map (i: "wpa_supplicant-${i}.service") config.networking.wireless.interfaces
      );
    };
  };
  cursorBridgeSecrets =
    lib.optionalAttrs
      (builtins.elem hostName [
        "workstation"
        "prl-dev-vm"
      ])
      {
        "cursor-bridge/cert" = {
          sopsFile = ../secrets/cursor-bridge.yaml;
          owner = workOwner;
          group = "users";
          mode = "0400";
        };
        "cursor-bridge/key" = {
          sopsFile = ../secrets/cursor-bridge.yaml;
          owner = workOwner;
          group = "users";
          mode = "0400";
        };
      };
  netadminSecrets = lib.optionalAttrs isDualWorkstation {
    "ssh_key_netadmin" = {
      sopsFile = ../secrets/netadmin.yaml;
      owner = personalOwner;
      group = "users";
      mode = "0400";
      path = "/home/${personalOwner}/.ssh/id_ed25519_netadmin";
    };
    "ssh_pubkey_netadmin" = {
      sopsFile = ../secrets/netadmin.yaml;
      owner = personalOwner;
      group = "users";
      mode = "0444";
      path = "/home/${personalOwner}/.ssh/id_ed25519_netadmin.pub";
    };
  };
in
{
  environment.systemPackages = with pkgs; [ sops ];

  sops = {
    defaultSopsFile = hostSopsFile;
    validateSopsFiles = true;

    age = {
      keyFile = "/var/lib/sops-nix/key.txt";
      generateKey = true;
    };

    secrets = hostSecrets // personalSecrets // workSecrets // cursorBridgeSecrets // netadminSecrets;
  };

  users.mutableUsers = lib.mkIf isPersonalServer false;

  users.users = {
    ${owner.name}.hashedPasswordFile = config.sops.secrets.user_password.path;
    root.hashedPasswordFile = config.sops.secrets.root_password.path;
  }
  // lib.optionalAttrs isDualWorkstation {
    ${workUser}.hashedPasswordFile = config.sops.secrets.work_user_password.path;
  };
  system.activationScripts.sops-ssh-setup = lib.stringAfter [ "users" ] ''
    mkdir -p /home/${owner.name}/.ssh
    chown ${owner.name}:users /home/${owner.name}/.ssh
    chmod 700 /home/${owner.name}/.ssh
    ${lib.optionalString isDualWorkstation ''
      mkdir -p /home/${workUser}/.ssh
      chown ${workUser}:users /home/${workUser}/.ssh
      chmod 700 /home/${workUser}/.ssh
    ''}
  '';
}
