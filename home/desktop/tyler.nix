{
  config,
  inputs,
  lib,
  pkgs,
  hostName,
  ...
}:
{
  config =
    lib.mkIf
      (builtins.elem hostName [
        "workstation"
        "prl-dev-vm"
      ])
      (
        let
          tylerPkg = inputs.tyler.packages.${pkgs.stdenv.hostPlatform.system}.tyler;
        in
        {
          home.packages = [ tylerPkg ];

          xdg.configFile = {
            "tyler/config.toml".text = ''
              theme = "gruvbox-dark"

              [chrome]
              layout = "hud"
              visibility = "hidden"
              auto_peek = true

              [vault]
              server_url = "https://vw.faragao.net"
              email = "andre@faragao.net"
              auto_lock_minutes = 15

              [tabs.tree]
              enabled = true

              [share]
              auto_lock_vault = true
              suppress_chrome_peek = true
              max_width = 1920
              max_height = 1080
              max_fps = 30
              self_browser_surface = "exclude"
            '';

            "hypr/xdph.conf".text = ''
              # Tyler Wayland screen-share picker configuration for xdg-desktop-portal-hyprland
              screencopy {
                  custom_picker_binary = /etc/profiles/per-user/${config.home.username}/bin/tyler-share-picker
                  allow_token_by_default = true
              }
            '';
          };
        }
      );
}
