set -euo pipefail
umask 077

work=/var/lib/tala-backup
status_file="$work/last-status.json"
install -d -m 0700 "$work"
exec 9>"$work/restic.lock"
flock -w 3600 9

# shellcheck source=/dev/null
source "$CREDENTIALS_DIRECTORY/tala_backup_env"
export RCLONE_CONFIG="$CREDENTIALS_DIRECTORY/tala_backup_rclone"
# shellcheck disable=SC2154
export AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY RESTIC_PASSWORD RESTIC_TEKA_REPO RESTIC_R2_REPO
export AWS_DEFAULT_REGION="${AWS_DEFAULT_REGION:-auto}"

fleet_token="$(awk -F= '/^NETWATCH_FLEET_TOKEN=/{print $2; exit}' "$CREDENTIALS_DIRECTORY/netwatch_env" | tr -d "\r\n\"' ")"
if [[ -z "$fleet_token" ]]; then
  echo "missing NETWATCH_FLEET_TOKEN in netwatch_env" >&2
  exit 1
fi

if [[ ! -f "$status_file" ]]; then
  echo "no last-status.json at $status_file; skipping maintenance" >&2
  exit 0
fi

week="$(date +%V)"
part=$((10#$week % 7 + 1))
overall_rc=0

update_verify_status() {
  local key="$1" target="$2" ok="$3" err_msg="$4" repo_bytes="$5"
  local now_iso tmp
  now_iso="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  tmp="$(mktemp "$work/.status.XXXXXXXX")"
  jq \
    --arg key "$key" \
    --arg target "$target" \
    --argjson ok "$ok" \
    --arg err "$err_msg" \
    --argjson repo_bytes "$repo_bytes" \
    --arg now_iso "$now_iso" '
    .jobs[$key] = (
      (.jobs[$key] // {job:"tala-services",target:$target,host:"tala"}) |
      .last_verify_at = $now_iso |
      .last_verify_ok = $ok |
      .last_verify_err = $err |
      (if $repo_bytes > 0 then .repo_bytes = $repo_bytes else . end)
    )
  ' "$status_file" > "$tmp"
  chmod 0600 "$tmp"
  mv -f "$tmp" "$status_file"
}

run_maint() {
  local tgt="$1" repo="$2" extra=()
  if [[ "$tgt" == "r2" ]]; then
    extra=(-o s3.connections=4)
  fi

  local prev_ok
  prev_ok="$(jq -r --arg k "$tgt" '.jobs[$k].last_ok // false' "$status_file")"
  if [[ "$prev_ok" != "true" ]]; then
    echo "tala-backup-maint: skipping $tgt prune because latest backup last_ok=$prev_ok" >&2
    return
  fi

  if ! RESTIC_REPOSITORY="$repo" restic "${extra[@]}" check --read-data-subset="$part/7" >"$work/${tgt}-check.log" 2>&1; then
    local err_snip
    err_snip="$(tail -c 250 "$work/${tgt}-check.log" | tr '\n' ' ')"
    update_verify_status "$tgt" "$tgt" false "check failed: $err_snip" 0
    overall_rc=1
    return
  fi

  if ! RESTIC_REPOSITORY="$repo" restic "${extra[@]}" forget --host tala --tag tala-services --keep-within 21d --keep-daily 30 --keep-weekly 8 --keep-monthly 12 --prune >"$work/${tgt}-prune.log" 2>&1; then
    local err_snip
    err_snip="$(tail -c 250 "$work/${tgt}-prune.log" | tr '\n' ' ')"
    update_verify_status "$tgt" "$tgt" false "forget/prune failed: $err_snip" 0
    overall_rc=1
    return
  fi

  local repo_bytes=0
  repo_bytes="$(RESTIC_REPOSITORY="$repo" restic "${extra[@]}" stats --mode raw-data --json 2>/dev/null | jq -r '.total_size // 0' || echo 0)"
  if [[ ! "$repo_bytes" =~ ^[0-9]+$ ]]; then
    repo_bytes=0
  fi

  update_verify_status "$tgt" "$tgt" true "" "$repo_bytes"
}

run_maint "teka" "$RESTIC_TEKA_REPO"
run_maint "r2" "$RESTIC_R2_REPO"

payload="$(jq -c '
  {
    reporter: "tala",
    collected_at: $now,
    jobs: [
      .jobs[] | {
        job: .job,
        target: .target,
        host: .host,
        repo_bytes: (.repo_bytes // 0),
        max_age_hours: (.max_age_hours // 36),
        last_verify_at: .last_verify_at,
        last_verify_ok: (.last_verify_ok // false),
        last_verify_err: (.last_verify_err // "")
      }
    ]
  }
' --arg now "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$status_file")"

curl -fsS --retry 2 --max-time 15 -X POST \
  "http://127.0.0.1:9400/ingest/backup-status" \
  -H "Authorization: Bearer $fleet_token" \
  -H "Content-Type: application/json" \
  -d "$payload" >/dev/null || echo "warn: failed posting backup verify status to local netwatch" >&2

exit "$overall_rc"
