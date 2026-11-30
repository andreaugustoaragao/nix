{
  lib,
  buildGoModule,
  git,
}:

buildGoModule {
  pname = "worktree-clean";
  version = "0.1.0";

  src = builtins.path {
    name = "worktree-clean-src";
    path = ./worktree-clean;
  };

  vendorHash = null;

  subPackages = [
    "cmd/worktree-clean"
  ];

  nativeCheckInputs = [ git ];
  doCheck = true;
  meta = {
    description = "Safe Git worktree audit and archive-verified removal CLI (Go)";
    license = lib.licenses.mit;
    mainProgram = "worktree-clean";
    platforms = lib.platforms.unix;
  };
}
