{
  config,
  lib,
  pkgs,
  ...
}:
let
  cloudflare = import ./cloudflare-ips.nix;
  # Hits continuwuity directly on localhost rather than going through
  # matrix.faragao.net -> Cloudflare -> nginx -> continuwuity. That
  # means alerts can still fire when nginx or
  # the cert chain are the failing service.
  matrixAlert = pkgs.writeShellScript "matrix-alert" ''
    set -euo pipefail

    unit="''${1:-unknown}"
    host=$(${pkgs.nettools}/bin/hostname)
    result=$(${pkgs.systemd}/bin/systemctl show "$unit" -p Result --value 2>/dev/null || echo "unknown")
    exit_code=$(${pkgs.systemd}/bin/systemctl show "$unit" -p ExecMainStatus --value 2>/dev/null || echo "unknown")
    journal=$(${pkgs.systemd}/bin/journalctl -u "$unit" -n 20 --no-pager -o short-iso 2>/dev/null | ${pkgs.coreutils}/bin/head -c 1500 || true)

    wh_payload=$(${pkgs.jq}/bin/jq -n \
      --arg host "$host" \
      --arg unit "$unit" \
      --arg result "$result" \
      --arg exit_code "$exit_code" \
      --arg journal "$journal" \
      '{host:$host,unit:$unit,result:$result,exit_code:$exit_code,journal:$journal}')

    if ${pkgs.curl}/bin/curl -fsS --max-time 5 -X POST \
      "http://127.0.0.1:9099/webhook/unit-alert" \
      -H "Content-Type: application/json" \
      -d "$wh_payload" >/dev/null 2>&1; then
      exit 0
    fi

    msg="[UNIT FAILED] $unit failed on $host (result=$result exit=$exit_code)"

    token=$(cat ${config.sops.secrets.matrix_bot_token.path})
    room=$(cat ${config.sops.secrets.matrix_alert_room_id.path})
    txn=$(date +%s%N)

    body=$(${pkgs.jq}/bin/jq -n --arg body "$msg" '{msgtype:"m.text",body:$body}')

    exec ${pkgs.curl}/bin/curl -fsS --retry 3 --max-time 15 -X PUT \
      "${config.systemd.services.faragao-matrix-ops.environment.MATRIX_HOMESERVER_URL}/_matrix/client/v3/rooms/$room/send/m.room.message/$txn" \
      -H "Authorization: Bearer $token" \
      -H "Content-Type: application/json" \
      -d "$body"
  '';

  # Services whose failure should land in the Matrix alert room. Each
  # name produces an OnFailure=matrix-alert@<name>.service link.
  # continuwuity itself is intentionally excluded — if the homeserver
  # is down, the alert can't be delivered through it.
  alertedServices = [
    "vaultwarden"
    "nginx"
    "acme-faragao.net"
    "samba-smbd"
    "prometheus"
    "alertmanager"
    "grafana"
    "alloy"
  ];
