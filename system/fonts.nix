{ pkgs, appearance, ... }:

{
  fonts = {
    packages = with pkgs; [
      inter
      geist-font
      noto-fonts
      noto-fonts-cjk-sans
      noto-fonts-cjk-serif
      noto-fonts-color-emoji
      liberation_ttf
      fira-code
      fira-code-symbols
      nerd-fonts.fira-code
      yaru-theme
    ];

    fontconfig.defaultFonts = {
      sansSerif = [
        appearance.fonts.sans
        "Noto Sans"
        "Noto Sans CJK JP"
        appearance.fonts.emoji
      ];
      serif = [
        appearance.fonts.serif
        "Noto Serif CJK JP"
        appearance.fonts.emoji
      ];
      monospace = [
        appearance.fonts.mono
        "Noto Sans Mono"
        "Symbols Nerd Font Mono"
        appearance.fonts.emoji
      ];
      emoji = [ appearance.fonts.emoji ];
    };
  };
}
