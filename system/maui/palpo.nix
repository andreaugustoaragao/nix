{
  config,
  lib,
  pkgs,
  ...
}:
let
  package = pkgs.callPackage ../../pkgs/palpo.nix { };
  # Staging never takes over Continuwuity's port, signing identity or storage.
  palpoSecrets = ../../secrets/palpo.yaml;
  secret = name: config.sops.placeholder.${name};
  issuer = "https://auth.faragao.net/application/o/palpo/";
  live = config.services.faragao-palpo.publish;
  oauth = live && config.services.faragao-palpo.matrixOAuth;
  networkRoom = live || config.services.faragao-palpo.networkRoom;
  operatorOnly = ''
    allow 127.0.0.1;
    allow 192.168.10.75;
    deny all;
    access_log off;
  '';
  # A public Element page may be denied browser access to the LAN. Serve
  # the packaged client on the operator's local HTTPS origin for enrollment.
  elementConfig = pkgs.writeText "element-palpo-config.json" (
    builtins.toJSON {
      default_server_config."m.homeserver" = {
        base_url = if live then "https://matrix.faragao.net" else "https://faragao.net";
        server_name = "faragao.net";
      };
      disable_custom_urls = true;
      disable_guests = true;
      disable_3pid_login = true;
      force_verification = true;
      room_directory.servers = [ "faragao.net" ];
    }
  );
  wellKnown = value: {
    extraConfig = ''
      default_type application/json;
      add_header Access-Control-Allow-Origin "*" always;
      add_header Cache-Control "public, max-age=300" always;
      return 200 '${builtins.toJSON value}';
    '';
  };
