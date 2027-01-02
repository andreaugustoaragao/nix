{
  config,
  lib,
  hostName,
  pkgs,
  ...
}:
let
  cfg = config.services.faragao-pua;
  photoEncoder = pkgs.callPackage ../../pkgs/pua-clip/package.nix { };
  approval =
    if cfg.palpo then "/var/lib/pua/palpo-identity-approved" else "/var/lib/pua/identity-approved";
  # Use the new account's crypto store in the service and its backup only.
  # A rollback sees the untouched Continuwuity store at the original path.
  matrixMount = lib.optional cfg.palpo "/var/lib/pua/matrix-palpo:/var/lib/pua/matrix";
  secret = name: config.sops.secrets.${name}.path;
in
{
  options.services.faragao-pua = {
    enable = lib.mkEnableOption "Pua private Matrix archive assistant";
    palpo = lib.mkEnableOption "use the separately enrolled faragao.net Matrix identity";
    secretsFile = lib.mkOption {
      type = lib.types.path;
      description = "SOPS-encrypted output of pua-room.";
    };
    package = lib.mkOption {
      type = lib.types.package;
      description = "Pua package built from the reviewed personal/pua revision.";
    };
  };

  config = lib.mkIf cfg.enable {
    # Keep Pua on the address its egress policy permits even if resolved
    # selects a public fallback after an interruption to internal DNS.
    networking.hosts."192.168.40.3" = [ "matrix.faragao.net" ];
    assertions = [
      {
        assertion = hostName == "tala";
        message = "Pua state is restricted to Tala.";
      }
    ];
    sops.secrets =
      lib.genAttrs [ "pua_key" "pua_matrix_session" "pua_env" "pua_searx_env" ] (name: {
        sopsFile = cfg.secretsFile;
        key =
          if
            cfg.palpo
            && builtins.elem name [
              "pua_env"
              "pua_matrix_session"
            ]
          then
            (if name == "pua_env" then "palpo_pua_env" else "palpo_pua_session")
          else
            name;
        restartUnits = if name == "pua_searx_env" then [ "searx.service" ] else [ "pua.service" ];
      })
      // {
        inference_token = {
          sopsFile = ../../secrets/tala.yaml;
          owner = "aragao";
          group = "pua";
          mode = "0440";
          restartUnits = [ "pua.service" ];
        };
      };

    services.searx = {
      enable = true;
      configureUwsgi = false;
      openFirewall = false;
      environmentFile = secret "pua_searx_env";
      settings = {
        server = {
          bind_address = "127.0.0.1";
          port = 8888;
          secret_key = "$SEARX_SECRET_KEY";
        };
        search.formats = [ "json" ];
        general.enable_metrics = false;
      };
    };
    # The built-in HTTP server logs search terms by default.
    systemd.services.searx.serviceConfig = {
      StandardOutput = "null";
      StandardError = "null";
      LimitCORE = 0;
    };

    users.groups.pua = { };
    systemd.tmpfiles.rules = [
      "d /run/pua-transport 2750 aragao pua -"
    ]
    ++ lib.optional cfg.palpo "d /var/lib/pua/matrix-palpo 0700 pua pua -";
    users.users.pua = {
      isSystemUser = true;
      group = "pua";
    };
    systemd.timers.pua-photo-captions = {
      description = "Resume backup-only structured VLM photo caption indexing (00:00-07:30 America/Denver)";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnCalendar = [
          "*-*-* 00..06:*:00 America/Denver"
          "*-*-* 07:00..29:00 America/Denver"
        ];
        Persistent = false;
        AccuracySec = "5s";
      };
    };
    systemd.timers.pua-photo-captions-stop = {
      description = "Stop in-flight VLM photo caption indexing at 07:30 America/Denver";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnCalendar = "*-*-* 07:30:00 America/Denver";
        Persistent = false;
        AccuracySec = "5s";
      };
    };
    systemd.services.pua-photo-captions-stop = {
      description = "Stop in-flight VLM photo caption indexing outside the overnight window";
      serviceConfig = {
        Type = "oneshot";
        ExecStart = "${pkgs.systemd}/bin/systemctl stop --no-block pua-photo-captions.service";
      };
    };
    systemd.services.pua-photo-captions = {
      description = "Index structured VLM captions for verified backup photos via workstation gateway";
      restartIfChanged = false;
      wants = [ "network-online.target" ];
      after = [
        "pua.service"
        "network-online.target"
      ];
      unitConfig.ConditionPathExists = [
        approval
        "/var/lib/pua/files.db"
        "/var/lib/pua/files.key"
      ];
      environment = {
        PUA_STATE = "/var/lib/pua";
        PUA_ARCHIVE_SSH = "${pkgs.openssh}/bin/ssh";
        PUA_MODEL_URL = "http://192.168.10.75:8088";
      };
      serviceConfig = {
        Type = "oneshot";
        ExecStart = "${lib.getExe cfg.package} index-photo-captions 50";
        User = "pua";
        Group = "pua";
        Environment = [
          "PUA_KEY_FILE=%d/key"
          "PUA_MODEL_TOKEN_FILE=%d/inference_token"
        ];
        LoadCredential = [
          "key:${secret "pua_key"}"
          "inference_token:${secret "inference_token"}"
        ];
        Nice = 15;
        IOSchedulingClass = "idle";
        MemoryMax = "768M";
        TasksMax = 32;
        TimeoutStartSec = "15min";
        LimitCORE = 0;
        UMask = "0077";
        NoNewPrivileges = true;
        ProtectHome = true;
        ProtectSystem = "strict";
        PrivateTmp = true;
        PrivateDevices = true;
        ReadWritePaths = [ "/var/lib/pua" ];
        RestrictAddressFamilies = [
          "AF_UNIX"
          "AF_INET"
        ];
        IPAddressDeny = "any";
        IPAddressAllow = [
          "192.168.40.3"
          "192.168.10.75"
        ];
      };
    };
    systemd.timers.pua-photos = {
      description = "Resume backup-only visual indexing";
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnBootSec = "3min";
        OnUnitInactiveSec = "45s";
        AccuracySec = "10s";
      };
    };
    systemd.services.pua-photos = {
      description = "Index verified personal backup photos locally";
      wants = [ "network-online.target" ];
      after = [
        "pua.service"
        "network-online.target"
      ];
      unitConfig.ConditionPathExists = [
        approval
        "/var/lib/pua/files.db"
        "/var/lib/pua/files.key"
      ];
      environment = {
        PUA_STATE = "/var/lib/pua";
        PUA_PHOTO_ENCODER = lib.getExe photoEncoder;
        PUA_ARCHIVE_SSH = "${pkgs.openssh}/bin/ssh";
      };
      serviceConfig = {
        Type = "oneshot";
        ExecStart = "${lib.getExe cfg.package} index-photos 512";
        User = "pua";
        Group = "pua";
        Environment = [ "PUA_KEY_FILE=%d/key" ];
        LoadCredential = [ "key:${secret "pua_key"}" ];
        Nice = 15;
        IOSchedulingClass = "idle";
        CPUQuota = "65%";
        MemoryMax = "768M";
        TasksMax = 32;
        TimeoutStartSec = "20min";
        LimitCORE = 0;
        UMask = "0077";
        NoNewPrivileges = true;
        ProtectHome = true;
        ProtectSystem = "strict";
        PrivateTmp = true;
        PrivateDevices = true;
        ReadWritePaths = [ "/var/lib/pua" ];
        RestrictAddressFamilies = [
          "AF_UNIX"
          "AF_INET"
        ];
        IPAddressDeny = "any";
        IPAddressAllow = [ "192.168.40.3" ];
      };
    };
    systemd.services.pua-backup = {
      description = "Encrypted Pua snapshot and isolated restore on Teka";
      wants = [
        "network-online.target"
        "time-sync.target"
      ];
      environment.RESTIC_CACHE_DIR = "/var/cache/pua-backup";
      after = [
        "pua.service"
        "network-online.target"
        "time-sync.target"
      ];
      unitConfig.ConditionPathExists = approval;
      path = with pkgs; [
        cfg.package
        systemd
        coreutils
        diffutils
        restic
        rclone
      ];
      serviceConfig = {
        Type = "oneshot";
        UMask = "0077";
        LimitCORE = 0;
        Nice = 15;
        StateDirectory = "pua-backup";
        BindPaths = matrixMount;
        CacheDirectory = "pua-backup";
        CacheDirectoryMode = "0700";
        StateDirectoryMode = "0700";
        EnvironmentFile = secret "tala_backup_env";
        LoadCredential = [
          "key:${secret "pua_key"}"
          "rclone:${secret "tala_backup_rclone"}"
        ];
        ExecStart = "${pkgs.callPackage ../../pkgs/pua-backup { }}/bin/pua-backup";
        ExecStopPost = "-${pkgs.systemd}/bin/systemctl thaw pua.service";
      };
    };
    systemd.timers.pua-backup = {
      wantedBy = [ "timers.target" ];
      timerConfig = {
        OnCalendar = "*-*-* 01:55:00 America/Denver";
        Persistent = true;
      };
    };
    systemd.services.pua-bootstrap = {
      description = "Verify the independently confirmed Pua Matrix identity";
      inherit (config.systemd.services.pua) environment;
      serviceConfig =
        (builtins.removeAttrs config.systemd.services.pua.serviceConfig [
          "ExecStart"
          "Restart"
          "RestartSec"
        ])
        // {
          Type = "oneshot";
          ExecStart = "${lib.getExe cfg.package} bootstrap";
        };
      conflicts = [ "pua.service" ];
      before = [ "pua.service" ];
    };
    # One process per analysis. No inherited bot environment, database or keys.
    systemd.sockets.pua-sandbox = {
      wantedBy = [ "sockets.target" ];
      socketConfig = {
        ListenStream = "/run/pua-sandbox.sock";
        SocketMode = "0600";
        SocketUser = "pua";
        Accept = true;
        MaxConnections = 2;
        RemoveOnStop = true;
      };
    };
    systemd.services."pua-sandbox@" = {
      description = "Isolated Pua JavaScript evaluation";
      serviceConfig = {
        ExecStart = "${lib.getExe cfg.package} sandbox";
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
          "-/var/lib/pua"
          "-/run/secrets"
          "-/run/credentials"
        ];
        RestrictAddressFamilies = [ "AF_UNIX" ];
        SystemCallFilter = [ "~@network-io" ];
        IPAddressDeny = "any";
        MemoryMax = "384M";
        RuntimeMaxSec = 10;
        LimitCORE = 0;
        TasksMax = 4;
      };
    };
    systemd.services.pua = {
      requires = [ "pua-sandbox.socket" ];
      description = "Private Matrix archive assistant";
      wants = [
        "network-online.target"
        "time-sync.target"
      ];
      after = [
        "network-online.target"
        "time-sync.target"
        "searx.service"
        "pua-sandbox.socket"
      ];
      wantedBy = [ "multi-user.target" ];
      unitConfig.ConditionPathExists = approval;
      environment = {
        PUA_SANDBOX_SOCKET = "/run/pua-sandbox.sock";
        PUA_STATE = "/var/lib/pua";
        PUA_PHOTO_ENCODER = lib.getExe photoEncoder;
        PUA_MODEL_URL = "http://192.168.10.75:8088";
        PUA_ARCHIVE_SOCKET = "/run/pua-transport/archive.sock";
        PUA_ARCHIVE_SSH = "${pkgs.openssh}/bin/ssh";
      };
      serviceConfig = {
        ExecStart = "${lib.getExe cfg.package} serve";
        User = "pua";
        Group = "pua";
        EnvironmentFile = secret "pua_env";
        Environment = [
          "PUA_KEY_FILE=%d/key"
          "PUA_SESSION_FILE=%d/session"
          "PUA_MODEL_TOKEN_FILE=%d/inference_token"
        ];
        LoadCredential = [
          "key:${secret "pua_key"}"
          "session:${secret "pua_matrix_session"}"
          "inference_token:${secret "inference_token"}"
        ];
        Restart = "on-failure";
        RestartSec = 20;
        RuntimeDirectory = "pua";
        RuntimeDirectoryMode = "0711";
        StateDirectory = "pua";
        BindPaths = matrixMount;
        StateDirectoryMode = "0700";
        UMask = "0077";
        NoNewPrivileges = true;
        ProtectHome = true;
        ProtectSystem = "strict";
        PrivateTmp = true;
        PrivateDevices = true;
        LimitCORE = 0;
        MemoryMax = "1G";
        RestrictAddressFamilies = [
          "AF_UNIX"
          "AF_INET"
          "AF_INET6"
        ];
        IPAddressDeny = "any";
        IPAddressAllow = [
          "localhost"
          "192.168.40.3"
          "192.168.10.75"
        ];
      };
    };
  };
}
