{
  lib,
  hostName,
  pkgs,
  ...
}:

{
  # Auth stack temporarily skipped — sops secrets in secrets.yaml are
  # still placeholders ("TBD"). authelia crash-loops on the fake
  # jwt_private_key and ACME can't issue without a real Cloudflare
  # token. Re-enable each module once its secret values are real.
  imports = [
    ./pua.nix
    ./netwatch.nix
    ./backup.nix
    ./authentik.nix
    ./forgejo.nix
    ./immich.nix
    ./immich-dump.nix
    ./immich-oidc.nix
    ./logging.nix
    ./monitoring.nix
    # ./acme.nix
    # ./caddy.nix
    # ./lldap.nix
    # ./authelia.nix
  ];

  services.faragao-netwatch.enable = lib.mkIf (hostName == "tala") true;
  services.faragao-pua = lib.mkIf (hostName == "tala") {
    enable = true;
    palpo = true;
    package = pkgs.callPackage ../../pkgs/pua/package.nix { };
    secretsFile = ../../secrets/pua.yaml;
  };
  services.faragao-authentik.enable = lib.mkIf (hostName == "tala") true;
  services.faragao-logging.enable = lib.mkIf (hostName == "tala") true;

  systemd.services.systemd-time-wait-sync = lib.mkIf (hostName == "tala") {
    enable = true;
    serviceConfig.TimeoutStartSec = "45s";
  };
  networking.interfaces.enp1s0.wakeOnLan.enable = lib.mkIf (hostName == "tala") true;
}
