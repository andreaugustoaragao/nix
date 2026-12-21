{
  lib,
  buildGoModule,
  git,
}:

buildGoModule {
  pname = "darwin-nix-rebuild";
  version = "0.1.0";

  src = builtins.path {
    name = "darwin-nix-rebuild-src";
    path = ./darwin-nix-rebuild;
  };

  vendorHash = null;
  subPackages = [ "." ];
  nativeCheckInputs = [ git ];
  doCheck = true;

  meta = {
    description = "User-triggered nix-darwin build and macOS GUI-authorized activator";
    license = lib.licenses.mit;
    mainProgram = "darwin-nix-rebuild";
    platforms = lib.platforms.unix;
  };
}
