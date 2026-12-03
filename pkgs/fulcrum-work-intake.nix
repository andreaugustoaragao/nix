# Nix package derivation for the external Fulcrum Work Intake Go CLI (ADR-0006 / ADR-0017).
# Filtered strictly to services/work-intake so TypeScript, Web, Rust, and package.json
# version bumps hit the Nix store cache in 0s without recompiling Go or restarting scheduler.
{
  lib,
  buildGoModule,
  src,
}:
let
  srcRoot = toString src;
  includesRelPath =
    rel:
    rel == "services" || rel == "services/work-intake" || lib.hasPrefix "services/work-intake/" rel;
  filteredSrc = builtins.path {
    name = "fulcrum-work-intake-src";
    path = src;
    filter =
      path: _type:
      let
        rel = lib.removePrefix "${srcRoot}/" path;
      in
      includesRelPath rel;
  };
  intakeSrc = "${filteredSrc}/services/work-intake";
in
buildGoModule {
  pname = "fulcrum-work-intake";
  version = "0.3.0";
  src = filteredSrc;
  vendorHash = null;
  modRoot = "services/work-intake";
  subPackages = [ "cmd/work-intake" ];

  nativeBuildInputs = [ ];

  postInstall = ''
    mkdir -p "$out/share/work-intake"
    if [ -d ${intakeSrc}/mod ]; then
      mkdir -p "$out/share/work-intake/mod"
      cp -a ${intakeSrc}/mod/. "$out/share/work-intake/mod/"
    fi
    cp -a ${intakeSrc}/pricing.json "$out/share/work-intake/pricing.json"
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    runHook preInstallCheck
    "$out/bin/work-intake" actions list --help >/dev/null 2>&1 \
      || "$out/bin/work-intake" herdr-view view --help >/dev/null 2>&1 \
      || test -x "$out/bin/work-intake"
    runHook postInstallCheck
  '';

  passthru = {
    inherit includesRelPath filteredSrc;
  };

  meta = {
    description = "External Fulcrum Work Intake unified Go pipeline CLI";
    mainProgram = "work-intake";
    platforms = [
      "aarch64-linux"
      "x86_64-linux"
    ];
  };
}
