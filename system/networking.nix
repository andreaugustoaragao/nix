{
  pkgs,
  lib,
  wirelessInterface,
  hostName,
  kubernetesVmAddress,
  isVm,
  isServer,
  isPersonalRole,
  isPersonalServer,
  isDualWorkstation,
  personalLanAddress,
  workLanAddress,
  ...
}:

let
  serverSshCidrs = [
    "192.168.10.75/32"
    "192.168.20.0/24"
    "192.168.40.0/24"
    "192.168.50.0/24"
    "192.168.60.0/24"
  ];
  workstationSshCidrs = [
    "192.168.10.0/24"
    "192.168.20.0/24"
    "192.168.50.0/24"
    "192.168.60.0/24"
  ];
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
          matchConfig.Name = "en*";
          networkConfig =
            if hostName == "prl-dev-vm" then
              {
                Address = "10.211.55.4/24";
                Gateway = "10.211.55.1";
                DNS = [
                  "10.211.55.1"
                  "1.1.1.1"
                  "8.8.8.8"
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
                DNS = [
                  "192.168.150.2"
                  "1.1.1.1"
                  "8.8.8.8"
                ];
                IPv6AcceptRA = true;
              }
            else if hostName == "workstation" then
              {
                Address = "${personalLanAddress}/24";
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
          addresses = lib.optionals isDualWorkstation [
            { Address = "${workLanAddress}/24"; }
          ];
          routes = lib.optionals isDualWorkstation [
            {
              Destination = "192.168.10.0/24";
              Scope = "link";
              PreferredSource = workLanAddress;
              Table = 1001;
            }
            {
              Gateway = "192.168.10.1";
              PreferredSource = workLanAddress;
              Table = 1001;
            }
          ];
          routingPolicyRules = lib.optionals isDualWorkstation [
            {
              Priority = 900;
              To = "127.0.0.0/8";
              Table = "main";
            }
            {
              Priority = 901;
              To = "172.30.75.0/30";
              Table = "main";
            }
            {
              Priority = 902;
              To = "172.30.76.0/30";
              Table = "main";
            }
            {
              Priority = 1000;
              User = "1001";
              Table = 1001;
            }
          ];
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
          priority = 10;
        };

        # Work network - using SOPS secret
        "FARAGAO_WORK" = {
          pskRaw = "ext:wifi_password_work";
          priority = 1;
        };
      };

      # Secrets file containing SOPS secrets for wpa_supplicant
      secretsFile = "/run/secrets/wifi_env";
    };
  };

  # Wireless network configuration for systemd-networkd
  systemd.network.networks."20-wireless" = lib.mkIf (wirelessInterface != null) {
    matchConfig.Name = wirelessInterface;
    networkConfig = {
      DHCP = "yes";
      IPv6AcceptRA = true;
    };
    # On workstation only: don't accept DHCP/RA-supplied DNS on wifi.
    # resolved's Global DNS (192.168.100.2) plus the ethernet per-link list
    # already covers DNS, and adding the wifi router's resolver pushes the
    # unioned nameserver count past 3, triggering kubelet's
    # DNSConfigForming warning on every K3s pod sync (resolv.conf hard
    # cap is 3 nameservers).
    dhcpV4Config = {
      RouteMetric = 2048; # Higher metric than ethernet (prefers ethernet when both available)
      UseDNS = lib.mkIf (hostName == "workstation") false;
    };
    ipv6AcceptRAConfig = {
      RouteMetric = 2048;
      UseDNS = lib.mkIf (hostName == "workstation") false;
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
  # in when that link is marked DefaultRoute=yes. With multiple en*
  # interfaces (enp11s0 down, enp5s0f0 carrying the actual route),
  # resolved sometimes lists the DNS on the wrong link, falls through
  # to the global fallback list (Quad9/Cloudflare/Google), and queries
  # never hit 192.168.100.2. Setting Global DNS on resolved sidesteps
  # link-routing entirely — every lookup goes through 192.168.100.2
  # first regardless of which link won the network match.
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
    172.30.75.2    infinity.local
    127.0.1.1      workstation.faragao.net workstation
  '';

  networking.hosts."127.0.0.1" =
    lib.optionals
      (!isPersonalRole && !isServer && hostName != "workstation" && hostName != "prl-dev-vm")
      [
        "grafana.local"
        "loki.local"
        "prometheus.local"
      ]
    ++ lib.optionals (hostName == "prl-dev-vm" || hostName == "vmw-dev-vm") [
      "fulcrum.local"
    ]
    ++ lib.optionals (hostName == "workstation") [ "llm.local" ];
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
      lib.optionals
        (!isPersonalRole && !isServer && hostName != "prl-dev-vm" && hostName != "workstation")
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

    allowedUDPPorts = [ ];

    allowedTCPPortRanges = [ ];
    allowedUDPPortRanges = [ ];

    # Trust local interfaces for Docker and K3s
    trustedInterfaces =
      lib.optionals (!isPersonalRole && hostName != "prl-dev-vm" && hostName != "workstation") [
        "docker0"
      ]
      ++
        lib.optionals
          (!isPersonalRole && !isServer && hostName != "prl-dev-vm" && hostName != "workstation")
          [
            "cni0"
            "flannel.1"
          ];

    logRefusedConnections = true;
    logRefusedPackets = false;
    allowPing = true;

    extraCommands = ''
      iptables -A INPUT -m conntrack --ctstate ESTABLISHED,RELATED -j ACCEPT
      iptables -A INPUT -i lo -j ACCEPT
    ''
    + lib.optionalString (hostName == "prl-dev-vm") ''
      iptables -w -A nixos-fw -s 10.211.55.2/32 -p tcp --dport 22 -j nixos-fw-accept
    ''
    + lib.optionalString (hostName == "vmw-dev-vm") ''
      iptables -w -A nixos-fw -s 192.168.150.1/32 -p tcp --dport 22 -j nixos-fw-accept
    ''
    + lib.optionalString isPersonalServer ''
      ${lib.concatMapStringsSep "\n" (cidr: ''
        iptables -w -A nixos-fw -s ${cidr} -p tcp --dport 22 -j nixos-fw-accept
      '') serverSshCidrs}
    ''
    + lib.optionalString isDualWorkstation ''
      ${lib.concatMapStringsSep "\n" (cidr: ''
        iptables -w -A nixos-fw -s ${cidr} -p tcp --dport 22 -j nixos-fw-accept
      '') workstationSshCidrs}
      # cursor-bridge listens only on the workstation's work LAN IP.
      iptables -w -A nixos-fw -d ${workLanAddress}/32 -p udp --dport 4243 -j nixos-fw-accept

      # Dual-role UID isolation chains (IPv4 OUTPUT + tap FORWARD).
      iptables -w -N work-uid-out 2>/dev/null || iptables -w -F work-uid-out
      iptables -w -D OUTPUT -m owner --uid-owner 1001 -j work-uid-out 2>/dev/null || true
      iptables -w -I OUTPUT 1 -m owner --uid-owner 1001 -j work-uid-out

      # Loopback cross-UID guard: block work user from personal CDP (9332) and personal local IP.
      iptables -w -A work-uid-out -o lo -d 127.0.0.1 -p tcp --dport 9332 -j REJECT --reject-with tcp-reset
      iptables -w -A work-uid-out -o lo -d ${personalLanAddress}/32 -j REJECT --reject-with icmp-admin-prohibited
      iptables -w -A work-uid-out -o lo -j RETURN

      # Non-loopback anti-spoof + homelab boundary: allow Maui :443 for vw.faragao.net only.
      iptables -w -A work-uid-out -s ${personalLanAddress}/32 -j DROP
      iptables -w -A work-uid-out -d ${personalLanAddress}/32 -j DROP
      iptables -w -A work-uid-out -d 192.168.50.0/24 -j DROP
      iptables -w -A work-uid-out -d 192.168.100.0/24 -p udp --dport 53 -j RETURN
      iptables -w -A work-uid-out -d 192.168.100.0/24 -p tcp --dport 53 -j RETURN
      iptables -w -A work-uid-out -d 192.168.100.0/24 -j DROP
      iptables -w -A work-uid-out -d 192.168.40.3/32 -p tcp --dport 443 -j RETURN
      iptables -w -A work-uid-out -d 192.168.40.0/24 -j DROP

      iptables -w -N personal-uid-out 2>/dev/null || iptables -w -F personal-uid-out
      iptables -w -D OUTPUT -m owner --uid-owner 1000 -j personal-uid-out 2>/dev/null || true
      iptables -w -I OUTPUT 1 -m owner --uid-owner 1000 -j personal-uid-out

      # Block personal user from work loopback listeners (Fulcrum + work CDP), work IP, and work VMs.
      iptables -w -A personal-uid-out -o lo -d 127.0.0.1 -p tcp -m multiport --dports 3100,3102,9331,9334 -j REJECT --reject-with tcp-reset
      iptables -w -A personal-uid-out -o lo -d ${workLanAddress}/32 -j REJECT --reject-with icmp-admin-prohibited
      iptables -w -A personal-uid-out -o lo -j RETURN
      iptables -w -A personal-uid-out -s ${workLanAddress}/32 -j DROP
      iptables -w -A personal-uid-out -d ${workLanAddress}/32 -j DROP
      iptables -w -A personal-uid-out -d 172.30.75.2/32 -j DROP
      iptables -w -A personal-uid-out -d 172.30.76.2/32 -j DROP

      # Block forwarded work-VM traffic from reaching homelab/management/personal host IPs.
      iptables -w -N work-tap-fwd 2>/dev/null || iptables -w -F work-tap-fwd
      iptables -w -D FORWARD -i k3s-tap -j work-tap-fwd 2>/dev/null || true
      iptables -w -D FORWARD -i worker-tap -j work-tap-fwd 2>/dev/null || true
      iptables -w -I FORWARD 1 -i k3s-tap -j work-tap-fwd
      iptables -w -I FORWARD 1 -i worker-tap -j work-tap-fwd
      iptables -w -A work-tap-fwd -d ${personalLanAddress}/32 -j DROP
      iptables -w -A work-tap-fwd -d ${workLanAddress}/32 -j DROP
      iptables -w -A work-tap-fwd -d 192.168.50.0/24 -j DROP
      iptables -w -A work-tap-fwd -d 192.168.100.0/24 -p udp --dport 53 -j RETURN
      iptables -w -A work-tap-fwd -d 192.168.100.0/24 -p tcp --dport 53 -j RETURN
      iptables -w -A work-tap-fwd -d 192.168.100.0/24 -j DROP
      iptables -w -A work-tap-fwd -d 192.168.40.0/24 -j DROP

      # Mirror loopback and local ULA isolation in ip6tables.
      ip6tables -w -N work-uid6-out 2>/dev/null || ip6tables -w -F work-uid6-out
      ip6tables -w -D OUTPUT -m owner --uid-owner 1001 -j work-uid6-out 2>/dev/null || true
      ip6tables -w -I OUTPUT 1 -m owner --uid-owner 1001 -j work-uid6-out
      ip6tables -w -A work-uid6-out -o lo -d ::1 -p tcp --dport 9332 -j REJECT --reject-with tcp-reset
      ip6tables -w -A work-uid6-out -o lo -j RETURN
      ip6tables -w -A work-uid6-out -d fc00::/7 -j DROP

      ip6tables -w -N personal-uid6-out 2>/dev/null || ip6tables -w -F personal-uid6-out
      ip6tables -w -D OUTPUT -m owner --uid-owner 1000 -j personal-uid6-out 2>/dev/null || true
      ip6tables -w -I OUTPUT 1 -m owner --uid-owner 1000 -j personal-uid6-out
      ip6tables -w -A personal-uid6-out -o lo -d ::1 -p tcp -m multiport --dports 3100,3102,9331,9334 -j REJECT --reject-with tcp-reset
    '';

    extraStopCommands = lib.optionalString isDualWorkstation ''
      iptables -w -D OUTPUT -m owner --uid-owner 1001 -j work-uid-out 2>/dev/null || true
      iptables -w -F work-uid-out 2>/dev/null || true
      iptables -w -X work-uid-out 2>/dev/null || true
      iptables -w -D OUTPUT -m owner --uid-owner 1000 -j personal-uid-out 2>/dev/null || true
      iptables -w -F personal-uid-out 2>/dev/null || true
      iptables -w -X personal-uid-out 2>/dev/null || true
      iptables -w -D FORWARD -i k3s-tap -j work-tap-fwd 2>/dev/null || true
      iptables -w -D FORWARD -i worker-tap -j work-tap-fwd 2>/dev/null || true
      iptables -w -F work-tap-fwd 2>/dev/null || true
      iptables -w -X work-tap-fwd 2>/dev/null || true
      ip6tables -w -D OUTPUT -m owner --uid-owner 1001 -j work-uid6-out 2>/dev/null || true
      ip6tables -w -F work-uid6-out 2>/dev/null || true
      ip6tables -w -X work-uid6-out 2>/dev/null || true
      ip6tables -w -D OUTPUT -m owner --uid-owner 1000 -j personal-uid6-out 2>/dev/null || true
      ip6tables -w -F personal-uid6-out 2>/dev/null || true
      ip6tables -w -X personal-uid6-out 2>/dev/null || true
    '';
  };

  # Enforce 192.168.10.76 SNAT on enp5s0f0 for aragao-work and TAP guests before MASQUERADE.
  networking.nat.extraCommands = lib.optionalString isDualWorkstation ''
    iptables -w -t nat -N workstation-snat 2>/dev/null || iptables -w -t nat -F workstation-snat
    iptables -w -t nat -D nixos-nat-post -j workstation-snat 2>/dev/null || true
    iptables -w -t nat -I nixos-nat-post 1 -j workstation-snat
    iptables -w -t nat -A workstation-snat -o enp5s0f0 -m owner --uid-owner 1001 -j SNAT --to-source ${workLanAddress}
    iptables -w -t nat -A workstation-snat -o enp5s0f0 -s 172.30.75.0/30 -j SNAT --to-source ${workLanAddress}
    iptables -w -t nat -A workstation-snat -o enp5s0f0 -s 172.30.76.0/30 -j SNAT --to-source ${workLanAddress}
  '';
  networking.nat.extraStopCommands = lib.optionalString isDualWorkstation ''
    iptables -w -t nat -D nixos-nat-post -j workstation-snat 2>/dev/null || true
    iptables -w -t nat -F workstation-snat 2>/dev/null || true
    iptables -w -t nat -X workstation-snat 2>/dev/null || true
  '';
}
