{ lib, ... }:
let
  sshAllowedCidrs = [
    "192.168.10.75/32"
    "192.168.20.0/24"
    "192.168.40.0/24"
    "192.168.50.0/24"
    "192.168.60.0/24"
  ];
in
{
  networking.hostName = "maui"; # Define your hostname.
  networking.networkmanager.enable = true;
  networking.networkmanager.dns = "none";
  networking.interfaces.enp2s0.ipv4.addresses = [
    {
      address = "192.168.40.3";
      prefixLength = 24;
    }
  ];
  networking.defaultGateway = "192.168.40.1";
  networking.nameservers = [
    "192.168.100.2"
    "9.9.9.9"
  ];
  networking.enableIPv6 = false;
  networking.useDHCP = lib.mkForce false;
  networking.wireless.enable = lib.mkForce false;

  networking.firewall.enable = true;
  networking.firewall.allowedTCPPorts = [
    80
    443
    445
  ];
  networking.firewall.allowedUDPPorts = [ ];
  networking.firewall.extraCommands = lib.concatMapStringsSep "\n" (cidr: ''
    iptables -w -A nixos-fw -s ${cidr} -p tcp --dport 22 -j nixos-fw-accept
  '') sshAllowedCidrs;
  boot.kernel.sysctl = {
    "net.core.default_qdisc" = "fq";
    "net.ipv4.tcp_congestion_control" = "bbr";
    "net.core.rmem_max" = 16777216;
    "net.core.wmem_max" = 16777216;
    "net.ipv4.tcp_wmem" = "4096 65536 16777216";
    "net.ipv4.tcp_fastopen" = 3;
  };
}
