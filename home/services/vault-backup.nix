{
  config,
  hostName,
  lib,
  pkgs,
  ...
}:

let
  notesDir = "${config.home.homeDirectory}/projects/work/notes";
  fulcrumStateRoot = "${config.xdg.dataHome}/fulcrum-v2";
  stateDir = "${config.xdg.stateHome}/vault-backup";
  stageDir = "${stateDir}/snapshot-stage";
  # Reuse the existing encrypted restic repository & password provisioned for mac-work SFTP.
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
      local now
      now="$(date +%s)"
      if [ -f "$stamp_file" ] && [ ! -L "$stamp_file" ]; then
        local prev_fp="" prev_ts=""
        read -r prev_fp prev_ts < "$stamp_file" || true
        if [ "$prev_fp" = "$key" ] && [ -n "$prev_ts" ] && [ $((now - prev_ts)) -lt 86400 ]; then
          return 0
        fi
      fi
      notify-send --urgency=critical --app-name="Vault Backup" -- "$title" "$body" || true
      printf '%s %s\n' "$key" "$now" > "$stamp_file.tmp"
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
        alert_once "$op" "missing-$label" "Vault Backup Failed" "Required $label credential is missing or unreadable (inspect journalctl)."
        exit 1
      fi
      local mode
      mode="$(stat -c '%a' "$f")"
      if [ "$mode" != "600" ] && [ "$mode" != "400" ]; then
        echo "Fatal: $label ($f) has permissive mode $mode (expected 600 or 400)" >&2
        alert_once "$op" "perm-$label" "Vault Backup Failed" "Credential $label has unsafe file permissions (inspect journalctl)."
        exit 1
      fi
      local content
      content="$(tr -d '[:space:]' < "$f")"
      if [ -z "$content" ] || [ "$content" = "placeholder" ]; then
        echo "Fatal: $label ($f) is empty or placeholder" >&2
        alert_once "$op" "empty-$label" "Vault Backup Failed" "Credential $label is empty or placeholder (inspect journalctl)."
        exit 1
      fi
    }

    check_remote_repo() {
      local op="$1"
      if ! ssh -o BatchMode=yes -o ConnectTimeout=10 mac-work \
        "test -d '${remoteDriveMount}' && test -d '${remoteDriveMount}/fulcrum-vault-confidential-restic'"; then
        echo "Fatal: corporate Google Drive restic target on mac-work is unreachable or unmounted" >&2
        alert_once "$op" "remote-unmounted" "Vault Backup Failed" "Corporate Google Drive backup target on mac-work is unreachable or unmounted."
        exit 1
      fi
    }
  '';

  backupApp = pkgs.writeShellApplication {
    name = "vault-backup";
    runtimeInputs = with pkgs; [
      coreutils
      findutils
      libnotify
      openssh
      restic
      sqlite
      util-linux
    ];
    text = ''
      umask 077
      ${alertHelpers}

      exec 9>"$STATE_DIR/restic.lock"
      if ! flock -n 9; then
        echo "vault-backup: lock held by active backup/prune run; skipping"
        exit 0
      fi

      require_private_file "${passwordFile}" "restic-password" "backup"
      check_remote_repo "backup"

      if [ -L "${notesDir}" ] || [ ! -d "${notesDir}" ]; then
        echo "Fatal: vault directory ${notesDir} is missing, symlinked, or not a directory" >&2
        alert_once "backup" "bad-vault" "Vault Backup Failed" "Vault directory is missing or invalid (inspect journalctl)."
        exit 1
      fi

      STAGE_DIR="${stageDir}"
      rm -rf "$STAGE_DIR"
      trap 'rm -rf "$STAGE_DIR"' EXIT
      mkdir -p "$STAGE_DIR/sqlite"
      chmod 700 "$STAGE_DIR" "$STAGE_DIR/sqlite"

      snapshot_sqlite() {
        local src="$1"
        local group="$2"
        if [ -L "$src" ] || [ ! -f "$src" ]; then
          return 0
        fi
        local dest_dir="$STAGE_DIR/sqlite/$group"
        local name
        name="$(basename "$src")"
        mkdir -p "$dest_dir"
        chmod 700 "$dest_dir"
        if ! sqlite3 -bail -cmd ".timeout 10000" "$src" ".backup '$dest_dir/$name'"; then
          echo "Fatal: SQLite online backup failed for $src" >&2
          alert_once "backup" "sqlite-$group-$name" "Vault Backup Failed" "SQLite snapshot failed for $group/$name (inspect journalctl)."
          exit 1
        fi
      }

      for db in "${fulcrumStateRoot}/app/app.db" "${fulcrumStateRoot}/app/pi-durable.db"; do
        snapshot_sqlite "$db" "app"
      done

      for sub in ai-task-scheduler work-intake; do
        sub_dir="${fulcrumStateRoot}/$sub"
        if [ -d "$sub_dir" ] && [ ! -L "$sub_dir" ]; then
          while IFS= read -r -d "" db_file; do
            snapshot_sqlite "$db_file" "$sub"
          done < <(find "$sub_dir" -maxdepth 2 -type f -name '*.db' -print0 | sort -z)
        fi
      done

      targets=("${notesDir}")
      for rel in config attachments workspace-attachments; do
        p="${fulcrumStateRoot}/app/$rel"
        if [ -e "$p" ] && [ ! -L "$p" ] && [ -d "$p" ]; then
          targets+=("$p")
        fi
      done
      if [ -d "$STAGE_DIR/sqlite" ] && [ -n "$(find "$STAGE_DIR/sqlite" -type f -print -quit)" ]; then
        targets+=("$STAGE_DIR/sqlite")
      fi

      export RESTIC_REPOSITORY="${resticRepo}"
      export RESTIC_PASSWORD_FILE="${passwordFile}"

      if ! restic \
        -o "sftp.args=-o BatchMode=yes -o ConnectTimeout=10" \
        backup \
        --host "${hostName}" \
        --tag vault-backup \
        --compression auto \
        --exclude "${notesDir}/.git" \
        --exclude "${notesDir}/.audit" \
        --exclude "${notesDir}/.fulcrum" \
        --exclude "${notesDir}/*.db" \
        --exclude "${notesDir}/*.db-wal" \
        --exclude "${notesDir}/*.db-shm" \
        --exclude "${notesDir}/**/*.db" \
        --exclude "${notesDir}/**/*.db-wal" \
        --exclude "${notesDir}/**/*.db-shm" \
        --exclude "${notesDir}/*.tmp" \
        --exclude "${notesDir}/**/*.tmp" \
        --exclude "${notesDir}/.fulcrum-write-*.tmp" \
        --exclude "${notesDir}/**/.fulcrum-write-*.tmp" \
        "''${targets[@]}"; then
        alert_once "backup" "restic-backup" "Vault Backup Failed" "Encrypted backup to corporate Google Drive failed (inspect journalctl --user -u vault-backup)."
        exit 1
      fi
      clear_alert "backup"
    '';
  };

  checkApp = pkgs.writeShellApplication {
    name = "vault-backup-check";
    runtimeInputs = with pkgs; [
      coreutils
      libnotify
      openssh
      restic
      util-linux
    ];
    text = ''
      umask 077
      ${alertHelpers}

      exec 9>"$STATE_DIR/restic.lock"
      if ! flock -w 300 9; then
        echo "vault-backup-check: could not acquire lock within 300s" >&2
        alert_once "check" "lock-timeout" "Vault Backup Check Delayed" "Weekly check timed out waiting for backup lock."
        exit 1
      fi

      require_private_file "${passwordFile}" "restic-password" "check"
      check_remote_repo "check"

      export RESTIC_REPOSITORY="${resticRepo}"
      export RESTIC_PASSWORD_FILE="${passwordFile}"

      if ! restic \
        -o "sftp.args=-o BatchMode=yes -o ConnectTimeout=10" \
        forget \
        --host "${hostName}" \
        --tag vault-backup \
        --keep-hourly 24 \
        --keep-daily 14 \
        --keep-weekly 8 \
        --keep-monthly 12 \
        --prune; then
        alert_once "check" "restic-prune" "Vault Backup Prune Failed" "Weekly retention prune failed (inspect journalctl --user -u vault-backup-check)."
        exit 1
      fi

      if ! restic \
        -o "sftp.args=-o BatchMode=yes -o ConnectTimeout=10" \
        check --read-data-subset=1/7; then
        alert_once "check" "restic-check" "Vault Backup Integrity Check Failed" "Restic integrity check failed (inspect journalctl --user -u vault-backup-check)."
        exit 1
      fi
      clear_alert "check"
    '';
  };
