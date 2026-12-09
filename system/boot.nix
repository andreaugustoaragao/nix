{
  config,
  inputs,
  pkgs,
  lib,
  appearance,
  isWorkstation,
  isLaptop,
  isVm,
  isServer,
  isWorkMachine,
  ...
}:
let
  usePlymouth = isWorkstation || (isVm && isWorkMachine && !isServer);
  plymouthBrand = if isWorkMachine then "avaya" else "fioragao";
in
{
  imports = [ inputs.bootvine.nixosModules.default ];

  services.bootvine = {
    enable = lib.mkDefault (!usePlymouth && (isLaptop || (isVm && !isServer)));
    settings = lib.mkIf config.services.bootvine.enable {
      colors = {
        tree.current-stage = "light-yellow";
        tree.running-marker = "light-yellow";
        timeline.running = "light-yellow";
        footer.running = "light-yellow";
        password.frame = "light-yellow";
      };
    };
  };

  # Use the sample VM's readable font in the boot console, including the initrd,
  # and match the VT 16-color palette to Gruvbox when that scheme is active.
  console = lib.mkMerge [
    (lib.mkIf config.services.bootvine.enable {
      earlySetup = lib.mkDefault true;
      font = lib.mkDefault "${pkgs.terminus_font}/share/consolefonts/ter-v20n.psf.gz";
    })
    (lib.mkIf appearance.isGruvbox {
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
    })
  ];
  boot = {
    loader = lib.mkMerge [
      # Default systemd-boot configuration for non-workstation machines
      (lib.mkIf (!isWorkstation) {
        timeout = lib.mkDefault 1;
        systemd-boot.enable = true;
        systemd-boot.configurationLimit = 10;
        efi.canTouchEfiVariables = true;
      })

      # GRUB configuration for workstation
      (lib.mkIf isWorkstation {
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
    ];

    # Stock mainline kernel across all hosts.
    kernelPackages = pkgs.linuxPackages_latest;

    plymouth = lib.mkIf usePlymouth {
      enable = true;
      theme = plymouthBrand;
      themePackages = [ (pkgs.callPackage ../pkgs/fioragao-plymouth.nix { brand = plymouthBrand; }) ];
      # Show on the EFI framebuffer without pulling GPU drivers into the initrd.
      extraConfig = "UseSimpledrm=1";
    };

    consoleLogLevel = 3;
    kernelParams = [
      "quiet"
      "loglevel=3"
    ]
    ++ lib.optional (!usePlymouth) "splash"
    ++ [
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
