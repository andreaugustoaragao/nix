{
  config,
  lib,
  ...
}:

# macOS Rex client wiring: declares the Parallels dev VM (`prl-dev-vm`) as a
# named remote host in `~/.config/rex/init.lua` over the existing SSH alias
# (`home/cli/ssh-config.nix`) and defaults bare `rex` CLI commands to it.
#
# `programs.rex` itself is imported from `inputs.rex.homeManagerModules.default`
# in `flake.nix` (`programs.rex.enable = true; programs.rex.sshGuard = false;`).
let
  rexBin = lib.getExe config.programs.rex.package;
in
{
  programs.rex.config = ''
    -- Parallels dev VM Rex server, reached over the `~/.ssh/config` `prl-dev-vm`
    -- alias (`prl-dev-vm.local`, `id_ed25519_peers`, `known_hosts_peers`).
    rex.host {
      label = "prl-dev-vm",
      endpoint = "ssh://prl-dev-vm",
    }
  '';
  # Default bare `rex` commands on mac-work to the dev VM server ONLY when no
  # explicit `REX_SERVER` is already set and we are not inside an existing Rex
  # terminal (`REX_BLOCK` set by the owning local/remote Rex server).
  programs.zsh.envExtra = lib.mkAfter ''
    if [ -z "''${REX_SERVER:-}" ] && [ -z "''${REX_BLOCK:-}" ]; then
      export REX_SERVER="ssh://prl-dev-vm"
    fi
  '';

  programs.fish.shellInit = lib.mkAfter ''
    if not set -q REX_SERVER; and not set -q REX_BLOCK
      set -gx REX_SERVER ssh://prl-dev-vm
    end
  '';

  # Reload the local macOS Rex server config when it is already running so
  # `rex.host` changes in `~/.config/rex/init.lua` take effect immediately
  # after activation. Unset `REX_SERVER` because `rex config reload` only
  # accepts local connections.
  home.activation.rexConfigReload = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    if /usr/bin/env -u REX_SERVER "${rexBin}" --autostart=false server status >/dev/null 2>&1; then
      $DRY_RUN_CMD /usr/bin/env -u REX_SERVER "${rexBin}" --autostart=false config reload >/dev/null 2>&1 || true
    fi
  '';
}
