{
  lib,
  buildGoModule,
  git,
}:

buildGoModule {
  pname = "git-pre-push-guard";
  version = "0.1.0";

  src = builtins.path {
    name = "git-pre-push-guard-src";
    path = ./git-pre-push-guard;
  };

  vendorHash = null;

  nativeCheckInputs = [ git ];
  doCheck = true;

  meta = {
    description = "Git pre-push guard against diverged pushes; runs nix flake check before publishing commits";
    license = lib.licenses.mit;
    mainProgram = "git-pre-push-guard";
    platforms = lib.platforms.unix;
  };
}
