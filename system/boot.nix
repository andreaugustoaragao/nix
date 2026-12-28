{
  config,
  pkgs,
  lib,
  appearance,
  isWorkstation,
  isVm,
  isServer,
  isWorkMachine,
  ...
}:
let
  usePlymouth = isWorkstation || (isVm && isWorkMachine && !isServer);
  plymouthBrand = if isWorkMachine then "avaya" else "fioragao";
  wsStorageStage =
    if isWorkstation then (config.my.workstationStorage.stage or "legacy") else "legacy";
  wsUseLegacyGrub = isWorkstation && wsStorageStage == "legacy";
  wsUseSystemdBoot = isWorkstation && wsStorageStage == "encrypted-bootstrap";
  wsUseLanzaboote =
    isWorkstation
    && builtins.elem wsStorageStage [
      "encrypted-secureboot"
      "encrypted-full"
    ];
in
{
  # Match the VT 16-color palette to Gruvbox when that scheme is active.
  console = lib.mkIf appearance.isGruvbox {
    colors = [
      "282828"
      "cc241d"
      "98971a"
      "d79921"
      "458588"
      "b16286"
      "689d6a"
      "a89984"
      "928374"
      "fb4934"
      "b8bb26"
      "fabd2f"
      "83a598"
      "d3869b"
      "8ec07c"
      "ebdbb2"
    ];
  };
  boot = {
    loader = lib.mkMerge [
      # Default systemd-boot configuration for non-workstation machines
      (lib.mkIf (!isWorkstation) {
        timeout = lib.mkDefault 1;
        systemd-boot.enable = true;
        systemd-boot.configurationLimit = 10;
        efi.canTouchEfiVariables = true;
      })

      # Legacy GRUB configuration for workstation (pre-encryption dual-boot)
      (lib.mkIf wsUseLegacyGrub {
        timeout = lib.mkDefault 1;
        systemd-boot.enable = false;
        efi.canTouchEfiVariables = true;
        efi.efiSysMountPoint = "/boot";

        grub = {
          enable = true;
          efiSupport = true;
          efiInstallAsRemovable = false;
          devices = [ "nodev" ];
          useOSProber = true;
          backgroundColor = "#24273a";
          splashImage = ../hardware/workstation/grub-background.png;
          gfxmodeEfi = "2560x1440";
          gfxpayloadEfi = "keep";
          configurationLimit = 20;
          extraEntries = "";
        };
      })

      # Encrypted workstation Phase 3 bootstrap: systemd-boot with editor locked
      # before Secure Boot keys are created and enrolled.
      (lib.mkIf wsUseSystemdBoot {
        timeout = lib.mkDefault 2;
        systemd-boot = {
          enable = true;
          consoleMode = "max";
          editor = false;
          configurationLimit = 20;
        };
        efi.canTouchEfiVariables = true;
        efi.efiSysMountPoint = "/boot";
      })

      # Encrypted workstation Phase 4+: lanzaboote Secure Boot UKIs (configured
      # in hardware/workstation/storage.nix so non-workstation hosts do not
      # require the lanzaboote module).
      (lib.mkIf wsUseLanzaboote {
        timeout = lib.mkDefault 2;
        systemd-boot = {
          enable = lib.mkForce false;
          consoleMode = "max";
          editor = false;
        };
        efi.canTouchEfiVariables = true;
        efi.efiSysMountPoint = "/boot";
      })
    ];

    # Stock mainline kernel across all hosts.
    kernelPackages = pkgs.linuxPackages_latest;

    plymouth = lib.mkIf usePlymouth {
      enable = true;
      theme = plymouthBrand;
      themePackages = [ (pkgs.callPackage ../pkgs/fioragao-plymouth.nix { brand = plymouthBrand; }) ];
      # VMs stay on the EFI framebuffer without pulling GPU drivers into initrd.
      # Workstation loads amdgpu early in initrd so Plymouth and LUKS prompts
      # render at native 4K on all displays via DRM KMS.
      extraConfig = lib.mkIf (!isWorkstation) "UseSimpledrm=1";
    };

    consoleLogLevel = 3;
    kernelParams = [
      "quiet"
      "loglevel=3"
      # Leave the text console on tty1 for boot diagnostics and recovery.
      "udev.log_priority=3"
      "rd.udev.log_level=3"
      "systemd.show_status=auto"
      "vt.global_cursor_default=0"
      "logo.nologo"
    ];

    tmp = {
      useTmpfs = true;
      cleanOnBoot = true;
    };
  };
}
