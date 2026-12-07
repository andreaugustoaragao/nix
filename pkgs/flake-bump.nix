{
  lib,
  buildGoModule,
  makeWrapper,
  git,
  nix,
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
        ]
      } \
      --suffix PATH : ${lib.makeBinPath [ openssh ]}
  '';

  meta = {
    description = "Sync main with origin before running nix flake update";
    license = lib.licenses.mit;
    mainProgram = "flake-bump";
    platforms = lib.platforms.unix;
  };
}
