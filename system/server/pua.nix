{
  config,
  lib,
  hostName,
  pkgs,
  ...
}:
let
  cfg = config.services.faragao-pua;
  secret = name: config.sops.secrets.${name}.path;
in
{
  options.services.faragao-pua = {
    enable = lib.mkEnableOption "Pua private Matrix archive assistant";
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
    assertions = [
      {
        assertion = hostName == "tala";
        message = "Pua state is restricted to Tala.";
      }
    ];
    sops.secrets = lib.genAttrs [ "pua_key" "pua_matrix_session" "pua_env" "pua_searx_env" ] (name: {
      sopsFile = cfg.secretsFile;
      restartUnits = if name == "pua_searx_env" then [ "searx.service" ] else [ "pua.service" ];
    });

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
    environment.systemPackages = [ (pkgs.callPackage ../../pkgs/pua-inference { }) ];
    systemd.tmpfiles.rules = [ "d /run/pua-transport 2750 aragao pua -" ];
    users.users.pua = {
      isSystemUser = true;
      group = "pua";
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
    systemd.services.pua = {
      description = "Private Matrix archive assistant";
      wants = [ "network-online.target" ];
      after = [
        "network-online.target"
        "searx.service"
      ];
      wantedBy = [ "multi-user.target" ];
      unitConfig.ConditionPathExists = "/var/lib/pua/identity-approved";
      environment = {
        PUA_STATE = "/var/lib/pua";
        PUA_MODEL_SOCKET = "/run/pua-transport/model.sock";
        PUA_EMBED_SOCKET = "/run/pua-transport/model.sock";
        PUA_ARCHIVE_SOCKET = "/run/pua-transport/archive.sock";
      };
      serviceConfig = {
        ExecStart = "${lib.getExe cfg.package} serve";
        User = "pua";
        Group = "pua";
        EnvironmentFile = secret "pua_env";
        Environment = [
          "PUA_KEY_FILE=%d/key"
          "PUA_SESSION_FILE=%d/session"
        ];
        LoadCredential = [
          "key:${secret "pua_key"}"
          "session:${secret "pua_matrix_session"}"
        ];
        Restart = "on-failure";
        RestartSec = 20;
        StateDirectory = "pua";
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
        ];
      };
    };
  };
}
