{
  appearance,
  config,
  pkgs,
  lib,
  useNoctalia ? false,
  ...
}:

lib.mkIf useNoctalia {
  services.darkman = {
    enable = true;
    settings = {
      usegeoclue = false;
    };
    darkModeScripts.gnome-color-scheme = ''
      GSETTINGS_SCHEMA_DIR="${pkgs.gsettings-desktop-schemas}/share/gsettings-schemas/${pkgs.gsettings-desktop-schemas.name}/glib-2.0/schemas" \
        ${pkgs.glib}/bin/gsettings set org.gnome.desktop.interface color-scheme 'prefer-dark'
    '';
    lightModeScripts.gnome-color-scheme = ''
      GSETTINGS_SCHEMA_DIR="${pkgs.gsettings-desktop-schemas}/share/gsettings-schemas/${pkgs.gsettings-desktop-schemas.name}/glib-2.0/schemas" \
        ${pkgs.glib}/bin/gsettings set org.gnome.desktop.interface color-scheme 'prefer-light'
    '';

    # Flip fuzzel's active config between the two Catppuccin variants
    # (see home/desktop/fuzzel.nix). fuzzel re-reads its config on each
    # launch, so no signal/reload step is needed.
    darkModeScripts.fuzzel = ''
      ${pkgs.coreutils}/bin/ln -sfn fuzzel.mocha.ini "$HOME/.config/fuzzel/fuzzel.ini"
    '';
    lightModeScripts.fuzzel = ''
      ${pkgs.coreutils}/bin/ln -sfn fuzzel.latte.ini "$HOME/.config/fuzzel/fuzzel.ini"
    '';

    # Flip starship's active config the same way (see
    # home/cli/starship.nix). starship reads STARSHIP_CONFIG on every
    # prompt eval, so existing shells pick up the swap on the next
    # prompt with no reload.
    darkModeScripts.starship = ''
      ${pkgs.coreutils}/bin/ln -sfn starship.mocha.toml "$HOME/.config/starship/starship.toml"
    '';
    lightModeScripts.starship = ''
      ${pkgs.coreutils}/bin/ln -sfn starship.latte.toml "$HOME/.config/starship/starship.toml"
    '';

    # Flip foot between [colors] (Mocha) and [colors2] (Latte) — see
    # home/desktop/foot.nix. SIGUSR1/2 to the server updates all
    # footclient windows; foot does not read the portal on its own.
    darkModeScripts.foot = lib.mkIf config.programs.foot.enable ''
      ${pkgs.procps}/bin/pkill -SIGUSR1 -x foot 2>/dev/null || true
    '';
    lightModeScripts.foot = lib.mkIf config.programs.foot.enable ''
      ${pkgs.procps}/bin/pkill -SIGUSR2 -x foot 2>/dev/null || true
    '';

    # Flip gridshot between Catppuccin Mocha and Latte on non-Gruvbox hosts
    # via theme.json so user edits in settings.toml are never overwritten
    # (Gruvbox + Noctalia hosts are kept in sync by home/appearance/default.nix).
    darkModeScripts.gridshot = lib.mkIf (!(appearance.isGruvbox && useNoctalia)) ''
      ${pkgs.coreutils}/bin/mkdir -p "$HOME/.config/gridshot"
      printf '{"mode":"dark","theme":"catppuccin"}\n' > "$HOME/.config/gridshot/theme.json"
    '';
    lightModeScripts.gridshot = lib.mkIf (!(appearance.isGruvbox && useNoctalia)) ''
      ${pkgs.coreutils}/bin/mkdir -p "$HOME/.config/gridshot"
      printf '{"mode":"light","theme":"catppuccin-latte"}\n' > "$HOME/.config/gridshot/theme.json"
    '';
  };
}
