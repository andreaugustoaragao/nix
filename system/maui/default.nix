{
  config,
  pkgs,
  lib,
  stateVersion,
  ...
}:
{
  imports = [
    ../security-base.nix
    ./sops.nix
    ./ethernet.nix
    ./certs.nix
    ./smb.nix
    ./immich.nix
    ./immich-backup.nix
    ./backup.nix
    ./monitoring.nix
    ./logging.nix
    ./snmp.nix
    ./vaultwarden.nix
    ./matrix.nix
    ./matrix-ops.nix
    ./upgrade.nix
    ./tmux.nix
    ./verify.nix
  ];

  nix = {
    package = pkgs.nixVersions.stable;
    optimise.automatic = true;

    gc = {
      automatic = true;
      dates = "weekly";
      options = "--delete-older-than 7d";
    };

    extraOptions = ''
      experimental-features = nix-command flakes
    '';
  };

  nixpkgs.config.allowUnfree = true;

  # Set your time zone.
  time.timeZone = "America/Denver";

  # Select internationalisation properties.
  i18n.defaultLocale = "en_US.UTF-8";

  i18n.extraLocaleSettings = {
    LC_ADDRESS = "en_US.UTF-8";
    LC_IDENTIFICATION = "en_US.UTF-8";
    LC_MEASUREMENT = "en_US.UTF-8";
    LC_MONETARY = "en_US.UTF-8";
    LC_NAME = "en_US.UTF-8";
    LC_NUMERIC = "en_US.UTF-8";
    LC_PAPER = "en_US.UTF-8";
    LC_TELEPHONE = "en_US.UTF-8";
    LC_TIME = "en_US.UTF-8";
  };

  users.mutableUsers = false;

  users.users.root.hashedPasswordFile = config.sops.secrets.root_password.path;

  users.users.adm = {
    uid = 1000;
    isNormalUser = true;
    description = "main";
    extraGroups = [
      "networkmanager"
      "wheel"
    ];
    hashedPasswordFile = config.sops.secrets.adm_password.path;
    openssh.authorizedKeys.keys = [
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJrYiSHjifZ0OVdRDRirJRxxy7M/fzBHA88n4O8L3uYv aragao@workstation"
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIECX5xCCeHXtKMa98SL3Z6ZLDVkQdLKD7hcywXNjlWcm andrearag@gmail.com"
      "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBwxAV1dHcO6/w1TGKphpkWtnWejVj/A56xM2AhHXQhr netadmin@workstation-2026-11-26"
    ];
  };

  users.users.tehfiti = {
    uid = 1002;
    isNormalUser = true;
    description = "goddess";
    extraGroups = [ "networkmanager" ];
    hashedPassword = "!";
  };

  users.users.backup = {
    uid = 1003;
    isNormalUser = true;
    description = "";
    extraGroups = [ ];
    hashedPassword = "!";
  };

  xdg.icons.enable = false;
  xdg.mime.enable = false;
  xdg.sounds.enable = false;
  documentation.man.enable = false;
  environment.defaultPackages = lib.mkForce [ ];
  environment.systemPackages = with pkgs; [
    sops
    age
    curl
    sqlite
    fastfetch
    fortune
    git
    htop
    entr
    fd
    alejandra
    nil
    ripgrep
    jq
    shfmt
    busybox
    btrfs-progs
    smartmontools
    dnsutils
    net-snmp
    eza
  ];

  programs.neovim = {
    enable = true;
    defaultEditor = true;
    viAlias = true;
    vimAlias = true;
  };

  programs.htop = {
    enable = true;
    settings = {
      hide_kernel_threads = true;
      hide_userland_threads = true;
    };
  };

  programs.fzf = {
    keybindings = true;
    fuzzyCompletion = true;
  };

  # Enable the OpenSSH daemon.
  services.openssh = {
    enable = true;
    openFirewall = false;
    settings = {
      PasswordAuthentication = false;
      KbdInteractiveAuthentication = false;
      PermitRootLogin = "no";
      AllowUsers = [ "adm" ];
    };
  };

  #to enable special font in kmscon
  fonts.fontconfig.enable = lib.mkForce true;
  fonts.packages = [ pkgs.nerd-fonts.droid-sans-mono ];
  hardware.graphics.enable = true;
  services.kmscon = {
    enable = true;
    config = {
      font-name = "DroidSansM Nerd Font Mono";
      font-size = 12;
      hwaccel = true;
    };
  };

  programs.fish = {
    enable = true;
    interactiveShellInit = ''
      fish_vi_key_bindings
      function fish_greeting
        fastfetch
        fortune
      end
    '';
    shellAliases = {
      ls = "eza --icons";
      ll = "eza --icons --group-directories-first -al";
      vi = "nvim";
      v = "nvim";
      vim = "nvim";
    };
  };

  programs.starship = {
    enable = true;
  };

  system.stateVersion = stateVersion;
}
