{
  config,
  lib,
  pkgs,
  displays,
  owner,
  ...
}:

let
  appsFormat = pkgs.formats.json { };
  settingsFormat = pkgs.formats.keyValue { };

  ipadPeer = "192.168.60.4/32";
  workstationIp = "192.168.10.75/32";
  # Explicitly exclude Web UI port 47990; access it locally via loopback only.
  sunshineTcpPorts = [
    47984
    47989
    48010
  ];
  sunshineUdpPorts = [
    47998
    47999
    48000
  ];

  sunshineHyprPrep = pkgs.writeShellApplication {
    name = "sunshine-hypr-prep";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.findutils
      pkgs.gnused
      pkgs.hyprland
      pkgs.systemd
    ];
    text = ''
      runtime_dir="''${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
      if [ -z "''${HYPRLAND_INSTANCE_SIGNATURE:-}" ] || [ ! -S "$runtime_dir/hypr/$HYPRLAND_INSTANCE_SIGNATURE/.socket.sock" ]; then
        live_sig="$(systemctl --user show-environment 2>/dev/null | sed -n 's/^HYPRLAND_INSTANCE_SIGNATURE=//p' || true)"
        if [ -n "$live_sig" ] && [ -S "$runtime_dir/hypr/$live_sig/.socket.sock" ]; then
          export HYPRLAND_INSTANCE_SIGNATURE="$live_sig"
        elif [ -d "$runtime_dir/hypr" ]; then
          newest_sock="$(find "$runtime_dir/hypr" -maxdepth 2 -name .socket.sock -printf '%T@ %h\n' 2>/dev/null | sort -rn | head -n 1 | cut -d' ' -f2- || true)"
          if [ -n "$newest_sock" ]; then
            export HYPRLAND_INSTANCE_SIGNATURE="''${newest_sock##*/}"
          fi
        fi
      fi

      if [ -n "''${HYPRLAND_INSTANCE_SIGNATURE:-}" ] && [ -S "$runtime_dir/hypr/$HYPRLAND_INSTANCE_SIGNATURE/.socket.sock" ]; then
        hyprctl dispatch 'hl.dsp.dpms({ action = "on" })' >/dev/null 2>&1 || true
        hyprctl dispatch "hl.dsp.focus({ monitor = \"${displays.dp1}\" })" >/dev/null 2>&1 || true
      fi
    '';
  };

  appsJson = appsFormat.generate "sunshine-apps.json" {
    env = {
      PATH = "$(PATH):$(HOME)/.local/bin";
    };
    apps = [
      {
        name = "Desktop";
        image-path = "desktop.png";
        prep-cmd = [
          {
            do = lib.getExe sunshineHyprPrep;
            undo = "";
          }
        ];
        auto-detach = true;
        wait-all = true;
      }
    ];
  };

  sunshineConf = settingsFormat.generate "sunshine.conf" {
    sunshine_name = "workstation";
    address_family = "ipv4";
    port = 47989;
    upnp = "disabled";
    origin_web_ui_allowed = "pc";
    system_tray = "disabled";
    lan_encryption_mode = 2;
    wan_encryption_mode = 2;
    capture = "wlr";
    encoder = "vaapi";
    output_name = displays.dp1;
    hevc_mode = 0;
    av1_mode = 0;
    file_apps = "${appsJson}";
  };

  # Resolve the RX 7900 GRE render node at runtime, require virtual input
  # device ACLs so early switch-time starts retry after sunshine-udev-retrigger,
  # and disable Vulkan ICDs so a VA-API probe failure can never touch the R9700
  # LLM GPU (0000:03:00.0).
  sunshineLauncher = pkgs.writeShellApplication {
    name = "sunshine-workstation-launcher";
    runtimeInputs = [ pkgs.coreutils ];
    text = ''
      render_node="$(readlink -f /dev/dri/by-path/pci-0000:07:00.0-render 2>/dev/null || true)"
      if [ ! -c "$render_node" ] || [ ! -r "$render_node" ] || [ ! -w "$render_node" ]; then
        echo "sunshine-workstation-launcher: RX 7900 GRE render node unavailable ($render_node)" >&2
        exit 1
      fi
      for input_dev in /dev/uinput /dev/uhid; do
        if [ ! -c "$input_dev" ] || [ ! -r "$input_dev" ] || [ ! -w "$input_dev" ]; then
          echo "sunshine-workstation-launcher: virtual input device unavailable ($input_dev)" >&2
          exit 1
        fi
      done
      export LIBVA_DRIVER_NAME=radeonsi
      # Prevent Sunshine from probing Vulkan Video fallback on the R9700 (1002:7551).
      export VK_LOADER_DRIVERS_DISABLE='*'
      exec ${lib.getExe config.services.sunshine.package} "${sunshineConf}" "adapter_name=$render_node"
    '';
  };

  # Match system/networking.nix (omit -i lan0) because dual-homed VLAN 10
  # (lan0 + wlp12s0) exhibits ARP flux and Wi-Fi failover; KVM taps stay
  # rejected ahead of extraCommands.
  allowRule =
    proto: port:
    "iptables -w -A nixos-fw -s ${ipadPeer} -d ${workstationIp} -p ${proto} --dport ${toString port} -j nixos-fw-accept";
  deleteRule =
    proto: port:
    "iptables -w -D nixos-fw -s ${ipadPeer} -d ${workstationIp} -p ${proto} --dport ${toString port} -j nixos-fw-accept 2>/dev/null || true";
