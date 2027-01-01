{ buildGoModule }:
buildGoModule {
  pname = "local-decision-ctl";
  version = "0.1.0";
  src = ./.;
  vendorHash = null;
  meta.mainProgram = "local-decision-ctl";
}
