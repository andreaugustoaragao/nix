_:
let
  cloudflare = import ./cloudflare-ips.nix;

  publicAndLanIngress = ''
    allow 127.0.0.1;
    allow 192.168.10.0/24;
    allow 192.168.20.0/24;
    allow 192.168.40.0/24;
    allow 192.168.50.0/24;
    allow 192.168.60.0/24;
    allow 192.168.61.2;
    # Cloudflare IPv4 ranges (https://www.cloudflare.com/ips-v4)
    ${cloudflare.nginxAllowBlock}
    deny all;
  '';

  operatorOnlyIngress = ''
    allow 127.0.0.1;
    allow 192.168.10.75;
    allow 192.168.50.0/24;
    allow 192.168.60.0/24;
    deny all;
  '';

  proxyHeaders = ''
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $forgejo_client_ip;
    proxy_set_header X-Forwarded-For $forgejo_client_ip;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header X-Forwarded-Host $host;
    proxy_set_header X-Forwarded-Server $host;
  '';
in
{
  services.nginx = {
    commonHttpConfig = ''
      geo $remote_addr $is_cloudflare_peer {
        default 0;
        ${cloudflare.nginxGeoBlock}
      }
      map "$is_cloudflare_peer:$http_cf_connecting_ip" $forgejo_client_ip {
        "~^1:(.+)$" $1;
        default $remote_addr;
      }
    '';

    streamConfig = ''
      upstream forgejo_ssh_backend {
        server 192.168.40.10:2222;
      }
      server {
        listen 2222 so_keepalive=on;
        allow 127.0.0.1;
        allow 192.168.10.75;
        allow 192.168.50.0/24;
        allow 192.168.60.0/24;
        deny all;
        proxy_connect_timeout 10s;
        proxy_timeout 1h;
        proxy_pass forgejo_ssh_backend;
      }
    '';

    virtualHosts."git.faragao.net" = {
      forceSSL = true;
      useACMEHost = "faragao.net";
      extraConfig = ''
        client_max_body_size 512m;
      '';
      locations = {
        "= /metrics" = {
          return = "404";
        };
        "~ ^/(admin|api/v1/admin)(/|$)" = {
          proxyPass = "http://192.168.40.10:3000";
          proxyWebsockets = true;
          recommendedProxySettings = false;
          extraConfig = ''
            ${operatorOnlyIngress}
            ${proxyHeaders}
          '';
        };
        "/" = {
          proxyPass = "http://192.168.40.10:3000";
          proxyWebsockets = true;
          recommendedProxySettings = false;
          extraConfig = ''
            ${publicAndLanIngress}
            ${proxyHeaders}
            proxy_request_buffering off;
            proxy_read_timeout 300s;
            proxy_send_timeout 300s;
          '';
        };
      };
    };
  };

  systemd.services.nginx = {
    after = [ "network-online.target" ];
    wants = [ "network-online.target" ];
  };

  networking.firewall = {
    extraCommands = ''
      iptables -w -A nixos-fw -s 192.168.10.75/32 -p tcp --dport 2222 -j nixos-fw-accept
      iptables -w -A nixos-fw -s 192.168.50.0/24 -p tcp --dport 2222 -j nixos-fw-accept
      iptables -w -A nixos-fw -s 192.168.60.0/24 -p tcp --dport 2222 -j nixos-fw-accept
    '';
    extraStopCommands = ''
      iptables -w -D nixos-fw -s 192.168.10.75/32 -p tcp --dport 2222 -j nixos-fw-accept 2>/dev/null || true
      iptables -w -D nixos-fw -s 192.168.50.0/24 -p tcp --dport 2222 -j nixos-fw-accept 2>/dev/null || true
      iptables -w -D nixos-fw -s 192.168.60.0/24 -p tcp --dport 2222 -j nixos-fw-accept 2>/dev/null || true
    '';
  };
}
