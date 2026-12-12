{
  config,
  lib,
  pkgs,
  owner,
  ...
}:
{
  imports = [
    ./role.nix
    ./cli
    ./worker-desktop.nix
    ./services/pi-models.nix
    ./services/litellm.nix
  ];
  my.role.context = "work-server";
  home = {
    username = owner.name;
    homeDirectory = "/home/${owner.name}";
    stateVersion = "24.11";
    sessionPath = [ "$HOME/.local/bin" ];
    sessionVariables = {
      SCCACHE_DIR = "${config.home.homeDirectory}/.cache/sccache";
      SCCACHE_CACHE_SIZE = "40G";
    };
    packages = [
      (pkgs.callPackage ../pkgs/herdr-core.nix { })
      pkgs.sccache
    ];
  };
  programs.home-manager.enable = true;
  manual = {
    manpages.enable = false;
    html.enable = false;
    json.enable = false;
  };
  _module.args.wallpapers = lib.mkDefault null;
}
