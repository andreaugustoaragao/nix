{
  lib,
  buildGoModule,
  makeWrapper,
  nix,
  gh,
  git,
  openssh,
}:

buildGoModule {
  pname = "nix-flake-check";
  version = "0.1.0";

  src = builtins.path {
    name = "nix-flake-check-src";
    path = ./nix-flake-check;
  };
  vendorHash = null;
  doCheck = true;
  nativeBuildInputs = [ makeWrapper ];

  postFixup = ''
    wrapProgram "$out/bin/nix-flake-check" \
      --prefix PATH : ${
        lib.makeBinPath [
          nix
          gh
          git
        ]
      } \
      --suffix PATH : ${lib.makeBinPath [ openssh ]}
  '';

  meta = {
    description = "Prepare this repository's evaluation inputs and run its cross-host flake check";
    mainProgram = "nix-flake-check";
    platforms = lib.platforms.unix;
  };
}