in
{
  boot.kernelModules = [ "uhid" ];

  users.users.${owner.name}.extraGroups = [ "uinput" ];

  services = {
    sunshine = {
      enable = true;
      autoStart = true;
      capSysAdmin = false;
      openFirewall = false;
    };
    # Override upstream services.sunshine's `mkDefault true` so mDNS stays off.
    avahi.enable = false;
  };

  systemd = {
    services.sunshine-udev-retrigger = {
      description = "Retrigger uinput and uhid udev rules for Sunshine";
      wantedBy = [ "multi-user.target" ];
      after = [
        "systemd-udevd.service"
        "systemd-modules-load.service"
      ];
      wants = [ "systemd-modules-load.service" ];
      restartTriggers = [
        config.services.sunshine.package
        config.environment.etc."udev/rules.d".source
      ];
      serviceConfig = {
        Type = "oneshot";
        RemainAfterExit = true;
        ExecStart = "${pkgs.systemd}/bin/udevadm trigger --settle --action=change --subsystem-match=misc --sysname-match=uinput --sysname-match=uhid";
      };
    };

    user.services.sunshine.serviceConfig = {
      ExecStart = lib.mkForce (lib.getExe sunshineLauncher);
      UMask = "0077";
    };
  };

  networking.firewall = {
    extraCommands = lib.concatStringsSep "\n" (
      [
        "# Allow iPad WireGuard peer (${ipadPeer}) to reach Sunshine streaming ports (Web UI 47990 excluded)."
      ]
      ++ map (allowRule "tcp") sunshineTcpPorts
      ++ map (allowRule "udp") sunshineUdpPorts
    );
    extraStopCommands = lib.concatStringsSep "\n" (
      map (deleteRule "tcp") sunshineTcpPorts ++ map (deleteRule "udp") sunshineUdpPorts
    );
  };

  assertions = [
    {
      assertion = !config.services.sunshine.openFirewall;
      message = "workstation Sunshine must keep services.sunshine.openFirewall disabled and restrict ports to the iPad WireGuard peer.";
    }
    {
      assertion = !config.services.avahi.enable;
      message = "workstation must keep Avahi/mDNS disabled even when Sunshine is enabled.";
    }
    {
      assertion = !config.services.sunshine.capSysAdmin;
      message = "workstation Sunshine uses wlr (zwlr_screencopy_manager_v1) capture and must keep capSysAdmin disabled.";
    }
    {
      assertion = !(builtins.elem 47990 config.networking.firewall.allowedTCPPorts);
      message = "workstation Sunshine Web UI port 47990 must not be opened in allowedTCPPorts.";
    }
    {
      assertion = lib.all (
        r: 47990 < r.from || 47990 > r.to
      ) config.networking.firewall.allowedTCPPortRanges;
      message = "workstation Sunshine Web UI port 47990 must not be covered by allowedTCPPortRanges.";
    }
    {
      assertion = !(lib.hasInfix "--dport 47990" config.networking.firewall.extraCommands);
      message = "workstation Sunshine Web UI port 47990 must not be opened in firewall extraCommands.";
    }
    {
      assertion = lib.all (
        iface:
        !(builtins.elem 47990 (iface.allowedTCPPorts or [ ]))
        && lib.all (r: 47990 < r.from || 47990 > r.to) (iface.allowedTCPPortRanges or [ ])
      ) (builtins.attrValues config.networking.firewall.interfaces);
      message = "workstation Sunshine Web UI port 47990 must not be opened on any per-interface firewall allowlist.";
    }
    {
      assertion = builtins.elem "uinput" config.users.users.${owner.name}.extraGroups;
      message = "workstation Sunshine owner must belong to the uinput group for lock/VT-switch resilient input injection.";
    }
  ];
}
