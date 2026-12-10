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
  vaultCheckpointPkg = pkgs.callPackage ../../pkgs/vault-checkpoint.nix { };
  vaultCheckpointBin = lib.getExe vaultCheckpointPkg;
  isPrimary = vaultCheckpointActive && vaultSyncRole == "primary";
  isSecondary = vaultCheckpointActive && vaultSyncRole == "secondary";

  commonEnv = [
    "SSH_AUTH_SOCK=%t/ssh-agent"
    "SSH_ASKPASS=${pkgs.kdePackages.ksshaskpass}/bin/ksshaskpass"
    "DISPLAY=:0"
    "QT_QPA_PLATFORM=wayland"
    "GPG_TTY=/dev/null"
    "PINENTRY_USER_DATA=qt"
    "GIT_SSH_COMMAND=\"ssh -o StrictHostKeyChecking=yes -o IdentitiesOnly=yes -o BatchMode=yes -i %h/.ssh/id_rsa_work\""
    "PATH=${config.home.profileDirectory}/bin:/run/current-system/sw/bin:${pkgs.git}/bin:${pkgs.git-lfs}/bin:${pkgs.libnotify}/bin"
    "VAULT_CHECKPOINT_GIT=${pkgs.git}/bin/git"
    "FULCRUM_V2_STATE_DIR=${config.xdg.dataHome}/fulcrum-v2/app"
  ];

  unlockAgents = ''
    WORK_EMAIL_FILE="/run/secrets/git_email_work"
    if [ ! -r "$WORK_EMAIL_FILE" ]; then
      echo "Fatal: $WORK_EMAIL_FILE missing or unreadable; refusing unattributed checkpoint" >&2
      exit 1
    fi
    WORK_EMAIL="$(cat "$WORK_EMAIL_FILE")"
    if [ -z "$WORK_EMAIL" ] || [ "$WORK_EMAIL" = "placeholder" ]; then
      echo "Fatal: $WORK_EMAIL_FILE is empty or placeholder" >&2
      exit 1
    fi
    ssh-add-keys || true
    gpg-add-keys || true
  '';

  waitForGitHubDns = ''
    for _ in $(seq 1 15); do
      if ${lib.getExe' pkgs.getent "getent"} hosts ssh.github.com >/dev/null 2>&1; then
        break
      fi
      sleep 1
    done
  '';
in
{
  systemd.user.services =
    lib.optionalAttrs isPrimary {
      vault-checkpoint-commit = {
        Unit = {
          Description = "Create causal ADR-0024 Vault Checkpoints on primary writer host";
          After = [ "gpg-agent.socket" ];
        };
        Service = {
          Type = "oneshot";
          WorkingDirectory = "%h/projects/work/notes";
          RuntimeDirectory = "vault-checkpoint";
          RuntimeDirectoryMode = "0700";
          RuntimeDirectoryPreserve = "yes";
          UMask = "0077";
          Environment = commonEnv;
          ExecStart = pkgs.writeShellScript "vault-checkpoint-commit" ''
            set -eu
            ${unlockAgents}
            exec ${vaultCheckpointBin} commit \
              --repo "$HOME/projects/work/notes" \
              --events-dir "${config.xdg.dataHome}/fulcrum-v2/app/vault-write-events" \
              --host "${hostName}"
          '';
        };
      };

      vault-checkpoint-push = {
        Unit = {
          Description = "Audit and push primary host Vault Checkpoints to origin/main";
          After = [
            "network-online.target"
            "ssh-agent.service"
          ];
          Wants = [
            "network-online.target"
            "ssh-agent.service"
          ];
        };
        Service = {
          Type = "oneshot";
          WorkingDirectory = "%h/projects/work/notes";
          UMask = "0077";
          Environment = commonEnv;
          ExecStart = pkgs.writeShellScript "vault-checkpoint-push" ''
            set -eu
            ssh-add-keys || true
            ${waitForGitHubDns}
            exec ${vaultCheckpointBin} push \
              --repo "$HOME/projects/work/notes" \
              --host "${hostName}"
          '';
        };
      };

      vault-checkpoint-lfs-prune = {
        Unit = {
          Description = "Prune stale local Git LFS cache objects in Vault Directory under repo lock";
        };
        Service = {
          Type = "oneshot";
          WorkingDirectory = "%h/projects/work/notes";
          UMask = "0077";
          Environment = commonEnv;
          ExecStart = pkgs.writeShellScript "vault-checkpoint-lfs-prune" ''
            set -eu
            exec ${vaultCheckpointBin} lfs-prune \
              --repo "$HOME/projects/work/notes" \
              --host "${hostName}"
          '';
        };
      };
    }
    // lib.optionalAttrs isSecondary {
      vault-pull = {
        Unit = {
          Description = "Pull-only fast-forward sync of Vault Directory from origin/main";
          After = [
            "network-online.target"
            "ssh-agent.service"
          ];
          Wants = [
            "network-online.target"
            "ssh-agent.service"
          ];
        };
        Service = {
          Type = "oneshot";
          WorkingDirectory = "%h/projects/work/notes";
          UMask = "0077";
          Environment = commonEnv;
          ExecStart = pkgs.writeShellScript "vault-pull" ''
            set -eu
            ssh-add-keys || true
            ${waitForGitHubDns}
            exec ${vaultCheckpointBin} pull \
              --repo "$HOME/projects/work/notes" \
              --host "${hostName}"
          '';
        };
      };
    };

  systemd.user.paths = lib.optionalAttrs isPrimary {
    vault-checkpoint-commit = {
      Unit = {
        Description = "Wake vault-checkpoint-commit on Fulcrum substantive batch completion";
      };
      Path = {
        PathModified = "%t/vault-checkpoint/poke";
        Unit = "vault-checkpoint-commit.service";
      };
      Install = {
        WantedBy = [ "default.target" ];
      };
    };
  };

  systemd.user.timers =
    lib.optionalAttrs isPrimary {
      vault-checkpoint-commit = {
        Unit = {
          Description = "Evaluate Vault Checkpoint idle-debounce and brief rollover every 5 minutes";
          Requires = [ "vault-checkpoint-commit.service" ];
        };
        Timer = {
          OnCalendar = "*:0/5";
          Persistent = true;
        };
        Install = {
          WantedBy = [ "timers.target" ];
        };
      };

      vault-checkpoint-push = {
        Unit = {
          Description = "Audit and push Vault Checkpoints to origin/main hourly";
          Requires = [ "vault-checkpoint-push.service" ];
        };
        Timer = {
          OnCalendar = "hourly";
          Persistent = true;
          RandomizedDelaySec = "3m";
        };
        Install = {
          WantedBy = [ "timers.target" ];
        };
      };

      vault-checkpoint-lfs-prune = {
        Unit = {
          Description = "Prune stale local Git LFS cache objects weekly";
          Requires = [ "vault-checkpoint-lfs-prune.service" ];
        };
        Timer = {
          OnCalendar = "weekly";
          Persistent = true;
        };
        Install = {
          WantedBy = [ "timers.target" ];
        };
      };
    }
    // lib.optionalAttrs isSecondary {
      vault-pull = {
        Unit = {
          Description = "Pull-only fast-forward sync of Vault Directory every 15 minutes";
          Requires = [ "vault-pull.service" ];
        };
        Timer = {
          OnCalendar = "*:0/15";
          Persistent = true;
          RandomizedDelaySec = "2m";
        };
        Install = {
          WantedBy = [ "timers.target" ];
        };
      };
    };
}
