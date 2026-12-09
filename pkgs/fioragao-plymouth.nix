{
  lib,
  buildGoModule,
  runCommand,
  imagemagick,
  geist-font,
  plymouth,
  brand ? "fioragao",
}:

let
  renderer = buildGoModule {
    pname = "fioragao-plymouth";
    version = "0.1.0";
    src = ./fioragao-plymouth;
    vendorHash = null;
    doCheck = true;
  };
  font = "${geist-font}/share/fonts/opentype/Geist-Black.otf";
  brandMeta =
    {
      fioragao = {
        title = "FIORAGAO";
        description = "Embossed wordmark with a sweeping gold highlight";
      };
      avaya = {
        title = "AVAYA";
        description = "Embossed wordmark with an Avaya red undertone";
      };
    }
    .${brand};
in
runCommand "${brand}-plymouth-theme"
  {
    nativeBuildInputs = [
      renderer
      imagemagick
    ];
    meta = {
      description = "Animated embossed ${brandMeta.title} Plymouth theme";
      platforms = lib.platforms.linux;
    };
  }
  ''
    theme="$out/share/plymouth/themes/${brand}"
    fioragao-plymouth ${font} "$theme" ${brand}

    # Keep the stock two-step prompt art, without its logo or animations.
    cp ${plymouth}/share/plymouth/themes/spinner/{bullet,capslock,entry,keyboard,keymap-render,lock}.png "$theme/"

    cat > "$theme/${brand}.plymouth" <<EOF
    [Plymouth Theme]
    Name=${brandMeta.title}
    Description=${brandMeta.description}
    ModuleName=two-step
    [two-step]
    Font=DejaVu Sans 12
    TitleFont=DejaVu Sans 24
    ImageDir=$theme
    DialogHorizontalAlignment=.5
    DialogVerticalAlignment=.70
    TitleHorizontalAlignment=.5
    TitleVerticalAlignment=.70
    HorizontalAlignment=.5
    VerticalAlignment=.48
    BackgroundStartColor=0x282828
    BackgroundEndColor=0x282828
    MessageBelowAnimation=true

    [boot-up]
    UseEndAnimation=false

    [shutdown]
    UseEndAnimation=false

    [reboot]
    UseEndAnimation=false
    EOF
  ''
