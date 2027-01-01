set -euo pipefail
umask 077

work=/var/lib/tala-backup
stage="$work/stage"
status_file="$work/last-status.json"
metrics_dir=/var/lib/node_exporter/textfile

# shellcheck source=/dev/null
source "$CREDENTIALS_DIRECTORY/tala_backup_env"
export RCLONE_CONFIG="$CREDENTIALS_DIRECTORY/tala_backup_rclone"
# shellcheck disable=SC2154
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY RESTIC_PASSWORD RESTIC_TEKA_REPO RESTIC_R2_REPO
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-auto}"
max_r2_bytes="${MAX_R2_BYTES:-1610612736}"

fleet_token="$(awk -F= '/^NETWATCH_FLEET_TOKEN=/{print $2; exit}' "$CREDENTIALS_DIRECTORY/netwatch_env" | tr -d "\r\n\"' ")"
if [[ -z "$fleet_token" ]]; then
  echo "missing NETWATCH_FLEET_TOKEN in netwatch_env" >&2
  exit 1
fi

install -d -m 0700 "$work" "$stage"
exec 9>"$work/restic.lock"
flock -w 3600 9
if [[ ! -f "$status_file" ]]; then
  printf '{"jobs":{}}\n' > "$status_file"
  chmod 0600 "$status_file"
fi

run_ts="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
overall_rc=0

