{
  pkgs,
  prlDevVm,
  workstation,
  tala,
}:
let
  inherit (pkgs) lib;
  prlCfg = prlDevVm.config;
  wsCfg = workstation.config;
  talaCfg = tala.config;

  mobileKeyMatched =
    cfg:
    builtins.filter (
      k: builtins.match ".*(rex@iPhone|rex@iPad|herdr-mobile).*" k != null
    ) cfg.users.users.aragao.openssh.authorizedKeys.keys;
  prlMobileKeys = mobileKeyMatched prlCfg;
  renderedPrlSshdSettings = pkgs.writeText "prl-dev-vm-sshd-settings" (
    lib.concatStringsSep "\n" (
      lib.mapAttrsToList (
        k: v:
        if builtins.isBool v then
          "${k} ${if v then "yes" else "no"}"
        else if builtins.isList v then
          "${k} ${lib.concatStringsSep "," (map toString v)}"
        else
          "${k} ${toString v}"
      ) (lib.filterAttrs (k: v: v != null && k != "ModuliFile") prlCfg.services.openssh.settings)
    )
    + "\n"
  );

  renderedPrlExtraConfig = pkgs.writeText "prl-dev-vm-sshd-extra" prlCfg.services.openssh.extraConfig;
in
assert lib.assertMsg (
  prlCfg.services.openssh.settings.AllowTcpForwarding == "no"
  && prlCfg.services.openssh.settings.AllowStreamLocalForwarding == "no"
) "prl-dev-vm global SSH forwarding defaults must remain disabled.";
assert lib.assertMsg (builtins.elem "hmac-sha2-256" (
  prlCfg.services.openssh.settings.Macs or [ ]
)) "prl-dev-vm SSH MACs must include hmac-sha2-256 for Rex Mobile.";
assert lib.assertMsg (
  (prlCfg.networking.firewall.interfaces.wg0.allowedTCPPorts or [ ]) == [ 22 ]
  && !(builtins.elem 22 prlCfg.networking.firewall.allowedTCPPorts)
) "prl-dev-vm must expose SSH port 22 on wg0 without opening the default firewall port list.";
assert lib.assertMsg (
  builtins.length prlMobileKeys == 4
  && builtins.length (builtins.filter (lib.hasPrefix ''from="192.168.60.2" '') prlMobileKeys) == 2
  && builtins.length (builtins.filter (lib.hasPrefix ''from="192.168.60.4" '') prlMobileKeys) == 2
) "prl-dev-vm must authorize 2 mobile keys for 192.168.60.2 and 2 for 192.168.60.4.";
assert lib.assertMsg (
  wsCfg.services.openssh.settings.AllowTcpForwarding == "no"
  && wsCfg.services.openssh.settings.AllowStreamLocalForwarding == "no"
  && builtins.length (mobileKeyMatched wsCfg) == 2
  && lib.all (lib.hasPrefix ''from="192.168.60.4" '') (mobileKeyMatched wsCfg)
  && (wsCfg.networking.firewall.interfaces.wg0.allowedTCPPorts or [ ]) == [ ]
) "workstation must only authorize the 2 iPad keys scoped to from=\"192.168.60.4\".";
assert lib.assertMsg (
  talaCfg.services.openssh.settings.AllowTcpForwarding == "no"
  && talaCfg.services.openssh.settings.AllowStreamLocalForwarding == "no"
  && mobileKeyMatched talaCfg == [ ]
  && (talaCfg.networking.firewall.interfaces.wg0.allowedTCPPorts or [ ]) == [ ]
) "tala must not inherit prl-dev-vm mobile keys, forwarding rules, or wg0 SSH port.";
pkgs.runCommand "check-ssh-hardening"
  {
    nativeBuildInputs = [ pkgs.openssh ];
  }
  ''
    tmp_dir="$(mktemp -d)"
    trap 'rm -rf "$tmp_dir"' EXIT
    ssh-keygen -q -N "" -t ed25519 -f "$tmp_dir/hk"

    {
      cat ${renderedPrlSshdSettings}
      cat ${renderedPrlExtraConfig}
    } | grep -Ev '^(HostKey|ModuliFile) ' > "$tmp_dir/sshd_config"

    check_match() {
      local ctx="$1" want_tcp="$2" want_stream="$3" sshd_out
      sshd_out="$(sshd -T -h "$tmp_dir/hk" -f "$tmp_dir/sshd_config" -C "$ctx")"
      printf '%s\n' "$sshd_out" | grep -iqE "^allowtcpforwarding $want_tcp\$" || {
        echo "unexpected AllowTcpForwarding for $ctx" >&2
        printf '%s\n' "$sshd_out" | grep -i forwarding >&2
        exit 1
      }
      printf '%s\n' "$sshd_out" | grep -iqE "^allowstreamlocalforwarding $want_stream\$" || {
        echo "unexpected AllowStreamLocalForwarding for $ctx" >&2
        printf '%s\n' "$sshd_out" | grep -i forwarding >&2
        exit 1
      }
    }

    check_match "user=aragao,addr=192.168.60.2,laddr=192.168.60.3,lport=22" "local" "local"
    check_match "user=aragao,addr=192.168.60.4,laddr=192.168.60.3,lport=22" "local" "local"
    check_match "user=aragao,addr=192.168.60.5,laddr=192.168.60.3,lport=22" "no" "no"
    check_match "user=nix-ssh,addr=10.211.55.2,laddr=10.211.55.4,lport=22" "no" "no"
    check_match "user=aragao,addr=10.211.55.2,laddr=10.211.55.4,lport=22" "no" "no"

    touch "$out"
  ''
