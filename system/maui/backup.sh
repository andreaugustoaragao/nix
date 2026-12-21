set -euo pipefail
umask 077

work=/var/lib/maui-backup
status_file="$work/last-status.json"
metrics_dir=/var/lib/node_exporter/textfile
curr=/data/backups/services-current
snaps_dir=/data/backups/snapshots

# shellcheck source=/dev/null
source "$CREDENTIALS_DIRECTORY/maui_backup_env"
export RCLONE_CONFIG="$CREDENTIALS_DIRECTORY/maui_backup_rclone"
# shellcheck disable=SC2154
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY RESTIC_PASSWORD RESTIC_TEKA_REPO RESTIC_R2_REPO
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-auto}"
max_r2_bytes="${MAX_R2_BYTES:-6442450944}"

fleet_token="$(awk -F= '/^NETWATCH_FLEET_TOKEN=/{print $2; exit}' "$CREDENTIALS_DIRECTORY/fleet_env" | tr -d "\r\n\"' ")"
if [[ -z "$fleet_token" ]]; then
  echo "missing NETWATCH_FLEET_TOKEN in fleet_env" >&2
  exit 1
fi

install -d -m 0700 "$work"
exec 9>"$work/restic.lock"
flock -w 3600 9
if [[ ! -f "$status_file" ]]; then
  printf '{"jobs":{}}\n' > "$status_file"
  chmod 0600 "$status_file"
fi

run_ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
overall_rc=0
matrix_stopped=0
oauth_stopped=0
matrix_unit=continuwuity.service
if [[ "${PALPO_LIVE:-false}" == true ]]; then
  matrix_unit=palpo.service
fi

ensure_matrix_up() {
  if [[ "$matrix_stopped" == "1" ]]; then
    systemctl start "$matrix_unit" || true
    matrix_stopped=0
  fi
  if [[ "$oauth_stopped" == "1" ]]; then
    systemctl start matrix-authentication-service.service || true
    oauth_stopped=0
  fi
}
trap ensure_matrix_up EXIT

