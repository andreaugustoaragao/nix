{
  pkgs,
  lib,
  appearance,
  ...
}:

let
  inherit (pkgs.stdenv.hostPlatform) isLinux;
  freetypeProperties = "cff:no-stem-darkening=0 type1:no-stem-darkening=0 t1cid:no-stem-darkening=0 autofitter:no-stem-darkening=0 cff:darkening-parameters=500,325,1000,250,1667,200,2333,0 autofitter:darkening-parameters=500,325,1000,250,1667,200,2333,0";
in
{
  # Font packages used across desktop and CLI. On Darwin home-manager
  # links these into ~/Library/Fonts automatically; on Linux fontconfig
  # picks them up from the nix profile.
  home.packages =
    with pkgs;
    [
      inter
      jetbrains-mono
      font-awesome
      cantarell-fonts
    ]
    ++ lib.optionals (!isLinux) [
      liberation_ttf
      noto-fonts-color-emoji
    ]
    ++ (with pkgs.nerd-fonts; [
      cascadia-code
      caskaydia-cove
      caskaydia-mono
      fira-code
      jetbrains-mono
      symbols-only
    ]);

  # fonts.fontconfig (HM option) is Linux-only — fontconfig itself
  # isn't part of the macOS rendering stack.
  fonts.fontconfig = lib.mkIf isLinux {
    enable = true;
    defaultFonts = {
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

  # Niri-specific fontconfig — Linux + Wayland only.
  xdg.configFile."fontconfig/conf.d/50-niri-fonts.conf" = lib.mkIf isLinux {
    text = ''
      <?xml version='1.0'?>
      <!DOCTYPE fontconfig SYSTEM 'urn:fontconfig:fonts.dtd'>
      <fontconfig>
        <!-- Prefer canonical monospace/UI fonts when the requesting program is niri -->
        <match target="pattern">
          <test name="prgname" compare="eq">
            <string>niri</string>
          </test>
          <test name="family" compare="eq">
            <string>monospace</string>
          </test>
          <edit mode="prepend" name="family">
            <string>${appearance.fonts.mono}</string>
          </edit>
        </match>

        <match target="pattern">
          <test name="prgname" compare="eq">
            <string>niri</string>
          </test>
          <test name="family" compare="not_eq">
            <string>monospace</string>
          </test>
          <edit mode="prepend" name="family">
            <string>${appearance.fonts.sans}</string>
          </edit>
        </match>
      </fontconfig>
    '';
  };

  # Grayscale AA + hintless rasterization for mixed landscape/portrait 4K HiDPI displays.
  xdg.configFile."fontconfig/conf.d/60-text-rendering.conf" = lib.mkIf isLinux {
    text = ''
      <?xml version='1.0'?>
      <!DOCTYPE fontconfig SYSTEM 'urn:fontconfig:fonts.dtd'>
      <fontconfig>
        <match target="font">
          <edit name="antialias" mode="assign">
            <bool>true</bool>
          </edit>
          <edit name="rgba" mode="assign">
            <const>none</const>
          </edit>
          <edit name="lcdfilter" mode="assign">
            <const>lcdnone</const>
          </edit>
          <edit name="hinting" mode="assign">
            <bool>false</bool>
          </edit>
          <edit name="hintstyle" mode="assign">
            <const>hintnone</const>
          </edit>
          <edit name="autohint" mode="assign">
            <bool>false</bool>
          </edit>
          <edit name="embeddedbitmap" mode="assign">
            <bool>false</bool>
          </edit>
        </match>
      </fontconfig>
    '';
  };

  # Upstream FreeType stem darkening + crisp Qt6/QML text rendering (no patched libs).
  home.sessionVariables = lib.mkIf isLinux {
    FREETYPE_PROPERTIES = freetypeProperties;
    QML_DISABLE_DISTANCEFIELD = "1";
    QT_SCALE_FACTOR_ROUNDING_POLICY = "PassThrough";
  };

  xdg.configFile."environment.d/10-text-rendering.conf" = lib.mkIf isLinux {
    text = ''
      FREETYPE_PROPERTIES=${freetypeProperties}
      QML_DISABLE_DISTANCEFIELD=1
      QT_SCALE_FACTOR_ROUNDING_POLICY=PassThrough
    '';
  };
}
