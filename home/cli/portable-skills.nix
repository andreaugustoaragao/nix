{
  config,
  lib,
  pkgs,
  ...
}:
let
  explicitSkill = import ./explicit-skill.nix { inherit lib pkgs; };
  directories = lib.filterAttrs (_: kind: kind == "directory") (builtins.readDir ./portable-skills);
  sources = lib.mapAttrs (
    name: _:
    explicitSkill.build {
      inherit name;
      src = builtins.path {
        name = "${name}-skill-src";
        path = ./portable-skills + "/${name}";
      };
    }
  ) directories;
  retireHmBackups = import ./retire-hm-backups.nix { inherit pkgs; };
  inherit (explicitSkill) roots;
in
{
  home.file = lib.mkMerge (
    lib.mapAttrsToList (name: source: explicitSkill.files name source { force = true; }) sources
  );

  # Preserve pre-Nix copies before Home Manager adopts these exact names.
  home.activation.portableSkillsBackup = lib.hm.dag.entryBefore [ "checkLinkTargets" ] (
    lib.concatMapStringsSep "\n" (
      root:
      lib.concatMapStringsSep "\n" (name: ''
        dst=${lib.escapeShellArg "${config.home.homeDirectory}/${root}/${name}"}
        backup=${lib.escapeShellArg "${config.xdg.stateHome}/nix-skill-adoption/${root}/${name}"}
        if [ -e "$dst" ] && [ ! -L "$dst" ] && [ ! -e "$backup" ]; then
          run ${pkgs.coreutils}/bin/mkdir -p "$(dirname "$backup")"
          run ${pkgs.coreutils}/bin/cp -a -- "$dst" "$backup"
        fi
      '') (builtins.attrNames sources)
    ) roots
  );
  home.activation.retirePortableSkillBackups = lib.hm.dag.entryAfter [ "linkGeneration" ] (
    lib.concatMapStringsSep "\n" (root: ''
      run ${retireHmBackups} \
        ${lib.escapeShellArg "${config.home.homeDirectory}/${root}"} \
        ${lib.escapeShellArg "${config.xdg.stateHome}/nix-skill-adoption/hm-backups/${root}"}
    '') roots
  );
}
