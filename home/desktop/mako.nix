{
  pkgs,
  appearance,
  lib,
  useNoctalia ? false,
  ...
}:

{
  home.packages = lib.optionals (!useNoctalia) [ pkgs.mako ];

  xdg.configFile."mako/config" = lib.mkIf (!useNoctalia) {
    text = appearance.render ''
      # Catppuccin Mocha theme colors
      background-color=#1e1e2ee6
      text-color=#cdd6f4
      border-color=#585b70

      # Layout and positioning
      anchor=top-right
      width=400
      height=110
      margin=10
      padding=15
      border-size=2
      border-radius=8

      # Basic settings
      default-timeout=10000

      [mode=do-not-disturb]
      invisible=1
    '';
  };
}
