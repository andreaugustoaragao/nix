{
  lib,
  pkgs,
  ...
}:

let
  secretEnvFile = "/var/lib/searx/env";
in
{
  # Local-only SearXNG metasearch daemon for agent `web_search` (and interactive
  # queries on 127.0.0.1:18888). Bound strictly to loopback with JSON enabled,
  # rate-limiter disabled, and no firewall exposure.
  services.searx = {
    enable = true;
    openFirewall = false;
    configureUwsgi = false;
    redisCreateLocally = false;
    environmentFile = secretEnvFile;

    settings = {
      use_default_settings = true;

      server = {
        bind_address = "127.0.0.1";
        port = 18888;
        secret_key = "$SEARX_SECRET_KEY";
        limiter = false;
        image_proxy = false;
        method = "GET";
      };

      search = {
        formats = [
          "html"
          "json"
        ];
        safe_search = 0;
      };

      outgoing = {
        request_timeout = 3.0;
        max_request_timeout = 6.0;
        pool_connections = 50;
        pool_maxsize = 15;
        enable_http2 = true;
      };

      # Override default engines: disable broken/CAPTCHA-blocked engines and
      # enable reliable backends alongside `google cse` and `wikipedia`.
      engines = [
        {
          name = "bing";
          disabled = false;
        }
        {
          name = "nixos wiki";
          disabled = false;
        }
        {
          name = "duckduckgo";
          disabled = true;
        }
        {
          name = "brave";
          disabled = true;
        }
        {
          name = "wikidata";
          disabled = true;
        }
        {
          name = "radio browser";
          disabled = true;
        }
      ];
    };
  };

  systemd.services = {
    searx-secret = {
      description = "Generate host-local SearXNG secret key";
      before = [
        "searx-init.service"
        "searx.service"
      ];
      wantedBy = [ "multi-user.target" ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        UMask = "0077";
      };
      script = ''
        install -d -m 0700 /var/lib/searx
        if [ ! -s ${lib.escapeShellArg secretEnvFile} ]; then
          key="$(${pkgs.openssl}/bin/openssl rand -hex 32)"
          printf 'SEARX_SECRET_KEY=%s\n' "$key" > ${lib.escapeShellArg secretEnvFile}.tmp
          chmod 0400 ${lib.escapeShellArg secretEnvFile}.tmp
          mv ${lib.escapeShellArg secretEnvFile}.tmp ${lib.escapeShellArg secretEnvFile}
        fi
      '';
    };

    searx-init = {
      requires = [ "searx-secret.service" ];
      after = [ "searx-secret.service" ];
    };

    searx = {
      requires = [ "searx-secret.service" ];
      after = [ "searx-secret.service" ];
      # Trust corporate/enterprise CAs from system/default.nix when querying
      # upstream search engines over HTTPS.
      environment = {
        SSL_CERT_FILE = "/etc/ssl/certs/ca-certificates.crt";
        REQUESTS_CA_BUNDLE = "/etc/ssl/certs/ca-certificates.crt";
      };
    };
  };

  environment.sessionVariables = {
    SEARXNG_ENDPOINT = "http://127.0.0.1:18888";
  };
}
