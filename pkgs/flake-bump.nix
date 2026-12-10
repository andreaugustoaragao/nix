{
  lib,
  buildGoModule,
  makeWrapper,
  git,
  nix,
  nodejs_26,
  prefetch-npm-deps,
  openssh,
}:

buildGoModule {
  pname = "flake-bump";
  version = "0.1.0";

  src = builtins.path {
    name = "flake-bump-src";
    path = ./flake-bump;
  };
  vendorHash = null;
  nativeBuildInputs = [ makeWrapper ];
  nativeCheckInputs = [ git ];
  doCheck = true;

  postFixup = ''
    wrapProgram "$out/bin/flake-bump" \
      --prefix PATH : ${
        lib.makeBinPath [
          git
          nix
          nodejs_26
          prefetch-npm-deps
        ]
      } \
      --suffix PATH : ${lib.makeBinPath [ openssh ]}
  '';

  meta = {
    description = "Sync main with origin before updating flake inputs or agent pins";
    license = lib.licenses.mit;
    mainProgram = "flake-bump";
    platforms = lib.platforms.unix;
  };
}
