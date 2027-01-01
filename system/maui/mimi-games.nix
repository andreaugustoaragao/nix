{ pkgs, ... }:
let
  familyAllowlist = ''
    allow 127.0.0.1;
    allow 192.168.10.0/24;
    allow 192.168.20.0/24;
    allow 192.168.50.0/24;
    allow 192.168.60.0/24;
    allow 192.168.61.2;
    deny all;
  '';

  securityHeaders = ''
    add_header X-Content-Type-Options "nosniff" always;
    add_header Referrer-Policy "no-referrer" always;
  '';

  noCacheLocation = {
    extraConfig = ''
      add_header Cache-Control "no-cache" always;
      ${securityHeaders}
    '';
  };

  mkPwaVhost = root: {
    forceSSL = true;
    useACMEHost = "faragao.net";
    inherit root;
    extraConfig = familyAllowlist;
    locations = {
      "= /manifest.webmanifest" = {
        extraConfig = ''
          types { application/manifest+json webmanifest; }
          default_type application/manifest+json;
          add_header Cache-Control "no-cache" always;
          ${securityHeaders}
        '';
      };
      "= /sw.js" = noCacheLocation;
      "= /registerSW.js" = noCacheLocation;
      "= /index.html" = noCacheLocation;
      "^~ /assets/" = {
        extraConfig = ''
          add_header Cache-Control "public, max-age=31536000, immutable" always;
          ${securityHeaders}
        '';
      };
      "/" = {
        tryFiles = "$uri $uri/ /index.html";
        extraConfig = securityHeaders;
      };
    };
  };
in
{
  environment.systemPackages = [ pkgs.rsync ];

  systemd.tmpfiles.rules = [
    "d /var/lib/mimi-games 0755 adm nginx -"
    "d /var/lib/mimi-games/mimikoban 0755 adm nginx -"
    "d /var/lib/mimi-games/mimidoku 0755 adm nginx -"
  ];

  services.nginx.virtualHosts = {
    "mimikoban.faragao.net" = mkPwaVhost "/var/lib/mimi-games/mimikoban";
    "mimidoku.faragao.net" = mkPwaVhost "/var/lib/mimi-games/mimidoku";
  };
}
