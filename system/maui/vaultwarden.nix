{ config, ... }:
let
  cloudflare = import ./cloudflare-ips.nix;
in
{
  services.vaultwarden = {
    enable = true;
    config = {
      DOMAIN = "https://vw.faragao.net";
      ROCKET_ADDRESS = "127.0.0.1";
      ROCKET_PORT = "8000";
      SIGNUPS_ALLOWED = false;
      SIGNUPS_VERIFY = true;
      #SIGNUPS_DOMAINS_WHITELIST = "faragao.net";
      INVITATIONS_ALLOWED = true;
      INVITATION_ORG_NAME = "faragao.net Family";
      EMERGENCY_ACCESS_ALLOWED = true;
      PUSH_ENABLED = true;
      SMTP_HOST = "smtp.mx.cloudflare.net";
      SMTP_PORT = 465;
      SMTP_SECURITY = "force_tls";
      SMTP_USERNAME = "api_token";
      SMTP_FROM = "vaultwarden@alerts.faragao.net";
      SMTP_FROM_NAME = "faragao.net Vaultwarden";
      #DATA_FOLDER = "/data/services/vw/data";
    };
    environmentFile = config.sops.secrets.vaultwarden_env.path;
    backupDir = "/data/services/vw/backup";
  };

  systemd.services.vaultwarden = {
    after = [ "data.mount" ];
    requires = [ "data.mount" ];
  };

  services.nginx.virtualHosts."vw.faragao.net" = {
    forceSSL = true;
    useACMEHost = "faragao.net";
    # Restrict Vaultwarden admin panel to trusted wired, management, and WireGuard networks.
    locations."^~ /admin" = {
      proxyPass = "http://127.0.0.1:8000";
      recommendedProxySettings = true;
      extraConfig = ''
        allow 127.0.0.1;
        allow 192.168.10.0/24;
        allow 192.168.50.0/24;
        allow 192.168.60.0/24;
        deny all;
      '';
    };
    locations."/" = {
      proxyPass = "http://127.0.0.1:8000";
      recommendedProxySettings = true;
      proxyWebsockets = true;
      extraConfig = ''
        allow 127.0.0.1;
        allow 192.168.10.0/24;
        allow 192.168.20.0/24;
        allow 192.168.50.0/24;
        allow 192.168.60.0/24;
        allow 192.168.61.2;
        # Cloudflare IPv4 ranges (https://www.cloudflare.com/ips-v4)
        ${cloudflare.nginxAllowBlock}
        deny all;
      '';
    };
  };
}
