{
  config,
  hostName,
  lib,
  pkgs,
  vaultSyncRole ? "none",
  vaultCheckpointActive ? false,
  ...
}:

let
  homeDir = config.home.homeDirectory;
  sshAuthSock = "${homeDir}/.ssh/agent.sock";
  vaultCheckpointPkg = pkgs.callPackage ../../pkgs/vault-checkpoint.nix { };
  vaultCheckpointBin = lib.getExe vaultCheckpointPkg;
  enabled = vaultCheckpointActive && vaultSyncRole == "secondary";

  pullScript = pkgs.writeShellScript "vault-pull-darwin" ''
    set -eu
    umask 077
    LOG="$HOME/Library/Logs/vault-pull.log"
    mkdir -p "$(dirname "$LOG")"

    if [ ! -d "$HOME/projects/work/notes/.git" ]; then
      printf '[%s] notes repository not cloned yet; skipping pull\n' "$(date '+%Y-%m-%d %H:%M:%S')"
      exit 0
    fi

    exec ${vaultCheckpointBin} pull \
      --repo "$HOME/projects/work/notes" \
      --host "${hostName}"
  '';
in
{
  launchd.agents.vault-pull = lib.mkIf enabled {
    enable = true;
    config = {
      Label = "org.nix-home.vault-pull";
      ProgramArguments = [ "${pullScript}" ];
      StartInterval = 900;
      RunAtLoad = true;
      EnvironmentVariables = {
        SSH_AUTH_SOCK = sshAuthSock;
        VAULT_CHECKPOINT_GIT = "${pkgs.git}/bin/git";
        GIT_SSH_COMMAND = "ssh -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes -o BatchMode=yes -i ${homeDir}/.ssh/id_rsa_work";
        PATH = "${config.home.profileDirectory}/bin:/run/current-system/sw/bin:${pkgs.git}/bin:${pkgs.git-lfs}/bin:/usr/bin:/bin:/usr/sbin:/sbin";
      };
      StandardOutPath = "${homeDir}/Library/Logs/vault-pull.log";
      StandardErrorPath = "${homeDir}/Library/Logs/vault-pull.log";
    };
  };
}
