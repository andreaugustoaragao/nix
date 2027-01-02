{
  pkgs,
  lib,
  hostName,
  personalOnly,
  isWorkMachine ? false,
  isBuildWorker ? false,
  appearance,
  ...
}:

let
  inherit (pkgs.stdenv.hostPlatform) isDarwin;
  # Pre-generate the static fish init at build time instead of spawning
  # `any-nix-shell fish --info-right | source` (~50 ms) on every shell launch.
  anyNixShellFishInit = pkgs.runCommand "any-nix-shell-init.fish" { } ''
    ${pkgs.any-nix-shell}/bin/any-nix-shell fish --info-right > "$out"
  '';
in
{
  # Fish shell configuration
  programs.fish = {
    enable = true;

    # Aliases are commands fish silently substitutes — used here for
    # cases that override or transform a real command (eza-as-ls,
    # safer rm/cp/mv) where seeing the expansion every time is noise.
    shellAliases = {
      # File listing — eza with our preferred flags
      ls = "eza -lh --group-directories-first --icons=auto";
      lsa = "eza -lh --group-directories-first --icons=auto -a";
      lt = "eza --tree --level=2 --long --icons --git";
      lta = "eza --tree --level=2 --long --icons --git -a";
      ll = "ls -alF";
      la = "ls -A";
      l = "ls -CF";

      # Safety/coloring overrides on stdlib commands
      grep = "grep --color=auto";
      mkdir = "mkdir -p";
      rm = "rm -i";
      cp = "cp -i";
      mv = "mv -i";

      # Composed
      fz = "fzf --preview 'bat --style=numbers --color=always --line-range :500 {}'";
    };

    # Abbreviations expand inline as you type — `g<space>` becomes
    # `git `. You see the full command before running it, history
    # records the expanded form, and tab-completion works on the
    # expanded command. Preferred over aliases for any prefix-style
    # shortcut where the expansion is informative.
    shellAbbrs = {
      # System management — platform-aware. Both rebuild tools accept
      # `--flake .` and default to the current hostname for the
      # configuration attribute, so the same command works on every
      # machine in this flake without hand-rolling the hostname.
      rebuild =
        if isDarwin then
          "sudo darwin-rebuild switch --flake ."
        else
          "nixos-rebuild switch --sudo --flake .";
      update = "nix flake update";
      nixf = "nix search nixpkgs";

      # Editor
      v = "nvim";
      vim = "nvim";
      vi = "nvim";

      # Git
      g = "git";
      ga = "git add";
      gaa = "git add --all";
      gc = "git commit";
      gcm = "git commit -m";
      gca = "git commit --amend";
      gco = "git checkout";
      gcb = "git checkout -b";
      gd = "git diff";
      gds = "git diff --staged";
      gl = "git log --oneline --graph --decorate";
      gla = "git log --oneline --graph --decorate --all";
      gp = "git push";
      gpf = "git push --force-with-lease";
      gpu = "git push -u origin HEAD";
      gpl = "git pull";
      gs = "git status";
      gss = "git status --short";
      gst = "git stash";
      gstp = "git stash pop";

      # Kubernetes
      k = "kubectl";
      kd = "kubectl describe";
      ke = "kubectl edit";
      kg = "kubectl get";
      kl = "kubectl logs";
      klf = "kubectl logs -f";
      ka = "kubectl apply -f";
      kdel = "kubectl delete";
      kex = "kubectl exec -it";

      # Databricks
      db = "databricks";

      # Misc shortcuts
      c = "clear";
      h = "history";
      y = lib.mkIf (hostName != "prl-dev-vm") "yazi";
    };

    # home.sessionVariables only writes hm-session-vars.sh (POSIX
    # syntax), which fish doesn't source. zsh sessions inherit it via
    # ~/.zshenv, so sshd's `/bin/zsh -c "fish ..."` works transparently.
    # But macOS GUI terminals (Ghostty's `login -fl aragao bash
    # --noprofile --norc -c "exec -l fish"`) launch fish without a zsh
    # wrapper, so we re-export the var in fish syntax here. Path must
    # match darwin/sops.nix's keyFile.
    shellInit =
      if isDarwin then
        ''
          set -gx SOPS_AGE_KEY_FILE $HOME/.config/sops/age/keys.txt
          if test -d /opt/homebrew
            set -gx HOMEBREW_PREFIX /opt/homebrew
            set -gx HOMEBREW_CELLAR /opt/homebrew/Cellar
            set -gx HOMEBREW_REPOSITORY /opt/homebrew
            # Append after Nix profiles so Homebrew formulae (`brew`, `borders`,
            # `mac-menu`) are reachable without shadowing Nix-managed tools.
            fish_add_path --global --append --path /opt/homebrew/bin /opt/homebrew/sbin
          end
          if test -d "$HOME/Library/Application Support/mbx/bin"
            fish_add_path --global --prepend --path "$HOME/Library/Application Support/mbx/bin"
          end
        ''
      else
        ''
          set -l mbx_data_home "$HOME/.local/share"
          if set -q XDG_DATA_HOME; and test -n "$XDG_DATA_HOME"
            set mbx_data_home "$XDG_DATA_HOME"
          end
          if test -d "$mbx_data_home/mbx/bin"
            fish_add_path --global --prepend --path "$mbx_data_home/mbx/bin"
          end
        '';

    interactiveShellInit = appearance.render ''
      # Any-nix-shell integration for better nix-shell experience
      source ${anyNixShellFishInit}

      # ${if appearance.isGruvbox then "Gruvbox Dark" else "Catppuccin Mocha"} shell syntax colors.
      set -g fish_color_autosuggestion 6c7086
      set -g fish_color_command 89b4fa
      set -g fish_color_comment 6c7086
      set -g fish_color_cwd a6e3a1
      set -g fish_color_error f38ba8
      set -g fish_color_escape f5c2e7
      set -g fish_color_operator f5c2e7
      set -g fish_color_param cdd6f4
      set -g fish_color_quote a6e3a1
      set -g fish_color_redirection f9e2af
      set -g fish_color_valid_path --underline

      ${
        if hostName == "prl-dev-vm" then
          ''
            # This desktop uses the separate cluster VM, including when an
            # old parent shell still exports its retired local kubeconfig.
            set -gx KUBECONFIG $HOME/.kube/config-prl-k8s-vm
            set -gx DOCKER_HOST unix://$XDG_RUNTIME_DIR/docker.sock
          ''
        else
          ''
            # Use local k3s kubeconfig when no KUBECONFIG is set.
            if test -r /etc/rancher/k3s/k3s.yaml; and not set -q KUBECONFIG
              set -gx KUBECONFIG /etc/rancher/k3s/k3s.yaml
            end
          ''
      }

      # Puppeteer / Chrome DevTools MCP
      set -gx PUPPETEER_EXECUTABLE_PATH ${
        if isDarwin then
          ''"/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"''
        else
          "/etc/profiles/per-user/aragao/bin/brave"
      }

      ${lib.optionalString ((isWorkMachine || isBuildWorker) && !personalOnly) ''
        # Codex talks to the corporate LiteLLM gateway via env_key; load
        # the decrypted token from sops if it has been deployed on this
        # host. Guarded on `set -q` so only the first shell in a session
        # pays the file-read cost; child shells inherit the exported value.
        if not set -q LITELLM_API_KEY; and test -r /run/secrets/litellm_api_key
          set -gx LITELLM_API_KEY (cat /run/secrets/litellm_api_key)
        end
      ''}
    '';

    functions = {
      sops-edit = {
        description = "Edit a sops file: sudo + host key on Linux, direct on macOS";
        body = ''
          # On macOS the personal age key lives at the default location
          # ~/.config/sops/age/keys.txt (see darwin/sops.nix), so sops
          # finds it without any wrapper magic.
          if test (uname) = Darwin
            command sops $argv
            return $status
          end

          # On NixOS the decryption key is the host key managed by
          # sops-nix at /var/lib/sops-nix/key.txt — root-readable only.
          # Override SOPS_AGE_KEY_FILE explicitly so sudo's env-reset
          # can't drop it.
          sudo -E env SOPS_AGE_KEY_FILE=/var/lib/sops-nix/key.txt sops $argv
          set -l rc $status

          # Defensive: sops normally preserves ownership on rewrite,
          # but if a path argument ended up root-owned, hand it back.
          set -l my_uid (id -u)
          set -l my_grp (id -gn)
          for arg in $argv
            if test -e "$arg"
              set -l owner_uid (stat -c %u "$arg" 2>/dev/null)
              if test "$owner_uid" = 0
                sudo chown $my_uid:$my_grp "$arg"
              end
            end
          end
          return $rc
        '';
      };

      fish_greeting = {
        description = "Show fastfetch and colorful fortune on startup";
        body = ''
          # Skip fastfetch inside Herdr terminals (narrow sidebar panes and
          # frequent tab creation); keep the fortune below.
          set -l showed_fastfetch 0
          if test -z "$HC_TERMINAL_ID"
            fastfetch
            set showed_fastfetch 1
          end

          # Display a colorful random fortune below
          if command -v fortune >/dev/null 2>&1 && command -v lolcat >/dev/null 2>&1
            test $showed_fastfetch -eq 1 && echo
            fortune | lolcat
          else if command -v fortune >/dev/null 2>&1
            test $showed_fastfetch -eq 1 && echo
            fortune
          end
        '';
      };
    };

    plugins = [
      {
        name = "fzf-fish";
        inherit (pkgs.fishPlugins.fzf-fish) src;
      }
      {
        name = "autopair";
        inherit (pkgs.fishPlugins.autopair) src;
      }
    ];
  };
}
