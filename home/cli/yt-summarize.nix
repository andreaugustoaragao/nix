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
in
{
  home.packages = [
    (pkgs.callPackage ../../pkgs/yt-summarize { })
  ];
  home.file = lib.genAttrs (map (root: "${root}/yt-summarize/SKILL.md") roots) (_: {
    source = ../../pkgs/yt-summarize/SKILL.md;
  });
}