in
{
  systemd.user.services.vault-backup = {
    Unit = {
      Description = "Encrypted hourly restic backup of Vault Directory and Fulcrum durable state to corporate Google Drive via mac-work SFTP";
      After = [ "network-online.target" ];
      Wants = [ "network-online.target" ];
    };
    Service = {
      Type = "oneshot";
      UMask = "0077";
      ExecStart = lib.getExe backupApp;
    };
  };

  systemd.user.timers.vault-backup = {
    Unit = {
      Description = "Run encrypted Vault and Fulcrum state backup hourly";
      Requires = [ "vault-backup.service" ];
    };
    Timer = {
      OnCalendar = "hourly";
      Persistent = true;
      RandomizedDelaySec = "5m";
    };
    Install = {
      WantedBy = [ "timers.target" ];
    };
  };

  systemd.user.services.vault-backup-check = {
    Unit = {
      Description = "Weekly retention prune and integrity check for encrypted Vault and Fulcrum state backup";
      After = [ "network-online.target" ];
      Wants = [ "network-online.target" ];
    };
    Service = {
      Type = "oneshot";
      UMask = "0077";
      ExecStart = lib.getExe checkApp;
    };
  };

  systemd.user.timers.vault-backup-check = {
    Unit = {
      Description = "Run weekly retention prune and check for Vault and Fulcrum state backup";
      Requires = [ "vault-backup-check.service" ];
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
