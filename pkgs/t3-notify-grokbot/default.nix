{ buildGoModule }:

buildGoModule {
  pname = "t3-notify-grokbot";
  version = "0.1.0";
  src = ./.;
  vendorHash = null;
  doCheck = true;
  meta.mainProgram = "t3-notify-grokbot";
}
