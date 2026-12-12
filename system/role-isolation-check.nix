{
  pkgs,
  nixosConfigurations,
  darwinConfigurations,
}:
let
  inherit (pkgs) lib;
  ws = nixosConfigurations.workstation.config;
  wsPersonalHome = ws.home-manager.users.aragao;
  wsWorkHome = ws.home-manager.users.aragao-work;
  prlVm = nixosConfigurations.prl-dev-vm.config;
  vmwVm = nixosConfigurations.vmw-dev-vm.config;
  macWork = darwinConfigurations.mac-work.config;
  tala = nixosConfigurations.tala.config;
  maui = nixosConfigurations.maui.config;
  worker = nixosConfigurations.workstation-worker.config;
  gcpAgent = nixosConfigurations.gcp-aragao-agent-wk.config;
  wsK8s = nixosConfigurations.workstation-k8s-vm.config;
  prlK8s = nixosConfigurations.prl-k8s-vm.config;

  wsFw = ws.networking.firewall.extraCommands;
  wsNat = ws.networking.nat.extraCommands;
  mauiFw = maui.networking.firewall.extraCommands;
  talaFw = tala.networking.firewall.extraCommands;
  hasPackage = home: pname: builtins.any (pkg: (pkg.pname or "") == pname) home.home.packages;
  forbiddenPersonalSecrets = [
    "ssh_key_github_personal"
    "ssh_pubkey_github_personal"
    "ssh_passphrase_personal"
    "gpg_key_personal"
    "gpg_passphrase_personal"
    "open_ai_key"
    "anthropic_api_key"
    "matrix/bot_token"
    "matrix/alert_room_id"
  ];
  forbiddenWorkSecrets = [
    "ssh_key_github_work"
    "ssh_pubkey_github_work"
    "ssh_passphrase_work"
    "gpg_key_work"
    "gpg_passphrase_work"
    "litellm_api_key"
    "litellm_base_url"
    "git_email_work"
    "vault_email_work"
  ];
in
# Dual-role workstation user isolation
assert lib.assertMsg (
  ws.users.users.aragao.uid == 1000
) "workstation personal user must be UID 1000.";
assert lib.assertMsg (
  ws.users.users.aragao-work.uid == 1001
) "workstation work user must be UID 1001.";
assert lib.assertMsg (
  ws.users.users.aragao.homeMode == "0700"
) "workstation personal home must be 0700.";
assert lib.assertMsg (
  ws.users.users.aragao-work.homeMode == "0700"
) "workstation work home must be 0700.";
assert lib.assertMsg (
  !(builtins.elem "wheel" ws.users.users.aragao-work.extraGroups)
  && !(builtins.elem "docker" ws.users.users.aragao-work.extraGroups)
  && !(builtins.elem "vault-access" ws.users.users.aragao-work.extraGroups)
) "workstation work user must remain unprivileged.";
assert lib.assertMsg (
  !(builtins.elem "docker" ws.users.users.aragao.extraGroups)
) "workstation personal user must not hold rootful docker membership.";
assert lib.assertMsg (
  ws.security.pki.certificateFiles == [ ]
) "workstation must not install corporate MITM CAs globally.";
assert lib.assertMsg (
  !(ws.services.howdy.enable or false)
  && !wsPersonalHome.my.noctalia.allowEmptyPassword
  && !wsWorkHome.my.noctalia.allowEmptyPassword
) "workstation must disable Howdy and allow_empty_password.";

# SOPS secret ownership split on workstation
assert lib.assertMsg (
  ws.sops.secrets.ssh_key_github_personal.owner == "aragao"
  && ws.sops.secrets.ssh_key_github_work.owner == "aragao-work"
  && ws.sops.secrets.litellm_api_key.owner == "aragao-work"
  && ws.sops.secrets.ssh_key_netadmin.owner == "aragao"
  && ws.sops.secrets."cursor-bridge/key".owner == "aragao-work"
) "workstation SOPS secrets must map strictly to their owning UID.";

# Cross-UID CDP, Fulcrum loopback, SNAT, and homelab firewall isolation
assert lib.assertMsg (
  lib.hasInfix "-m owner --uid-owner 1001 -j work-uid-out" wsFw
  && lib.hasInfix "-o lo -d 127.0.0.1 -p tcp --dport 9332 -j REJECT" wsFw
  && lib.hasInfix "-m owner --uid-owner 1000 -j personal-uid-out" wsFw
  && lib.hasInfix "-o lo -d 127.0.0.1 -p tcp -m multiport --dports 3100,3102,9331,9334 -j REJECT" wsFw
  && lib.hasInfix "-A work-uid-out -d 192.168.50.0/24 -j DROP" wsFw
  && lib.hasInfix "-A work-uid-out -d 192.168.100.0/24 -j DROP" wsFw
  && lib.hasInfix "-A work-uid-out -d 192.168.40.3/32 -p tcp --dport 443 -j RETURN" wsFw
  && lib.hasInfix "-A work-uid-out -d 192.168.40.0/24 -j DROP" wsFw
  && lib.hasInfix "-A work-tap-fwd -d 192.168.40.0/24 -j DROP" wsFw
  && lib.hasInfix "-m owner --uid-owner 1001 -j SNAT --to-source 192.168.10.76" wsNat
) "workstation must isolate UID 1000/1001 loopback CDP/Fulcrum ports, SNAT, and homelab routing.";

