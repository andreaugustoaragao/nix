{
  lib,
  stdenv,
  writeShellApplication,
  coreutils,
  diffutils,
  gawk,
  git,
  gnugrep,
  jq,
  nix,
  procps,
  git-pre-push-guard,
}:

writeShellApplication {
  name = "ship-tyler";

  runtimeInputs = [
    coreutils
    diffutils
    gawk
    git
    gnugrep
    jq
    nix
    git-pre-push-guard
  ]
  ++ lib.optionals stdenv.hostPlatform.isLinux [
    procps
  ];

  text = ''
    export GIT_OPTIONAL_LOCKS=0

    DRY_RUN=0
    TYLER_DIR="''${HOME}/projects/personal/tyler"
    NIX_DIR="''${HOME}/projects/personal/nix"
    SUDO_FILE=""
    VAULT_PW_FILE=""
    HOST="workstation"
    SUDO_AUTHENTICATED=0

    cleanup() {
      if (( SUDO_AUTHENTICATED )); then
        sudo -k 2>/dev/null || true
      fi
    }
    trap cleanup EXIT

    usage() {
      cat <<'EOF'
    Usage: ship-tyler [OPTIONS]

    Automate the end-to-end Tyler -> Nix -> NixOS workstation ship workflow:
      0. Preflight BEFORE any push: strict 0600/0400 + owner + non-symlink checks on
         secret files, NoNewPrivs == 0, sudo password + ticket persistence validation,
         clean main branch on both tyler and nix (including flake.lock), and nix HEAD == origin/main.
      1. Verify Tyler against main^{tree} (only if unstamped) and push main.
      2. Update nix flake input `tyler`, assert flake.lock matches the exact verified
         tyler main rev, commit `flake.lock` (if changed), run full `nix-flake-check`
         via `git-pre-push-guard --write-stamp --expect-tree`, build workstation toplevel,
         verify `tmp.mount` parity and unit equality, and ONLY THEN push nix main.
      3. Activate the prebuilt toplevel using `sudo -k` and `sudo -S -p "" -v < "$SUDO_FILE"`
         followed by `sudo -n ... </dev/null` (preventing password leakage to child stdin).
      4. Safely recycle ONLY `automation-personal` (never `work`/`personal`/`tyler-mcp`),
         respawn via `tyler-vault-ctl --profile automation-personal --auto-spawn status`,
         and verify a strictly new PID with `--background --app-id=tyler-automation-host`.
      5. Run read-only smoke checks against `tern-agent-interact-mcp` with proper MCP
         handshake (`initialize` -> `notifications/initialized` -> `tools/call`), including
         `decide_action` refusal using a synthetic non-existent `request_id` and `decision: "deny"`.

    Options:
      --dry-run                Print planned actions without mutating git, NixOS, or processes
      --tyler-dir <path>       Path to tyler repo (default: ~/projects/personal/tyler)
      --nix-dir <path>         Path to nix repo (default: ~/projects/personal/nix)
      --sudo-file <path>       Path to 0600/0400 file with sudo password (never logged)
      --vault-pw-file <path>   Optional path to 0600/0400 file with Agent Vault password (never logged)
      --host <name>            NixOS host configuration to switch (default: workstation)
      -h, --help               Show this help
    EOF
    }

    log() {
      printf '[ship-tyler] %s\n' "$*" >&2
    }

    die() {
      printf '[ship-tyler] ERROR: %s\n' "$*" >&2
      exit 1
    }

    run_cmd() {
      if (( DRY_RUN )); then
        printf '[ship-tyler][dry-run] ' >&2
        printf '%q ' "$@" >&2
        printf '\n' >&2
        return 0
      fi
      "$@"
    }

    validate_secret_file() {
      local label="$1"
      local path="$2"
      [[ -n "$path" ]] || die "$label path is empty"
      [[ ! -L "$path" ]] || die "$label file must not be a symlink: $path"
      [[ -f "$path" && -r "$path" ]] || die "$label file not found or unreadable: $path"
      [[ -s "$path" ]] || die "$label file is empty: $path"
      local mode owner my_uid
      mode="$(stat -c '%a' "$path" 2>/dev/null || true)"
      owner="$(stat -c '%u' "$path" 2>/dev/null || true)"
      my_uid="$(id -u)"
      [[ -n "$mode" ]] || die "failed to stat permissions of $label file: $path"
      if [[ "$mode" != "600" && "$mode" != "400" ]]; then
        die "$label file $path has insecure mode $mode (must be 600 or 400)"
      fi
      if [[ -z "$owner" || "$owner" != "$my_uid" ]]; then
        die "$label file $path is owned by uid ''${owner:-unknown} (must match current uid $my_uid)"
      fi
    }

    resolve_git_dir() {
      local repo="$1"
      local gd
      gd="$(git -C "$repo" rev-parse --git-dir)"
      if [[ "$gd" != /* ]]; then
        gd="$repo/$gd"
      fi
      printf '%s\n' "$gd"
    }

    # Find ONLY `automation-personal` browser host / Chromium child PIDs.
    # Never matches `tyler-mcp`, `tyler-vault-ctl`, or everyday `work`/`personal` browsers.
    find_automation_personal_pids() {
      local mode="''${1:-all}"
      ps -eo pid=,args= | awk -v mode="$mode" '
        $0 ~ /tyler-mcp|tyler-vault-ctl/ { next }
        $0 ~ /(^|[[:space:]])--profile(=|[[:space:]]+)(work|personal)([[:space:]]|$)/ { next }
        $0 ~ /--user-data-dir=[^[:space:]]*\/tyler\/(work|personal)([[:space:]\/]|$)/ { next }
        !($0 ~ /\/libexec\/tyler\/tyler([[:space:]]|$)/ || $0 ~ /\/bin\/tyler([[:space:]]|$)/ || $0 ~ /\/proc\/self\/exe([[:space:]]|$)/) { next }
        !($0 ~ /(^|[[:space:]])--profile(=|[[:space:]]+)automation-personal([[:space:]]|$)/ || $0 ~ /--user-data-dir=[^[:space:]]*\/tyler\/automation-personal([[:space:]\/]|$)/) { next }
        mode == "main" && $0 ~ /--type=/ { next }
        { print $1 }
      '
    }

    # Find the respawned automation-personal main host line, reusing the exact
    # tyler binary anchor and excluding any PID present before recycling.
    find_respawned_automation_personal_line() {
      local old_csv="''${1:-}"
      ps -eo pid=,args= | awk -v old_csv="$old_csv" '
        BEGIN {
          n = split(old_csv, arr, ",")
          for (i = 1; i <= n; i++) {
            if (arr[i] != "") old[arr[i]] = 1
          }
        }
        $0 ~ /tyler-mcp|tyler-vault-ctl/ { next }
        $0 ~ /--type=/ { next }
        $0 ~ /(^|[[:space:]])--profile(=|[[:space:]]+)(work|personal)([[:space:]]|$)/ { next }
        $0 ~ /--user-data-dir=[^[:space:]]*\/tyler\/(work|personal)([[:space:]\/]|$)/ { next }
        !($0 ~ /\/libexec\/tyler\/tyler([[:space:]]|$)/ || $0 ~ /\/bin\/tyler([[:space:]]|$)/ || $0 ~ /\/proc\/self\/exe([[:space:]]|$)/) { next }
        ($1 in old) { next }
        $0 ~ /(^|[[:space:]])--profile(=|[[:space:]]+)automation-personal([[:space:]]|$)/ &&
        $0 ~ /(^|[[:space:]])--background([[:space:]]|$)/ &&
        $0 ~ /(^|[[:space:]])--app-id=tyler-automation-host([[:space:]]|$)/ { print; exit }
      '
    }

    stop_mcp_proc() {
      local pid="$1"
      local fd_in="''${2:-}"
      local fd_out="''${3:-}"
      local force_term="''${4:-0}"

      if [[ -n "$fd_in" ]]; then
        exec {fd_in}>&- 2>/dev/null || true
      fi
      if [[ -n "$fd_out" ]]; then
        exec {fd_out}<&- 2>/dev/null || true
      fi

      [[ -n "$pid" ]] || return 0

      if (( ! force_term )); then
        for _ in 1 2 3 4 5; do
          if ! kill -0 "$pid" 2>/dev/null; then
            break
          fi
          sleep 0.1
        done
      fi

      if kill -0 "$pid" 2>/dev/null; then
        kill -TERM "$pid" 2>/dev/null || true
        for _ in 1 2 3 4 5 6 7 8 9 10; do
          if ! kill -0 "$pid" 2>/dev/null; then
            break
          fi
          sleep 0.1
        done
      fi

      if kill -0 "$pid" 2>/dev/null; then
        kill -KILL "$pid" 2>/dev/null || true
      fi

      wait "$pid" 2>/dev/null || true
    }

    mcp_call() {
      local tool_name="$1"
      local args_json="$2"
      local req_init req_notif req_call
      req_init='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"ship-tyler","version":"1.0"}}}'
      req_notif='{"jsonrpc":"2.0","method":"notifications/initialized","params":{}}'
      req_call="$(jq -nc --arg name "$tool_name" --argjson arguments "$args_json" \
        '{jsonrpc:"2.0",id:2,method:"tools/call",params:{name:$name,arguments:$arguments}}')"

      local mcp_pid mcp_out mcp_in
      coproc MCP_PROC {
        env -u WAYLAND_DISPLAY -u DISPLAY -u TERN_PANE_ID tern-agent-interact-mcp
      }
      mcp_pid="$MCP_PROC_PID"
      mcp_out="''${MCP_PROC[0]}"
      mcp_in="''${MCP_PROC[1]}"

      local line init_ok=0 resp_line=""
      local init_deadline call_deadline remaining
      init_deadline=$(( SECONDS + 15 ))
      printf '%s\n' "$req_init" >&"$mcp_in" || true
      while true; do
        remaining=$(( init_deadline - SECONDS ))
        (( remaining > 0 )) || break
        if ! IFS= read -r -t "$remaining" line <&"$mcp_out"; then
          break
        fi
        [[ -n "$line" ]] || continue
        if jq -e 'type == "object" and .id == 1' <<<"$line" >/dev/null 2>&1; then
          if jq -e '.error != null' <<<"$line" >/dev/null 2>&1; then
            stop_mcp_proc "$mcp_pid" "$mcp_in" "$mcp_out" 1
            die "tern-agent-interact-mcp initialize failed: $line"
          fi
          init_ok=1
          break
        fi
      done

      if (( ! init_ok )); then
        stop_mcp_proc "$mcp_pid" "$mcp_in" "$mcp_out" 1
        die "tern-agent-interact-mcp timed out or exited before initialize response"
      fi

      call_deadline=$(( SECONDS + 30 ))
      printf '%s\n%s\n' "$req_notif" "$req_call" >&"$mcp_in" || true
      while true; do
        remaining=$(( call_deadline - SECONDS ))
        (( remaining > 0 )) || break
        if ! IFS= read -r -t "$remaining" line <&"$mcp_out"; then
          break
        fi
        [[ -n "$line" ]] || continue
        if jq -e 'type == "object" and .id == 2' <<<"$line" >/dev/null 2>&1; then
          resp_line="$line"
          break
        fi
      done

      if [[ -n "$resp_line" ]]; then
        stop_mcp_proc "$mcp_pid" "$mcp_in" "$mcp_out" 0
      else
        stop_mcp_proc "$mcp_pid" "$mcp_in" "$mcp_out" 1
        die "tern-agent-interact-mcp returned no response for $tool_name"
      fi
      printf '%s\n' "$resp_line"
    }

    while [[ $# -gt 0 ]]; do
      case "$1" in
        --dry-run)
          DRY_RUN=1
          shift
          ;;
        --tyler-dir)
          [[ $# -ge 2 ]] || die "--tyler-dir requires a path"
          TYLER_DIR="$2"
          shift 2
          ;;
        --nix-dir)
          [[ $# -ge 2 ]] || die "--nix-dir requires a path"
          NIX_DIR="$2"
          shift 2
          ;;
        --sudo-file)
          [[ $# -ge 2 ]] || die "--sudo-file requires a path"
          SUDO_FILE="$2"
          shift 2
          ;;
        --vault-pw-file)
          [[ $# -ge 2 ]] || die "--vault-pw-file requires a path"
          VAULT_PW_FILE="$2"
          shift 2
          ;;
        --host)
          [[ $# -ge 2 ]] || die "--host requires a hostname"
          HOST="$2"
          shift 2
          ;;
        -h|--help)
          usage
          exit 0
          ;;
        *)
          die "unknown argument: $1 (try --help)"
          ;;
      esac
    done

    # ── Preflight (BEFORE any push or mutation) ──────────────────────────────
    log "Preflight: validating repositories, credentials, privileges, and branch cleanliness"
    [[ -d "$TYLER_DIR" ]] || die "tyler repo not found: $TYLER_DIR"
    [[ -d "$NIX_DIR" ]] || die "nix repo not found: $NIX_DIR"
    git -C "$TYLER_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "not a git repo: $TYLER_DIR"
    git -C "$NIX_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "not a git repo: $NIX_DIR"

    if (( ! DRY_RUN )); then
      [[ -n "$SUDO_FILE" ]] || die "--sudo-file is required unless --dry-run is set"
      SUDO_FILE="$(realpath --no-symlinks -- "$SUDO_FILE")"
      validate_secret_file "sudo" "$SUDO_FILE"
    elif [[ -n "$SUDO_FILE" ]]; then
      SUDO_FILE="$(realpath --no-symlinks -- "$SUDO_FILE")"
      validate_secret_file "sudo" "$SUDO_FILE"
    fi

    if [[ -n "$VAULT_PW_FILE" ]]; then
      VAULT_PW_FILE="$(realpath --no-symlinks -- "$VAULT_PW_FILE")"
      validate_secret_file "vault password" "$VAULT_PW_FILE"
    fi

    nnp="$(awk '/^NoNewPrivs:/ { print $2; exit }' /proc/self/status 2>/dev/null || echo unknown)"
    if [[ "$nnp" != "0" ]]; then
      if (( DRY_RUN )); then
        log "[dry-run] warning: NoNewPrivs=$nnp (must be 0 for live switch)"
      else
        die "NoNewPrivs is $nnp (expected 0); cannot elevate with sudo"
      fi
    fi

    # Verify tyler repo is on refs/heads/main and completely clean.
    tyler_head_ref="$(git -C "$TYLER_DIR" symbolic-ref -q HEAD 2>/dev/null || true)"
    if [[ "$tyler_head_ref" != "refs/heads/main" ]]; then
      if (( DRY_RUN )); then
        log "[dry-run] warning: tyler HEAD is ''${tyler_head_ref:-(detached)} (must be refs/heads/main for live ship)"
      else
        die "tyler repo must be on refs/heads/main (currently ''${tyler_head_ref:-(detached)})"
      fi
    fi
    tyler_dirty="$(git -C "$TYLER_DIR" status --porcelain --untracked-files=all --ignore-submodules=none)"
    if [[ -n "$tyler_dirty" ]]; then
      if (( DRY_RUN )); then
        log "[dry-run] warning: tyler repo has uncommitted/untracked changes (must be clean for live ship)"
      else
        die "tyler repo working tree is dirty; commit, stash, or clean untracked files before shipping"
      fi
    fi

    # Verify nix repo is on refs/heads/main, completely clean (including flake.lock), and synced with origin/main.
    nix_head_ref="$(git -C "$NIX_DIR" symbolic-ref -q HEAD 2>/dev/null || true)"
    if [[ "$nix_head_ref" != "refs/heads/main" ]]; then
      if (( DRY_RUN )); then
        log "[dry-run] warning: nix HEAD is ''${nix_head_ref:-(detached)} (must be refs/heads/main for live ship)"
      else
        die "nix repo must be on refs/heads/main (currently ''${nix_head_ref:-(detached)})"
      fi
    fi
    nix_dirty="$(git -C "$NIX_DIR" status --porcelain --untracked-files=all --ignore-submodules=none)"
    nix_lock_dirty=0
    if ! git -C "$NIX_DIR" diff --quiet HEAD -- flake.lock; then
      nix_lock_dirty=1
    fi
    if [[ -n "$nix_dirty" ]] || (( nix_lock_dirty )); then
      if (( DRY_RUN )); then
        log "[dry-run] warning: nix repo has uncommitted/untracked changes or dirty flake.lock (must be clean for live ship)"
      else
        die "nix repo working tree (including flake.lock) must be clean before shipping; commit or stash first"
      fi
    fi

    if (( DRY_RUN )); then
      log "[dry-run] git -C $NIX_DIR fetch origin && verify HEAD == origin/main"
      nix_head_sha="$(git -C "$NIX_DIR" rev-parse HEAD)"
      nix_origin_sha="$(git -C "$NIX_DIR" rev-parse --verify --quiet refs/remotes/origin/main || true)"
      if [[ -n "$nix_origin_sha" && "$nix_head_sha" != "$nix_origin_sha" ]]; then
        log "[dry-run] warning: nix HEAD (''${nix_head_sha:0:7}) != cached origin/main (''${nix_origin_sha:0:7}) (live ship requires HEAD == origin/main)"
      fi
    else
      git -C "$NIX_DIR" fetch origin
      nix_head_sha="$(git -C "$NIX_DIR" rev-parse HEAD)"
      nix_origin_sha="$(git -C "$NIX_DIR" rev-parse --verify refs/remotes/origin/main)"
      if [[ "$nix_head_sha" != "$nix_origin_sha" ]]; then
        die "nix HEAD ($nix_head_sha) != origin/main ($nix_origin_sha); push or reconcile first so unpushed commits do not slip under the flake bump"
      fi
    fi

    # Validate sudo password + credential ticket persistence BEFORE Step 1 pushes anything.
    if (( DRY_RUN )); then
      log "[dry-run] sudo -k && sudo -S -p \"\" -v < <sudo-file> && sudo -n true </dev/null && sudo -k"
    else
      SUDO_AUTHENTICATED=1
      sudo -k
      # shellcheck disable=SC2024 # SUDO_FILE is verified 0600/0400 non-symlink owned by invoking user.
      sudo -S -p "" -v < "$SUDO_FILE"
      sudo -n true </dev/null || die "sudo credential ticket did not persist for non-interactive sudo -n"
      sudo -k
      SUDO_AUTHENTICATED=0
    fi

    # ── Step 1: Verify & push tyler ──────────────────────────────────────────
    log "Step 1/5: checking tyler verified-tree stamp against main^{tree} in $TYLER_DIR"
    TYLER_REV="$(git -C "$TYLER_DIR" rev-parse main)"
    tyler_main_tree="$(git -C "$TYLER_DIR" rev-parse 'main^{tree}')"
    tyler_git_dir="$(resolve_git_dir "$TYLER_DIR")"
    tyler_stamp_file="$tyler_git_dir/tyler-last-verified-tree"
    tyler_stamped=0
    if [[ -z "$tyler_dirty" && -f "$tyler_stamp_file" ]]; then
      if [[ "$(tr -d '[:space:]' < "$tyler_stamp_file")" == "$tyler_main_tree" ]]; then
        tyler_stamped=1
      fi
    fi

    if (( tyler_stamped )); then
      log "tyler main tree ''${tyler_main_tree:0:7} (rev ''${TYLER_REV:0:7}) already verified; skipping ./scripts/verify.sh --fast"
    else
      log "tyler main tree ''${tyler_main_tree:0:7} unstamped or dirty; running ./scripts/verify.sh --fast"
      if (( DRY_RUN )); then
        log "[dry-run] (cd $TYLER_DIR && ./scripts/verify.sh --fast)"
      else
        (cd "$TYLER_DIR" && ./scripts/verify.sh --fast)
      fi
    fi
    run_cmd git -C "$TYLER_DIR" push origin main

    # ── Step 2: Update nix flake input, verify rev, run full flake check + toplevel build, THEN push ──
    log "Step 2/5: updating tyler input, running full nix-flake-check & $HOST build before pushing $NIX_DIR"
    toplevel=""
    if (( DRY_RUN )); then
      log "[dry-run] (cd $NIX_DIR && nix flake update tyler)"
      log "[dry-run] verify jq -r .nodes.tyler.locked.rev $NIX_DIR/flake.lock == $TYLER_REV"
      log "[dry-run] if flake.lock changed: git -C $NIX_DIR add flake.lock && git -C $NIX_DIR commit -m 'chore(flake): bump tyler to ''${TYLER_REV:0:7}'"
      log "[dry-run] NIX_TREE=\$(git -C $NIX_DIR rev-parse HEAD^{tree})"
      log "[dry-run] git-pre-push-guard -C $NIX_DIR --write-stamp --expect-tree \$NIX_TREE"
      log "[dry-run] toplevel=\$(nix build --no-link --print-out-paths --no-write-lock-file $NIX_DIR#nixosConfigurations.$HOST.config.system.build.toplevel)"
      log "[dry-run] verify /run/current-system/etc/systemd/system/tmp.mount parity and cmp -s equality with \$toplevel/etc/systemd/system/tmp.mount"
      log "[dry-run] git -C $NIX_DIR push origin main"
    else
      (cd "$NIX_DIR" && nix flake update tyler)
      locked_tyler_rev="$(jq -r '.nodes.tyler.locked.rev // ""' "$NIX_DIR/flake.lock")"
      if [[ "$locked_tyler_rev" != "$TYLER_REV" ]]; then
        die "flake.lock locked tyler rev ($locked_tyler_rev) != verified tyler main rev ($TYLER_REV)"
      fi
      log "verified flake.lock tyler rev matches $TYLER_REV"

      if ! git -C "$NIX_DIR" diff --quiet -- flake.lock; then
        git -C "$NIX_DIR" add flake.lock
        git -C "$NIX_DIR" commit -m "chore(flake): bump tyler to ''${TYLER_REV:0:7}"
      else
        log "flake.lock unchanged; skipping commit"
      fi

      nix_tree="$(git -C "$NIX_DIR" rev-parse 'HEAD^{tree}')"
      git-pre-push-guard -C "$NIX_DIR" --write-stamp --expect-tree "$nix_tree"

      toplevel="$(nix build --no-link --print-out-paths --no-write-lock-file "''${NIX_DIR}#nixosConfigurations.''${HOST}.config.system.build.toplevel")"
      [[ -n "$toplevel" && -x "$toplevel/bin/switch-to-configuration" ]] || die "failed to resolve built toplevel: $toplevel"

      active_tmp_unit="/run/current-system/etc/systemd/system/tmp.mount"
      target_tmp_unit="$toplevel/etc/systemd/system/tmp.mount"
      active_tmp=0
      target_tmp=0
      [[ -f "$active_tmp_unit" ]] && active_tmp=1
      [[ -f "$target_tmp_unit" ]] && target_tmp=1
      if (( active_tmp != target_tmp )); then
        die "tmp.mount parity mismatch (active=$active_tmp target=$target_tmp); refusing push & live switch — use boot + reboot"
      fi
      if (( active_tmp == 1 )) && ! cmp -s "$active_tmp_unit" "$target_tmp_unit"; then
        die "tmp.mount unit contents differ between active and target; refusing push & live switch — use boot + reboot"
      fi

      git -C "$NIX_DIR" push origin main
    fi

    # ── Step 3: Activate prebuilt NixOS workstation ──────────────────────────
    log "Step 3/5: activating NixOS configuration ($HOST)"
    if (( DRY_RUN )); then
      log "[dry-run] sudo -k"
      log "[dry-run] sudo -S -p \"\" -v < <sudo-file>"
      log "[dry-run] sudo -n nix-env -p /nix/var/nix/profiles/system --set \$toplevel </dev/null"
      log "[dry-run] sudo -S -p \"\" -v < <sudo-file>"
      log "[dry-run] sudo -n \$toplevel/bin/switch-to-configuration switch </dev/null"
      log "[dry-run] sudo -k"
    else
      # Validate credentials into sudo only; never attach SUDO_FILE to child stdin.
      SUDO_AUTHENTICATED=1
      sudo -k
      # shellcheck disable=SC2024 # SUDO_FILE is verified 0600/0400 non-symlink owned by invoking user.
      sudo -S -p "" -v < "$SUDO_FILE"
      sudo -n nix-env -p /nix/var/nix/profiles/system --set "$toplevel" </dev/null
      # Re-validate right before switch-to-configuration in case profile update took time.
      # shellcheck disable=SC2024 # SUDO_FILE is verified 0600/0400 non-symlink owned by invoking user.
      sudo -S -p "" -v < "$SUDO_FILE"
      sudo -n "$toplevel/bin/switch-to-configuration" switch </dev/null
      sudo -k || true
      SUDO_AUTHENTICATED=0

      active_sys="$(realpath /run/current-system)"
      [[ "$active_sys" == "$toplevel" ]] || die "/run/current-system ($active_sys) did not match target ($toplevel)"
      log "activated $toplevel"
    fi

    # ── Step 4: Recycle ONLY automation-personal and respawn ─────────────────
    log "Step 4/5: recycling automation-personal browser host (leaving work/personal untouched)"
    mapfile -t main_pids < <(find_automation_personal_pids main || true)
    mapfile -t all_pids < <(find_automation_personal_pids all || true)
    old_pids_csv=""
    if (( ''${#all_pids[@]} > 0 )); then
      old_pids_csv="$(IFS=,; printf '%s' "''${all_pids[*]}")"
    fi

    if (( DRY_RUN )); then
      log "[dry-run] automation-personal main PIDs: ''${main_pids[*]:-(none)}"
      log "[dry-run] automation-personal all PIDs: ''${all_pids[*]:-(none)}"
      log "[dry-run] env -u WAYLAND_DISPLAY -u DISPLAY tyler-vault-ctl --profile automation-personal --auto-spawn status"
      log "[dry-run] verify strictly new PID matching tyler binary + --profile(=| )automation-personal + --background --app-id=tyler-automation-host"
    else
      if (( ''${#main_pids[@]} > 0 )); then
        log "sending SIGTERM to automation-personal main PID(s): ''${main_pids[*]}"
        kill -TERM "''${main_pids[@]}" 2>/dev/null || true
      elif (( ''${#all_pids[@]} > 0 )); then
        log "sending SIGTERM to automation-personal PID(s): ''${all_pids[*]}"
        kill -TERM "''${all_pids[@]}" 2>/dev/null || true
      else
        log "no running automation-personal browser host found"
      fi

      for _ in $(seq 1 25); do
        mapfile -t remaining < <(find_automation_personal_pids all || true)
        if (( ''${#remaining[@]} == 0 )); then
          break
        fi
        sleep 0.2
      done

      mapfile -t remaining < <(find_automation_personal_pids all || true)
      if (( ''${#remaining[@]} > 0 )); then
        log "force-killing remaining automation-personal PID(s): ''${remaining[*]}"
        kill -KILL "''${remaining[@]}" 2>/dev/null || true
        sleep 0.5
      fi

      command -v tyler-vault-ctl >/dev/null 2>&1 || die "tyler-vault-ctl not found in PATH"
      env -u WAYLAND_DISPLAY -u DISPLAY tyler-vault-ctl --profile automation-personal --auto-spawn status >/dev/null

      spawned_line="$(find_respawned_automation_personal_line "$old_pids_csv")"
      [[ -n "$spawned_line" ]] || die "respawned automation-personal host missing new PID or --background --app-id=tyler-automation-host"
      log "verified respawned host (new PID): $spawned_line"
    fi

    # ── Step 5: Read-only smoke checks against tern-agent-interact-mcp ───────
    log "Step 5/5: running read-only tern-agent-interact-mcp smoke checks"
    if (( DRY_RUN )); then
      if [[ -n "$VAULT_PW_FILE" ]]; then
        log "[dry-run] MCP tyler_vault_action(profile=automation-personal, action=unlock, passwordFile=<vault-pw-file>)"
      fi
      log "[dry-run] MCP tyler_vault_status(profile=automation-personal, kind=status)"
      log "[dry-run] MCP tyler_vault_status(profile=automation-personal, kind=pending_approval)"
      log "[dry-run] MCP tyler_vault_action(profile=automation-personal, action=decide_action, defaults={request_id:<synthetic>,decision:\"deny\"}) -> expect refusal (isError=true)"
      log "dry-run complete"
      exit 0
    fi

    command -v tern-agent-interact-mcp >/dev/null 2>&1 || die "tern-agent-interact-mcp not found in PATH"

    if [[ -n "$VAULT_PW_FILE" ]]; then
      unlock_args="$(jq -nc --arg pw "$VAULT_PW_FILE" '{profile:"automation-personal",action:"unlock",passwordFile:$pw}')"
      unlock_resp="$(mcp_call tyler_vault_action "$unlock_args")"
      if jq -e '.result.isError == true or .error != null' <<<"$unlock_resp" >/dev/null; then
        die "MCP unlock smoke check failed: $(jq -r '.result.content[0].text // .error.message // "unknown error"' <<<"$unlock_resp")"
      fi
      log "smoke check ok: unlock"
    fi

    status_resp="$(mcp_call tyler_vault_status '{"profile":"automation-personal","kind":"status"}')"
    if jq -e '.result.isError == true or .error != null' <<<"$status_resp" >/dev/null; then
      die "MCP status smoke check failed: $(jq -r '.result.content[0].text // .error.message // "unknown error"' <<<"$status_resp")"
    fi
    log "smoke check ok: status"

    if [[ -n "$VAULT_PW_FILE" ]]; then
      pending_args="$(jq -nc --arg pw "$VAULT_PW_FILE" '{profile:"automation-personal",kind:"pending_approval",passwordFile:$pw}')"
    else
      pending_args='{"profile":"automation-personal","kind":"pending_approval"}'
    fi
    pending_resp="$(mcp_call tyler_vault_status "$pending_args")"
    if jq -e '.result.isError == true or .error != null' <<<"$pending_resp" >/dev/null; then
      die "MCP pending_approval smoke check failed: $(jq -r '.result.content[0].text // .error.message // "unknown error"' <<<"$pending_resp")"
    fi
    log "smoke check ok: pending_approval"

    synthetic_rid="$(( 900000000 + RANDOM * 1000 + RANDOM ))"
    refusal_args="$(jq -nc --argjson rid "$synthetic_rid" '{profile:"automation-personal",action:"decide_action",defaults:{request_id:$rid,decision:"deny"}}')"
    refusal_resp="$(mcp_call tyler_vault_action "$refusal_args")"
    if ! jq -e '.result.isError == true' <<<"$refusal_resp" >/dev/null; then
      die "MCP decide_action refusal smoke check FAILED (expected isError=true): $refusal_resp"
    fi
    log "smoke check ok: decide_action refused as expected (synthetic request_id=$synthetic_rid)"

    log "ship-tyler complete"
  '';

  meta = {
    description = "End-to-end Tyler -> Nix -> NixOS workstation ship and smoke-test tool";
    license = lib.licenses.mit;
    mainProgram = "ship-tyler";
    platforms = lib.platforms.unix;
  };
}
