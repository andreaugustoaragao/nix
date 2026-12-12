{
  lib,
  owner,
  workUser,
  isPersonalRole,
  isPersonalServer,
  isWorkRole,
  isDualWorkstation,
  isCloudAgent,
  ...
}:

let
  personalKeys = [
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAb7TATctV9ege4yZoT8lZpLbvtvFE/TE1B3xFwxgnE4 penguin"
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIECX5xCCeHXtKMa98SL3Z6ZLDVkQdLKD7hcywXNjlWcm andrearag@gmail.com"
  ];
  workPeerKeys = [
    (lib.fileContents ../secrets/ssh_pubkeys/mac-work_peers.pub)
  ];
  allowUsers =
    if isDualWorkstation then
      [
        owner.name
        workUser
      ]
    else
      [ owner.name ];
in
{
  services.openssh = {
    enable = true;
    openFirewall = false;
    settings = {
      PasswordAuthentication = false;
      KbdInteractiveAuthentication = false;
      PermitRootLogin = "no";
      PubkeyAuthentication = true;

      MaxAuthTries = 3;
      ClientAliveInterval = 300;
      ClientAliveCountMax = 2;
      X11Forwarding = false;
      AllowTcpForwarding = "no";
      AllowStreamLocalForwarding = "no";
      GatewayPorts = "no";
      AllowUsers = allowUsers;
    };
    extraConfig = ''
      AuthorizedKeysFile /etc/ssh/authorized_keys.d/%u /home/%u/.ssh/authorized_keys
    '';
  };

  users.users = {
    ${owner.name}.openssh.authorizedKeys.keys =
      lib.optionals (isPersonalRole || isPersonalServer || isDualWorkstation) personalKeys
      ++ lib.optionals (isWorkRole || isCloudAgent) workPeerKeys;
  }
  // lib.optionalAttrs isDualWorkstation {
    ${workUser}.openssh.authorizedKeys.keys = workPeerKeys;
  };
}
