{ pkgs, ... }:

{
  fonts.packages = [ pkgs.nerd-fonts.caskaydia-mono ];

  services.kmscon = {
    enable = true;
    extraOptions = "";
    config = {
      font-name = "CaskaydiaMono Nerd Font Mono";
      font-size = 12;
      font-dpi = 144;
      hwaccel = false; # Disable hardware rendering to avoid DRM conflicts with X server
    };
  };
}
