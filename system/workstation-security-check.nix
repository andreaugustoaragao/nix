{ pkgs, workstation }:
let
  inherit (pkgs) lib;
  failures =
    module:
    let
      cfg = (workstation.extendModules { modules = [ module ]; }).config;
    in
    map (item: item.message) (builtins.filter (item: !item.assertion) cfg.assertions);
  rejects = fragment: module: lib.any (lib.hasInfix fragment) (failures module);
in
assert lib.assertMsg (rejects "passwordless rules are prohibited" (
  { lib, ... }: {
    security.sudo.extraConfig = lib.mkAfter "\naragao ALL=(ALL) NOPASSWD: /run/current-system/sw/bin/nixos-rebuild\n";
  }
)) "The original passwordless activation bypass must stay rejected.";
assert lib.assertMsg (rejects "authenticated operator" (
  { lib, ... }: {
    system.autoUpgrade.enable = lib.mkForce true;
  }
)) "Unattended workstation activation must stay rejected.";
assert lib.assertMsg (rejects "must not control the rootful socket" (
  { lib, ... }: {
    users.users.aragao.extraGroups = lib.mkAfter [ "docker" ];
  }
)) "Rootful Docker membership must stay rejected.";
assert lib.assertMsg (rejects "host K3s must be disabled" (
  { lib, ... }: {
    services.k3s.enable = lib.mkForce true;
  }
)) "The desktop and guest must not both run Kubernetes.";
assert lib.assertMsg (rejects "must use the unprivileged daemon" (
  { lib, ... }: { virtualisation.docker.enable = lib.mkForce true; }
)) "Rootful Docker must stay disabled on the workstation.";
assert lib.assertMsg (rejects "security.wrappers.pkexec" (
  { lib, ... }: { security.polkit.enablePkexecWrapper = lib.mkForce false; }
)) "Disabling the setuid pkexec wrapper on the workstation must stay rejected.";
assert lib.assertMsg (rejects "wifi_env_workstation backed by secrets/netadmin.yaml" (
  { lib, ... }:
  {
    networking.wireless.secretsFile = lib.mkForce "/run/secrets/wifi_env";
  }
)) "Pointing workstation faragao_mgmt back at shared wifi_env must stay rejected.";
assert lib.assertMsg (rejects "secrets/work.yaml" (_: {
  sops.secrets.litellm_api_key = { };
})) "Provisioning corporate litellm_api_key on workstation must stay rejected.";
assert lib.assertMsg (rejects "secrets/work.yaml" (_: {
  sops.secrets.unexpected_work_secret.sopsFile = ../secrets/work.yaml;
})) "Referencing secrets/work.yaml on workstation must stay rejected.";
pkgs.runCommand "check-workstation-security" { } ''
  touch "$out"
''
