{ pkgs, appearance, ... }:

{
  fonts.packages = [ pkgs.nerd-fonts.fira-code ];

  services.kmscon = {
    enable = true;
    extraOptions = "";
    config = {
      font-name = appearance.fonts.monoStrict;
      font-size = 12;
      font-dpi = 144;
      hwaccel = false; # Disable hardware rendering to avoid DRM conflicts with X server
    };
  };
}
