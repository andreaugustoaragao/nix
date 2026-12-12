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
assert lib.assertMsg (rejects "work user must remain unprivileged" (
  { lib, ... }: { users.users.aragao-work.extraGroups = lib.mkAfter [ "wheel" ]; }
)) "Granting wheel to the workstation work user must stay rejected.";
assert lib.assertMsg (rejects "corporate MITM CAs globally" (
  { lib, ... }: { security.pki.certificateFiles = lib.mkAfter [ ../certs/proxy-root.pem ]; }
)) "System-wide corporate CAs on the dual workstation must stay rejected.";
assert lib.assertMsg (rejects "allow_empty_password" (
  { lib, ... }: { home-manager.users.aragao.my.noctalia.allowEmptyPassword = lib.mkForce true; }
)) "Re-enabling allow_empty_password on the workstation must stay rejected.";
pkgs.runCommand "check-workstation-security" { } ''
  touch "$out"
''
