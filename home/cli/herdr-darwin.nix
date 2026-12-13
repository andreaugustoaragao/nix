{
  lib,
  pkgs,
  ...
}:

# macOS Herdr client wiring: deterministically registers the Parallels dev VM
# (`prl-dev-vm`) as a remote machine in `herdr-core` (`hc`) over the existing
# SSH alias (`home/cli/ssh-config.nix`). Counterpart to `home/cli/rex-darwin.nix`.
let
  hcBin = "${pkgs.callPackage ../../pkgs/herdr-core.nix { }}/bin/hc";
  jqBin = lib.getExe pkgs.jq;
  timeoutBin = "${pkgs.coreutils}/bin/timeout";
in
{
  # Runs after `materializeSshConfig` so `~/.ssh/config` has the `prl-dev-vm`
  # alias ready. Skips immediately when already registered, and bounds the SSH
  # handshake with `timeout 15` so a powered-off VM never stalls activation.
  home.activation.herdrMachinesDarwin =
    lib.hm.dag.entryAfter [ "writeBoundary" "materializeSshConfig" ]
      ''
        if ! "${hcBin}" machine ls --json 2>/dev/null \
          | "${jqBin}" -e 'any(.machines[]?; .name == "prl-dev-vm" or .target == "prl-dev-vm")' >/dev/null 2>&1; then
          $DRY_RUN_CMD "${timeoutBin}" 15 "${hcBin}" machine add prl-dev-vm --name prl-dev-vm >/dev/null 2>&1 || true
        fi
      '';
}
