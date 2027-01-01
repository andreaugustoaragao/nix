{
  config,
  pkgs,
  lib,
  inputs,
  owner,
  ...
}:
let
  tylerPkg = inputs.tyler.packages.${pkgs.stdenv.hostPlatform.system}.tyler;
  tylerApproveUid = 22842;
  ownerUid = config.users.users.${owner.name}.uid or null;
  ownerUidStr = if ownerUid != null then toString ownerUid else "UNSET";

  gatewayTokenScript = pkgs.writeShellApplication {
    name = "tyler-mobile-approve-token";
    runtimeInputs = with pkgs; [
      coreutils
      openssl
    ];
    text = ''
      umask 077
      state_dir="/var/lib/tyler-mobile-approve-gateway"
      token_file="''${state_dir}/token"
      hmac_key_file="''${state_dir}/hmac-key"
      run_dir="/run/tyler-mobile-approve"
      auth_conf="''${run_dir}/auth.conf"

      current_tmp=""
      cleanup() {
        if [[ -n "$current_tmp" ]]; then
          rm -f "$current_tmp"
        fi
      }
      trap cleanup EXIT

      install -d -o root -g root -m 0700 "$state_dir"

      ensure_hex_secret() {
        local path="$1"
        local label="$2"
        local existing=""
        if [[ -e "$path" || -L "$path" ]]; then
          if [[ -f "$path" && ! -L "$path" ]]; then
            existing="$(tr -d '\r\n' < "$path" 2>/dev/null || true)"
          fi
          if [[ "$existing" =~ ^[0-9a-fA-F]{64}$ ]]; then
            chown root:root "$path"
            chmod 0400 "$path"
            return 0
          fi
          local backup
          backup="''${path}.corrupt.$(date +%s)"
          echo "tyler-mobile-approve-token: warning: ''${label} at ''${path} is empty or not 64 hex chars; moving aside to ''${backup} and regenerating" >&2
          mv -f "$path" "$backup"
          chown root:root "$backup" 2>/dev/null || true
          chmod 0400 "$backup" 2>/dev/null || true
        fi

        current_tmp="$(mktemp "''${state_dir}/.''${label}.XXXXXX")"
        openssl rand -hex 32 | tr -d '\r\n' > "$current_tmp"
        chown root:root "$current_tmp"
        chmod 0400 "$current_tmp"
        sync "$current_tmp"
        mv -f "$current_tmp" "$path"
        current_tmp=""
        sync "$state_dir"
      }

      ensure_hex_secret "$token_file" "token"
      ensure_hex_secret "$hmac_key_file" "hmac-key"

      token="$(tr -d '\r\n' < "$token_file")"
      if [[ ! "$token" =~ ^[0-9a-fA-F]{64}$ ]]; then
        echo "tyler-mobile-approve-token: invalid 64-hex gateway token in ''${token_file}" >&2
        exit 1
      fi
      hmac_key="$(tr -d '\r\n' < "$hmac_key_file")"
      if [[ ! "$hmac_key" =~ ^[0-9a-fA-F]{64}$ ]]; then
        echo "tyler-mobile-approve-token: invalid 64-hex approvers HMAC key in ''${hmac_key_file}" >&2
        exit 1
      fi

      install -d -o root -g nginx -m 0750 "$run_dir"
      current_tmp="$(mktemp "''${run_dir}/.auth.conf.XXXXXX")"
      printf 'proxy_set_header X-Tyler-Gateway-Auth "%s";\n' "$token" > "$current_tmp"
      chown root:nginx "$current_tmp"
      chmod 0440 "$current_tmp"
      sync "$current_tmp"
      mv -f "$current_tmp" "$auth_conf"
      current_tmp=""

      pub_dir="/var/lib/tyler-mobile-approve-pub"
      if [[ -L "$pub_dir" ]]; then
        echo "tyler-mobile-approve-token: refusing symlink at ''${pub_dir}" >&2
        exit 1
      fi
      if [[ -e "$pub_dir" && ! -d "$pub_dir" ]]; then
        echo "tyler-mobile-approve-token: refusing non-directory at ''${pub_dir}" >&2
        exit 1
      fi
      install -d -o tyler-approve -g tyler-approve -m 0755 "$pub_dir"
      chown tyler-approve:tyler-approve "$pub_dir"
      chmod 0755 "$pub_dir"
    '';
  };
