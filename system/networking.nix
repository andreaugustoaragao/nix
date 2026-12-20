{
  config,
  pkgs,
  lib,
  wirelessInterface,
  hostName,
  kubernetesVmAddress,
  isVm,
  isServer,
  isWorkMachine,
  personalOnly,
  ...
}:

let
  enNetwork = config.systemd.network.networks."10-ethernet";
  enConfig = enNetwork.networkConfig;
  resolveSettings = config.services.resolved.settings.Resolve;
in
{
  # Install wpa_gui when wireless is enabled
  environment.systemPackages = lib.mkIf (wirelessInterface != null) [
    pkgs.wpa_supplicant_gui
  ];
  systemd = {
    network = {
      # hostname is now set in system/default.nix from metadata
      enable = true;
      networks = {
        "10-ethernet" = {
          matchConfig.Name = if hostName == "workstation" then "lan0" else "en*";
          networkConfig =
            if hostName == "prl-dev-vm" then
              {
                Address = "10.211.55.4/24";
                Gateway = "10.211.55.1";
                # Use only the Parallels host DNS proxy so systemd-resolved
                # never rotates onto public resolvers and breaks split-horizon
                # corporate/VPN DNS.
                DNS = [
                  "10.211.55.1"
                ];
                IPv6AcceptRA = true;
              }
            else if hostName == "vmw-dev-vm" then
              # VMware Fusion vmnet8 NAT (see /Library/Preferences/VMware Fusion/
              # vmnet8/nat.conf on mac-work: hostIp=192.168.150.1, NAT IP=.2).
              # Pinning .5 outside Fusion's DHCP pool (typically .128-.254) so
              # the IP is stable for ssh + /etc/hosts entries on mac-work.
              {
                Address = "192.168.150.5/24";
                Gateway = "192.168.150.2";
                # Use only the VMware NAT DNS proxy so split-horizon corporate/VPN
                # DNS stays reachable through mac-work.
                DNS = [
                  "192.168.150.2"
                ];
                IPv6AcceptRA = true;
              }
            else if hostName == "workstation" then
              {
                Address = "192.168.10.75/24";
                Gateway = "192.168.10.1";
                DNS = [
                  "192.168.100.2"
                ];
                IPv6AcceptRA = true;
              }
            else if hostName == "tala" then
              {
                Address = "192.168.40.10/24";
                Gateway = "192.168.40.1";
                DNS = [
                  "192.168.100.2"
                  "9.9.9.9"
                  "1.1.1.1"
                ];
                IPv6AcceptRA = true;
              }
            else
              {
                DHCP = "yes";
                IPv6AcceptRA = true;
              };
          dns = lib.mkIf (isVm && hostName != "prl-dev-vm" && hostName != "vmw-dev-vm") [
            "1.1.1.1#cloudflare-dns.com"
            "8.8.8.8#dns.google"
          ];
          ipv6AcceptRAConfig = {
            RouteMetric = 1024;
          };
        };

        # Tell networkd to ignore container/K3s veth interfaces — their constant
        # creation/destruction floods the journal with carrier-change noise.
        "01-veth-ignore" = {
          matchConfig.Name = "veth*";
          linkConfig.Unmanaged = true;
        };
      };
    };
  };

  networking = {
    useNetworkd = true;
    useDHCP = false;

    # Conditional wireless configuration
    wireless = lib.mkIf (wirelessInterface != null) {
      enable = true;
      interfaces = [ wirelessInterface ];
      userControlled = true; # Allow user-space configuration

      # Networks configured via SOPS secrets
      networks = {
        # Home network - using SOPS secret
        "FARAGAO" = {
          pskRaw = "ext:wifi_password_home";
          priority = if hostName == "workstation" then 1 else 10;
        };

        # Work network - using SOPS secret
        "FARAGAO_WORK" = {
          pskRaw = "ext:wifi_password_work";
          priority = if hostName == "workstation" then 5 else 1;
        };
      }
      // lib.optionalAttrs (hostName == "workstation") {
        # Hidden management network (VLAN 50, pinned 192.168.50.75) - workstation-only SOPS secret
        "faragao_mgmt" = {
          pskRaw = "ext:wifi_password_mgmt";
          priority = 20;
          hidden = true;
        };
      };

      # Secrets file containing SOPS secrets for wpa_supplicant
      secretsFile =
        if hostName == "workstation" then
          config.sops.templates."wifi_env_workstation".path
        else
          "/run/secrets/wifi_env";
    };
  };

  # Wireless network configuration for systemd-networkd
  systemd.network.networks."20-wireless" = lib.mkIf (wirelessInterface != null) {
    matchConfig.Name = wirelessInterface;
    networkConfig = {
      DHCP = "yes";
      IPv6AcceptRA = true;
    };
    # On workstation only: don't accept DHCP/RA-supplied DNS on wifi, and
    # skip DHCPv4 NTP host routes so 192.168.100.2/32 doesn't hijack OPNsense
    # SSH/DNS/NTP traffic onto wlp12s0 while lan0 is up (while keeping UseNTP
    # and the metric-2048 default route as automatic wired fallback).
    dhcpV4Config = {
      RouteMetric = 2048; # Higher metric than ethernet (prefers ethernet when both available)
      UseDNS = lib.mkIf (hostName == "workstation") false;
      RoutesToNTP = lib.mkIf (hostName == "workstation") false;
    };
    ipv6AcceptRAConfig = {
      RouteMetric = 2048;
      UseDNS = lib.mkIf (hostName == "workstation") false;
    };
    # On workstation, source-based routing (table 50) keeps replies to
    # 192.168.50.75 returning via wlp12s0 -> VLAN 50 gateway even while lan0
    # owns the lower-metric main default route.
    routes = lib.mkIf (hostName == "workstation") [
      {
        Destination = "0.0.0.0/0";
        Gateway = "_dhcp4";
        Table = 50;
      }
    ];
    routingPolicyRules = lib.mkIf (hostName == "workstation") [
      {
        From = "192.168.50.75/32";
        Table = 50;
        Priority = 100;
      }
    ];
  };

  # Outbound WireGuard tunnel on prl-dev-vm to OPNsense wg0 so phone Herdr/Rex
  # reach prl-dev-vm (192.168.60.3:22) without modifying mac-work. Scoped strictly
  # to 192.168.60.0/24 so work routing and Parallels DNS stay untouched.
  networking.wireguard.interfaces = lib.mkIf (hostName == "prl-dev-vm") {
    wg0 = {
      ips = [ "192.168.60.3/32" ];
      mtu = 1380;
      dynamicEndpointRefreshSeconds = 60;
      privateKeyFile = config.sops.secrets.wg_private_key.path;
      peers = [
        {
          name = "chief-tui-opn";
          publicKey = "rDfGyCM4w2oKg7e0ZOs8Msd2V7TmmjMnE2ii0FMJ9FU=";
          presharedKeyFile = config.sops.secrets.wg_psk.path;
          allowedIPs = [ "192.168.60.0/24" ];
          endpoint = "wg.faragao.net:51820";
          persistentKeepalive = 25;
        }
      ];
    };
  };

  # Disable network-wait-online on desktops/laptops/VMs for faster boot;
  # keep it enabled on servers so NFS mounts, explicit-IP listeners (nginx :3101),
  # and alert units wait until enp* has its static IP configured.
  systemd.services.systemd-networkd-wait-online.enable = lib.mkIf (!isServer) (lib.mkForce false);
  systemd.network.wait-online = lib.mkIf isServer {
    anyInterface = true;
    timeout = 30;
  };

  # ============================================================================
  # DNS resolver — global config on systemd-resolved
  # ============================================================================
  # The per-link DNS configured on the "10-ethernet" network only kicks
  # in when that link is marked DefaultRoute=yes. On multi-NIC hosts (or
  # when wireless is also active), resolved sometimes lists DNS on the
  # wrong link and falls back to public resolvers instead of 192.168.100.2.
  # Setting Global DNS on resolved sidesteps link-routing entirely — every
  # lookup goes through 192.168.100.2 first regardless of which link won.
  services.resolved = {
    enable = true;
    settings.Resolve = lib.mkMerge [
      (lib.mkIf (hostName == "prl-dev-vm" || hostName == "workstation" || hostName == "tala") {
        LLMNR = "no";
      })
      (lib.mkIf (hostName == "workstation") {
        DNS = "192.168.100.2";
        FallbackDNS = "9.9.9.9 1.1.1.1";
        Domains = "faragao.net";
        MulticastDNS = "no";
      })
      (lib.mkIf (hostName == "prl-dev-vm") {
        # Keep positive caching but never cache negative (NODATA/NXDOMAIN)
        # answers across host sleep/wake or VPN reconnect windows, and disable
        # compiled-in public FallbackDNS so carrier flaps never bypass the
        # Parallels host DNS proxy.
        DNS = "10.211.55.1";
        FallbackDNS = "";
        Cache = "no-negative";
      })
      (lib.mkIf (hostName == "vmw-dev-vm") {
        DNS = "192.168.150.2";
        FallbackDNS = "";
        Cache = "no-negative";
      })
    ];
  };

  # FQDN: hostname --fqdn → workstation.faragao.net.
  networking.domain = lib.mkIf (hostName == "workstation") "faragao.net";

  # Enable NTP time synchronization via systemd-timesyncd
  # mkForce needed to override parallels-guest.nix which disables it for VMs
  services.timesyncd.enable = lib.mkForce true;

  # ============================================================================
  # Kernel tuning — larger UDP buffers for QUIC (cloudflared, etc.)
  # ============================================================================
  boot.kernel.sysctl = {
    "net.core.rmem_max" = 7500000;
    "net.core.wmem_max" = 7500000;

    # BBR + fq pacing — better throughput/latency over WAN, neutral on LAN.
    "net.core.default_qdisc" = "fq";
    "net.ipv4.tcp_congestion_control" = "bbr";

    # Prevent new interfaces (K3s/Docker veths) from auto-generating IPv6
    # link-local addresses. The constant address churn triggers Chrome's
    # netlink watcher → ERR_NETWORK_CHANGED on every pod lifecycle event.
    "net.ipv6.conf.default.disable_ipv6" = 1;

    # -------------------------
    # Dev / load-testing tuning
    # -------------------------
    # Widen ephemeral port range (~64K ports instead of ~28K)
    "net.ipv4.ip_local_port_range" = "1024 65535";
    # Free TIME_WAIT sockets faster (15s instead of 60s)
    "net.ipv4.tcp_fin_timeout" = 15;
    # Reuse TIME_WAIT sockets for outgoing connections
    "net.ipv4.tcp_tw_reuse" = 1;
    # Keep congestion window between bursts (avoids ramp-up penalty)
    "net.ipv4.tcp_slow_start_after_idle" = 0;
    # TFO for both client and server (useful for local test servers)
    "net.ipv4.tcp_fastopen" = 3;
    # Detect dead connections faster (5min instead of 2h)
    "net.ipv4.tcp_keepalive_time" = 300;
  };

  # ============================================================================
  # Local DNS — friendly names for reverse-proxied services
  # ============================================================================
  networking.extraHosts = lib.mkIf (hostName == "workstation") ''
    192.168.10.75  infinity.local
    127.0.1.1      workstation.faragao.net workstation
  '';

  networking.hosts."127.0.0.1" =
    lib.optionals (!personalOnly && !isServer && hostName != "workstation" && hostName != "prl-dev-vm")
      [
        "grafana.local"
        "loki.local"
        "prometheus.local"
      ]
    ++ lib.optionals (hostName == "prl-dev-vm" || hostName == "vmw-dev-vm") [
      "fulcrum.local"
    ]
    ++ lib.optionals (hostName == "workstation") [ "llm.local" ];

  # The Parallels desktop uses ingress on the dedicated Kubernetes VM.
  networking.hosts.${kubernetesVmAddress} = lib.mkIf (hostName == "prl-dev-vm") [
    "infinity.local"
  ];
  networking.hosts."192.168.150.5" = lib.mkIf (hostName == "vmw-dev-vm") [
    "infinity.local"
  ];

  # `mac-work` alias for the Apple Silicon laptop hosting these VMs.
  # The Mac's scutil names are pinned to IT's asset tag (G7CH2W2XYR),
  # so its Bonjour publishes `G7CH2W2XYR.local`, not `mac-work.local`.
  # Statically alias `mac-work` (and `mac-work.local`) to the
  # hypervisor's host-stub IP so existing service URLs keep working:
  #   prl-dev-vm  → 10.211.55.2  (bridge100, Parallels Shared; matches
  #                                whisper/local-llm bindHost)
  #   vmw-dev-vm  → 192.168.150.1 (vmnet8 host IP, from
  #                                /Library/Preferences/VMware Fusion/
  #                                vmnet8/nat.conf)
  networking.hosts."10.211.55.2" = lib.mkIf (hostName == "prl-dev-vm") [
    "mac-work"
    "mac-work.local"
  ];
  networking.hosts."192.168.150.1" = lib.mkIf (hostName == "vmw-dev-vm") [
    "mac-work"
    "mac-work.local"
  ];

  # ============================================================================
  # Firewall Configuration
  # ============================================================================
  networking.firewall = {
    enable = true;

    # Allowed TCP ports
    allowedTCPPorts =
      lib.optionals (!personalOnly && hostName != "prl-dev-vm") [ 22 ] # SSH
      ++
        lib.optionals (!personalOnly && !isServer && hostName != "prl-dev-vm" && hostName != "workstation")
          [
            6443 # K3s API server (required for pod-to-API-server traffic after kube-proxy DNAT)
          ]
      ++ lib.optionals (hostName == "vmw-dev-vm") [
        80 # K3s ingress (istio-ingress via klipper-lb) — infinity.local
        443
      ]
      ++ lib.optionals (hostName == "prl-dev-vm" || hostName == "vmw-dev-vm") [
        # Fulcrum HTTPS — source-run unit binds to 0.0.0.0:3100 so the
        # Parallels/VMware host (mac-work) can reach it at
        # https://<hostname>.local:3100.
        3100
      ];

    # Restrict SSH on prl-dev-vm to WireGuard wg0 only (phone peer 192.168.60.2).
    interfaces.wg0.allowedTCPPorts = lib.optionals (hostName == "prl-dev-vm") [ 22 ];

    # Allowed UDP ports
    allowedUDPPorts = lib.optionals (hostName == "workstation") [
      # cursor-bridge. The VM dials out through the Mac's LAN address, which
      # this host has no record of, so the port is open on the LAN. The
      # connection is authenticated by the pinned certificate.
      4243
    ];

    # Allowed TCP port ranges
    allowedTCPPortRanges = [
      # { from = 30000; to = 32767; }  # K3s NodePorts (uncomment if needed)
    ];

    # Allowed UDP port ranges
    allowedUDPPortRanges = [
      # { from = 30000; to = 32767; }  # K3s NodePorts (uncomment if needed)
    ];

    # Trust local interfaces for Docker and K3s
    trustedInterfaces =
      lib.optionals (!personalOnly && hostName != "prl-dev-vm" && hostName != "workstation") [ "docker0" ]
      ++
        lib.optionals (!personalOnly && !isServer && hostName != "prl-dev-vm" && hostName != "workstation")
          [
            "cni0"
            "flannel.1"
          ];

    # Log refused packets (useful for debugging)
    logRefusedConnections = true;
    logRefusedPackets = false; # Set to true only for debugging (can be noisy)

    # Allow ping
    allowPing = true;

    # Extra firewall commands (if needed)
    extraCommands = ''
      # Allow established connections
      iptables -A INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT

      # Allow loopback
      iptables -A INPUT -i lo -j ACCEPT
    ''
    + lib.optionalString (hostName == "prl-dev-vm") ''
      # SSH to this VM is only used by its Parallels Mac host.
      iptables -w -A nixos-fw -s 10.211.55.2/32 -p tcp --dport 22 -j nixos-fw-accept
      # Allow iPad WireGuard peer (192.168.60.4) to reach private Fulcrum HTTPS gateway (:3443).
      iptables -w -A nixos-fw -i wg0 -s 192.168.60.4/32 -d 192.168.60.3/32 -p tcp --dport 3443 -j nixos-fw-accept
    '';
  };

  assertions = [
    {
      assertion = hostName == "workstation" || !(config.networking.wireless.networks ? faragao_mgmt);
      message = "${hostName}: faragao_mgmt (VLAN 50) wireless config is restricted strictly to workstation.";
    }
  ]
  ++ lib.optionals isServer [
    {
      assertion = config.systemd.services.systemd-networkd-wait-online.enable or false;
      message = "${hostName}: server hosts must enable systemd-networkd-wait-online so NFS, nginx, and alert units order after network-online.target.";
    }
  ]
  ++ lib.optionals (isWorkMachine && isVm) [
    {
      assertion =
        (enConfig ? Gateway)
        && builtins.isString enConfig.Gateway
        && enConfig.Gateway != ""
        && (enConfig.DNS or [ ]) == [ enConfig.Gateway ]
        && (enNetwork.dns or [ ]) == [ ];
      message = "${hostName}: work VM 10-ethernet DNS must list only its hypervisor gateway so split-horizon corporate/VPN DNS never rotates onto public resolvers.";
    }
    {
      assertion = (resolveSettings.DNS or null) == (enConfig.Gateway or null);
      message = "${hostName}: services.resolved.settings.Resolve.DNS must match the hypervisor gateway (${enConfig.Gateway or "unset"}).";
    }
    {
      assertion = (resolveSettings.FallbackDNS or null) == "";
      message = "${hostName}: services.resolved.settings.Resolve.FallbackDNS must be empty to disable compiled-in public fallback resolvers.";
    }
    {
      assertion = (resolveSettings.Cache or null) == "no-negative";
      message = "${hostName}: services.resolved.settings.Resolve.Cache must be \"no-negative\" to avoid stale NODATA caching across host sleep/wake or VPN reconnects.";
    }
  ];

  services.nginx = lib.mkIf (hostName == "prl-dev-vm") {
    enable = true;
    virtualHosts."192.168.60.3" = {
      listen = [
        {
          addr = "192.168.60.3";
          port = 3443;
          ssl = true;
        }
      ];
      sslCertificate = "/home/aragao/.local/share/fulcrum/certs/localhost.pem";
      sslCertificateKey = "/home/aragao/.local/share/fulcrum/certs/localhost-key.pem";
      locations."/" = {
        proxyPass = "https://127.0.0.1:3100";
        proxyWebsockets = true;
        extraConfig = ''
          proxy_ssl_verify off;
          include /run/fulcrum-ipad-auth.conf;
        '';
      };
    };
  };

  systemd.services.nginx = lib.mkIf (hostName == "prl-dev-vm") {
    serviceConfig.ExecStartPre = pkgs.writeShellScript "fulcrum-ipad-auth-conf" ''
      set -euo pipefail
      key_file="/home/aragao/.local/share/fulcrum/access.key"
      if [ -r "$key_file" ]; then
        token="$(tr -d '\r\n' < "$key_file")"
        printf 'proxy_set_header Authorization "Bearer %s";\n' "$token" > /run/fulcrum-ipad-auth.conf
      else
        : > /run/fulcrum-ipad-auth.conf
      fi
      chown nginx:nginx /run/fulcrum-ipad-auth.conf
      chmod 0600 /run/fulcrum-ipad-auth.conf
    '';
  };
}
