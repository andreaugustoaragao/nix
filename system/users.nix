{
  pkgs,
  lib,
  owner,
  workUser,
  isDualWorkstation,
  ...
}:

{
  users.users = {
    ${owner.name} = {
      uid = 1000;
      isNormalUser = true;
      homeMode = "0700";
      description = owner.fullName;
      extraGroups = [
        "wheel"
        "audio"
        "video"
        "input"
        "lp"
        "scanner"
      ];
      shell = pkgs.zsh;
    };
  }
  // lib.optionalAttrs isDualWorkstation {
    ${workUser} = {
      uid = 1001;
      isNormalUser = true;
      linger = true;
      homeMode = "0700";
      description = "${owner.fullName} (Work)";
      extraGroups = [ ];
      shell = pkgs.zsh;
    };
  };
  programs = {
    zsh.enable = true;
    command-not-found.enable = false;
    nix-index = {
      enable = true;
      enableBashIntegration = true;
      enableZshIntegration = true;
      enableFishIntegration = true;
    };
    nix-index-database.comma.enable = true;
  };

  security.sudo = {
    enable = true;
    wheelNeedsPassword = true;
    extraConfig = ''
      Defaults timestamp_timeout=5
    '';
  };
}
