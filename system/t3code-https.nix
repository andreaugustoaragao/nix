{
  config,
  lib,
  hostName,
  ...
}:
let
  accessLines =
    txt:
    builtins.filter (
      l:
      l != ""
      && !(lib.hasPrefix "#" l)
      && (lib.hasPrefix "allow " l || lib.hasPrefix "deny " l || lib.hasPrefix "satisfy " l)
    ) (map lib.trim (lib.splitString "\n" txt));

  mobileOnlyAllowlist = [
    "allow 192.168.60.2;"
    "allow 192.168.60.4;"
    "deny all;"
  ];

  noLocationAccessOverride =
    vhost: lib.all (loc: accessLines (loc.extraConfig or "") == [ ]) (lib.attrValues vhost.locations);

  mkT3ProxyLocation =
    {
      upstream,
      hostHeader,
    }:
    {
      proxyPass = upstream;
      proxyWebsockets = true;
      extraConfig = ''
        client_max_body_size 100m;
        proxy_buffering off;
        proxy_read_timeout 3600s;
        proxy_send_timeout 3600s;
        proxy_set_header Host ${hostHeader};
        proxy_set_header X-Forwarded-Host ${hostHeader};
        proxy_set_header Forwarded "";
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
      '';
    };
in
lib.mkMerge [
  (lib.mkIf (hostName == "prl-dev-vm") {
    # Allow nginx to bind explicit wg0/enp0s5 IPs (192.168.60.3, 10.211.55.4)
    # before networkd finishes address assignment or while offline.
    boot.kernel.sysctl."net.ipv4.ip_nonlocal_bind" = 1;

    security.acme.certs."t3-work.faragao.net" = {
      environmentFile = config.sops.secrets.acme_cloudflare_env.path;
      group = config.services.nginx.group;
    };

    systemd.services."acme-order-renew-fulcrum.faragao.net".serviceConfig = {
      Restart = lib.mkForce "on-failure";
      RestartSec = lib.mkForce "5min";
    };

    systemd.services."acme-order-renew-t3-work.faragao.net".serviceConfig = {
      Restart = lib.mkForce "on-failure";
      RestartSec = lib.mkForce "5min";
    };

    services.nginx.virtualHosts = {
      "_" = {
        default = true;
        rejectSSL = true;
        extraConfig = "return 444;";
        listen = [
          {
            addr = "192.168.60.3";
            port = 443;
            ssl = true;
          }
          {
            addr = "10.211.55.4";
            port = 443;
            ssl = true;
          }
          {
            addr = "127.0.0.1";
            port = 443;
            ssl = true;
          }
        ];
      };
      "t3-work.faragao.net" = {
        onlySSL = true;
        useACMEHost = "t3-work.faragao.net";
        listen = [
          {
            addr = "192.168.60.3";
            port = 443;
            ssl = true;
          }
          {
            addr = "10.211.55.4";
            port = 443;
            ssl = true;
          }
          {
            addr = "127.0.0.1";
            port = 443;
            ssl = true;
          }
        ];
        extraConfig = ''
          allow 127.0.0.1;
          allow 10.211.55.2;
          allow 192.168.60.2;
          allow 192.168.60.3;
          allow 192.168.60.4;
          allow 192.168.10.75;
          deny all;
        '';
        locations."/" = mkT3ProxyLocation {
          upstream = "http://127.0.0.1:3773";
          hostHeader = "t3-work.faragao.net";
        };
      };
    };

    assertions = [
      (
        let
          fulcrumVhost = config.services.nginx.virtualHosts."fulcrum.faragao.net";
          fulcrumExtra = fulcrumVhost.extraConfig or "";
        in
        {
          assertion =
            accessLines fulcrumExtra == mobileOnlyAllowlist
            && noLocationAccessOverride fulcrumVhost
            && builtins.length fulcrumVhost.listen == 1
            && (
              let
                l = builtins.head fulcrumVhost.listen;
              in
              l.addr == "192.168.60.3" && l.port == 443 && l.ssl && !l.proxyProtocol
            );
          message = "prl-dev-vm: fulcrum.faragao.net must remain bound solely to 192.168.60.3:443 with exact server-level allowlist restricted to 192.168.60.2 and 192.168.60.4 and no location access overrides.";
        }
      )
    ];
  })
  (lib.mkIf (hostName == "workstation") {
    security.acme.certs."t3-ws.faragao.net" = {
      environmentFile = config.sops.secrets.acme_cloudflare_env.path;
      group = config.services.nginx.group;
    };

    systemd.services."acme-order-renew-t3-ws.faragao.net".serviceConfig = {
      Restart = lib.mkForce "on-failure";
      RestartSec = lib.mkForce "5min";
    };

    services.nginx.virtualHosts = {
      "_t3code-ws" = {
        serverName = "_";
        default = true;
        rejectSSL = true;
        extraConfig = "return 444;";
        listen = [
          {
            addr = "0.0.0.0";
            port = 8443;
            ssl = true;
          }
        ];
      };
      "t3-ws.faragao.net" = {
        onlySSL = true;
        useACMEHost = "t3-ws.faragao.net";
        listen = [
          {
            addr = "0.0.0.0";
            port = 8443;
            ssl = true;
          }
        ];
        extraConfig = ''
          allow 127.0.0.1;
          allow 192.168.10.75;
          allow 192.168.10.76;
          allow 192.168.10.77;
          allow 192.168.60.2;
          allow 192.168.60.3;
          allow 192.168.60.4;
          deny all;
        '';
        # Phase 1 keeps `t3 serve` bound to 192.168.10.75:3773 so existing
        # Desktop sessions stay connected until Phase 2 loopback lockdown.
        locations."/" = mkT3ProxyLocation {
          upstream = "http://192.168.10.75:3773";
          hostHeader = "t3-ws.faragao.net:8443";
        };
      };
    };

    assertions = [
      (
        let
          tylerVhost = config.services.nginx.virtualHosts."tyler-approve.faragao.net";
          tylerExtra = tylerVhost.extraConfig or "";
        in
        {
          assertion =
            accessLines tylerExtra == mobileOnlyAllowlist
            && noLocationAccessOverride tylerVhost
            && tylerVhost.listen != [ ]
            && lib.all (l: l.addr == "0.0.0.0" && l.port == 443 && l.ssl && !l.proxyProtocol) tylerVhost.listen;
          message = "workstation: tyler-approve.faragao.net must remain solely on 0.0.0.0:443 with exact server-level allowlist restricted to 192.168.60.2 and 192.168.60.4 and no location access overrides.";
        }
      )
    ];
  })
]
