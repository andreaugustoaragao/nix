{
  lib,
  owner,
  hostName,
  ...
}:

let
  # Peer pubkeys live under secrets/ssh_pubkeys/*.pub (plaintext —
  # public keys aren't secrets). Each file is one pubkey written by
  # `nix run .#peers-bootstrap` on the corresponding client host. We
  # glob them in here so adding a new client never requires editing
  # this file — the client runs bootstrap, pushes the .pub, every
  # NixOS host picks it up on the next rebuild.
  peersPubkeysDir = ../secrets/ssh_pubkeys;
  peersPubkeys =
    let
      files = builtins.filter (lib.hasSuffix ".pub") (lib.attrNames (builtins.readDir peersPubkeysDir));
    in
    map (f: lib.fileContents (peersPubkeysDir + "/${f}")) files;
in
{
  services.openssh = {
    enable = true;
    openFirewall = hostName != "prl-dev-vm";
    settings = {
      # SECURITY: Disable password authentication - use SSH keys only
      PasswordAuthentication = false;
      KbdInteractiveAuthentication = false;
      PermitRootLogin = "no";
      PubkeyAuthentication = true;

      # Additional SSH hardening
      MaxAuthTries = 3;
      ClientAliveInterval = 300;
      ClientAliveCountMax = 2;
      X11Forwarding = false;
      AllowTcpForwarding = "no";
      AllowStreamLocalForwarding = "no";
      GatewayPorts = "no";
      AllowUsers = [ "${owner.name}" ];
      # Rex Mobile requires standard SHA-256 MACs (mirrors system/workstation-security.nix).
      Macs = lib.mkIf (hostName == "prl-dev-vm") [
        "hmac-sha2-512-etm@openssh.com"
        "hmac-sha2-256-etm@openssh.com"
        "umac-128-etm@openssh.com"
        "hmac-sha2-256"
      ];
    };
    # Use extraConfig to allow authorized_keys from SOPS-managed files
    extraConfig = ''
      AuthorizedKeysFile /etc/ssh/authorized_keys.d/%u /home/${owner.name}/.ssh/authorized_keys /home/${owner.name}/.ssh/id_rsa_personal.pub
    ''
    + lib.optionalString (hostName == "prl-dev-vm") ''
      Match User ${owner.name} Address 192.168.60.2,192.168.60.4
        AllowTcpForwarding local
        AllowStreamLocalForwarding local
    ''
    + lib.optionalString (hostName == "workstation") ''
      Match User ${owner.name} Address 192.168.60.4
        AllowTcpForwarding local
        AllowStreamLocalForwarding local
    '';
  };

  users.users.${owner.name}.openssh.authorizedKeys.keys = [
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAb7TATctV9ege4yZoT8lZpLbvtvFE/TE1B3xFwxgnE4 penguin"
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIECX5xCCeHXtKMa98SL3Z6ZLDVkQdLKD7hcywXNjlWcm andrearag@gmail.com"
  ]
  ++ peersPubkeys
  ++ lib.optionals (hostName == "prl-dev-vm") [
    # Scoped strictly to prl-dev-vm from WireGuard mobile peers (192.168.60.2, 192.168.60.4).
    ''from="192.168.60.2" ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBLezibaL4et8FvlvCtewe9zNsyPjzJt56eII4g1z2xS5EWKE1OOB2cGMKYehBrsSqFYsBxzvqnmebP5ffVMCfHk= rex@iPhone''
    ''from="192.168.60.2" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIB3S8Cx8suwdA9YKKCMbkPeg04tobe3gbAUCEbQk+d+6 herdr-mobile''
    ''from="192.168.60.4" ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBI23XPq2VD14Lhh4THiewXfPkOkHfVyQB5Yqf7z786hqE70fLZtgh4DL2Hlr2KGXZz9q6gpXwhlvAILpuMGCfRg= rex@iPad''
    ''from="192.168.60.4" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHP8mBFjqvz2OGdbCG1T95Y3prZ4ctlibsIrVyGWafor herdr-mobile''
  ]
  ++ lib.optionals (hostName == "workstation") [
    # Scoped strictly to workstation from WireGuard iPad peer (192.168.60.4).
    ''from="192.168.60.4" ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAIbmlzdHAyNTYAAABBBI23XPq2VD14Lhh4THiewXfPkOkHfVyQB5Yqf7z786hqE70fLZtgh4DL2Hlr2KGXZz9q6gpXwhlvAILpuMGCfRg= rex@iPad''
    ''from="192.168.60.4" ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIHP8mBFjqvz2OGdbCG1T95Y3prZ4ctlibsIrVyGWafor herdr-mobile''
  ];
}
