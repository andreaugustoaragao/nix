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
  enabled = vaultCheckpointActive && vaultSyncRole == "primary";
  notesDir = "${config.home.homeDirectory}/projects/work/notes";
  stateDir = "${config.xdg.stateHome}/vault-confidential-backup";
  passwordFile = "${config.xdg.configHome}/vault-confidential-backup/restic-password";
  remoteDriveMount = "/Users/aragao/Library/CloudStorage/GoogleDrive-aragao@avaya.com/My Drive";
  resticRepo = "sftp:mac-work:${remoteDriveMount}/fulcrum-vault-confidential-restic";

  alertHelpers = ''
    STATE_DIR="${stateDir}"
    mkdir -p "$STATE_DIR"
    chmod 700 "$STATE_DIR"

    alert_once() {
      local op="$1" key="$2" title="$3" body="$4"
      local stamp_file="$STATE_DIR/alert-$op"
      local fp="$key"
      local now
      now="$(date +%s)"
      if [ -f "$stamp_file" ] && [ ! -L "$stamp_file" ]; then
        local prev_fp prev_ts
        read -r prev_fp prev_ts < "$stamp_file" || true
        if [ "$prev_fp" = "$fp" ] && [ -n "''${prev_ts:-}" ] && [ $((now - prev_ts)) -lt 86400 ]; then
          return 0
        fi
      fi
      ${pkgs.libnotify}/bin/notify-send --urgency=critical --app-name="Vault Backup" -- "$title" "$body" || true
      printf '%s %s\n' "$fp" "$now" > "$stamp_file.tmp"
      chmod 600 "$stamp_file.tmp"
      mv -f "$stamp_file.tmp" "$stamp_file"
    }

    clear_alert() {
      rm -f "$STATE_DIR/alert-$1"
    }

    require_private_file() {
      local f="$1" label="$2" op="$3"
      if [ ! -f "$f" ] || [ -L "$f" ] || [ ! -r "$f" ]; then
        echo "Fatal: $label ($f) is missing, symlinked, or unreadable" >&2
        alert_once "$op" "missing-$label" "Vault Confidential Backup Failed" "Required $label credential is missing or unreadable (inspect journalctl)."
        exit 1
      fi
      local mode
      mode="$(stat -c '%a' "$f")"
      if [ "$mode" != "600" ] && [ "$mode" != "400" ]; then
        echo "Fatal: $label ($f) has permissive mode $mode (expected 600 or 400)" >&2
        alert_once "$op" "perm-$label" "Vault Confidential Backup Failed" "Credential $label has unsafe file permissions (inspect journalctl)."
        exit 1
      fi
      local content
      content="$(tr -d '[:space:]' < "$f")"
      if [ -z "$content" ] || [ "$content" = "placeholder" ]; then
        echo "Fatal: $label ($f) is empty or placeholder" >&2
        alert_once "$op" "empty-$label" "Vault Confidential Backup Failed" "Credential $label is empty or placeholder (inspect journalctl)."
        exit 1
      fi
    }
  '';

  backupScript = pkgs.writeShellScript "vault-confidential-backup" ''
    set -euo pipefail
    umask 077
    ${alertHelpers}

    exec 9>"$STATE_DIR/restic.lock"
    if ! ${pkgs.util-linux}/bin/flock -n 9; then
      echo "vault-confidential-backup: lock held by active backup/prune run; skipping"
      exit 0
    fi

    require_private_file "${passwordFile}" "restic-password" "backup"

    if ! ${pkgs.openssh}/bin/ssh -o BatchMode=yes -o ConnectTimeout=10 mac-work \
      "test -d '${remoteDriveMount}' && test -d '${remoteDriveMount}/fulcrum-vault-confidential-restic'"; then
      echo "Fatal: corporate Google Drive restic target on mac-work is unreachable or unmounted" >&2
      alert_once "backup" "remote-unmounted" "Vault Confidential Backup Failed" "Corporate Google Drive backup target on mac-work is unreachable or unmounted."
      exit 1
    fi

    export RESTIC_REPOSITORY="${resticRepo}"
    export RESTIC_PASSWORD_FILE="${passwordFile}"

    targets=()
    for rel in inbox/calls attachments/transcripts; do
      if [ -e "${notesDir}/$rel" ] || [ -L "${notesDir}/$rel" ]; then
        if [ -L "${notesDir}/$rel" ] || [ ! -d "${notesDir}/$rel" ]; then
          echo "Fatal: refusing symlink or non-directory backup target $rel" >&2
          alert_once "backup" "bad-target" "Vault Confidential Backup Failed" "A confidential backup target directory is invalid (inspect journalctl)."
          exit 1
        fi
        targets+=("$rel")
      fi
    done

    if [ "''${#targets[@]}" -eq 0 ]; then
      echo "vault-confidential-backup: no local-only transcript directories present"
      clear_alert "backup"
      exit 0
    fi

    cd "${notesDir}"
    if ! ${pkgs.restic}/bin/restic \
      -o "sftp.args=-o BatchMode=yes -o ConnectTimeout=10" \
      backup \
      --host "${hostName}" \
      --tag vault-confidential \
      --compression auto \
      "''${targets[@]}"; then
      alert_once "backup" "restic-backup" "Vault Confidential Backup Failed" "Encrypted backup to corporate Google Drive failed (inspect journalctl --user -u vault-confidential-backup)."
      exit 1
    fi
    clear_alert "backup"
  '';

  checkScript = pkgs.writeShellScript "vault-confidential-backup-check" ''
    set -euo pipefail
    umask 077
    ${alertHelpers}

    exec 9>"$STATE_DIR/restic.lock"
    if ! ${pkgs.util-linux}/bin/flock -w 300 9; then
      echo "vault-confidential-backup-check: could not acquire lock within 300s" >&2
      alert_once "check" "lock-timeout" "Vault Confidential Backup Check Delayed" "Weekly check timed out waiting for backup lock."
      exit 1
    fi

    require_private_file "${passwordFile}" "restic-password" "check"

    if ! ${pkgs.openssh}/bin/ssh -o BatchMode=yes -o ConnectTimeout=10 mac-work \
      "test -d '${remoteDriveMount}' && test -d '${remoteDriveMount}/fulcrum-vault-confidential-restic'"; then
      echo "Fatal: corporate Google Drive restic target on mac-work is unreachable or unmounted" >&2
      alert_once "check" "remote-unmounted" "Vault Confidential Backup Check Failed" "Corporate Google Drive backup target on mac-work is unreachable or unmounted."
      exit 1
    fi

    export RESTIC_REPOSITORY="${resticRepo}"
    export RESTIC_PASSWORD_FILE="${passwordFile}"

    if ! ${pkgs.restic}/bin/restic \
      -o "sftp.args=-o BatchMode=yes -o ConnectTimeout=10" \
      forget \
      --host "${hostName}" \
      --tag vault-confidential \
      --keep-daily 14 \
      --keep-weekly 8 \
      --keep-monthly 12 \
      --prune; then
      alert_once "check" "restic-prune" "Vault Confidential Backup Prune Failed" "Weekly retention prune failed (inspect journalctl --user -u vault-confidential-backup-check)."
      exit 1
    fi

    if ! ${pkgs.restic}/bin/restic \
      -o "sftp.args=-o BatchMode=yes -o ConnectTimeout=10" \
      check --read-data-subset=1/7; then
      alert_once "check" "restic-check" "Vault Confidential Backup Integrity Check Failed" "Restic integrity check failed (inspect journalctl --user -u vault-confidential-backup-check)."
      exit 1
    fi
    clear_alert "check"
  '';
