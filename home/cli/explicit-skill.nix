{ lib, pkgs }:
let
  python = pkgs.python3.withPackages (ps: [ ps.pyyaml ]);
  script = ./make-explicit-skill.py;
  roots = [
    ".agents/skills"
    ".cursor/skills"
  ];
in
{
  inherit python roots;

  # Command prefix for marking one or more skill directories explicit-only.
  enforceCmd = "${lib.getExe python} ${script}";

  # Command prefix for auditing skill directories against the explicit-only contract.
  checkCmd = "${lib.getExe python} ${script} --check";

  # Transform one skill directory into an explicit-only derivation.
  build =
    {
      name,
      src,
      drvName ? "${name}-skill",
      extraInstall ? "",
    }:
    pkgs.runCommand drvName { } ''
      cp -r ${src} "$out"
      chmod -R u+w "$out"
      ${extraInstall}
      ${lib.getExe python} ${script} "$out"
    '';

  # Mirror a skill derivation into every shared discovery root.
  files =
    name: source:
    {
      force ? false,
    }:
    lib.genAttrs (map (root: "${root}/${name}") roots) (
      _:
      {
        inherit source;
      }
      // lib.optionalAttrs force { force = true; }
    );
}
