{
  pkgs,
  lib,
  config,
  owner,
  homePrefix,
  ...
}:

{
  environment.systemPackages = [ pkgs.sops ];

  sops = {
    defaultSopsFile = ../secrets/work.yaml;
    validateSopsFiles = true;

    age = {
      keyFile = "${homePrefix}/${owner.name}/.config/sops/age/keys.txt";
      generateKey = false;
      sshKeyPaths = [ ];
    };

    gnupg.sshKeyPaths = [ ];

    # Strict work host: decrypt ONLY work secrets (never personal SSH/GPG,
    # personal OpenAI/Anthropic keys, or personal Matrix alert tokens).
    secrets = {
      ssh_key_github_work = {
        owner = owner.name;
        mode = "0400";
        path = "${homePrefix}/${owner.name}/.ssh/id_rsa_work";
      };
      ssh_pubkey_github_work = {
        owner = owner.name;
        mode = "0444";
        path = "${homePrefix}/${owner.name}/.ssh/id_rsa_work.pub";
      };
      gpg_key_work = {
        owner = owner.name;
        mode = "0400";
      };
      ssh_passphrase_work = {
        owner = owner.name;
        mode = "0400";
      };
      gpg_passphrase_work = {
        owner = owner.name;
        mode = "0400";
      };
      litellm_api_key = {
        owner = owner.name;
        mode = "0400";
      };
      litellm_base_url = {
        owner = owner.name;
        mode = "0400";
      };
      git_email_work = {
        owner = owner.name;
        mode = "0400";
      };
      vault_email_work = {
        owner = owner.name;
        mode = "0400";
      };
    };
  };

  assertions = [
    {
      assertion = lib.all (key: !(builtins.hasAttr key config.sops.secrets)) [
        "ssh_key_github_personal"
        "gpg_key_personal"
        "ssh_passphrase_personal"
        "gpg_passphrase_personal"
        "open_ai_key"
        "anthropic_api_key"
        "matrix/bot_token"
        "matrix/alert_room_id"
      ];
      message = "mac-work must never decrypt personal credentials or Matrix alert secrets.";
    }
  ];
  # nix-darwin doesn't surface `users.users.<name>.uid` the way NixOS
  # does, but sops-nix needs the ssh dir to exist before it writes
  # `id_rsa_*` into it.
  system.activationScripts.sops-ssh-setup.text = ''
    mkdir -p ${homePrefix}/${owner.name}/.ssh
    chown ${owner.name}:staff ${homePrefix}/${owner.name}/.ssh
    chmod 700 ${homePrefix}/${owner.name}/.ssh
  '';
}
