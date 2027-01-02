{
  config,
  lib,
  pkgs,
  hostName,
  ...
}:
let
  cfg = config.my.t3codeMcpTunnel;

  uuidRegex = "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$";
  zeroUuid = "00000000-0000-0000-0000-000000000000";
  hostnameRegex = "^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$";
  teamNameRegex = "^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$";
  audTagRegex = "^[0-9a-fA-F]{64}$";

  effectiveCredentialsFile =
    if cfg.useSopsCredentials then
      config.sops.secrets.t3_mcp_cloudflared_credentials.path
    else
      cfg.credentialsFile;

  accessLines =
    txt:
    builtins.filter (
      l:
      l != ""
      && !(lib.hasPrefix "#" l)
      && (lib.hasPrefix "allow " l || lib.hasPrefix "deny " l || lib.hasPrefix "satisfy " l)
    ) (map lib.trim (lib.splitString "\n" txt));

  loopbackOnlyAllowlist = [
    "allow 127.0.0.1;"
    "deny all;"
  ];

  tokenizeConfig =
    txt:
    map lib.toLower (
      builtins.filter (t: builtins.isString t && t != "") (builtins.split "[[:space:];]+" txt)
    );

  noLocationAccessOverride =
    vhost:
    lib.all (
      loc:
      lib.all (
        tok:
        !(builtins.elem tok [
          "allow"
          "deny"
          "satisfy"
          "include"
        ])
      ) (tokenizeConfig (loc.extraConfig or ""))
    ) (lib.attrValues vhost.locations);

  portInRanges = port: ranges: lib.any (r: port >= r.from && port <= r.to) ranges;

  portExposedInFirewall =
    port: fw:
    builtins.elem port (fw.allowedTCPPorts or [ ])
    || portInRanges port (fw.allowedTCPPortRanges or [ ])
    || lib.any (
      iface:
      builtins.elem port (iface.allowedTCPPorts or [ ])
      || portInRanges port (iface.allowedTCPPortRanges or [ ])
    ) (lib.attrValues (fw.interfaces or { }))
    || lib.hasInfix (toString port) (fw.extraCommands or "");

  # Cloudflare Access & origin-proxy security notes:
  # 1. Default fail-closed `access.required = true` verifies Cloudflare Access JWTs
  #    at cloudflared. The Service Token policy MUST use Action = "Service Auth"
  #    (Non-Identity), NOT "Allow" (Allow rejects Service Token headers with 302/403),
  #    paired with Andre's Email OTP policy for browser-based OAuth consent.
  # 2. Narrow opt-in bypass flags (`allowUnauthenticatedTokenExchange` for exact
  #    POST ^/oauth/mcp/token$ and `allowUnauthenticatedOAuthDiscovery` for the 3
  #    read-only RFC 9728/8414 GET/HEAD discovery paths) pair path-specific
  #    Cloudflare Access Bypass apps with exact-regex cloudflared ingress rules,
  #    nginx raw `$request_uri` validation, `limit_req` (IPv6 /64-collapsed), and
  #    header scrubbing. All other paths stay behind Cloudflare Access.
  # 3. Phase 1 `upstream = "http://192.168.10.75:3773"` keeps live Desktop sessions
  #    undisturbed; T3 0.1.18 only trusts X-Forwarded-For from loopback peers, so
  #    switch both `t3-ws.faragao.net` and `t3codeMcpTunnel.upstream` to
  #    `http://127.0.0.1:3773` together in Phase 2.
  cloudflaredPayload = {
    tunnel = cfg.tunnelId;
    credentials-file = "/run/credentials/cloudflared-t3-mcp.service/credentials.json";
    ingress =
      lib.optional cfg.access.allowUnauthenticatedTokenExchange {
        inherit (cfg) hostname;
        path = "^/oauth/mcp/token$";
        service = "http://127.0.0.1:${toString cfg.listenPort}";
        originRequest = {
          httpHostHeader = cfg.hostname;
          connectTimeout = "10s";
          keepAliveTimeout = "90s";
        };
      }
      ++ lib.optional cfg.access.allowUnauthenticatedOAuthDiscovery {
        inherit (cfg) hostname;
        path = "^/\\.well-known/(oauth-protected-resource(/mcp)?|oauth-authorization-server)$";
        service = "http://127.0.0.1:${toString cfg.listenPort}";
        originRequest = {
          httpHostHeader = cfg.hostname;
          connectTimeout = "10s";
          keepAliveTimeout = "90s";
        };
      }
      ++ [
        {
          inherit (cfg) hostname;
          service = "http://127.0.0.1:${toString cfg.listenPort}";
          originRequest = {
            httpHostHeader = cfg.hostname;
            connectTimeout = "10s";
            keepAliveTimeout = "90s";
            access = {
              inherit (cfg.access) required teamName;
              audTag = cfg.access.audTags;
            };
          };
        }
        {
          service = "http_status:404";
        }
      ];
  };

  cloudflaredConfig =
    pkgs.runCommand "cloudflared-t3-mcp.json"
      {
        nativeBuildInputs = [ pkgs.cloudflared ];
        passAsFile = [ "configJson" ];
        configJson = builtins.toJSON cloudflaredPayload;
      }
      ''
        set -euo pipefail
        cp "$configJsonPath" "$out"
        cloudflared tunnel --config "$out" ingress validate
      '';

  mkMcpLocation =
    {
      exactPath ? null,
      prefixPath ? null,
      methodsRegex,
      keepAuthorization ? false,
      streaming ? false,
      maxBodySize ? "1m",
      rateLimitZone ? null,
      rateLimitBurst ? 5,
    }:
    assert (exactPath != null) != (prefixPath != null);
    let
      targetPath = if exactPath != null then exactPath else prefixPath;
    in
    {
      # Always supply an explicit normalized URI on proxyPass so nginx never forwards
      # raw $request_uri (prevents `;` + `..` route desync with @effect/platform's
      # useSemicolonDelimiter: true router in t3).
      proxyPass = "${cfg.upstream}${targetPath}";
      proxyWebsockets = false;
      extraConfig =
        lib.optionalString (exactPath != null) ''
          if ($request_uri !~ "^${lib.escapeRegex exactPath}(\?.*)?$") {
            return 400;
          }
        ''
        + lib.optionalString (prefixPath != null) ''
          if ($request_uri ~* "^[^?]*(;|%3b|\.\.|%2e|%2f|%5c|\\|%00)") {
            return 400;
          }
        ''
        + ''
          if ($request_method !~ ^(${methodsRegex})$) {
            return 405;
          }
          client_max_body_size ${maxBodySize};
        ''
        + lib.optionalString (rateLimitZone != null) ''
          limit_req zone=${rateLimitZone} burst=${toString rateLimitBurst} nodelay;
          limit_req_status 429;
        ''
        + ''
          proxy_http_version 1.1;
          proxy_set_header Connection "";
          proxy_set_header Host ${cfg.hostname};
          proxy_set_header X-Forwarded-Host ${cfg.hostname};
          proxy_set_header X-Forwarded-Proto https;
          proxy_set_header Forwarded "";
          proxy_set_header X-Real-IP $t3_mcp_client_ip;
          proxy_set_header X-Forwarded-For $t3_mcp_client_ip;
          proxy_set_header Cookie "";
          proxy_set_header Proxy-Authorization "";
          proxy_set_header CF-Access-Client-Id "";
          proxy_set_header CF-Access-Client-Secret "";
          proxy_set_header Cf-Access-Jwt-Assertion "";
          proxy_set_header Cf-Access-Authenticated-User-Email "";
        ''
        + lib.optionalString (!keepAuthorization) ''
          proxy_set_header Authorization "";
        ''
        + lib.optionalString streaming ''
          proxy_buffering off;
          proxy_cache off;
          proxy_read_timeout 3600s;
          proxy_send_timeout 3600s;
        '';
    };
