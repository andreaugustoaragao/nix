{
  config,
  lib,
  pkgs,
  hostName,
  ...
}:
let
  archive = hostName == "tala";
  units = if archive then "pua" else "matrix-agent faragao-matrix-ops";
  collect = pkgs.writeShellApplication {
    name = "agent-health";
    runtimeInputs = with pkgs; [
      coreutils
      systemd
      gawk
    ];
    text = ''
      dir=/var/lib/node_exporter/textfile
      tmp=$(mktemp "$dir"/.agents.XXXXXX)
      trap 'rm -f "$tmp"' EXIT
      {
        units=(${units})
        for unit in "''${units[@]}"; do
          reload=$(systemctl show "$unit.service" --property NeedDaemonReload --value)
          drift=0
          if [[ $reload == yes ]]; then drift=1; fi
          printf 'matrix_agent_unit_drift{unit="%s"} %s\n' "$unit" "$drift"
          active=0
          if systemctl is-active -q "$unit.service"; then active=1; fi
          restarts=$(journalctl --quiet --no-pager -b --since '10 minutes ago' -n 10 -o cat \
            _PID=1 UNIT="$unit.service" MESSAGE_ID=5eb03494b6584870a536b337290809b3 | awk 'END {print NR}')
          printf 'matrix_agent_active{unit="%s"} %s\n' "$unit" "$active"
          printf 'matrix_agent_restarts_10m{unit="%s"} %s\n' "$unit" "$restarts"
          pid=$(systemctl show "$unit.service" --property MainPID --value)
          if [[ $pid =~ ^[1-9][0-9]*$ ]]; then
            rss=$(awk '/^VmRSS:/ {print $2*1024}' "/proc/$pid/status" 2>/dev/null || true)
            if [[ $rss =~ ^[0-9]+$ ]]; then
              printf 'matrix_agent_rss_bytes{unit="%s"} %s\n' "$unit" "$rss"
            fi
          fi
          if [[ $unit == pua ]]; then
            stamp=$(stat -c %Y /run/pua/last-sync 2>/dev/null || echo 0)
            printf 'matrix_agent_last_sync_seconds{unit="pua"} %s\n' "$stamp"
          fi
        done
        current=$(readlink -f /run/current-system)
        planned=$(readlink -f /nix/var/nix/profiles/system)
        mismatch=0
        if [[ $planned != "$current" ]]; then mismatch=1; fi
        printf 'matrix_agent_profile_drift %s\n' "$mismatch"
        printf 'matrix_agent_probe_seconds %s\n' "$(date +%s)"
      } > "$tmp"
      chmod 0644 "$tmp"
      mv -f "$tmp" "$dir/agents.prom"
      trap - EXIT
    '';
  };
in
{
  config = lib.mkIf (hostName == "maui" || (archive && config.services.faragao-pua.enable)) {
    systemd.services.matrix-agent-health = {
      description = "Export Matrix agent health and resource usage";
      serviceConfig = {
        Type = "oneshot";
        ExecStart = lib.getExe collect;
        NoNewPrivileges = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        ReadWritePaths = [ "/var/lib/node_exporter/textfile" ];
        TimeoutStartSec = "20s";
      };
    };
    systemd.timers.matrix-agent-health = {
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnBootSec = "30s";
        OnUnitActiveSec = "30s";
        AccuracySec = "5s";
      };
    };
  };
}