# Home context isolation on dual workstation
assert lib.assertMsg (
  wsPersonalHome.my.role.isPersonal
  && !wsPersonalHome.my.role.isWork
  && wsWorkHome.my.role.isWork
  && !wsWorkHome.my.role.isPersonal
) "workstation Home Manager contexts must be cleanly separated.";
assert lib.assertMsg (
  !(wsPersonalHome.systemd.user.services ? fulcrum)
  && !(wsPersonalHome.systemd.user.services ? shared-vault-v2)
  && !(wsPersonalHome.systemd.user.services ? notes-sync)
  && !(wsPersonalHome.systemd.user.services ? cursor-bridge)
  && wsPersonalHome.systemd.user.services ? local-llm
  && wsWorkHome.systemd.user.services ? fulcrum
  && wsWorkHome.systemd.user.services ? shared-vault-v2
  && wsWorkHome.systemd.user.services ? notes-sync
  && wsWorkHome.systemd.user.services ? cursor-bridge
  && !(wsWorkHome.systemd.user.services ? local-llm)
) "workstation personal/work user services must stay isolated.";
assert lib.assertMsg (
  !(wsPersonalHome.systemd.user.services ? agent-browser-accounts)
  && wsPersonalHome.systemd.user.services ? agent-browser-development
  && wsWorkHome.systemd.user.services ? agent-browser-accounts
  && wsWorkHome.systemd.user.services ? agent-browser-development
  && !(hasPackage wsPersonalHome "gws")
  && hasPackage wsWorkHome "gws"
) "workstation personal context must omit agent-browser-accounts and gws.";

# Work hosts must never hold personal or Matrix alert secrets
assert lib.assertMsg (lib.all
  (hostCfg: lib.all (k: !(hostCfg.sops.secrets ? ${k})) forbiddenPersonalSecrets)
  [
    prlVm
    vmwVm
    macWork
  ]
) "Work desktop hosts must never declare personal or Matrix secrets.";
assert lib.assertMsg (
  !(macWork.launchd.daemons ? darwin-auto-upgrade)
) "mac-work must not enable unattended darwin-auto-upgrade.";

# Personal servers must never authorize work SSH keys or trust global SSH ingress
assert lib.assertMsg (
  lib.all (k: !(tala.sops.secrets ? ${k})) forbiddenWorkSecrets
  && lib.all (k: !(maui.sops.secrets ? ${k})) forbiddenWorkSecrets
  && lib.all (
    k: !(lib.hasInfix "aragao@avaya.com" k)
  ) tala.users.users.aragao.openssh.authorizedKeys.keys
  && lib.all (
    k: !(lib.hasInfix "aragao@avaya.com" k)
  ) maui.users.users.adm.openssh.authorizedKeys.keys
  && !(builtins.elem 22 maui.networking.firewall.allowedTCPPorts)
  && !(builtins.elem 22 tala.networking.firewall.allowedTCPPorts)
  && lib.hasInfix "-s 192.168.10.75/32 -p tcp --dport 22" mauiFw
  && lib.hasInfix "-s 192.168.10.75/32 -p tcp --dport 22" talaFw
  && tala.system.autoUpgrade.enable
  && maui.system.autoUpgrade.enable
  && !ws.system.autoUpgrade.enable
  && !prlVm.system.autoUpgrade.enable
) "Personal servers must drop work SSH keys, CIDR-scope SSH port 22, and own autoUpgrade.";

# Work-server hardening invariants
assert lib.assertMsg (
  builtins.elem "hidepid=2" worker.boot.specialFileSystems."/proc".options
  && builtins.elem "hidepid=2" gcpAgent.boot.specialFileSystems."/proc".options
  && builtins.elem "hidepid=2" maui.boot.specialFileSystems."/proc".options
  && worker.security.protectKernelImage
  && !(worker.sops.secrets ? ssh_key_github_personal)
  && !(worker.sops.secrets ? gpg_key_personal)
  && gcpAgent.security.sudo.wheelNeedsPassword
  && !gcpAgent.virtualisation.docker.enable
  && gcpAgent.virtualisation.docker.rootless.enable
  && !(builtins.elem "@wheel" gcpAgent.nix.settings.trusted-users)
  && wsK8s.my.kubernetes.network.clientNetworks == [ "172.30.75.1/32" ]
  && lib.all (
    k: !(lib.hasInfix "andrearag@gmail.com" k)
  ) prlK8s.users.users.aragao.openssh.authorizedKeys.keys
) "Work servers must enforce security-base, least-privilege sudo/docker, and strict SSH/k8s ACLs.";
pkgs.runCommand "check-role-isolation" { } ''
  touch "$out"
''
