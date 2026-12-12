{
  pkgs,
  lib,
  owner,
  appearance,
  ...
}:

# Lean Home Manager profile for headless servers (e.g., tala). Keeping desktop
# and AI-agent harnesses out of this closure guarantees servers never evaluate
# private `git+ssh://` flake inputs during unattended nixos-upgrade runs.
{
  imports = [
    ./role.nix
    ./cli/zsh.nix
    ./cli/fish.nix
    ./cli/tmux.nix
    ./cli/starship.nix
    ./cli/zoxide.nix
    ./cli/atuin.nix
    ./cli/carapace.nix
    ./cli/btop.nix
    ./cli/fzf.nix
    ./cli/git.nix
  ];
  my.role.context = "personal-server";
  home = {
    username = owner.name;
    homeDirectory = "/home/${owner.name}";
    stateVersion = "24.11";
    sessionPath = [ "$HOME/.local/bin" ];
    packages = with pkgs; [
      jq
      yq
      mtr
      dig
      tcpdump
      socat
      ncdu
      duf
      rsync
      unzip
    ];
  };

  programs = {
    home-manager.enable = true;
    man.generateCaches = false;
    bat = {
      enable = true;
      config.theme = if appearance.isGruvbox then "gruvbox-dark" else "Catppuccin Mocha";
    };
  };

  _module.args.wallpapers = lib.mkDefault null;
}
