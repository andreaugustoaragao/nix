{
  pkgs,
  lib,
  isServer,
  hostName,
  ...
}:

{
  # Enable nix-ld for running unpatched dynamic binaries (needed for VSCode/Cursor server, Tern, etc.)
  programs.nix-ld = {
    enable = true;
    libraries = lib.optionals (!isServer) (
      with pkgs;
      [
        wayland
        libxkbcommon
        libxcb
        vulkan-loader
        libglvnd
        alsa-lib
        libpulseaudio
        linux-pam
      ]
    );
  };

  environment.enableDebugInfo = false;

  environment.systemPackages =
    with pkgs;
    [
      lua-language-server
      vim
      git
      curl
      wget
      age
      htop
      tree
      uwsm
      inotify-tools
      psmisc
      nettools
      nftables
      inetutils # provides telnet and hostname
      hostname # explicit hostname package for scripts
      smem
      procps
      lsof
      bc
      yq
      valgrind
      elfutils
      glib

      # Development tools moved to home/cli/development.nix for better security
      # Only keeping essential system-level packages here

      ripgrep
      fd
      bat
      nixfmt
      eza
      lsd
      dust
      zoxide
      bottom
      delta
      procs
      hyperfine
      bandwhich
      dog
      tokei
      uutils-coreutils

      duf
      sd
      choose
      hexyl
      grex

      # Hardware diagnostic tools
      pciutils # provides lspci
      usbutils # provides lsusb
      dmidecode # provides dmidecode (DMI/SMBIOS table inspection)
      lm_sensors # provides sensors for CPU / motherboard hwmon readings

      # Filesystem and encryption tools
      btrfs-progs
      compsize
      cryptsetup

      # Spell checking dictionaries
      hunspell
      hunspellDicts.en_US-large
      hunspellDicts.en_GB-large

      # Development tools moved to home configuration
    ]
    ++ lib.optionals (hostName != "prl-dev-vm" && hostName != "workstation") [ broot ]
    ++ lib.optionals (!isServer && (hostName != "prl-dev-vm" && hostName != "workstation")) [
      nautilus
    ]
    ++ lib.optionals (!isServer) [
      libinput
      pamixer
      brightnessctl
      alsa-utils # provides aplay, arecord, amixer
      # Expose only pactl without linking pulseaudio-system.conf (no `pulse` user under PipeWire)
      (pkgs.runCommand "pactl" { } ''
        mkdir -p "$out/bin"
        ln -s ${pkgs.pulseaudio}/bin/pactl "$out/bin/pactl"
      '')
    ]
    # Office suite - OnlyOffice for x86_64, LibreOffice for ARM
    ++
      lib.optionals
        (!isServer && hostName != "workstation" && pkgs.stdenv.hostPlatform.system == "x86_64-linux")
        [
          onlyoffice-desktopeditors
        ]
    ++
      lib.optionals
        (!isServer && (hostName == "workstation" || pkgs.stdenv.hostPlatform.system == "aarch64-linux"))
        [
          libreoffice
        ];
}
