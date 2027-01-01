# Custom NixOS minimal live ISO tailored for workstation encryption migration.
# Built with the same mainline kernel as workstation (Crucial T700 Gen5, AMD
# Radeon AI PRO R9700, Realtek 5GbE, MT7925 Wi-Fi) plus serial-pinned migration
# tooling and authorized SSH keys.
{
  pkgs,
  lib,
  modulesPath,
  ...
}:
let
  migratePkg = pkgs.callPackage ../../pkgs/workstation-encrypt-migrate.nix { };
  peersPubkeysDir = ../../secrets/ssh_pubkeys;
  peersPubkeys =
    let
      files = builtins.filter (lib.hasSuffix ".pub") (lib.attrNames (builtins.readDir peersPubkeysDir));
    in
    map (f: lib.fileContents (peersPubkeysDir + "/${f}")) files;
  sshKeys = [
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIAb7TATctV9ege4yZoT8lZpLbvtvFE/TE1B3xFwxgnE4 penguin"
    "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIECX5xCCeHXtKMa98SL3Z6ZLDVkQdLKD7hcywXNjlWcm andrearag@gmail.com"
  ]
  ++ peersPubkeys;
in
{
  imports = [
    (modulesPath + "/installer/cd-dvd/installation-cd-minimal.nix")
  ];

  nixpkgs.hostPlatform = "x86_64-linux";
  networking.hostName = "workstation-live";

  # Match workstation's mainline kernel and firmware for T700/R9700/NIC support.
  boot.kernelPackages = pkgs.linuxPackages_latest;
  # The migration ISO targets btrfs/LUKS2 only; disable ZFS so
  # linuxPackages_latest does not pull broken zfs-kernel builds.
  boot.supportedFilesystems.zfs = lib.mkForce false;
  hardware.enableRedistributableFirmware = true;

  nix.settings.experimental-features = [
    "nix-command"
    "flakes"
  ];

  services.openssh = {
    enable = true;
    settings = {
      PasswordAuthentication = false;
      KbdInteractiveAuthentication = false;
      PermitRootLogin = "prohibit-password";
    };
  };

  users.users.nixos.openssh.authorizedKeys.keys = sshKeys;
  users.users.root.openssh.authorizedKeys.keys = sshKeys;

  environment.systemPackages = with pkgs; [
    migratePkg
    btrbk
    btrfs-progs
    cryptsetup
    dosfstools
    efibootmgr
    git
    gptfdisk
    jq
    lvm2
    neovim
    nvme-cli
    parted
    rsync
    sbctl
    smartmontools
    tmux
  ];

  environment.etc."MIGRATION-GUIDE.txt".text =
    builtins.readFile ../../docs/workstation-disk-encryption.md;

  users.motd = ''
    ======================================================================
      Workstation Encryption Migration Live Environment
    ======================================================================
      Run these 5 commands in order (no long paths to remember!):

      1) Verify serial-pinned drives:
           sudo workstation-encrypt-migrate status

      2) Stage & scrub backup onto 1 TB 970 EVO Plus (~5-8 min):
           sudo workstation-encrypt-migrate phase2-stage

      3) Secure-erase & build encrypted 4 TB T700 (enter Slot 0 passphrase):
           sudo workstation-encrypt-migrate phase3-rebuild

      4) Install encrypted-bootstrap NixOS & systemd-boot offline:
           sudo workstation-encrypt-migrate phase3-install

      5) Cleanly unmount & close cryptroot, then unplug USB & reboot:
           sudo workstation-encrypt-migrate phase3-finish
           sudo reboot

      Full guide (incl. Phase 4 Secure Boot/TPM2/RAID1):
           less /etc/MIGRATION-GUIDE.txt

      SSH from Mac/other host:  ip -br a  ->  ssh root@<ip>
    ======================================================================
  '';
}
