{ pkgs }:
pkgs.writeShellScript "fulcrum-work-intake-canary-fixture" ''
  set -eu
  canary_dir="''${1:?canary_dir required}"
  rec_started="$(${pkgs.coreutils}/bin/date -u -d '10 minutes ago' +%Y-%m-%dT%H:%M:%SZ)"
  rec_ended="$(${pkgs.coreutils}/bin/date -u -d '9 minutes ago' +%Y-%m-%dT%H:%M:%SZ)"
  rec_month="$(${pkgs.coreutils}/bin/date -u +%Y-%m)"
  rec_dir="$canary_dir/recordings/$(${pkgs.coreutils}/bin/date -u +%Y%m%d-%H%M%S)-canary"
  inbox_calls_dir="$canary_dir/vault/inbox/calls/$rec_month"
  ${pkgs.coreutils}/bin/mkdir -p "$canary_dir/vault/people" "$inbox_calls_dir" "$canary_dir/state" "$rec_dir"
  printf '# TODO\n' > "$canary_dir/vault/TODO.md"
  printf '# Initiatives\n' > "$canary_dir/vault/INITIATIVES.md"
  printf '# Bookmarks\n' > "$canary_dir/vault/BOOKMARKS.md"
  rec_body='Speaker A: Canary recording verified for promotion activation.'
  rec_sha="$(printf '%s\n' "$rec_body" | ${pkgs.coreutils}/bin/sha256sum | ${pkgs.coreutils}/bin/cut -d' ' -f1)"
  printf -- '---\nkind: call-transcript\nsource: record-call\nrecording_id: "canary-rec-1"\nrevision: 1\nstarted_at: "%s"\nended_at: "%s"\ntimezone: "America/Denver"\nduration_ms: 60000\nstatus: ready\ncoverage_complete: true\naccepted_minor_gaps: false\nmissing_summary: ""\ndiarized: true\ntranscript_sha256: "%s"\nreplaces_sha256: null\nspeech_turns: 1\nlocal_recording_path: "%s"\n---\n%s\n' \
    "$rec_started" "$rec_ended" "$rec_sha" "$rec_dir" "$rec_body" \
    > "$inbox_calls_dir/$(${pkgs.coreutils}/bin/date -u +%Y-%m-%d-%H%M)-call-canary01.md"
''
