# Keep the desktop, CLI bridge and browser regression test on the same build.
# Drop this override once the pinned Tyler release contains the changes.
{ inputs, system }:
inputs.tyler.packages.${system}.tyler.overrideAttrs (old: {
  patches = (old.patches or [ ]) ++ [
    ./tyler-automation.patch
    ./tyler-login-outcomes.patch
    ./tyler-background-rendering.patch
  ];
})
