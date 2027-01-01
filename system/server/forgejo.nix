{
  config,
  hostName,
  lib,
  pkgs,
  ...
}:

let
  cfg = config.services.forgejo;
in
{
  config = lib.mkIf (hostName == "tala") {
    assertions = [
      {
        assertion =
          if lib.versions.major cfg.package.version == "15" then
            lib.versionAtLeast cfg.package.version "15.0.15"
          else
            lib.versionAtLeast cfg.package.version "17.0.5";
        message = "CVE-2026-159194 floor violated: services.forgejo.package (${cfg.package.version}) must be >= 15.0.15 (LTS) or >= 17.0.5 (stable). Run `nix flake update nixpkgs`.";
      }
    ];

    sops.secrets."forgejo_oidc_client_secret" = {
      sopsFile = ../../secrets/tala.yaml;
      owner = "root";
      group = "root";
      mode = "0400";
      restartUnits = [ "forgejo.service" ];
    };

    sops.secrets."forgejo_metrics_token" = {
      sopsFile = ../../secrets/tala.yaml;
      owner = "root";
      group = "root";
      mode = "0400";
      restartUnits = [ "forgejo.service" ];
    };

    services.forgejo = {
      enable = true;
      package = pkgs.forgejo-lts;
      stateDir = "/var/lib/forgejo";
      lfs.enable = true;
      dump.enable = false;

      database = {
        type = "postgres";
        createDatabase = true;
        socket = "/run/postgresql";
        name = "forgejo";
        user = "forgejo";
      };

      secrets.metrics.TOKEN = config.sops.secrets."forgejo_metrics_token".path;

      settings = {
        DEFAULT = {
          APP_NAME = "faragao.net Git";
          RUN_MODE = "prod";
        };

        database = {
          MAX_OPEN_CONNS = 25;
          MAX_IDLE_CONNS = 5;
          CONN_MAX_LIFETIME = "30m";
          LOG_SQL = false;
        };

        server = {
          PROTOCOL = "http";
          HTTP_ADDR = "192.168.40.10";
          HTTP_PORT = 3000;
          LOCAL_ROOT_URL = "http://192.168.40.10:3000/";
          DOMAIN = "git.faragao.net";
          ROOT_URL = "https://git.faragao.net/";
          LANDING_PAGE = "login";
          DISABLE_ROUTER_LOG = false;
          ENABLE_GZIP = false;
          DISABLE_SSH = false;
          START_SSH_SERVER = true;
          BUILTIN_SSH_SERVER_USER = "git";
          SSH_DOMAIN = "git.faragao.net";
          SSH_PORT = 2222;
          SSH_LISTEN_HOST = "192.168.40.10";
          SSH_LISTEN_PORT = 2222;
          SSH_SERVER_HOST_KEYS = "ssh/forgejo.ed25519";
          SSH_SERVER_CIPHERS = "chacha20-poly1305@openssh.com,aes256-gcm@openssh.com,aes128-gcm@openssh.com";
          SSH_SERVER_KEY_EXCHANGES = "mlkem768x25519-sha256,sntrup761x25519-sha512@openssh.com,curve25519-sha256,curve25519-sha256@libssh.org";
          SSH_SERVER_MACS = "hmac-sha2-256-etm@openssh.com,hmac-sha2-512-etm@openssh.com";
          SSH_EXPOSE_ANONYMOUS = false;
          MINIMUM_KEY_SIZE_CHECK = true;
        };

        service = {
          DISABLE_REGISTRATION = true;
          ALLOW_ONLY_EXTERNAL_REGISTRATION = true;
          SHOW_REGISTRATION_BUTTON = false;
          REQUIRE_SIGNIN_VIEW = true;
          ENABLE_INTERNAL_SIGNIN = true;
          ENABLE_BASIC_AUTHENTICATION = false;
          ENABLE_OPENID_SIGNIN = false;
          ENABLE_OPENID_SIGNUP = false;
          ENABLE_NOTIFY_MAIL = false;
          DEFAULT_KEEP_EMAIL_PRIVATE = true;
          DEFAULT_ALLOW_CREATE_ORGANIZATION = true;
          DEFAULT_USER_IS_RESTRICTED = false;
          DEFAULT_USER_VISIBILITY = "private";
          DEFAULT_ORG_VISIBILITY = "private";
          ALLOWED_USER_VISIBILITY_MODES = "private";
          NO_REPLY_ADDRESS = "noreply.git.faragao.net";
        };

        "service.explore" = {
          REQUIRE_SIGNIN_VIEW = true;
          DISABLE_USERS_PAGE = true;
          DISABLE_ORGANIZATIONS_PAGE = false;
          DISABLE_CODE_PAGE = false;
        };

        repository = {
          DEFAULT_PRIVATE = "private";
          FORCE_PRIVATE = false;
          DISABLE_HTTP_GIT = false;
          ENABLE_PUSH_CREATE_USER = false;
          ENABLE_PUSH_CREATE_ORG = false;
          DISABLE_DOWNLOAD_SOURCE_ARCHIVES = false;
        };

        security = {
          INSTALL_LOCK = true;
          MIN_PASSWORD_LENGTH = 20;
          PASSWORD_COMPLEXITY = "lower,upper,digit,spec";
          PASSWORD_HASH_ALGO = "argon2";
          DISABLE_GIT_HOOKS = true;
          ONLY_ALLOW_PUSH_IF_GITEA_ENVIRONMENT_SET = true;
          REVERSE_PROXY_LIMIT = 1;
          REVERSE_PROXY_TRUSTED_PROXIES = "192.168.40.3/32";
          COOKIE_REMEMBER_NAME = "__Host-forgejo_remember";
        };

        session = {
          COOKIE_NAME = "__Host-forgejo_session";
          COOKIE_SECURE = true;
          SAME_SITE = "lax";
          PROVIDER = "db";
          SESSION_LIFE_TIME = 86400;
        };

        oauth2_client = {
          REGISTER_EMAIL_CONFIRM = false;
          OPENID_CONNECT_SCOPES = "openid email profile";
          ENABLE_AUTO_REGISTRATION = true;
          USERNAME = "nickname";
          UPDATE_AVATAR = false;
          ACCOUNT_LINKING = "disabled";
        };

        actions.ENABLED = false;

        migrations = {
          ALLOW_LOCALNETWORKS = false;
          SKIP_TLS_VERIFY = false;
          BLOCKED_DOMAINS = "faragao.net,*.faragao.net,localhost,*.local,*.home.arpa";
          MAX_ATTEMPTS = 2;
        };

        webhook = {
          ALLOWED_HOST_LIST = "external";
          SKIP_TLS_VERIFY = false;
          DELIVER_TIMEOUT = 10;
        };

        federation.ENABLED = false;
        packages.ENABLED = false;

        picture = {
          DISABLE_GRAVATAR = true;
          ENABLE_FEDERATED_AVATAR = false;
        };

        "cron.update_checker".ENABLED = false;

        metrics = {
          ENABLED = true;
          ENABLED_ISSUE_BY_LABEL = false;
          ENABLED_ISSUE_BY_REPOSITORY = false;
        };

        other = {
          SHOW_FOOTER_VERSION = false;
          SHOW_FOOTER_TEMPLATE_LOAD_TIME = false;
          ENABLE_SITEMAP = false;
          ENABLE_FEED = false;
        };

        mailer.ENABLED = false;
      };
    };

    systemd.services.forgejo = {
      after = [
        "network-online.target"
        "sops-nix.service"
        "docker-authentik-server.service"
      ];
      wants = [ "network-online.target" ];
      onFailure = lib.mkIf config.services.faragao-netwatch.enable [
        "netwatch-unit-alert@%n.service"
      ];
      serviceConfig.LoadCredential = [
        "oidc_client_secret:${config.sops.secrets."forgejo_oidc_client_secret".path}"
      ];
      preStart = lib.mkAfter ''
        (
          set +x
          umask 077
          exe='${lib.getExe cfg.package}'
          cfg_file='${cfg.customDir}/conf/app.ini'
          stamp_file='${cfg.customDir}/conf/.oidc-authentik.sha256'
          sec_file="$CREDENTIALS_DIRECTORY/oidc_client_secret"
          discovery_url='https://auth.faragao.net/application/o/forgejo/.well-known/openid-configuration'
          client_id='faragao-forgejo'

          ssh_key_dir='${cfg.stateDir}/data/ssh'
          ssh_key_file="$ssh_key_dir/forgejo.ed25519"
          ${pkgs.coreutils}/bin/install -d -m 0700 "$ssh_key_dir"
          if [ ! -s "$ssh_key_file" ]; then
            ${pkgs.coreutils}/bin/rm -f "$ssh_key_file" "$ssh_key_file.pub"
            ${pkgs.openssh}/bin/ssh-keygen -q -t ed25519 -N "" -C "forgejo@git.faragao.net" -f "$ssh_key_file"
            ${pkgs.coreutils}/bin/chmod 0600 "$ssh_key_file"
            ${pkgs.coreutils}/bin/chmod 0644 "$ssh_key_file.pub"
          fi

          if [ ! -r "$sec_file" ]; then
            echo "forgejo preStart: OIDC client secret credential is missing" >&2
            exit 1
          fi
          oidc_secret="$(${pkgs.coreutils}/bin/tr -d '\r\n' < "$sec_file")"
          if [ -z "$oidc_secret" ]; then
            echo "forgejo preStart: OIDC client secret credential is empty" >&2
            exit 1
          fi

          oidc_ready=0
          for ((attempt = 1; attempt <= 20; attempt++)); do
            if ${pkgs.curl}/bin/curl -fsS --max-time 5 -o /dev/null "$discovery_url" 2>/dev/null; then
              oidc_ready=1
              break
            fi
            ${pkgs.coreutils}/bin/sleep 2
          done

          oidc_args=(
            --name "Authentik"
            --provider "openidConnect"
            --key "$client_id"
            --auto-discover-url "$discovery_url"
            --scopes "openid"
            --scopes "email"
            --scopes "profile"
            --required-claim-name "groups"
            --required-claim-value "faragao-admins"
            --group-claim-name "groups"
            --admin-group "faragao-admins"
            --skip-local-2fa
          )

          spec_hash="$(
            {
              printf 'v1\n'
              printf '%s\n' "''${oidc_args[@]}"
              printf '%s\n' "$oidc_secret"
            } | ${pkgs.coreutils}/bin/sha256sum | ${pkgs.gawk}/bin/awk '{print $1}'
          )"

          auth_list="$("$exe" --config "$cfg_file" admin auth list 2>/dev/null || true)"
          existing_id="$(printf '%s\n' "$auth_list" | ${pkgs.gawk}/bin/awk -F'\t' '$1 ~ /^[0-9]+$/ && $2 == "Authentik" { print $1; exit }')"
          if [ -z "$existing_id" ]; then
            existing_id="$(printf '%s\n' "$auth_list" | ${pkgs.gawk}/bin/awk '$1 ~ /^[0-9]+$/ && $2 == "Authentik" { print $1; exit }')"
          fi

          if [ -z "$existing_id" ]; then
            if [ "$oidc_ready" -ne 1 ]; then
              echo "forgejo preStart: Authentik OIDC discovery ($discovery_url) unreachable after 20 attempts; cannot create Authentik auth source" >&2
              exit 1
            fi
            if ! oauth_out="$("$exe" --config "$cfg_file" admin auth add-oauth "''${oidc_args[@]}" --secret "$oidc_secret" 2>&1)"; then
              oauth_out="''${oauth_out//"$oidc_secret"/[REDACTED]}"
              echo "forgejo preStart: failed to create Authentik OIDC auth source: $oauth_out" >&2
              exit 1
            fi
            printf '%s\n' "$spec_hash" > "$stamp_file"
          else
            prev_hash=""
            if [ -r "$stamp_file" ]; then
              prev_hash="$(${pkgs.coreutils}/bin/tr -d '\r\n' < "$stamp_file")"
            fi
            if [ "$prev_hash" != "$spec_hash" ]; then
              if [ "$oidc_ready" -ne 1 ]; then
                echo "forgejo preStart: Authentik OIDC discovery ($discovery_url) unreachable after 20 attempts; cannot update Authentik auth source (id=$existing_id)" >&2
                exit 1
              fi
              if ! oauth_out="$("$exe" --config "$cfg_file" admin auth update-oauth --id "$existing_id" "''${oidc_args[@]}" --secret "$oidc_secret" 2>&1)"; then
                oauth_out="''${oauth_out//"$oidc_secret"/[REDACTED]}"
                echo "forgejo preStart: failed to update Authentik OIDC auth source (id=$existing_id): $oauth_out" >&2
                exit 1
              fi
              printf '%s\n' "$spec_hash" > "$stamp_file"
            elif [ "$oidc_ready" -ne 1 ]; then
              echo "forgejo preStart: warning: Authentik OIDC discovery ($discovery_url) unreachable after 20 attempts; continuing with existing auth source (id=$existing_id) for break-glass admin access" >&2
            fi
          fi
        )
      '';
    };

    networking.firewall = {
      extraCommands = ''
        iptables -w -A nixos-fw -s 192.168.40.3/32 -p tcp --dport 3000 -j nixos-fw-accept
        iptables -w -A nixos-fw -s 192.168.40.3/32 -p tcp --dport 2222 -j nixos-fw-accept

        iptables -w -N forgejo-egress 2>/dev/null || true
        iptables -w -F forgejo-egress
        iptables -w -A forgejo-egress -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
        iptables -w -A forgejo-egress -d 127.0.0.53/32 -p udp --dport 53 -j RETURN
        iptables -w -A forgejo-egress -d 127.0.0.53/32 -p tcp --dport 53 -j RETURN
        iptables -w -A forgejo-egress -d 192.168.100.2/32 -p udp --dport 53 -j RETURN
        iptables -w -A forgejo-egress -d 192.168.100.2/32 -p tcp --dport 53 -j RETURN
        iptables -w -A forgejo-egress -d 192.168.40.10/32 -p tcp --dport 3000 -j RETURN
        iptables -w -A forgejo-egress -d 192.168.40.3/32 -p tcp --dport 443 -j RETURN
        iptables -w -A forgejo-egress -d 0.0.0.0/8 -j REJECT --reject-with icmp-port-unreachable
        iptables -w -A forgejo-egress -d 127.0.0.0/8 -j REJECT --reject-with icmp-port-unreachable
        iptables -w -A forgejo-egress -d 10.0.0.0/8 -j REJECT --reject-with icmp-port-unreachable
        iptables -w -A forgejo-egress -d 172.16.0.0/12 -j REJECT --reject-with icmp-port-unreachable
        iptables -w -A forgejo-egress -d 192.168.0.0/16 -j REJECT --reject-with icmp-port-unreachable
        iptables -w -A forgejo-egress -d 100.64.0.0/10 -j REJECT --reject-with icmp-port-unreachable
        iptables -w -A forgejo-egress -d 169.254.0.0/16 -j REJECT --reject-with icmp-port-unreachable
        iptables -w -A forgejo-egress -d 224.0.0.0/4 -j REJECT --reject-with icmp-port-unreachable
        iptables -w -A forgejo-egress -d 240.0.0.0/4 -j REJECT --reject-with icmp-port-unreachable
        iptables -w -A forgejo-egress -d 255.255.255.255/32 -j REJECT --reject-with icmp-port-unreachable
        iptables -w -C OUTPUT -m owner --uid-owner forgejo -j forgejo-egress 2>/dev/null \
          || iptables -w -A OUTPUT -m owner --uid-owner forgejo -j forgejo-egress

        ip6tables -w -N forgejo-egress6 2>/dev/null || true
        ip6tables -w -F forgejo-egress6
        ip6tables -w -A forgejo-egress6 -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
        ip6tables -w -A forgejo-egress6 -d ::/128 -j REJECT --reject-with icmp6-port-unreachable
        ip6tables -w -A forgejo-egress6 -d ::1/128 -j REJECT --reject-with icmp6-port-unreachable
        ip6tables -w -A forgejo-egress6 -d ::ffff:0:0/96 -j REJECT --reject-with icmp6-port-unreachable
        ip6tables -w -A forgejo-egress6 -d fc00::/7 -j REJECT --reject-with icmp6-port-unreachable
        ip6tables -w -A forgejo-egress6 -d fe80::/10 -j REJECT --reject-with icmp6-port-unreachable
        ip6tables -w -A forgejo-egress6 -d ff00::/8 -j REJECT --reject-with icmp6-port-unreachable
        ip6tables -w -C OUTPUT -m owner --uid-owner forgejo -j forgejo-egress6 2>/dev/null \
          || ip6tables -w -A OUTPUT -m owner --uid-owner forgejo -j forgejo-egress6
      '';

      extraStopCommands = ''
        iptables -w -D nixos-fw -s 192.168.40.3/32 -p tcp --dport 3000 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -s 192.168.40.3/32 -p tcp --dport 2222 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D OUTPUT -m owner --uid-owner forgejo -j forgejo-egress 2>/dev/null || true
        iptables -w -F forgejo-egress 2>/dev/null || true
        iptables -w -X forgejo-egress 2>/dev/null || true

        ip6tables -w -D OUTPUT -m owner --uid-owner forgejo -j forgejo-egress6 2>/dev/null || true
        ip6tables -w -F forgejo-egress6 2>/dev/null || true
        ip6tables -w -X forgejo-egress6 2>/dev/null || true
      '';
    };
  };
}
