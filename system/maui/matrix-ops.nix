{
  config,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.services.faragao-palpo;
  networkRoom = cfg.publish || cfg.networkRoom;
  server = if networkRoom then "palpo.service" else "continuwuity.service";
  matrixOpsPkg = pkgs.callPackage ../../pkgs/matrix-ops.nix { };
  agent = pkgs.callPackage ../../pkgs/matrix-agent.nix { };
  roomTimezone = "America/Denver";
  allowedWebhookCIDRs = [ "192.168.40.10/32" ]; # tala netwatch only
in
{
  users.users.matrix-ops = {
    isSystemUser = true;
    group = "matrix-ops";
    description = "faragao.net Matrix Ops webhook, briefing, and ChatOps daemon";
  };
  users.groups.matrix-ops = { };

  users.users.matrix-agent = {
    isSystemUser = true;
    group = "matrix-ops";
  };

  # Only matrix-agent may submit data. A fresh user and process per calculation
  # keeps the interpreter away from both the agent history and bot credentials.
  systemd.sockets.matrix-analysis = {
    wantedBy = [ "sockets.target" ];
    socketConfig = {
      ListenStream = "/run/matrix-analysis.sock";
      SocketMode = "0600";
      SocketUser = "matrix-agent";
      Accept = true;
      MaxConnections = 2;
      RemoveOnStop = true;
    };
  };
  systemd.services = {
    "matrix-analysis@" = {
      description = "Isolated Network data analysis";
      serviceConfig = {
        ExecStart = "${lib.getExe agent} sandbox";
        StandardInput = "socket";
        StandardOutput = "socket";
        StandardError = "null";
        DynamicUser = true;
        PrivateNetwork = true;
        PrivateDevices = true;
        PrivateTmp = true;
        NoNewPrivileges = true;
        ProtectHome = true;
        ProtectSystem = "strict";
        ProtectProc = "invisible";
        ProtectKernelTunables = true;
        ProtectKernelModules = true;
        ProtectControlGroups = true;
        RestrictNamespaces = true;
        MemoryDenyWriteExecute = true;
        CapabilityBoundingSet = "";
        InaccessiblePaths = [
          "-/var/lib/matrix-agent"
          "-/var/lib/matrix-ops"
          "-/run/secrets"
          "-/run/credentials"
        ];
        RestrictAddressFamilies = [ "AF_UNIX" ];
        SystemCallFilter = [ "~@network-io" ];
        IPAddressDeny = "any";
        MemoryMax = "80M";
        RuntimeMaxSec = 4;
        LimitCORE = 0;
        TasksMax = 4;
      };
    };
    matrix-agent = {
      description = "Local Rust network investigations";
      requires = [ "matrix-analysis.socket" ];
      after = [ "matrix-analysis.socket" ];
      wantedBy = [ "multi-user.target" ];
      environment = {
        TZ = roomTimezone;
        MODEL_URL = "http://192.168.10.75:8088";
      };
      serviceConfig = {
        ExecStart = "${lib.getExe agent}";
        User = "matrix-agent";
        Group = "matrix-ops";
        Environment = [ "MODEL_TOKEN_FILE=%d/inference_token" ];
        LoadCredential = [ "inference_token:${config.sops.secrets.inference_token.path}" ];
        StateDirectory = "matrix-agent";
        StateDirectoryMode = "0700";
        RuntimeDirectory = "matrix-agent";
        RuntimeDirectoryMode = "0750";
        UMask = "0077";
        Restart = "always";
        RestartSec = "5s";
        MemoryMax = "768M";
        NoNewPrivileges = true;
        PrivateTmp = true;
        ProtectHome = true;
        ProtectSystem = "strict";
        RestrictAddressFamilies = [
          "AF_UNIX"
          "AF_INET"
        ];
        IPAddressDeny = "any";
        IPAddressAllow = [ "192.168.10.75" ];
      };
    };

    faragao-matrix-ops = {
      description = "faragao.net Matrix Ops Webhook, Briefing, Change Watcher & ChatOps Daemon";
      after = [
        server
        "prometheus.service"
        "alertmanager.service"
        "network-online.target"
      ];
      wants = [
        server
        "prometheus.service"
        "alertmanager.service"
        "network-online.target"
      ];
      wantedBy = [ "multi-user.target" ];
      onFailure = [ "matrix-alert@faragao-matrix-ops.service" ];

      environment = {
        TZ = roomTimezone;
        MATRIX_RESVG = "${pkgs.resvg}/bin/resvg";
        MATRIX_FONT_DIR = "${pkgs.dejavu_fonts}/share/fonts/truetype";
        MATRIX_OPS_ASK = "1";
        MATRIX_VOICE_URL = "http://192.168.10.75:8088";
        MATRIX_GRAFANA_DASHBOARDS = "${./dashboards}";
        MATRIX_HOMESERVER_URL =
          if networkRoom && !cfg.publish then "http://127.0.0.1:6168" else "http://127.0.0.1:6167";
        MATRIX_OPS_LISTEN_ADDR = "0.0.0.0:9099";
        MATRIX_OPS_STATE_FILE =
          if networkRoom then "/var/lib/matrix-ops/palpo.json" else "/var/lib/matrix-ops/state.json";
      };

      serviceConfig = {
        Type = "simple";
        User = "matrix-ops";
        Group = "matrix-ops";
        ExecStart = "${lib.getExe matrixOpsPkg} serve";
        Environment = [ "MATRIX_VOICE_TOKEN_FILE=%d/inference_token" ];
        LoadCredential = [
          "matrix_bot_token:${config.sops.secrets.matrix_bot_token.path}"
          "matrix_ops_env:${config.sops.secrets.matrix_ops_env.path}"
          "loki_query_env:${config.sops.secrets.loki_query_env.path}"
          "fleet_reporter_env:${config.sops.secrets.fleet_reporter_env.path}"
          "inference_token:${config.sops.secrets.inference_token.path}"
        ];
        StateDirectory = "matrix-ops";
        RuntimeDirectory = "matrix-ops";
        RuntimeDirectoryMode = "0750";
        StateDirectoryMode = "0700";
        Restart = "on-failure";
        RestartSec = "10s";

        # Hardening boundaries
        NoNewPrivileges = true;
        PrivateTmp = true;
        ProtectHome = true;
        ProtectSystem = "strict";
        ProtectControlGroups = true;
        ProtectKernelModules = true;
        ProtectKernelTunables = true;
        RestrictAddressFamilies = [
          "AF_UNIX"
          "AF_INET"
          "AF_INET6"
        ];
        LockPersonality = true;
        MemoryDenyWriteExecute = true;
      };
    };

    maui-matrix-briefing = {
      description = "Run daily 08:00 exception-only fleet health check for Matrix (skips posting when healthy)";
      after = [ "faragao-matrix-ops.service" ];
      wants = [ "faragao-matrix-ops.service" ];
      serviceConfig = {
        Type = "oneshot";
        ExecStart = "${pkgs.curl}/bin/curl -fsS --max-time 30 -X POST http://127.0.0.1:9099/internal/briefing";
      };
    };
  };

  systemd.timers.maui-matrix-briefing = {
    description = "Daily 08:00 exception-only fleet health check for Matrix (skips posting when healthy)";
    wantedBy = [ "timers.target" ];
    timerConfig = {
      OnCalendar = "*-*-* 08:00:00";
      Persistent = true;
    };
  };

  networking.firewall.extraCommands = lib.concatMapStringsSep "\n" (cidr: ''
    iptables -w -A nixos-fw -s ${cidr} -p tcp --dport 9099 -j nixos-fw-accept
  '') allowedWebhookCIDRs;

  networking.firewall.extraStopCommands = lib.concatMapStringsSep "\n" (cidr: ''
    iptables -w -D nixos-fw -s ${cidr} -p tcp --dport 9099 -j nixos-fw-accept 2>/dev/null || true
  '') allowedWebhookCIDRs;
}
