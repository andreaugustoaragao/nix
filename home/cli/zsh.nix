{
  pkgs,
  lib,
  hostName,
  personalOnly,
  isWorkMachine ? false,
  isBuildWorker ? false,
  ...
}:

let
  inherit (pkgs.stdenv.hostPlatform) isDarwin;
in
{
  # Shell configuration
  programs.zsh = {
    enable = true;

    # Kitty (and Ghostty) forward their native TERM over SSH. Remote hosts
    # often lack that terminfo, so use a common fallback for SSH shells.
    # On Darwin, the system environment and Home Manager session variables run
    # before this hook; their TERM resets need the terminfo installed already.
    envExtra = ''
      if [[ -n "''${SSH_CONNECTION:-}" ]]; then
        case "''${TERM:-}" in
          xterm-kitty|xterm-ghostty|ghostty) export TERM=xterm-256color ;;
        esac
      fi

      # Cursor's agent shell ends every `zsh -c` with `dump_zsh_state >&4`
      # and does not define the function. .zshenv is the file those
      # non-interactive shells still read. Without this, each command
      # prints "command not found: dump_zsh_state".
      source ${./dump-zsh-state.zsh}

      if [[ -d "${
        if isDarwin then
          "$HOME/Library/Application Support/mbx/bin"
        else
          "\${XDG_DATA_HOME:-$HOME/.local/share}/mbx/bin"
      }" ]]; then
        export PATH="${
          if isDarwin then
            "$HOME/Library/Application Support/mbx/bin"
          else
            "\${XDG_DATA_HOME:-$HOME/.local/share}/mbx/bin"
        }:$PATH"
      fi
    '';

    # On Darwin, Homebrew installs to /opt/homebrew (Apple Silicon) and
    # exposes its tools via `brew shellenv`. This is the declarative
    # replacement for the imperative two-line block brew prints at the
    # end of its installer:
    #
    #   echo 'eval "$(/opt/homebrew/bin/brew shellenv zsh)"' >> ~/.zprofile
    #
    # profileExtra is written to ~/.zprofile by home-manager.
    profileExtra = lib.mkIf isDarwin ''
      eval "$(/opt/homebrew/bin/brew shellenv zsh)"
    '';
    enableCompletion = true;
    # Keep compaudit active (-i ignores insecure dirs without prompting;
    # avoid -C which bypasses the security audit altogether).
    completionInit = "autoload -Uz compinit && compinit -i";
    autosuggestion.enable = true;
    syntaxHighlighting = {
      enable = true;
      styles = {
        alias = "fg=#89b4fa";
        builtin = "fg=#89b4fa";
        command = "fg=#89b4fa";
        comment = "fg=#6c7086";
        function = "fg=#89b4fa";
        path = "fg=#a6e3a1,underline";
        precommand = "fg=#cba6f7";
        single-hyphen-option = "fg=#f9e2af";
        double-hyphen-option = "fg=#f9e2af";
        single-quoted-argument = "fg=#a6e3a1";
        double-quoted-argument = "fg=#a6e3a1";
        unknown-token = "fg=#f38ba8";
      };
    };

    shellAliases = {
      # File listing
      ls = "eza -lh --group-directories-first --icons=auto";
      lsa = "eza -lh --group-directories-first --icons=auto -a";
      lt = "eza --tree --level=2 --long --icons --git";
      lta = "eza --tree --level=2 --long --icons --git -a";
      ll = "ls -alF";
      la = "ls -A";
      l = "ls -CF";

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

      # Editor shortcuts
      v = "nvim";
      vim = "nvim";
      vi = "nvim";

      # Git shortcuts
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

      # Kubectl shortcuts
      k = "kubectl";
      kd = "kubectl describe";
      ke = "kubectl edit";
      kg = "kubectl get";
      kl = "kubectl logs";
      klf = "kubectl logs -f";
      ka = "kubectl apply -f";
      kdel = "kubectl delete";
      kex = "kubectl exec -it";

      # Databricks shortcuts
      db = "databricks";

      # Common shortcuts
      c = "clear";
      h = "history";
      y = lib.mkIf (hostName != "prl-dev-vm") "yazi";
      grep = "grep --color=auto";
      mkdir = "mkdir -p";
      rm = "rm -i";
      cp = "cp -i";
      mv = "mv -i";

      # FZF with bat preview (from nix-config)
      fz = "fzf --preview 'bat --style=numbers --color=always --line-range :500 {}'";

    };

    initContent = ''
      # Some persisted shells can inherit tracing flags from prior sessions.
      # Clear them during init so command execution does not echo aliases/functions.
      unsetopt xtrace verbose 2>/dev/null || true

      ${lib.optionalString ((isWorkMachine || isBuildWorker) && !personalOnly) ''
        # Match fish.nix: expose LiteLLM credentials from sops for interactive
        # zsh sessions too.
        if [[ -z "''${LITELLM_API_KEY:-}" && -r /run/secrets/litellm_api_key ]]; then
          export LITELLM_API_KEY="$(</run/secrets/litellm_api_key)"
        fi
      ''}

      # Double-ESC toggles `sudo ` at the start of the current command line
      # (replaces oh-my-zsh's sudo plugin without OMZ's startup overhead).
      _sudo_command_line() {
        [[ -z $BUFFER ]] && LBUFFER="$(fc -ln -1)"
        if [[ $BUFFER == sudo\ * ]]; then
          LBUFFER="''${LBUFFER#sudo }"
        else
          LBUFFER="sudo $LBUFFER"
        fi
      }
      zle -N _sudo_command_line
      bindkey -M emacs '\e\e' _sudo_command_line
      bindkey -M vicmd '\e\e' _sudo_command_line
      bindkey -M viins '\e\e' _sudo_command_line
      # Edit a sops file. On macOS the personal age key sits at the
      # default ~/.config/sops/age/keys.txt (see darwin/sops.nix) so
      # plain sops works. On NixOS the decryption key is the host
      # key at /var/lib/sops-nix/key.txt (root-only), so we sudo into
      # it explicitly and restore ownership defensively afterwards.
      sops-edit() {
        if [[ "$(uname)" == "Darwin" ]]; then
          command sops "$@"
          return
        fi
        sudo -E env SOPS_AGE_KEY_FILE=/var/lib/sops-nix/key.txt sops "$@"
        local rc=$?
        local arg
        for arg in "$@"; do
          if [[ -e "$arg" && "$(stat -c %u "$arg" 2>/dev/null)" == "0" ]]; then
            sudo chown "$(id -u):$(id -gn)" "$arg"
          fi
        done
        return $rc
      }
    '';
  };
}
