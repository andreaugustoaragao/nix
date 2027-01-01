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
  wifiMt7925Rebind = pkgs.writeShellApplication {
    name = "wifi-mt7925-rebind";
    runtimeInputs = with pkgs; [
      coreutils
      kmod
    ];
    text = ''
      set -euo pipefail
      log() { echo "wifi-mt7925-rebind: $*" >&2; }

      pci_dev=""
      for dev in /sys/bus/pci/devices/*; do
        [ -r "$dev/vendor" ] && [ -r "$dev/device" ] || continue
        if [ "$(cat "$dev/vendor")" = "0x14c3" ] && [ "$(cat "$dev/device")" = "0x0717" ]; then
          pci_dev="$dev"
          break
        fi
      done

      if [ -z "$pci_dev" ]; then
        log "MT7925 PCIe device (14c3:0717) not present; nothing to do"
        exit 0
      fi

      bdf="$(basename "$pci_dev")"
      if [ -L "$pci_dev/driver" ]; then
        log "$bdf already bound to $(basename "$(readlink -f "$pci_dev/driver")"); nothing to do"
        exit 0
      fi

      modprobe mt7925e || true
      driver_dir="/sys/bus/pci/drivers/mt7925e"

      for attempt in 1 2 3; do
        log "attempt $attempt/3: $bdf unbound (driver own failed); triggering PCIe FLR reset"
        if [ -w "$pci_dev/reset" ]; then
          echo 1 > "$pci_dev/reset" || true
        fi
        sleep 1
        if [ -w "$driver_dir/bind" ]; then
          echo "$bdf" > "$driver_dir/bind" 2>/dev/null || true
        fi
        sleep 1
        if [ -L "$pci_dev/driver" ]; then
          log "attempt $attempt: $bdf recovered and bound to mt7925e"
          exit 0
        fi
      done

      log "$bdf still unbound after 3 FLR attempts"
      exit 1
    '';
  };
in
{
  # Install wpa_gui when wireless is enabled
  environment.systemPackages = lib.optionals (wirelessInterface != null) [
    pkgs.wpa_supplicant_gui
    pkgs.iw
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
                ];
                IPv6AcceptRA = true;
              }
            else
              {
                DHCP = "yes";
                IPv6AcceptRA = true;
              };
          dns = lib.mkIf (isVm && hostName != "prl-dev-vm") [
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

  # Empirical WLAN RF + AQM tuning (workstation only; WAN SQM is handled
  # whole-network by OPNsense FQ-CoDel on igc1, so lan0 stays on clean fq):
  # - Disable MT7925 Wi-Fi power_save (cuts unloaded hop-1 p95/p99 spikes)
  # - Apply CAKE 480mbit AQM on 5 GHz wlp12s0
  systemd.services.workstation-net-tuning = lib.mkIf (hostName == "workstation") {
    description = "Apply workstation Wi-Fi power-save and CAKE AQM tuning";
    after = [
      "systemd-networkd.service"
      "wpa_supplicant-wlp12s0.service"
    ];
    wants = [ "systemd-networkd.service" ];
    wantedBy = [ "multi-user.target" ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = pkgs.writeShellScript "workstation-net-tuning" ''
        set -euo pipefail
        IW="${pkgs.iw}/bin/iw"
        TC="${pkgs.iproute2}/bin/tc"

        if [ -d /sys/class/net/wlp12s0 ]; then
          "$IW" dev wlp12s0 set power_save off || true
          "$TC" qdisc replace dev wlp12s0 root cake bandwidth 480mbit diffserv4 dual-srchost nat ack-filter || true
        fi
      '';
    };
  };

  # Outbound WireGuard tunnel on prl-dev-vm to OPNsense wg0 so phone/iPad
  # Herdr/Rex/T3 Code and workstation T3 Code can reach prl-dev-vm (192.168.60.3)
  # without modifying mac-work. Install routes explicitly so 192.168.10.75/32
  # replies route back via wg0 (table 60) while outbound LAN traffic (e.g.
  # cursor-bridge) stays on enp0s5 in the main table.
  networking.wireguard.interfaces = lib.mkIf (hostName == "prl-dev-vm") {
    wg0 = {
      ips = [ "192.168.60.3/32" ];
      mtu = 1380;
      dynamicEndpointRefreshSeconds = 60;
      privateKeyFile = config.sops.secrets.wg_private_key.path;
      allowedIPsAsRoutes = false;
      peers = [
        {
          name = "chief-tui-opn";
          publicKey = "rDfGyCM4w2oKg7e0ZOs8Msd2V7TmmjMnE2ii0FMJ9FU=";
          presharedKeyFile = config.sops.secrets.wg_psk.path;
          allowedIPs = [
            "192.168.60.0/24"
            "192.168.10.75/32"
          ];
          endpoint = "wg.faragao.net:51820";
          persistentKeepalive = 25;
        }
      ];
    };
  };

  systemd.network.networks."40-wg0" = lib.mkIf (hostName == "prl-dev-vm") {
    routes = [
      {
        Destination = "192.168.60.0/24";
      }
      {
        Destination = "192.168.10.75/32";
        PreferredSource = "192.168.60.3";
        Table = 60;
      }
    ];
    routingPolicyRules = [
      {
        To = "192.168.10.75/32";
        IPProtocol = "tcp";
        DestinationPort = "8443";
        Table = 60;
        Priority = 99;
      }
      {
        From = "192.168.60.3/32";
        Table = 60;
        Priority = 100;
      }
    ];
  };

  # Disable network-wait-online on desktops/laptops/VMs for faster boot;
  # keep it enabled on servers so NFS mounts, explicit-IP listeners (nginx :3101),
  # and alert units wait until enp* has its static IP configured.
  systemd.services.systemd-networkd-wait-online.enable = lib.mkIf (!isServer) (lib.mkForce false);

  # Primary connectivity on workstation is wired 5GbE (lan0). Decouple Wi-Fi
  # from network.target / multi-user.target so a slow or wedged MT7925 (e.g.
  # right after a BIOS update) never stalls boot and greetd for 90s waiting on
  # wlp12s0. Device activation starts wpa_supplicant as soon as wlp12s0 appears.
  systemd.services."wpa_supplicant-${
    if wirelessInterface != null then wirelessInterface else "disabled"
  }" =
    lib.mkIf (hostName == "workstation" && wirelessInterface != null) {
      before = lib.mkForce [ ];
      wantedBy = lib.mkForce [ "sys-subsystem-net-devices-${wirelessInterface}.device" ];
    };

  # MT7925 Wi-Fi (14c3:0717) can wedge in firmware-owned state across warm
  # reboots, BIOS flashes, or hibernate (`mt7925e: driver own failed`, -EIO).
  # A PCIe FLR reset + driver bind clears the MCU cleanly in ~1s, after which
  # device activation brings wpa_supplicant-wlp12s0 up automatically.
  systemd.services.wifi-mt7925-rebind =
    lib.mkIf (hostName == "workstation" && wirelessInterface != null)
      {
        description = "Recover MT7925 Wi-Fi via PCIe FLR if driver probe failed";
        after = [
          "systemd-user-sessions.service"
          "systemd-hibernate.service"
          "systemd-suspend.service"
        ];
        wantedBy = [
          "multi-user.target"
          "hibernate.target"
          "suspend.target"
        ];
        serviceConfig = {
          Type = "oneshot";
          ExecStart = lib.getExe wifiMt7925Rebind;
        };
      };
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
    ++ lib.optionals (hostName == "prl-dev-vm") [
      "fulcrum.local"
      "t3-work.faragao.net"
    ]
    ++ lib.optionals (hostName == "workstation") [
      "llm.local"
      "t3-ws.faragao.net"
    ];

  # The Parallels desktop uses ingress on the dedicated Kubernetes VM.
  networking.hosts.${kubernetesVmAddress} = lib.mkIf (hostName == "prl-dev-vm") [
    "infinity.local"
  ];

  # `mac-work` alias for the Apple Silicon laptop hosting these VMs.
  # The Mac's scutil names are pinned to IT's asset tag (G7CH2W2XYR),
  # so its Bonjour publishes `G7CH2W2XYR.local`, not `mac-work.local`
  # Statically alias `mac-work` (and `mac-work.local`) to the
  # hypervisor's host-stub IP so existing service URLs keep working:
  #   prl-dev-vm  → 10.211.55.2  (bridge100, Parallels Shared; matches
  #                                whisper/local-llm bindHost)
  networking.hosts."10.211.55.2" = lib.mkIf (hostName == "prl-dev-vm") [
    "mac-work"
    "mac-work.local"
  ];
  networking.hosts."192.168.10.75" = lib.mkIf (hostName == "prl-dev-vm") [
    "t3-ws.faragao.net"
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
      ++ lib.optionals (hostName == "prl-dev-vm") [
        # Fulcrum HTTPS — source-run unit binds to 0.0.0.0:3100 so the
        # Parallels host (mac-work) can reach it at https://<hostname>.local:3100.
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
    + lib.optionalString (hostName == "workstation") ''
      # Allow only maui and tala (VLAN 40) to reach the authenticated inference gateway.
      iptables -w -A nixos-fw -s 192.168.40.3/32 -d 192.168.10.75/32 -p tcp --dport 8088 -j nixos-fw-accept
      iptables -w -A nixos-fw -s 192.168.40.10/32 -d 192.168.10.75/32 -p tcp --dport 8088 -j nixos-fw-accept
      # Allow phone (192.168.60.2) and iPad (192.168.60.4) WireGuard peers to reach Tern remote service (UDP 8376).
      iptables -w -A nixos-fw -s 192.168.60.2/32 -d 192.168.10.75/32 -p udp --dport 8376 -j nixos-fw-accept
      iptables -w -A nixos-fw -s 192.168.60.4/32 -d 192.168.10.75/32 -p udp --dport 8376 -j nixos-fw-accept
      # Allow phone (192.168.60.2), iPad (192.168.60.4), prl-dev-vm (192.168.60.3), and mac-work (192.168.10.76/77) to reach T3 Code (TCP 3773).
      iptables -w -A nixos-fw -s 192.168.60.2/32 -d 192.168.10.75/32 -p tcp --dport 3773 -j nixos-fw-accept
      iptables -w -A nixos-fw -s 192.168.60.3/32 -d 192.168.10.75/32 -p tcp --dport 3773 -j nixos-fw-accept
      iptables -w -A nixos-fw -s 192.168.60.4/32 -d 192.168.10.75/32 -p tcp --dport 3773 -j nixos-fw-accept
      iptables -w -A nixos-fw -s 192.168.10.76/32 -d 192.168.10.75/32 -p tcp --dport 3773 -j nixos-fw-accept
      iptables -w -A nixos-fw -s 192.168.10.77/32 -d 192.168.10.75/32 -p tcp --dport 3773 -j nixos-fw-accept
      # Allow phone (192.168.60.2) and iPad (192.168.60.4) WireGuard peers to reach Tyler Mobile Approve HTTPS gateway (TCP 443).
      iptables -w -A nixos-fw -i lan0 -s 192.168.60.2/32 -d 192.168.10.75/32 -p tcp --dport 443 -j nixos-fw-accept
      iptables -w -A nixos-fw -i lan0 -s 192.168.60.4/32 -d 192.168.10.75/32 -p tcp --dport 443 -j nixos-fw-accept
      # Allow phone (192.168.60.2), iPad (192.168.60.4), prl-dev-vm (192.168.60.3), and mac-work (192.168.10.76/77) to reach T3 Code HTTPS gateway (TCP 8443).
      iptables -w -A nixos-fw -i lan0 -s 192.168.60.2/32 -d 192.168.10.75/32 -p tcp --dport 8443 -j nixos-fw-accept
      iptables -w -A nixos-fw -i lan0 -s 192.168.60.3/32 -d 192.168.10.75/32 -p tcp --dport 8443 -j nixos-fw-accept
      iptables -w -A nixos-fw -i lan0 -s 192.168.60.4/32 -d 192.168.10.75/32 -p tcp --dport 8443 -j nixos-fw-accept
      iptables -w -A nixos-fw -i lan0 -s 192.168.10.76/32 -d 192.168.10.75/32 -p tcp --dport 8443 -j nixos-fw-accept
      iptables -w -A nixos-fw -i lan0 -s 192.168.10.77/32 -d 192.168.10.75/32 -p tcp --dport 8443 -j nixos-fw-accept
    ''
    + lib.optionalString (hostName == "prl-dev-vm") ''
      # SSH to this VM is only used by its Parallels Mac host.
      iptables -w -A nixos-fw -s 10.211.55.2/32 -p tcp --dport 22 -j nixos-fw-accept
      # Allow Parallels Mac host (10.211.55.2) to reach T3 Code (TCP 3773) and HTTPS gateway (TCP 443).
      iptables -w -A nixos-fw -i en+ -s 10.211.55.2/32 -p tcp --dport 3773 -j nixos-fw-accept
      iptables -w -A nixos-fw -i en+ -s 10.211.55.2/32 -d 10.211.55.4/32 -p tcp --dport 443 -j nixos-fw-accept
      # Allow phone (192.168.60.2) and iPad (192.168.60.4) WireGuard peers to reach private Fulcrum HTTPS gateway (:443).
      iptables -w -A nixos-fw -i wg0 -s 192.168.60.2/32 -d 192.168.60.3/32 -p tcp --dport 443 -j nixos-fw-accept
      iptables -w -A nixos-fw -i wg0 -s 192.168.60.4/32 -d 192.168.60.3/32 -p tcp --dport 443 -j nixos-fw-accept
      # Allow workstation (192.168.10.75) over wg0 to reach T3 Code HTTPS gateway (:443); Fulcrum vhost denies workstation.
      iptables -w -A nixos-fw -i wg0 -s 192.168.10.75/32 -d 192.168.60.3/32 -p tcp --dport 443 -j nixos-fw-accept
      # Allow phone (192.168.60.2) and iPad (192.168.60.4) WireGuard peers to reach Tern remote service (UDP 8376).
      iptables -w -A nixos-fw -i wg0 -s 192.168.60.2/32 -d 192.168.60.3/32 -p udp --dport 8376 -j nixos-fw-accept
      iptables -w -A nixos-fw -i wg0 -s 192.168.60.4/32 -d 192.168.60.3/32 -p udp --dport 8376 -j nixos-fw-accept
      # Allow phone (192.168.60.2), iPad (192.168.60.4), and workstation (192.168.10.75) over wg0 to reach T3 Code (TCP 3773).
      iptables -w -A nixos-fw -i wg0 -s 192.168.60.2/32 -d 192.168.60.3/32 -p tcp --dport 3773 -j nixos-fw-accept
      iptables -w -A nixos-fw -i wg0 -s 192.168.60.4/32 -d 192.168.60.3/32 -p tcp --dport 3773 -j nixos-fw-accept
      iptables -w -A nixos-fw -i wg0 -s 192.168.10.75/32 -d 192.168.60.3/32 -p tcp --dport 3773 -j nixos-fw-accept
    '';
    extraStopCommands =
      lib.optionalString (hostName == "workstation") ''
        iptables -w -D nixos-fw -s 192.168.40.3/32 -d 192.168.10.75/32 -p tcp --dport 8088 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -s 192.168.40.10/32 -d 192.168.10.75/32 -p tcp --dport 8088 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -s 192.168.60.2/32 -d 192.168.10.75/32 -p udp --dport 8376 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -s 192.168.60.4/32 -d 192.168.10.75/32 -p udp --dport 8376 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -s 192.168.60.2/32 -d 192.168.10.75/32 -p tcp --dport 3773 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -s 192.168.60.3/32 -d 192.168.10.75/32 -p tcp --dport 3773 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -s 192.168.60.4/32 -d 192.168.10.75/32 -p tcp --dport 3773 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -s 192.168.10.76/32 -d 192.168.10.75/32 -p tcp --dport 3773 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -s 192.168.10.77/32 -d 192.168.10.75/32 -p tcp --dport 3773 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -i lan0 -s 192.168.60.2/32 -d 192.168.10.75/32 -p tcp --dport 443 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -i lan0 -s 192.168.60.4/32 -d 192.168.10.75/32 -p tcp --dport 443 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -i lan0 -s 192.168.60.2/32 -d 192.168.10.75/32 -p tcp --dport 8443 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -i lan0 -s 192.168.60.3/32 -d 192.168.10.75/32 -p tcp --dport 8443 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -i lan0 -s 192.168.60.4/32 -d 192.168.10.75/32 -p tcp --dport 8443 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -i lan0 -s 192.168.10.76/32 -d 192.168.10.75/32 -p tcp --dport 8443 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -i lan0 -s 192.168.10.77/32 -d 192.168.10.75/32 -p tcp --dport 8443 -j nixos-fw-accept 2>/dev/null || true
      ''
      + lib.optionalString (hostName == "prl-dev-vm") ''
        iptables -w -D nixos-fw -i en+ -s 10.211.55.2/32 -p tcp --dport 3773 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -i en+ -s 10.211.55.2/32 -d 10.211.55.4/32 -p tcp --dport 443 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -i wg0 -s 192.168.60.2/32 -d 192.168.60.3/32 -p tcp --dport 443 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -i wg0 -s 192.168.60.4/32 -d 192.168.60.3/32 -p tcp --dport 443 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -i wg0 -s 192.168.10.75/32 -d 192.168.60.3/32 -p tcp --dport 443 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -i wg0 -s 192.168.60.2/32 -d 192.168.60.3/32 -p udp --dport 8376 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -i wg0 -s 192.168.60.4/32 -d 192.168.60.3/32 -p udp --dport 8376 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -i wg0 -s 192.168.60.2/32 -d 192.168.60.3/32 -p tcp --dport 3773 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -i wg0 -s 192.168.60.4/32 -d 192.168.60.3/32 -p tcp --dport 3773 -j nixos-fw-accept 2>/dev/null || true
        iptables -w -D nixos-fw -i wg0 -s 192.168.10.75/32 -d 192.168.60.3/32 -p tcp --dport 3773 -j nixos-fw-accept 2>/dev/null || true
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

  security.acme = lib.mkIf (hostName == "prl-dev-vm") {
    acceptTerms = true;
    defaults = {
      email = "adm@faragao.net";
      dnsProvider = "cloudflare";
      dnsResolver = "1.1.1.1";
    };
    certs."fulcrum.faragao.net" = {
      environmentFile = config.sops.secrets.acme_cloudflare_env.path;
      group = config.services.nginx.group;
    };
  };

  services.nginx = lib.mkIf (hostName == "prl-dev-vm") {
    enable = true;
    recommendedTlsSettings = true;
    clientMaxBodySize = "50m";
    virtualHosts."fulcrum.faragao.net" = {
      onlySSL = true;
      useACMEHost = "fulcrum.faragao.net";
      listen = [
        {
          addr = "192.168.60.3";
          port = 443;
          ssl = true;
        }
      ];
      extraConfig = ''
        allow 192.168.60.2;
        allow 192.168.60.4;
        deny all;
      '';
      locations."/" = {
        proxyPass = "https://127.0.0.1:3100";
        proxyWebsockets = true;
        extraConfig = ''
          proxy_ssl_verify off;
          proxy_set_header Host $host;
          proxy_set_header X-Real-IP $remote_addr;
          proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
          proxy_set_header X-Forwarded-Proto $scheme;
          proxy_buffering off;
          proxy_read_timeout 3600s;
          include /run/fulcrum-vpn-auth/auth.conf;
        '';
      };
    };
  };

  systemd.services.fulcrum-vpn-auth-conf = lib.mkIf (hostName == "prl-dev-vm") {
    description = "Generate nginx Bearer auth include for Fulcrum VPN gateway";
    after = [ "local-fs.target" ];
    before = [ "nginx.service" ];
    wantedBy = [ "nginx.service" ];
    serviceConfig = {
      Type = "oneshot";
      RemainAfterExit = true;
      ExecStart = pkgs.writeShellScript "fulcrum-vpn-auth-conf" ''
        set -euo pipefail
        install -d -o root -g nginx -m 0750 /run/fulcrum-vpn-auth
        key_file="/home/aragao/.local/share/fulcrum-v2/app/access.key"
        tmp_file="/run/fulcrum-vpn-auth/auth.conf.tmp"
        if [ -r "$key_file" ]; then
          token="$(tr -d '\r\n' < "$key_file")"
          printf 'proxy_set_header Authorization "Bearer %s";\n' "$token" > "$tmp_file"
        else
          : > "$tmp_file"
        fi
        chown root:nginx "$tmp_file"
        chmod 0640 "$tmp_file"
        mv "$tmp_file" /run/fulcrum-vpn-auth/auth.conf
      '';
    };
  };

  systemd.services.nginx = lib.mkIf (hostName == "prl-dev-vm") {
    after = [
      "systemd-networkd.service"
      "fulcrum-vpn-auth-conf.service"
    ];
    requires = [ "fulcrum-vpn-auth-conf.service" ];
  };
}
