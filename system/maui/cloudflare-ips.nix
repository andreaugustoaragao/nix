# Canonical Cloudflare IPv4 ingress allowlist (https://www.cloudflare.com/ips-v4).
# Kept in sync with OPNsense CloudflareIPs alias and verified against upstream
# via `./bin/netctl` drift checks.
let
  cidrs = [
    "173.245.48.0/20"
    "103.21.244.0/22"
    "103.22.200.0/22"
    "103.31.4.0/22"
    "141.101.64.0/18"
    "108.162.192.0/18"
    "190.93.240.0/20"
    "188.114.96.0/20"
    "197.234.240.0/22"
    "198.41.128.0/17"
    "162.158.0.0/15"
    "104.16.0.0/13"
    "104.24.0.0/14"
    "172.64.0.0/13"
    "131.0.72.0/22"
  ];
in
{
  inherit cidrs;
  nginxAllowBlock = builtins.concatStringsSep "\n" (map (cidr: "allow ${cidr};") cidrs);
  nginxGeoBlock = builtins.concatStringsSep "\n" (map (cidr: "${cidr} 1;") cidrs);
}
