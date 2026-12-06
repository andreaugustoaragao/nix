{
  lib,
  buildGoModule,
  makeWrapper,
  shellcheck,
}:

buildGoModule {
  pname = "nix-hygiene";
  version = "0.1.0";

  src = builtins.path {
    name = "nix-hygiene-src";
    path = ./nix-hygiene;
  };

  vendorHash = "sha256-g+yaVIx4jxpAQ/+WrGKxhVeliYx7nLQe/zsGpxV4Fn4=";

  subPackages = [
    "cmd/nix-hygiene"
  ];

  nativeBuildInputs = [ makeWrapper ];
  nativeCheckInputs = [ shellcheck ];

  doCheck = true;

  postInstall = ''
    wrapProgram "$out/bin/nix-hygiene" \
      --prefix PATH : ${lib.makeBinPath [ shellcheck ]}
  '';

  meta = {
    description = "Repository hygiene linter for this NixOS + nix-darwin flake (Go)";
    license = lib.licenses.mit;
    mainProgram = "nix-hygiene";
    platforms = lib.platforms.unix;
  };
}