in
{
  options.services.faragao-palpo.publish = lib.mkEnableOption "Palpo as the public Matrix homeserver after sign-in and bot checks";
  options.services.faragao-palpo.networkRoom = lib.mkEnableOption "route monitoring to Palpo before moving the encrypted archive bot";
  config = {
    users.users.palpo = {
      isSystemUser = true;
      group = "palpo";
    };
    users.groups.palpo = { };
    services.postgresql = {
      enable = true;
      package = pkgs.postgresql_16;
      ensureDatabases = [ "palpo" ];
      ensureUsers = [
        {
          name = "palpo";
          ensureDBOwnership = true;
        }
      ];
      settings = {
        listen_addresses = lib.mkForce "";
        shared_buffers = "32MB";
        max_connections = 24;
      };
    };
    systemd.tmpfiles.rules = [ "d /data/services/palpo 0700 palpo palpo -" ];
    sops.secrets =
      lib.genAttrs
        (
          [
            "palpo_signing_key"
            "palpo_oidc_client_secret"
            "palpo_owner_sub"
          ]
          ++ lib.optional (!networkRoom) "palpo_registration"
          ++ lib.optionals networkRoom [
            "matrix_ops_env"
            "matrix_bot_token"
            "matrix_alert_room_id"
          ]
        )
        (_: {
          sopsFile = palpoSecrets;
        });
    sops.templates."palpo.toml" = {
      restartUnits = [ "palpo.service" ];
      content = ''
        server_name = "faragao.net"
        allow_check_for_updates = false
        new_user_displayname_suffix = ""
        allow_registration = ${lib.boolToString (!networkRoom)}
        ${lib.optionalString (!networkRoom) ''registration_token = "${secret "palpo_registration"}"''}
        allow_guest_registration = false
        allow_encryption = true
        max_upload_size = 20000000
        enable_admin_room = false
        [[listeners]]
        address = "127.0.0.1:${if live then "6167" else "6168"}"
        [db]
        url = "postgresql:///palpo?host=/run/postgresql&user=palpo"
        pool_size = 6
        [keypair]
        version = "p1"
        document = "${secret "palpo_signing_key"}"
        [well_known]
        client = "https://matrix.faragao.net"
        server = "matrix.faragao.net:443"
        [federation]
        enable = ${lib.boolToString live}
        allowed_servers = ["lab.how"]
        ${
          if oauth then
            ''
              [admin]
              mas_secret = "${secret "mas_bridge"}"
              [delegated_auth]
              enable = true
              issuer = "https://matrix.faragao.net/"
              introspection_endpoint = "http://127.0.0.1:6170/oauth2/introspect"
              introspection_cache_ttl = 10
            ''
          else
            ''
              [oidc]
              enable = true
              # Only pre-bound (issuer, subject) pairs can sign in. Authentik
              # supplies the account UUID via openid. Email is neither requested
              # nor used to identify, link or create a Matrix account.
              allow_registration = false
              require_email_verified = false
              default_provider = "authentik"
              sso_allowed_redirect_origins = ["https://app.element.io", "https://faragao.net"]
              [oidc.providers.authentik]
              display_name = "faragao.net"
              issuer = "${issuer}"
              client_id = "faragao-palpo"
              client_secret = "${secret "palpo_oidc_client_secret"}"
              redirect_uri = "https://matrix.faragao.net/_matrix/client/oidc/callback"
              scopes = ["openid"]
            ''
        }
      '';
    };
    # Keep initiation and callback on the same host and path prefix. Palpo
    # sets a host-only session cookie scoped to /_matrix/client/oidc.
    services.nginx.virtualHosts = {
      "faragao.net".locations."= /.well-known/matrix/client" = lib.mkIf live (
        wellKnown (
          {
            "m.homeserver".base_url = "https://matrix.faragao.net";
          }
          // lib.optionalAttrs oauth {
            "org.matrix.msc2965.authentication".issuer = "https://matrix.faragao.net/";
          }
        )
      );
      "faragao.net".locations."= /.well-known/matrix/server" = lib.mkIf live (wellKnown {
        "m.server" = "matrix.faragao.net:443";
      });
      # Keep the first browser device usable after publishing. New devices
      # discover the canonical matrix.faragao.net URL above.
      "faragao.net".locations."^~ /_matrix/client/" = {
        proxyPass = if live then "http://127.0.0.1:6167" else "http://127.0.0.1:6168";
        extraConfig = operatorOnly + ''
          client_max_body_size 20M;
        '';
      };
      "faragao.net".locations."^~ /element/" = {
        alias = "${pkgs.element-web}/";
        extraConfig = operatorOnly + ''
          index index.html;
          add_header Referrer-Policy no-referrer always;
          add_header X-Frame-Options DENY always;
          add_header X-Content-Type-Options nosniff always;
        '';
      };
      "faragao.net".locations."= /element/config.json" = {
        alias = toString elementConfig;
        extraConfig = operatorOnly + ''
          default_type application/json;
          add_header Cache-Control "no-store" always;
        '';
      };
      "faragao.net".locations."= /_matrix/client/oidc/auth".extraConfig = ''
        access_log off;
        return 302 https://matrix.faragao.net/_matrix/client/oidc/auth$is_args$args;
      '';
      "matrix.faragao.net".locations."= /_matrix/client/oidc/auth" = lib.mkIf (!live) {
        proxyPass = "http://127.0.0.1:6168";
        extraConfig = operatorOnly;
      };
      "matrix.faragao.net".locations."= /_matrix/client/oidc/callback" = lib.mkIf (!oauth) {
        proxyPass = if live then "http://127.0.0.1:6167" else "http://127.0.0.1:6168";
        extraConfig = "access_log off;";
      };
    };
    systemd.services.palpo = {
      description = "Palpo Matrix homeserver on loopback";
      wantedBy = [ "multi-user.target" ];
      requires = [
        "data.mount"
        "postgresql.service"
      ];
      after = [
        "data.mount"
        "postgresql.service"
        "postgresql-setup.service"
        "network-online.target"
      ];
      wants = [ "network-online.target" ];
      environment = {
        TOKIO_WORKER_THREADS = "2";
        RUST_LOG = "warn";
      };
      serviceConfig = {
        User = "palpo";
        Group = "palpo";
        LoadCredential = "server.toml:${config.sops.templates."palpo.toml".path}";
        WorkingDirectory = "/data/services/palpo";
        ExecStart = "${package}/bin/palpo -c %d/server.toml";
        Restart = "on-failure";
        RestartSec = "10s";
        UMask = "0077";
        MemoryMax = "512M";
        LimitCORE = 0;
        NoNewPrivileges = true;
        ProtectSystem = "strict";
        ReadWritePaths = [ "/data/services/palpo" ];
        ProtectHome = true;
        PrivateTmp = true;
        PrivateDevices = true;
      };
    };
  };
}