in
{
  # Pin the workstation owner's UID explicitly (matches live workstation uid 1000)
  # so `tyler-mobile-approve-bridge` never falls back to a silent hardcoded UID.
  users.users.${owner.name}.uid = lib.mkDefault 1000;

  assertions = [
    {
      assertion = ownerUid != null;
      message = "tyler-mobile-approve: users.users.${owner.name}.uid must be explicitly defined so bridge XDG_RUNTIME_DIR and InaccessiblePaths match the owner's actual UID.";
    }
  ];

  # Dedicated unprivileged system account for the HTTP/WebAuthn gateway (`H1`).
  # Isolates network-facing approval traffic from the owner's home directory,
  # Wayland/D-Bus sockets, and vault-admin sockets; vault operations cross only
  # through the narrow `SO_PEERCRED`-verified `tyler-mobile-approve-bridge`.
  users.groups.tyler-approve = { };
  users.users.tyler-approve = {
    uid = tylerApproveUid;
    isSystemUser = true;
    group = "tyler-approve";
  };

  security.acme = {
    acceptTerms = true;
    defaults = {
      email = "adm@faragao.net";
      dnsProvider = "cloudflare";
      dnsResolver = "1.1.1.1";
    };
    certs."tyler-approve.faragao.net" = {
      # Operator note (L3): currently consumes the shared `acme_cloudflare_env`
      # secret from `secrets/maui.yaml`. On next credential rotation, split out
      # a dedicated Cloudflare DNS-01 API token scoped solely to
      # `tyler-approve.faragao.net` in a workstation-only sops file.
      environmentFile = config.sops.secrets.acme_cloudflare_env.path;
      group = config.services.nginx.group;
    };
  };

  # L4: Tighten retry cadence on the actual Lego/Cloudflare DNS-01 order/renew
  # unit (`Type=oneshot` without `RemainAfterExit`, where systemd allows
  # `Restart=on-failure`). The companion `acme-tyler-approve.faragao.net` unit
  # only generates the local minica bootstrap cert (`RemainAfterExit=true`).
  systemd.services."acme-order-renew-tyler-approve.faragao.net".serviceConfig = {
    Restart = lib.mkForce "on-failure";
    RestartSec = lib.mkForce "5min";
  };

  services.nginx = {
    enable = true;
    recommendedTlsSettings = true;
    virtualHosts = {
      "_" = {
        default = true;
        rejectSSL = true;
        listen = [
          {
            addr = "0.0.0.0";
            port = 443;
            ssl = true;
          }
        ];
      };
      "tyler-approve.faragao.net" = {
        onlySSL = true;
        useACMEHost = "tyler-approve.faragao.net";
        listen = [
          {
            addr = "0.0.0.0";
            port = 443;
            ssl = true;
          }
        ];
        # Server-level allowlist so any future location blocks inherit it (L1).
        # Operator note (L5): verify OPNsense anti-spoof / WireGuard peer
        # AllowedIPs & firewall rules ensure only authenticated WireGuard peers
        # can reach this host with source IPs 192.168.60.2 or 192.168.60.4.
        extraConfig = ''
          allow 192.168.60.2;
          allow 192.168.60.4;
          deny all;
        '';
        locations."/" = {
          proxyPass = "http://127.0.0.1:3774";
          extraConfig = ''
            client_max_body_size 64k;
            proxy_buffering off;
            proxy_set_header Host $host;
            proxy_set_header X-Real-IP $remote_addr;
            proxy_set_header X-Forwarded-Proto $scheme;
            # auth.conf sets `proxy_set_header X-Tyler-Gateway-Auth "<token>";`,
            # unconditionally replacing any client-supplied header.
            include /run/tyler-mobile-approve/auth.conf;
          '';
        };
      };
    };
  };

  # Bypass workstation-kubernetes.nix's lan0 :443 DNAT (`172.30.75.2:443`) for
  # the two WireGuard mobile approval peers so their HTTPS requests terminate
  # locally on host nginx (`tyler-approve.faragao.net`) instead of the K8s VM.
  networking.nat.extraCommands = ''
    iptables -w -t nat -I nixos-nat-pre 1 -i lan0 -s 192.168.60.2/32 -d 192.168.10.75/32 -p tcp --dport 443 -j RETURN
    iptables -w -t nat -I nixos-nat-pre 1 -i lan0 -s 192.168.60.4/32 -d 192.168.10.75/32 -p tcp --dport 443 -j RETURN
  '';

  systemd.tmpfiles.rules = [
    "d /var/lib/tyler-mobile-approve-pub 0755 tyler-approve tyler-approve -"
  ];

  systemd.services.tyler-mobile-approve-token = {
    description = "Provision Tyler Mobile Approval Gateway shared auth token and HMAC key";
    after = [ "local-fs.target" ];
    before = [
      "nginx.service"
      "tyler-mobile-approve.service"
    ];
    wantedBy = [
      "multi-user.target"
      "nginx.service"
      "tyler-mobile-approve.service"
    ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = lib.getExe gatewayTokenScript;
    };
  };

  systemd.services.nginx = {
    after = [ "tyler-mobile-approve-token.service" ];
    requires = [ "tyler-mobile-approve-token.service" ];
  };

  # Companion AF_UNIX-only bridge running as the workstation owner (`L7`/`H1`)
  # to proxy narrow, allowlisted approval operations to `/run/user/<uid>/tyler/*/vault-admin.sock`
  # exclusively for `SO_PEERCRED` peer UID `tyler-approve` (22842).
  systemd.services.tyler-mobile-approve-bridge = {
    description = "Tyler Mobile Approval Vault Socket Bridge";
    after = [ "local-fs.target" ];
    before = [ "tyler-mobile-approve.service" ];
    wantedBy = [ "multi-user.target" ];
    serviceConfig = {
      User = owner.name;
      Group = "tyler-approve";
      Environment = [ "XDG_RUNTIME_DIR=/run/user/${ownerUidStr}" ];
      RuntimeDirectory = "tyler-mobile-approve-bridge";
      RuntimeDirectoryMode = "0750";
      UMask = "0007";
      Restart = "on-failure";
      RestartSec = "2s";
      ExecStart = lib.concatStringsSep " " [
        "${tylerPkg}/bin/tyler-vault-ctl"
        "mobile-bridge"
        "--socket /run/tyler-mobile-approve-bridge/bridge.sock"
        "--peer-uid ${toString tylerApproveUid}"
        "--profiles automation-personal,automation-work"
      ];
      # No `PrivateUsers` so `SO_PEERCRED` returns true host UIDs.
      RestrictAddressFamilies = [ "AF_UNIX" ];
      IPAddressDeny = "any";
      TemporaryFileSystem = "/home:ro";
      InaccessiblePaths = [
        "-/run/user/${ownerUidStr}/bus"
        "-/run/user/${ownerUidStr}/systemd"
      ];
      SystemCallFilter = [ "@system-service" ];
      SystemCallArchitectures = "native";
      PrivateDevices = true;
      ProtectKernelLogs = true;
      ProtectClock = true;
      ProtectHostname = true;
      RestrictNamespaces = true;
      RestrictRealtime = true;
      ProtectProc = "invisible";
      ProcSubset = "pid";
      NoNewPrivileges = true;
      PrivateTmp = true;
      ProtectSystem = "strict";
      ProtectKernelTunables = true;
      ProtectKernelModules = true;
      ProtectControlGroups = true;
      LockPersonality = true;
      MemoryDenyWriteExecute = true;
      RestrictSUIDSGID = true;
      CapabilityBoundingSet = "";
      AmbientCapabilities = "";
    };
  };

  systemd.services.tyler-mobile-approve = {
    description = "Tyler Mobile WebAuthn Approval Gateway";
    after = [
      "network.target"
      "tyler-mobile-approve-token.service"
      "tyler-mobile-approve-bridge.service"
    ];
    wants = [ "tyler-mobile-approve-bridge.service" ];
    requires = [ "tyler-mobile-approve-token.service" ];
    wantedBy = [ "multi-user.target" ];
    serviceConfig = {
      User = "tyler-approve";
      Group = "tyler-approve";
      Restart = "on-failure";
      RestartSec = "2s";
      LoadCredential = [
        "gateway-token:/var/lib/tyler-mobile-approve-gateway/token"
        "approvers-hmac-key:/var/lib/tyler-mobile-approve-gateway/hmac-key"
      ];
      StateDirectory = "tyler-mobile-approve";
      StateDirectoryMode = "0700";
      ReadWritePaths = [ "/var/lib/tyler-mobile-approve-pub" ];
      RuntimeDirectory = "tyler-mobile-approve-ctl";
      RuntimeDirectoryMode = "0700";
      ExecStart = lib.concatStringsSep " " [
        "${tylerPkg}/bin/tyler-vault-ctl"
        "mobile-serve"
        "--listen 127.0.0.1:3774"
        "--origin https://tyler-approve.faragao.net"
        "--rp-id tyler-approve.faragao.net"
        "--state-file /var/lib/tyler-mobile-approve/approvers.json"
        "--public-approvers-file /var/lib/tyler-mobile-approve-pub/approvers-pub.json"
        "--ctl-socket /run/tyler-mobile-approve-ctl/ctl.sock"
        "--ctl-root-only"
        "--bridge-socket /run/tyler-mobile-approve-bridge/bridge.sock"
        "--profiles automation-personal,automation-work"
      ];
      # No `PrivateUsers` so `SO_PEERCRED` returns true host UIDs (`22842` to bridge, `0` to ctl).
      TemporaryFileSystem = "/home:ro";
      InaccessiblePaths = [ "-/run/user" ];
      RestrictAddressFamilies = [
        "AF_INET"
        "AF_UNIX"
      ];
      IPAddressAllow = [ "localhost" ];
      IPAddressDeny = "any";
      SystemCallFilter = [ "@system-service" ];
      SystemCallArchitectures = "native";
      PrivateDevices = true;
      ProtectKernelLogs = true;
      ProtectClock = true;
      ProtectHostname = true;
      RestrictNamespaces = true;
      RestrictRealtime = true;
      ProtectProc = "invisible";
      ProcSubset = "pid";
      UMask = "0077";
      NoNewPrivileges = true;
      PrivateTmp = true;
      ProtectSystem = "strict";
      ProtectKernelTunables = true;
      ProtectKernelModules = true;
      ProtectControlGroups = true;
      LockPersonality = true;
      MemoryDenyWriteExecute = true;
      RestrictSUIDSGID = true;
      CapabilityBoundingSet = "";
      AmbientCapabilities = "";
    };
  };
}
