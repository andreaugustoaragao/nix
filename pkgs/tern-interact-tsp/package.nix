{
  lib,
  makeRustPlatform,
  makeWrapper,
  callPackage,
  sqlite,
  piElevateAskpass ? null,
  tylerVaultCtlBin ? null,
  mobileApproveUrl ? null,
}:
let
  rustToolchain = callPackage ../rust-toolchain.nix { };
  rustPlatform = makeRustPlatform {
    cargo = rustToolchain;
    rustc = rustToolchain;
  };
  importCargoLockStatic = callPackage ../../overlays/import-cargo-lock.nix {
    cargo = rustToolchain;
  };
in
rustPlatform.buildRustPackage (
  {
    pname = "tern-interact-tsp";
    version = "0.1.0";

    src = lib.fileset.toSource {
      root = ./.;
      fileset = lib.fileset.unions [
        ./Cargo.toml
        ./Cargo.lock
        ./src
      ];
    };

    cargoDeps = importCargoLockStatic {
      lockFile = ./Cargo.lock;
    };

    nativeBuildInputs = [ makeWrapper ];

    postInstall = ''
      wrapProgram "$out/bin/tern-interact-tsp" \
        --prefix PATH : ${lib.makeBinPath [ sqlite ]} \
        ${
          lib.optionalString (
            piElevateAskpass != null
          ) "--set-default PI_ELEVATE_ASKPASS ${lib.escapeShellArg (lib.getExe piElevateAskpass)}"
        } \
        ${lib.optionalString (
          tylerVaultCtlBin != null
        ) "--set-default TYLER_VAULT_CTL_BIN ${lib.escapeShellArg tylerVaultCtlBin}"}
    '';

    meta = {
      description = "Tern Surface Protocol interactive drawer, MCP bridge, Tyler approval proxy, and Outline adapter for Codex, Agy, and Cursor";
      mainProgram = "tern-interact-tsp";
    };
  }
  // lib.optionalAttrs (mobileApproveUrl != null) {
    TYLER_MOBILE_APPROVE_URL = mobileApproveUrl;
  }
)
