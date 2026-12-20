{
  pkgs,
  lib,
  appearance,
  useNoctalia ? false,
  ...
}:
{
  qt = {
    enable = true;
    platformTheme.name = if appearance.isGruvbox then "qtct" else "adwaita";
    style.name = if appearance.isGruvbox then "Fusion" else lib.mkIf (!useNoctalia) "adwaita-dark";
  };

  home.packages =
    if appearance.isGruvbox then
      [
        pkgs.libsForQt5.qt5ct
        pkgs.qt6Packages.qt6ct
      ]
    else
      [
        pkgs.adwaita-qt
        pkgs.adwaita-qt6
      ];
}
