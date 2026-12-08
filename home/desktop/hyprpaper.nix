{
  lib,
  pkgs,
  useDms ? false,
  useNoctalia ? false,
  ...
}:

let
  kanagawa-wallpaper = pkgs.runCommand "kanagawa-wallpaper" { } ''
    mkdir -p $out/share/wallpapers
    cp ${../../assets/wallpapers/kanagawa.jpg} $out/share/wallpapers/kanagawa.jpg
  '';
in
{
  # hyprpaper configuration
  xdg.configFile."hypr/hyprpaper.conf" = lib.mkIf (!useDms && !useNoctalia) {
    text = ''
      preload = ${kanagawa-wallpaper}/share/wallpapers/kanagawa.jpg
      wallpaper = ,${kanagawa-wallpaper}/share/wallpapers/kanagawa.jpg
      splash = false
    '';
  };
}
