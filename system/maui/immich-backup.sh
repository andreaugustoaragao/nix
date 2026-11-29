umask 077
[[ $(findmnt -n -o FSTYPE --mountpoint /data) == btrfs ]]
work=/var/lib/immich-backup
scratch=/data/.immich-backup-snapshots
snap=$scratch/capture
stage=$work/capture
install -d -m 0700 "$stage" "$stage/immich"
if [[ ! -e $scratch ]]; then
  btrfs subvolume create "$scratch"
  chmod 0700 "$scratch"
fi
[[ -d $scratch && ! -L $scratch && $(stat -c '%u:%a:%i' "$scratch") == 0:700:256 ]]
cleanup() {
  if mountpoint -q "$stage/immich"; then umount "$stage/immich" || return 1; fi
  if [[ -d $snap ]]; then btrfs subvolume delete "$snap" || return 1; fi
  rm -f "$stage/database.dump" "$stage/manifest.json"
}
cleanup
trap cleanup EXIT
fetch() {
  ssh -F /dev/null -o BatchMode=yes -o IdentitiesOnly=yes -o StrictHostKeyChecking=yes \
    -o "UserKnownHostsFile=$TALA_HOST_KEYS" -o ConnectTimeout=10 -o ServerAliveInterval=30 \
    -i /run/secrets/immich-backup-dump-key immich-dump@192.168.40.10 "$1"
}
cd "$stage"
fetch dump > database.dump
pg_restore --list database.dump > "$work/archive-list"
grep -q ' TABLE DATA public asset ' "$work/archive-list"
fetch inventory > manifest.json
jq -e 'has("active_assets") and has("albums") and (.immich_version|length>0)' manifest.json >/dev/null

# Btrfs snapshots exclude nested subvolumes. Fail before silently omitting any media.
btrfs subvolume list /data | sed -n 's/^.* path //p' > "$work/subvolumes"
if grep -q '^services/immich/' "$work/subvolumes"; then
  echo "Nested subvolume under Immich media requires an explicit snapshot" >&2
  exit 1
fi
if [[ $(stat -c %i /data/services/immich) == 256 ]]; then
  btrfs subvolume snapshot -r /data/services/immich "$snap"
  source=$snap
else
  btrfs subvolume snapshot -r /data "$snap"
  source=$snap/services/immich
fi
[[ -f $source/upload/.immich && -f $source/library/.immich ]]
mount --bind "$source" immich
immich-restic backup --host maui --tag immich --json database.dump manifest.json immich > "$work/backup-output.jsonl"
id=$(jq -ser 'map(select(.message_type=="summary"))|last|.snapshot_id|select(test("^[0-9a-f]{64}$"))' "$work/backup-output.jsonl")
immich-restic cat snapshot "$id" | jq -e '.hostname=="maui" and (.tags|index("immich")!=null)' >/dev/null
cleanup
trap - EXIT
metrics=/var/lib/node_exporter/textfile
tmp=$(mktemp "$metrics/.immich-success.XXXXXXXX")
trap 'rm -f "$tmp"' EXIT
echo "immich_backup_last_success_seconds $(date +%s)" > "$tmp"
chmod 0644 "$tmp"
mv -f "$tmp" "$metrics/immich_backup_success.prom"
echo "Verified Immich recovery point $id"
