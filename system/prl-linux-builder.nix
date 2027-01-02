{
  config,
  lib,
  pkgs,
  hostName,
  ...
}:

# Hardened untrusted remote Nix builder endpoint on prl-dev-vm for mac-work.
#
#   - Dedicated `nix-ssh` account via `nix.sshServe` (`trusted = false`,
#     forced `nix-daemon --stdio` command — never grants an interactive shell
#     and never puts the interactive `aragao` user in `trusted-users`).
#   - Manages prl-dev-vm's existing Nix store signing key at
#     `/var/lib/workstation-build-client/cache.sec` (zero key rotation), pinned
#     via `secrets/prl-builder/prl-dev-vm-cache.pub`, to sign built outputs
#     returned to mac-work.
#   - Trusts mac-work's builder-client signing public key so mac-work can copy
#     local source trees (e.g. during `nix flake check`) into this store
#     without needing `trusted = true`.

let
  stateDirectory = "/var/lib/workstation-build-client";
  secretKey = "${stateDirectory}/cache.sec";
  serverCachePub = ../secrets/prl-builder/prl-dev-vm-cache.pub;
  clientSshPub = ../secrets/prl-builder/mac-work-ssh.pub;
  clientCachePub = ../secrets/prl-builder/mac-work-cache.pub;
  ready =
    builtins.pathExists clientSshPub
    && builtins.pathExists clientCachePub
    && builtins.pathExists serverCachePub;
  initialise = pkgs.writeShellApplication {
    name = "prl-linux-builder-initialise";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.inetutils
      config.nix.package
    ];
    text = ''
      umask 077
      test "$(id -u)" = 0
      machine="$(hostname)"
      test "$machine" = "prl-dev-vm"
      test ! -L "${stateDirectory}"
      test ! -L "${secretKey}"
      install -d -o root -g root -m 0700 "${stateDirectory}"
      if [ ! -s "${secretKey}" ]; then
        nix --extra-experimental-features nix-command key generate-secret \
          --key-name "prl-dev-vm-build-client-1" > "${secretKey}.new"
        mv "${secretKey}.new" "${secretKey}"
      fi
      test "$(stat -c %u "${secretKey}")" = 0
      chmod 0600 "${secretKey}"
      nix --extra-experimental-features nix-command key convert-secret-to-public < "${secretKey}"
    '';
  };
in
{
  config = lib.mkIf (hostName == "prl-dev-vm" && ready) {
    system.activationScripts.prlLinuxBuilderIdentity = ''
      public_key=$(${lib.getExe initialise})
      if [ "$public_key" != ${lib.escapeShellArg (lib.trim (lib.fileContents serverCachePub))} ]; then
        echo 'prl-dev-vm Linux builder signing identity differs from its pinned public key; restore or rotate it explicitly.' >&2
        exit 1
      fi
    '';

    systemd.services.prl-linux-builder-sign = {
      description = "Sign existing Nix paths for the untrusted remote builder";
      wantedBy = [ "multi-user.target" ];
      after = [ "nix-daemon.service" ];
      requires = [ "nix-daemon.service" ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        UMask = "0077";
        TimeoutStartSec = "15min";
        Nice = 10;
        CPUWeight = 50;
        IOWeight = 50;
      };
      script = ''
        set -eu
        public_key=$(${config.nix.package}/bin/nix key convert-secret-to-public < ${secretKey})
        if [ ! -e ${stateDirectory}/initial-store-signed ] \
          || [ "$(${pkgs.coreutils}/bin/cat ${stateDirectory}/initial-store-signed)" != "$public_key" ]; then
          ${config.nix.package}/bin/nix store sign --all --key-file ${secretKey}
          printf '%s\n' "$public_key" > ${stateDirectory}/initial-store-signed
        fi
      '';
    };

    nix = {
      settings = {
        secret-key-files = [ secretKey ];
        trusted-public-keys = [ (lib.trim (lib.fileContents clientCachePub)) ];
      };
      sshServe = {
        enable = true;
        write = true;
        trusted = false;
        protocol = "ssh-ng";
        keys = [ (lib.trim (lib.fileContents clientSshPub)) ];
      };
    };

    services.openssh.settings.AllowUsers = lib.mkAfter [ "nix-ssh" ];
  };
}