in
{
  users.users.continuwuity = {
    uid = 989;
    isSystemUser = true;
    group = "continuwuity";
  };
  users.groups.continuwuity = {
    gid = 986;
  };

  systemd.tmpfiles.rules = [
    "d /data/services/matrix 0700 continuwuity continuwuity -"
  ];

  services.matrix-continuwuity = {
    enable = !config.services.faragao-palpo.publish;
    settings.global = {
      server_name = "matrix.faragao.net";
      address = [ "127.0.0.1" ];
      port = [ 6167 ];
      # Federation is allowlisted to a single trusted peer (lab.how).
      allow_federation = true;
      allowed_remote_server_names = [ "^lab\\.how$" ];
      allow_encryption = true;
      allow_registration = false;
      new_user_displayname_suffix = "";
      max_request_size = 20000000;
      well_known.client = "https://matrix.faragao.net";
      # Delegate federation to 443; Cloudflare never proxies the default 8448.
      well_known.server = "matrix.faragao.net:443";
      oauth.oidc = {
        discovery_url = "https://auth.faragao.net/application/o/matrix/";
        client_id = "faragao-matrix";
        client_secret_file = "/run/credentials/continuwuity.service/oidc_client_secret";
        additional_scopes = [
          "email"
          "profile"
        ];
        provider_name = "faragao.net";
        prompt_for_localpart = true;
      };
    };
  };

  systemd.services = {
    continuwuity = lib.mkIf (!config.services.faragao-palpo.publish) {
      after = [
        "data.mount"
        "nginx.service"
      ];
      requires = [ "data.mount" ];
      wants = [ "nginx.service" ];
      serviceConfig = {
        DynamicUser = lib.mkForce false;
        User = lib.mkForce "continuwuity";
        Group = lib.mkForce "continuwuity";
        LoadCredential = "oidc_client_secret:${config.sops.secrets.continuwuity_oidc_client_secret.path}";
        BindPaths = [ "/data/services/matrix:/var/lib/continuwuity" ];
      };
    };

    "matrix-alert@" = {
      description = "Post Matrix alert for %i";
      unitConfig = {
        ConditionPathExists = [
          config.sops.secrets.matrix_bot_token.path
          config.sops.secrets.matrix_alert_room_id.path
        ];
      };
      serviceConfig = {
        Type = "oneshot";
        ExecStart = "${matrixAlert} %i";
      };
    };
  }
  // lib.genAttrs alertedServices (name: {
    onFailure = [ "matrix-alert@${name}.service" ];
  });

  services.nginx.virtualHosts."matrix.faragao.net" =
    let
      ingress = ''
        allow 127.0.0.1;
        allow 192.168.10.0/24;
        allow 192.168.20.0/24;
        allow 192.168.40.10;
        allow 192.168.50.0/24;
        allow 192.168.60.0/24;
        # Cloudflare IPv4 ranges (https://www.cloudflare.com/ips-v4)
        ${cloudflare.nginxAllowBlock}
        deny all;
      '';
      oauth = config.services.faragao-palpo.publish && config.services.faragao-palpo.matrixOAuth;
      authProxy = {
        proxyPass = "http://127.0.0.1:6170";
        recommendedProxySettings = true;
        extraConfig = ''
          access_log off;
          proxy_set_header X-Forwarded-For $remote_addr;
          ${ingress}
        '';
      };
      familySite = builtins.path {
        name = "faragao-family-site";
        path = ../../assets/family-chat;
      };
    in
    {
      forceSSL = true;
      useACMEHost = "faragao.net";
      locations."= /" = {
        root = familySite;
        tryFiles = "/index.html =404";
        extraConfig = ingress;
      };
      locations."^~ /brand/" = {
        root = familySite;
        extraConfig = ingress;
      };
      # Keep MAS administration and Palpo's internal device API off the edge.
      # MAS owns web OAuth and the legacy login routes. Palpo still owns sync,
      # federation, media and the family site's Matrix discovery.
      locations."/" = lib.mkIf oauth authProxy;
      # Palpo itself fetches this public document through the LAN address.
      locations."= /.well-known/openid-configuration" = lib.mkIf oauth (
        authProxy
        // {
          extraConfig = "allow 192.168.40.3;\n" + authProxy.extraConfig;
        }
      );
      locations."~ ^/_matrix/client/(v3|r0|unstable)/(login(/sso/redirect(/[^/]*)?)?|logout|refresh)$" =
        lib.mkIf oauth authProxy;
      locations."~ ^/_matrix/client/(v1|unstable/org\\.matrix\\.msc2965)/auth_metadata$" =
        lib.mkIf oauth
          (
            authProxy
            // {
              extraConfig = authProxy.extraConfig + ''
                rewrite ^ /.well-known/openid-configuration break;
              '';
            }
          );
      locations."^~ /.well-known/matrix/" = lib.mkIf oauth {
        proxyPass = "http://127.0.0.1:6167";
        extraConfig = ingress;
      };
      locations."= /health" = lib.mkIf oauth { return = "404"; };
      locations.${if oauth then "/_matrix/" else "/"} = {
        proxyPass = "http://127.0.0.1:6167";
        recommendedProxySettings = true;
        proxyWebsockets = true;
        extraConfig = ''
          client_max_body_size 20M;
          ${ingress}
        '';
      };
    };
}