write_prom() {
  local snap_count=0
  if [[ -d "$snaps_dir" ]]; then
    snap_count="$(find "$snaps_dir" -mindepth 1 -maxdepth 1 -type d -name '20*' | wc -l | awk '{print $1}')"
  fi
  local tmp
  tmp="$(mktemp "$metrics_dir/.maui_backup.XXXXXXXX")"
  {
    printf '# HELP backup_runner_last_ok Locally observed result of host backup job target (1=ok, 0=failed).\n'
    printf '# TYPE backup_runner_last_ok gauge\n'
    printf '# HELP backup_runner_last_success_seconds Unix timestamp of last successful backup run on host.\n'
    printf '# TYPE backup_runner_last_success_seconds gauge\n'
    printf '# HELP maui_backup_btrfs_snapshots Count of retained local read-only Btrfs service backup snapshots.\n'
    printf '# TYPE maui_backup_btrfs_snapshots gauge\n'
    jq -r '
      .jobs | to_entries[] |
      "backup_runner_last_ok{job=\"\(.value.job)\",target=\"\(.value.target)\",host=\"maui\"} \(if .value.last_ok then 1 else 0 end)\n" +
      (if (.value.last_success_at // "") != "" then
        "backup_runner_last_success_seconds{job=\"\(.value.job)\",target=\"\(.value.target)\",host=\"maui\"} \(.value.last_success_unix // 0)\n"
      else "" end)
    ' "$status_file"
    printf 'maui_backup_btrfs_snapshots %s\n' "$snap_count"
  } > "$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$metrics_dir/backup_maui.prom"
}

update_job_status() {
  local key="$1" target="$2" ok="$3" err_msg="$4" snap_id="$5" dur="$6" repo_bytes="$7" staged_bytes="$8"
  local now_iso now_unix tmp
  now_iso="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  now_unix="$(date -u +%s)"
  tmp="$(mktemp "$work/.status.XXXXXXXX")"
  jq \
    --arg key "$key" \
    --arg target "$target" \
    --argjson ok "$ok" \
    --arg err "$err_msg" \
    --arg snap "$snap_id" \
    --argjson dur "$dur" \
    --argjson repo_bytes "$repo_bytes" \
    --argjson staged_bytes "$staged_bytes" \
    --arg now_iso "$now_iso" \
    --argjson now_unix "$now_unix" '
    .jobs[$key] = (
      (.jobs[$key] // {}) as $prev |
      {
        job: "maui-services",
        target: $target,
        host: "maui",
        last_run_at: $now_iso,
        last_success_at: (if $ok then $now_iso else ($prev.last_success_at // null) end),
        last_success_unix: (if $ok then $now_unix else ($prev.last_success_unix // 0) end),
        last_ok: $ok,
        last_error: $err,
        snapshot_id: (if $snap != "" then $snap else ($prev.snapshot_id // "") end),
        duration_sec: $dur,
        repo_bytes: (if $repo_bytes > 0 then $repo_bytes else ($prev.repo_bytes // 0) end),
        staged_bytes: $staged_bytes,
        max_age_hours: 36,
        last_verify_at: ($prev.last_verify_at // null),
        last_verify_ok: ($prev.last_verify_ok // false),
        last_verify_err: ($prev.last_verify_err // "")
      }
      | with_entries(select(.value != null))
    )
  ' "$status_file" > "$tmp"
  chmod 0600 "$tmp"
  mv -f "$tmp" "$status_file"
}

push_netwatch_status() {
  local app_file="$work/appliances-manifest.json"
  if ! rclone cat teka:infra-backups/appliances-manifest.json > "$app_file" 2>/dev/null || ! jq -e '.appliances | length > 0' "$app_file" >/dev/null 2>&1; then
    printf '{"jobs":[],"appliances":[]}\n' > "$app_file"
  fi
  local payload
  payload="$(jq -cs --arg now "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '
    .[0] as $local |
    .[1] as $app |
    {
      reporter: "maui",
      collected_at: $now,
      jobs: ([$local.jobs[]] + ($app.jobs // [])),
      appliances: ($app.appliances // [])
    }
  ' "$status_file" "$app_file")"
  curl -fsS --retry 2 --max-time 15 -X POST \
    "http://192.168.40.10:9400/ingest/backup-status" \
    -H "Authorization: Bearer $fleet_token" \
    -H "Content-Type: application/json" \
    -d "$payload" >/dev/null || echo "warn: failed posting backup status to tala netwatch" >&2
}

stage_err=""
stage_data() {
  if [[ "$(findmnt -n -o FSTYPE --mountpoint /data)" != "btrfs" ]]; then
    stage_err="/data is not mounted as btrfs"
    return 1
  fi
  install -d -m 0755 /data/backups
  install -d -m 0700 "$snaps_dir"
  if [[ ! -e "$curr" ]]; then
    btrfs subvolume create "$curr"
    chmod 0700 "$curr"
  fi
  if [[ "$(stat -c '%u:%a:%i' "$curr")" != "0:700:256" ]]; then
    stage_err="$curr must be root-owned mode 0700 Btrfs subvolume (inode 256)"
    return 1
  fi

  if btrfs subvolume list /data | sed -n 's/^.* path //p' | grep -q '^services/matrix/'; then
    stage_err="unexpected nested subvolume under /data/services/matrix"
    return 1
  fi

  # Vaultwarden consistent SQLite backup + attachments/keys (excluding cache/tmp)
  rm -rf "$curr/vaultwarden.new"
  install -d -m 0700 "$curr/vaultwarden.new"
  if [[ -d /var/lib/bitwarden_rs ]]; then
    rsync -a --exclude='/db.sqlite3*' --exclude='/icon_cache*' --exclude='/tmp*' /var/lib/bitwarden_rs/ "$curr/vaultwarden.new/"
    if [[ -f /var/lib/bitwarden_rs/db.sqlite3 ]]; then
      sqlite3 /var/lib/bitwarden_rs/db.sqlite3 ".timeout 10000" ".backup '$curr/vaultwarden.new/db.sqlite3'"
      if [[ "$(sqlite3 "$curr/vaultwarden.new/db.sqlite3" "PRAGMA integrity_check;")" != "ok" ]]; then
        stage_err="vaultwarden db.sqlite3 integrity_check failed"
        return 1
      fi
    fi
  fi
  rm -rf "$curr/vaultwarden"
  mv "$curr/vaultwarden.new" "$curr/vaultwarden"

  # Grafana consistent SQLite backup
  rm -rf "$curr/grafana.new"
  install -d -m 0700 "$curr/grafana.new"
  if [[ -f /var/lib/grafana/data/grafana.db ]]; then
    sqlite3 /var/lib/grafana/data/grafana.db ".timeout 10000" ".backup '$curr/grafana.new/grafana.db'"
    if [[ "$(sqlite3 "$curr/grafana.new/grafana.db" "PRAGMA integrity_check;")" != "ok" ]]; then
      stage_err="grafana.db integrity_check failed"
      return 1
    fi
  fi
  rm -rf "$curr/grafana"
  mv "$curr/grafana.new" "$curr/grafana"

  # Matrix Ops state
  rm -rf "$curr/matrix-ops.new"
  install -d -m 0700 "$curr/matrix-ops.new"
  if [[ -d /var/lib/matrix-ops ]]; then
    cp -a /var/lib/matrix-ops/. "$curr/matrix-ops.new/"
  fi
  rm -rf "$curr/matrix-ops"
  mv "$curr/matrix-ops.new" "$curr/matrix-ops"

  # Keep the previous capture until the new backend has restarted and passed readiness.
  local capture="$curr/matrix"
  if [[ "$matrix_unit" == palpo.service ]]; then
    capture="$curr/palpo"
  fi
  rm -rf "$capture.new"
  if [[ "${MATRIX_OAUTH:-false}" == true ]]; then
    oauth_stopped=1
    systemctl stop matrix-authentication-service.service || return 1
  fi
  matrix_stopped=1
  if ! systemctl stop "$matrix_unit"; then
    stage_err="could not quiesce $matrix_unit"
    return 1
  fi
  if [[ "$matrix_unit" == palpo.service ]]; then
    if ! install -d -m 0700 "$capture.new" ||
       ! runuser -u palpo -- pg_dump --format=custom --no-owner --no-acl palpo > "$capture.new/palpo.dump" ||
       ! pg_restore --list "$capture.new/palpo.dump" >/dev/null ||
       ! cp -a --reflink=always /data/services/palpo "$capture.new/files"; then
      stage_err="Palpo SQL or media capture failed"
      ensure_matrix_up
      return 1
    fi
    if [[ "$oauth_stopped" == "1" ]] && {
      ! runuser -u matrixauth -- pg_dump --format=custom --no-owner --no-acl matrixauth > "$capture.new/matrixauth.dump" ||
      ! pg_restore --list "$capture.new/matrixauth.dump" >/dev/null
    }; then
      stage_err="Matrix OAuth capture failed"
      ensure_matrix_up
      return 1
    fi
  elif ! cp -a --reflink=always /data/services/matrix "$capture.new"; then
    stage_err="cp -a --reflink=always /data/services/matrix failed"
    ensure_matrix_up
    return 1
  fi
  systemctl start "$matrix_unit" || return 1
  matrix_stopped=0
  if [[ "$oauth_stopped" == "1" ]]; then
    systemctl start matrix-authentication-service.service || return 1
    oauth_stopped=0
  fi

  local ready=0
  for _ in $(seq 1 20); do
    if curl -fsS --max-time 5 http://127.0.0.1:6167/_matrix/client/versions >/dev/null 2>&1 &&
       { [[ "${MATRIX_OAUTH:-false}" != true ]] || curl -fsS --max-time 5 http://127.0.0.1:6170/.well-known/openid-configuration >/dev/null; }; then
      ready=1
      break
    fi
    sleep 1
  done
  if [[ "$ready" != "1" ]]; then
    stage_err="$matrix_unit did not become healthy within 20s after Btrfs CoW capture"
    return 1
  fi
  rm -rf "$capture"
  mv "$capture.new" "$capture" || return 1

  local nix_build
  nix_build="$(awk -F= '/^BUILD_ID=/{gsub(/"/,"",$2); print $2; exit}' /etc/os-release || echo unknown)"
  jq -n \
    --arg ts "$run_ts" \
    --arg nixos "$nix_build" \
    --arg vw "${VW_VERSION:-pinned}" \
    --arg backend "$matrix_unit" \
    --arg matrix "${MATRIX_VERSION:-pinned}" \
    --arg grafana "${GRAFANA_VERSION:-pinned}" \
    '{host:"maui", created_at:$ts, nixos_build:$nixos, vaultwarden_version:$vw, grafana_version:$grafana, sqlite_integrity_ok:true} + (if $backend == "palpo.service" then {palpo_version:$matrix} else {continuwuity_version:$matrix} end)' > "$curr/manifest.json"
  chmod 0600 "$curr/manifest.json"
}

if ! stage_data; then
  rm -rf "$curr/vaultwarden.new" "$curr/grafana.new" "$curr/matrix-ops.new" "$curr/matrix.new" "$curr/palpo.new" 2>/dev/null || true
  update_job_status "teka" "teka" false "${stage_err:-staging failed}" "" 0 0 0
  update_job_status "r2" "r2" false "${stage_err:-staging failed}" "" 0 0 0
  write_prom
  push_netwatch_status
  echo "${stage_err:-staging failed}" >&2
  exit 1
fi

snap_tag="$(date -u +%Y%m%dT%H%M%SZ)"
snap_dir="$snaps_dir/$snap_tag"
if [[ -e "$snap_dir" ]]; then
  snap_dir="$snaps_dir/${snap_tag}-$$"
fi
btrfs subvolume snapshot -r "$curr" "$snap_dir"
if [[ "$(btrfs property get -ts "$snap_dir" ro)" != "ro=true" ]]; then
  echo "snapshot $snap_dir is not read-only" >&2
  exit 1
fi

# Retain newest 14 daily local read-only Btrfs snapshots on maui.
mapfile -t old_snaps < <(find "$snaps_dir" -mindepth 1 -maxdepth 1 -type d -name '20*' | sort | head -n -14 || true)
for s in "${old_snaps[@]}"; do
  [[ -n "$s" ]] && btrfs subvolume delete "$s" >/dev/null
done

staged_bytes="$(du -sb "$snap_dir" | awk '{print $1}')"

run_target() {
  local tgt="$1" repo="$2" extra=()
  if [[ "$tgt" == "r2" ]]; then
    extra=(-o s3.connections=4)
  fi
  local t0 t1 dur snap_id="" repo_bytes=0
  t0="$(date +%s)"

  if ! RESTIC_REPOSITORY="$repo" restic "${extra[@]}" cat config >/dev/null 2>&1; then
    if ! RESTIC_REPOSITORY="$repo" restic "${extra[@]}" init >/dev/null 2>"$work/${tgt}.err"; then
      t1="$(date +%s)"
      dur=$((t1 - t0))
      update_job_status "$tgt" "$tgt" false "init failed: $(head -c 250 "$work/${tgt}.err" | tr '\n' ' ')" "" "$dur" 0 "$staged_bytes"
      overall_rc=1
      return
    fi
  fi

  local cur_bytes=0
  cur_bytes="$(RESTIC_REPOSITORY="$repo" restic "${extra[@]}" stats --mode raw-data --json 2>/dev/null | jq -r '.total_size // 0' || echo 0)"
  if [[ ! "$cur_bytes" =~ ^[0-9]+$ ]]; then
    cur_bytes=0
  fi

  if [[ "$tgt" == "r2" ]] && (( cur_bytes + staged_bytes > max_r2_bytes )); then
    t1="$(date +%s)"
    dur=$((t1 - t0))
    update_job_status "$tgt" "$tgt" false "R2 circuit breaker tripped: existing=${cur_bytes} + staged=${staged_bytes} > cap=${max_r2_bytes}" "" "$dur" "$cur_bytes" "$staged_bytes"
    overall_rc=1
    return
  fi

  if ! (cd "$snap_dir" && RESTIC_REPOSITORY="$repo" restic "${extra[@]}" backup --pack-size 32 --compression auto --host maui --tag maui-services --json . > "$work/${tgt}-bak.jsonl" 2>"$work/${tgt}.err"); then
    t1="$(date +%s)"
    dur=$((t1 - t0))
    update_job_status "$tgt" "$tgt" false "backup failed: $(head -c 250 "$work/${tgt}.err" | tr '\n' ' ')" "" "$dur" "$cur_bytes" "$staged_bytes"
    overall_rc=1
    return
  fi

  snap_id="$(jq -ser 'map(select(.message_type=="summary"))|last|.snapshot_id|select(test("^[0-9a-f]{8,64}$"))' "$work/${tgt}-bak.jsonl" || true)"
  if [[ -z "$snap_id" ]] || ! RESTIC_REPOSITORY="$repo" restic "${extra[@]}" cat snapshot "$snap_id" >/dev/null 2>&1; then
    t1="$(date +%s)"
    dur=$((t1 - t0))
    update_job_status "$tgt" "$tgt" false "snapshot summary or metadata check failed" "$snap_id" "$dur" "$cur_bytes" "$staged_bytes"
    overall_rc=1
    return
  fi

  repo_bytes="$(RESTIC_REPOSITORY="$repo" restic "${extra[@]}" stats --mode raw-data --json 2>/dev/null | jq -r '.total_size // 0' || echo 0)"
  if [[ ! "$repo_bytes" =~ ^[0-9]+$ ]]; then
    repo_bytes="$cur_bytes"
  fi

  t1="$(date +%s)"
  dur=$((t1 - t0))
  update_job_status "$tgt" "$tgt" true "" "$snap_id" "$dur" "$repo_bytes" "$staged_bytes"
}

run_target "teka" "$RESTIC_TEKA_REPO"
run_target "r2" "$RESTIC_R2_REPO"

write_prom
push_netwatch_status
exit "$overall_rc"
