{
  config,
  lib,
  pkgs,
  ...
}:
let
  cfg = config.services.faragao-palpo;
  enabled = cfg.publish && cfg.matrixOAuth;
  mas = lib.getExe pkgs.matrix-authentication-service;
  pg = config.services.postgresql.package;
  issuer = "https://matrix.faragao.net/";
  provider = "01KX661B7V6PV2MHPTG8TMBXVA";
  secret = name: config.sops.placeholder.${name};
  settings = {
    http = {
      public_base = issuer;
      inherit issuer;
      trusted_proxies = [ "127.0.0.1/8" ];
      listeners = [
        {
          name = "web";
          binds = [
            {
              host = "127.0.0.1";
              port = 6170;
            }
          ];
          resources = map (name: { inherit name; }) [
            "discovery"
            "human"
            "oauth"
            "compat"
            "graphql"
            "assets"
            "health"
          ];
        }
      ];
    };
    database = {
      uri = "postgresql:///matrixauth?host=/run/postgresql&user=matrixauth";
      min_connections = 0;
      max_connections = 5;
    };
    matrix = {
      kind = "synapse_modern";
      homeserver = "faragao.net";
      endpoint = "http://127.0.0.1:6167/";
      secret = secret "mas_bridge";
    };
    secrets = "MAS_KEYS";
    passwords.enabled = false;
    account = {
      password_registration_enabled = false;
      password_change_allowed = false;
      email_change_allowed = false;
      account_deactivation_allowed = false;
    };
    policy.data.registration.allowed_usernames.literals = [ "andre" ];
    upstream_oauth2.providers = [
      {
        id = provider;
        issuer = "https://auth.faragao.net/application/o/palpo/";
        human_name = "Google via Authentik";
        client_id = "faragao-palpo";
        client_secret = secret "palpo_oidc_client_secret";
        token_endpoint_auth_method = "client_secret_post";
        scope = "openid";
        registration_token_required = true;
      }
    ];
  };
  configPath = config.sops.templates."matrix-auth.json".path;
  # Only import the pre-approved owner and existing device identifiers.
  # Neither the app's tokens nor the device keys cross the database boundary.
  source = pkgs.writeText "palpo-owner.sql" ''
    COPY (
      SELECT b.subject::uuid, ARRAY(
        SELECT device_id FROM user_devices WHERE user_id = b.user_id ORDER BY device_id
      )
      FROM oidc_identity_bindings b JOIN users u ON b.user_id=u.id
      WHERE b.issuer = 'https://auth.faragao.net/application/o/palpo/'
        AND b.user_id = '@andre:faragao.net' AND u.is_local AND NOT u.is_guest
        AND u.deactivated_at IS NULL AND u.locked_at IS NULL AND u.suspended_at IS NULL
    ) TO STDOUT;
  '';
in
{
  options.services.faragao-palpo.matrixOAuth = lib.mkEnableOption "local Matrix OAuth for Element X";
  config = lib.mkIf enabled {
    users.users.matrixauth = {
      isSystemUser = true;
      group = "matrixauth";
    };
    users.groups.matrixauth = { };
    services.postgresql = {
      ensureDatabases = [ "matrixauth" ];
      ensureUsers = [
        {
          name = "matrixauth";
          ensureDBOwnership = true;
        }
      ];
    };
    sops.secrets = lib.genAttrs [ "mas_bridge" "mas_keys" ] (_: {
      sopsFile = ../../secrets/palpo.yaml;
    });
    sops.templates."matrix-auth.json" = {
      owner = "matrixauth";
      mode = "0400";
      content = builtins.replaceStrings [ "\"MAS_KEYS\"" ] [ (secret "mas_keys") ] (
        builtins.toJSON settings
      );
      restartUnits = [ "matrix-authentication-service.service" ];
    };

    systemd.services.matrix-authentication-service = {
      description = "Matrix Authentication Service for faragao.net";
      after = [
        "postgresql-setup.service"
        "palpo.service"
        "network-online.target"
      ];
      requires = [ "postgresql.service" ];
      wants = [ "network-online.target" ];
      wantedBy = [ "multi-user.target" ];
      environment = {
        MAS_CONFIG = configPath;
        TOKIO_WORKER_THREADS = "2";
        RUST_LOG = "warn";
      };
      serviceConfig = {
        User = "matrixauth";
        Group = "matrixauth";
        ExecStartPre = [
          "${mas} config check"
          "${mas} database migrate"
          "${mas} config sync"
          (
            "+"
            + pkgs.writeShellScript "mas-link-owner" ''
              set -euo pipefail
              ${pkgs.util-linux}/bin/runuser -u palpo -- ${pg}/bin/psql -Xq -v ON_ERROR_STOP=1 -d palpo -f ${source} | \
                ${pkgs.util-linux}/bin/runuser -u matrixauth -- ${pg}/bin/psql -Xq -d matrixauth -f ${./mas-owner.sql}
            ''
          )
        ];
        ExecStart = "${mas} server";
        Restart = "on-failure";
        RestartSec = 10;
        UMask = "0077";
        LimitCORE = 0;
        ProtectSystem = "strict";
        ProtectHome = true;
        PrivateTmp = true;
        PrivateDevices = true;
        NoNewPrivileges = true;
        RestrictAddressFamilies = [
          "AF_INET"
          "AF_INET6"
          "AF_UNIX"
        ];
      };
    };
  };
}
