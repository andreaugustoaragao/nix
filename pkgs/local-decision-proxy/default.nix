{ buildGoModule }:
buildGoModule {
  pname = "local-decision-proxy";
  version = "0.1.0";
  src = ./.;
  vendorHash = null;
  meta.mainProgram = "local-decision-proxy";
}