in
{
  options.my.t3codeMcpTunnel = {
    enable = lib.mkEnableOption "Cloudflare Tunnel exposing only T3 Code MCP and OAuth paths (fail-closed)";

    hostname = lib.mkOption {
      type = lib.types.str;
      default = "t3-mcp.faragao.net";
      description = "Public hostname routed through Cloudflare Tunnel and Cloudflare Access.";
    };

    listenPort = lib.mkOption {
      type = lib.types.port;
      default = 8444;
      description = "Loopback-only nginx port serving filtered MCP/OAuth paths to cloudflared.";
    };

    upstream = lib.mkOption {
      type = lib.types.str;
      default = "http://192.168.10.75:3773";
      description = "Local T3 Code HTTP origin. Matches Phase 1 t3 serve; switch to http://127.0.0.1:3773 in Phase 2.";
    };

    tunnelId = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Cloudflare Tunnel UUID (required when enable = true).";
    };

    useSopsCredentials = lib.mkOption {
      type = lib.types.bool;
      default = true;
      description = "Load tunnel credentials JSON from sops secret t3_mcp_cloudflared_credentials in secrets/t3-mcp-cloudflared.yaml.";
    };

    credentialsFile = lib.mkOption {
      type = lib.types.nullOr lib.types.path;
      default = null;
      description = "Explicit path to tunnel credentials JSON when useSopsCredentials = false.";
    };

    access = {
      required = lib.mkOption {
        type = lib.types.bool;
        default = true;
        description = "Require origin-side Cloudflare Access JWT verification in cloudflared.";
      };

      teamName = lib.mkOption {
        type = lib.types.nullOr lib.types.str;
        default = null;
        description = "Bare Cloudflare Zero Trust team slug only (e.g. \"assistant-aragao\", NOT \"<team>.cloudflareaccess.com\").";
      };

      audTags = lib.mkOption {
        type = lib.types.listOf lib.types.str;
        default = [ ];
        description = "Cloudflare Access Application Audience (AUD) 64-hex tag(s) accepted by cloudflared.";
      };

      allowUnauthenticatedTokenExchange = lib.mkOption {
        type = lib.types.bool;
        default = false;
        description = "Exempt strictly ^/oauth/mcp/token$ from origin-side Cloudflare Access JWT verification (paired with a path-specific Cloudflare Access Bypass app). All other paths remain protected by access.required = true.";
      };

      allowUnauthenticatedOAuthDiscovery = lib.mkOption {
        type = lib.types.bool;
        default = false;
        description = "Exempt strictly the 3 read-only RFC 9728/8414 OAuth discovery paths (/.well-known/oauth-protected-resource, /.well-known/oauth-protected-resource/mcp, /.well-known/oauth-authorization-server) from origin-side Cloudflare Access JWT verification (paired with a path-specific Cloudflare Access Bypass app). All other paths remain protected by access.required = true.";
      };
    };
  };

  config = lib.mkIf cfg.enable {
    assertions = [
      {
        assertion = hostName == "workstation";
        message = "my.t3codeMcpTunnel may only be enabled on workstation.";
      }
      {
        assertion = builtins.match hostnameRegex cfg.hostname != null;
        message = "my.t3codeMcpTunnel.hostname must be a valid DNS hostname (lowercase alphanumeric, dots, hyphens).";
      }
      {
        assertion = cfg.hostname != "t3-ws.faragao.net" && cfg.hostname != "tyler-approve.faragao.net";
        message = "my.t3codeMcpTunnel.hostname must be distinct from LAN/WireGuard T3 and Tyler Mobile Approve hostnames.";
      }
      {
        assertion =
          cfg.tunnelId != null && builtins.match uuidRegex cfg.tunnelId != null && cfg.tunnelId != zeroUuid;
        message = "my.t3codeMcpTunnel.tunnelId must be a valid non-zero Cloudflare Tunnel UUID.";
      }
      {
        assertion = effectiveCredentialsFile != null;
        message = "my.t3codeMcpTunnel requires either useSopsCredentials = true or an explicit credentialsFile.";
      }
      {
        assertion = cfg.access.required;
        message = "my.t3codeMcpTunnel.access.required must remain true for fail-closed origin JWT verification.";
      }
      {
        assertion = cfg.access.teamName != null && builtins.match teamNameRegex cfg.access.teamName != null;
        message = "my.t3codeMcpTunnel.access.teamName must be a bare Cloudflare Zero Trust team slug (without .cloudflareaccess.com).";
      }
      {
        assertion =
          cfg.access.audTags != [ ] && lib.all (t: builtins.match audTagRegex t != null) cfg.access.audTags;
        message = "my.t3codeMcpTunnel.access.audTags must contain at least one 64-character hex AUD tag.";
      }
      {
        assertion = !(portExposedInFirewall cfg.listenPort config.networking.firewall);
        message = "my.t3codeMcpTunnel.listenPort must never be opened in networking.firewall.";
      }
      {
        assertion = lib.hasPrefix "http://" cfg.upstream && !(lib.hasSuffix "/" cfg.upstream);
        message = "my.t3codeMcpTunnel.upstream must be an http:// origin without a trailing slash.";
      }
      {
        assertion =
          !(config.services.nginx.virtualHosts ? "t3-ws.faragao.net")
          || cfg.upstream == config.services.nginx.virtualHosts."t3-ws.faragao.net".locations."/".proxyPass;
        message = "my.t3codeMcpTunnel.upstream must match t3-ws.faragao.net's upstream so Phase 2 loopback switch cannot drift.";
      }
      (
        let
          catchAll = config.services.nginx.virtualHosts."_t3code-mcp" or null;
        in
        {
          assertion =
            catchAll != null
            && (catchAll.serverName or null) == "_"
            && (catchAll.default or false)
            && catchAll.listen != [ ]
            && lib.all (
              l: l.addr == "127.0.0.1" && l.port == cfg.listenPort && !l.ssl && !l.proxyProtocol
            ) catchAll.listen
            && lib.trim (catchAll.extraConfig or "") == "return 444;";
          message = "my.t3codeMcpTunnel requires _t3code-mcp default catch-all vhost on 127.0.0.1:${toString cfg.listenPort} returning 444.";
        }
      )
      (
        let
          vhost = config.services.nginx.virtualHosts.${cfg.hostname};
        in
        {
          assertion =
            vhost.listen != [ ]
            && lib.all (
              l: l.addr == "127.0.0.1" && l.port == cfg.listenPort && !l.ssl && !l.proxyProtocol
            ) vhost.listen
            && accessLines (vhost.extraConfig or "") == loopbackOnlyAllowlist
            && noLocationAccessOverride vhost;
          message = "my.t3codeMcpTunnel nginx vhost must bind strictly to 127.0.0.1:${toString cfg.listenPort} with exact server-level allow 127.0.0.1; deny all; and no location access/include overrides.";
        }
      )
    ];

    sops.secrets."t3_mcp_cloudflared_credentials" = lib.mkIf cfg.useSopsCredentials {
      sopsFile = ../secrets/t3-mcp-cloudflared.yaml;
      owner = "root";
      group = "root";
      mode = "0400";
      restartUnits = [ "cloudflared-t3-mcp.service" ];
    };

    services.nginx.appendHttpConfig = ''
      map $http_cf_connecting_ip $t3_mcp_client_ip {
        default $remote_addr;
        "~^((25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$" $http_cf_connecting_ip;
        "~^([0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}$" $http_cf_connecting_ip;
        "~^([0-9a-fA-F]{1,4}:){0,6}[0-9a-fA-F]{0,4}::([0-9a-fA-F]{1,4}:){0,6}[0-9a-fA-F]{0,4}$" $http_cf_connecting_ip;
      }
      map $t3_mcp_client_ip $t3_mcp_rate_key {
        default $remote_addr;
        "~^((25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)\.){3}(25[0-5]|2[0-4][0-9]|[01]?[0-9][0-9]?)$" $t3_mcp_client_ip;
        "~^([0-9a-fA-F]{1,4}:[0-9a-fA-F]{1,4}:[0-9a-fA-F]{1,4}:[0-9a-fA-F]{1,4}):" $1;
        "~^([0-9a-fA-F]{1,4}(:[0-9a-fA-F]{1,4}){0,2})::" $1;
        "~^::" "::";
      }
      limit_req_zone $t3_mcp_rate_key zone=t3_mcp_token:10m rate=10r/m;
      limit_req_zone $t3_mcp_rate_key zone=t3_mcp_discovery:10m rate=30r/m;
    '';

    services.nginx.virtualHosts = {
      "_t3code-mcp" = {
        serverName = "_";
        default = true;
        listen = [
          {
            addr = "127.0.0.1";
            port = cfg.listenPort;
            ssl = false;
          }
        ];
        extraConfig = "return 444;";
      };

      ${cfg.hostname} = {
        listen = [
          {
            addr = "127.0.0.1";
            port = cfg.listenPort;
            ssl = false;
          }
        ];
        extraConfig = ''
          allow 127.0.0.1;
          deny all;
        '';
        locations = {
          "= /.well-known/oauth-protected-resource" = mkMcpLocation {
            exactPath = "/.well-known/oauth-protected-resource";
            methodsRegex = "GET|HEAD";
            maxBodySize = "16k";
            rateLimitZone = "t3_mcp_discovery";
            rateLimitBurst = 10;
          };
          "= /.well-known/oauth-protected-resource/mcp" = mkMcpLocation {
            exactPath = "/.well-known/oauth-protected-resource/mcp";
            methodsRegex = "GET|HEAD";
            maxBodySize = "16k";
            rateLimitZone = "t3_mcp_discovery";
            rateLimitBurst = 10;
          };
          "= /.well-known/oauth-authorization-server" = mkMcpLocation {
            exactPath = "/.well-known/oauth-authorization-server";
            methodsRegex = "GET|HEAD";
            maxBodySize = "16k";
            rateLimitZone = "t3_mcp_discovery";
            rateLimitBurst = 10;
          };
          "= /mcp" = mkMcpLocation {
            exactPath = "/mcp";
            methodsRegex = "GET|POST|DELETE";
            keepAuthorization = true;
            streaming = true;
            maxBodySize = "10m";
          };
          "= /oauth/mcp/register" = mkMcpLocation {
            exactPath = "/oauth/mcp/register";
            methodsRegex = "POST";
          };
          "= /oauth/mcp/authorize" = mkMcpLocation {
            exactPath = "/oauth/mcp/authorize";
            methodsRegex = "GET|HEAD";
          };
          "= /oauth/mcp/approval" = mkMcpLocation {
            exactPath = "/oauth/mcp/approval";
            methodsRegex = "POST";
          };
          "= /oauth/mcp/decision" = mkMcpLocation {
            exactPath = "/oauth/mcp/decision";
            methodsRegex = "POST";
          };
          "= /oauth/mcp/token" = mkMcpLocation {
            exactPath = "/oauth/mcp/token";
            methodsRegex = "POST";
            maxBodySize = "64k";
            rateLimitZone = "t3_mcp_token";
            rateLimitBurst = 5;
          };
          "= /oauth/mcp/revoke" = mkMcpLocation {
            exactPath = "/oauth/mcp/revoke";
            methodsRegex = "POST";
          };
          "= /connect-agent" = mkMcpLocation {
            exactPath = "/connect-agent";
            methodsRegex = "GET|HEAD";
          };
          "^~ /assets/" = mkMcpLocation {
            prefixPath = "/assets/";
            methodsRegex = "GET|HEAD";
          };
          # Required by the /connect-agent SPA root loader (OEn()).
          # Cookie and Authorization are scrubbed so only unauthenticated metadata is returned.
          "= /api/auth/session" = mkMcpLocation {
            exactPath = "/api/auth/session";
            methodsRegex = "GET|HEAD";
          };
          "/" = {
            extraConfig = "return 404;";
          };
        };
      };
    };

    systemd.services.cloudflared-t3-mcp = {
      description = "Cloudflare Tunnel for T3 Code MCP and OAuth endpoints";
      after = [
        "network-online.target"
        "nginx.service"
      ];
      wants = [ "network-online.target" ];
      requires = [ "nginx.service" ];
      wantedBy = [ "multi-user.target" ];
      serviceConfig = {
        DynamicUser = true;
        LoadCredential = [ "credentials.json:${effectiveCredentialsFile}" ];
        ExecStart = "${pkgs.cloudflared}/bin/cloudflared tunnel --config ${cloudflaredConfig} --no-autoupdate --loglevel info --metrics 127.0.0.1:0 --edge-ip-version 4 run";
        Restart = "on-failure";
        RestartSec = "5s";
        NoNewPrivileges = true;
        PrivateTmp = true;
        PrivateDevices = true;
        PrivateUsers = true;
        ProtectSystem = "strict";
        ProtectHome = true;
        ProtectProc = "invisible";
        ProcSubset = "pid";
        ProtectClock = true;
        ProtectHostname = true;
        ProtectKernelTunables = true;
        ProtectKernelModules = true;
        ProtectKernelLogs = true;
        ProtectControlGroups = true;
        RestrictNamespaces = true;
        RestrictRealtime = true;
        RestrictSUIDSGID = true;
        LockPersonality = true;
        MemoryDenyWriteExecute = true;
        SystemCallArchitectures = "native";
        SystemCallFilter = [ "@system-service" ];
        RestrictAddressFamilies = [
          "AF_INET"
          "AF_INET6"
          "AF_UNIX"
        ];
        CapabilityBoundingSet = "";
        AmbientCapabilities = "";
        UMask = "0077";
      };
    };
  };
}
