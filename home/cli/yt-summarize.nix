{
  lib,
  pkgs,
  ...
}:

let
  roots = [
    ".agents/skills"
    ".cursor/skills"
  ];
  skillDir = pkgs.writeTextDir "SKILL.md" (builtins.readFile ../../pkgs/yt-summarize/SKILL.md);
in
{
  home.packages = [
    (pkgs.callPackage ../../pkgs/yt-summarize { })
  ];
  home.file = lib.genAttrs (map (root: "${root}/yt-summarize") roots) (_: {
    source = skillDir;
    force = true;
  });
}