in
lib.mkIf enabled {
  systemd.user.services.vault-confidential-backup = {
    Unit = {
      Description = "Encrypted restic backup of local-only Vault Call Transcripts to corporate Google Drive via mac-work SFTP";
      After = [ "network-online.target" ];
      Wants = [ "network-online.target" ];
    };
    Service = {
      Type = "oneshot";
      UMask = "0077";
      Environment = [
        "PATH=${pkgs.restic}/bin:${pkgs.openssh}/bin:${pkgs.coreutils}/bin:${pkgs.util-linux}/bin:${pkgs.libnotify}/bin"
      ];
      ExecStart = "${backupScript}";
    };
  };

  systemd.user.timers.vault-confidential-backup = {
    Unit = {
      Description = "Run encrypted Vault confidential backup every 6 hours";
      Requires = [ "vault-confidential-backup.service" ];
    };
    Timer = {
      OnCalendar = "*-*-* 00/6:15:00";
      Persistent = true;
      RandomizedDelaySec = "5m";
    };
    Install = {
      WantedBy = [ "timers.target" ];
    };
  };

  systemd.user.services.vault-confidential-backup-check = {
    Unit = {
      Description = "Weekly retention prune and integrity check for encrypted Vault confidential backup";
      After = [ "network-online.target" ];
      Wants = [ "network-online.target" ];
    };
    Service = {
      Type = "oneshot";
      UMask = "0077";
      Environment = [
        "PATH=${pkgs.restic}/bin:${pkgs.openssh}/bin:${pkgs.coreutils}/bin:${pkgs.util-linux}/bin:${pkgs.libnotify}/bin"
      ];
      ExecStart = "${checkScript}";
    };
  };

  systemd.user.timers.vault-confidential-backup-check = {
    Unit = {
      Description = "Run weekly retention prune and check for Vault confidential backup";
      Requires = [ "vault-confidential-backup-check.service" ];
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
