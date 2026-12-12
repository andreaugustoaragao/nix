{
  config,
  lib,
  owner,
  isPersonalRole,
  isPersonalServer,
  ...
}:

{
  config = lib.mkMerge [
    (lib.mkIf (isPersonalRole || isPersonalServer) {
      assertions = [
        {
          assertion = !(config.hardware.parallels.enable or false);
          message = "Personal hosts must not enable Parallels Tools' automatic host sharing.";
        }
        {
          assertion = config.security.pki.certificateFiles == [ ];
          message = "Personal and personal-server hosts must never import corporate or MITM CAs.";
        }
        {
          assertion = lib.all (
            name:
            !(builtins.elem name [
              "ssh_key_github_work"
              "ssh_pubkey_github_work"
              "ssh_passphrase_work"
              "gpg_key_work"
              "gpg_passphrase_work"
              "litellm_api_key"
              "litellm_base_url"
              "git_email_work"
              "vault_email_work"
            ])
          ) (builtins.attrNames config.sops.secrets);
          message = "Personal and personal-server hosts must not decrypt work credentials.";
        }
      ];
    })
    (lib.mkIf isPersonalRole {
      users.mutableUsers = lib.mkDefault true;
      services.timesyncd.enable = true;

      assertions = [
        {
          assertion = !config.services.k3s.enable && !config.virtualisation.docker.enable;
          message = "Personal hosts must not run rootful Docker or work Kubernetes clusters.";
        }
        {
          assertion = !(builtins.elem "docker" config.users.users.${owner.name}.extraGroups);
          message = "Personal user must not belong to the rootful docker group.";
        }
      ];
    })
  ];
}
