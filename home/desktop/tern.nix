{ pkgs, ... }:
{
  home.packages = [
    (pkgs.callPackage ../../pkgs/tern.nix { })
  ];

  xdg.configFile."tern/plugins/outline" = {
    source = ./tern/plugins/outline;
    recursive = true;
  };
}