write_prom() {
  local tmp
  tmp="$(mktemp "$metrics_dir/.tala_backup.XXXXXXXX")"
  {
    printf '# HELP backup_runner_last_ok Locally observed result of host backup job target (1=ok, 0=failed).\n'
    printf '# TYPE backup_runner_last_ok gauge\n'
    printf '# HELP backup_runner_last_success_seconds Unix timestamp of last successful backup run on host.\n'
    printf '# TYPE backup_runner_last_success_seconds gauge\n'
    jq -r '
      .jobs | to_entries[] |
      "backup_runner_last_ok{job=\"\(.value.job)\",target=\"\(.value.target)\",host=\"tala\"} \(if .value.last_ok then 1 else 0 end)\n" +
      (if (.value.last_success_at // "") != "" then
        "backup_runner_last_success_seconds{job=\"\(.value.job)\",target=\"\(.value.target)\",host=\"tala\"} \(.value.last_success_unix // 0)\n"
      else "" end)
    ' "$status_file"
  } > "$tmp"
  chmod 0644 "$tmp"
  mv -f "$tmp" "$metrics_dir/backup_tala.prom"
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
        job: "tala-services",
        target: $target,
        host: "tala",
        last_run_at: $now_iso,
        last_success_at: (if $ok then $now_iso else ($prev.last_success_at // null) end),
        last_success_unix: (if $ok then $now_unix else ($prev.last_success_unix // 0) end),
        last_ok: $ok,
        last_error: $err,
        snapshot_id: (if $snap != "" then $snap else ($prev.snapshot_id // "") end),
        duration_sec: $dur,
        repo_bytes: (if $repo_bytes > 0 then $repo_bytes else ($prev.repo_bytes // 0) end),
        staged_bytes: (if $ok then $staged_bytes else ($prev.staged_bytes // 0) end),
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
  local payload
  payload="$(jq -c '{reporter:"tala", collected_at:$now, jobs:[.jobs[]]}' --arg now "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$status_file")"
  curl -fsS --retry 2 --max-time 15 -X POST \
    "http://127.0.0.1:9400/ingest/backup-status" \
    -H "Authorization: Bearer $fleet_token" \
    -H "Content-Type: application/json" \
    -d "$payload" >/dev/null || echo "warn: failed posting backup status to local netwatch" >&2
}

# shellcheck disable=SC2329
cleanup() {
  rm -rf "$stage"
}
trap cleanup EXIT

rm -rf "$stage"
install -d -m 0700 "$stage" "$stage/authentik"

stage_ok=true
stage_err=""

if ! runuser -u postgres -- pg_dump --format=custom --compress=0 --no-password --dbname=authentik > "$stage/authentik.dump"; then
  stage_ok=false
  stage_err="pg_dump authentik failed"
elif ! pg_restore --list "$stage/authentik.dump" > "$work/pg-list" || ! grep -q ' TABLE DATA public authentik_core_user ' "$work/pg-list"; then
  stage_ok=false
  stage_err="pg_restore --list validation failed (missing authentik_core_user table)"
fi

if [[ "$stage_ok" == true ]]; then
  if ! runuser -u postgres -- pg_dump --format=custom --compress=0 --no-password --dbname=forgejo > "$stage/forgejo.dump"; then
    stage_ok=false
    stage_err="pg_dump forgejo failed"
  elif ! pg_restore --list "$stage/forgejo.dump" > "$work/pg-forgejo-list" \
    || ! grep -Eq ' TABLE( DATA)? public (user|"user") ' "$work/pg-forgejo-list" \
    || ! grep -Eq ' TABLE( DATA)? public repository ' "$work/pg-forgejo-list"; then
    stage_ok=false
    stage_err="pg_restore --list validation failed (missing forgejo user or repository table)"
  fi
fi

if [[ "$stage_ok" == true ]]; then
  install -d -m 0700 "$stage/forgejo" "$stage/forgejo/custom" "$stage/forgejo/data" "$stage/forgejo/repositories"
  if [[ ! -d /var/lib/forgejo/custom || ! -d /var/lib/forgejo/data || ! -d /var/lib/forgejo/repositories ]]; then
    stage_ok=false
    stage_err="forgejo state directories missing under /var/lib/forgejo"
  elif ! rsync -a --delete --exclude='/conf/app.ini' "/var/lib/forgejo/custom/" "$stage/forgejo/custom/" \
    || ! rsync -a --delete --exclude='/indexers/' --exclude='/queues/' --exclude='/sessions/' --exclude='/tmp/' "/var/lib/forgejo/data/" "$stage/forgejo/data/" \
    || ! rsync -a --delete "/var/lib/forgejo/repositories/" "$stage/forgejo/repositories/"; then
    stage_ok=false
    stage_err="rsync /var/lib/forgejo failed"
  fi
fi

if [[ "$stage_ok" == true ]]; then
  for sub in media certs templates; do
    if [[ -d "/var/lib/authentik/$sub" ]]; then
      cp -a "/var/lib/authentik/$sub" "$stage/authentik/$sub"
    fi
  done
  if [[ -f /var/lib/netwatch/state.json ]]; then
    install -d -m 0700 "$stage/netwatch"
    cp -a /var/lib/netwatch/state.json "$stage/netwatch/state.json"
  fi
  nix_build="$(awk -F= '/^BUILD_ID=/{gsub(/"/,"",$2); print $2; exit}' /etc/os-release || echo unknown)"
  jq -n \
    --arg ts "$run_ts" \
    --arg nixos "$nix_build" \
    --arg authentik "${AUTHENTIK_VERSION:-pinned}" \
    --arg forgejo "${FORGEJO_VERSION:-pinned}" \
    --arg pg "$(pg_dump --version 2>/dev/null | head -n1 || echo unknown)" \
    '{host:"tala", created_at:$ts, nixos_build:$nixos, authentik_version:$authentik, forgejo_version:$forgejo, pg_dump:$pg}' > "$stage/manifest.json"
fi

if [[ "$stage_ok" != true ]]; then
  update_job_status "teka" "teka" false "$stage_err" "" 0 0 0
  update_job_status "r2" "r2" false "$stage_err" "" 0 0 0
  write_prom
  push_netwatch_status
  echo "$stage_err" >&2
  exit 1
fi

staged_bytes="$(du -sb "$stage" | awk '{print $1}')"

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

  local prev_staged=0 delta_bytes=0 dump_bytes=0 est_added="$staged_bytes"
  prev_staged="$(jq -r '.jobs.r2.staged_bytes // 0' "$status_file" 2>/dev/null || echo 0)"
  if [[ ! "$prev_staged" =~ ^[0-9]+$ ]]; then
    prev_staged=0
  fi
  if (( staged_bytes > prev_staged )); then
    delta_bytes=$(( staged_bytes - prev_staged ))
  fi
  dump_bytes="$(stat -c %s "$stage/authentik.dump" "$stage/forgejo.dump" 2>/dev/null | awk '{s+=$1} END {print s+0}')"
  if [[ ! "$dump_bytes" =~ ^[0-9]+$ ]]; then
    dump_bytes=0
  fi
  if (( cur_bytes > 0 && prev_staged > 0 )); then
    est_added=$(( delta_bytes + dump_bytes / 5 + 33554432 ))
  fi

  if [[ "$tgt" == "r2" ]] && (( cur_bytes >= max_r2_bytes || cur_bytes + est_added > max_r2_bytes )); then
    t1="$(date +%s)"
    dur=$((t1 - t0))
    update_job_status "$tgt" "$tgt" false "R2 circuit breaker tripped: existing=${cur_bytes} + est_added=${est_added} (staged=${staged_bytes}) > cap=${max_r2_bytes}" "" "$dur" "$cur_bytes" "$staged_bytes"
    overall_rc=1
    return
  fi

  if ! (cd "$stage" && RESTIC_REPOSITORY="$repo" restic "${extra[@]}" backup --pack-size 32 --compression auto --host tala --tag tala-services --json . > "$work/${tgt}-bak.jsonl" 2>"$work/${tgt}.err"); then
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
