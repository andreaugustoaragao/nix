{
  lib,
  buildGoModule,
  symlinkJoin,
  makeBinaryWrapper,
}:

let
  wrapperBin = buildGoModule {
    pname = "netskope-k8s-wrap";
    version = "0.1.0";
    src = ./netskope-k8s-wrap;
    vendorHash = null;
    doCheck = true;

    meta = with lib; {
      description = "Strictly-verified Netskope bypassHost probe wrapper for Kubernetes CLIs";
      mainProgram = "netskope-k8s-wrap";
    };
  };
in
wrapperBin.overrideAttrs (_old: {
  passthru = {
    wrap =
      {
        pkg,
        bin ? lib.getName pkg,
      }:
      symlinkJoin {
        name = "${bin}-netskope-wrapped-${lib.getVersion pkg}";
        paths = [ pkg ];
        nativeBuildInputs = [ makeBinaryWrapper ];
        postBuild = ''
          rm -f "$out/bin/${bin}"
          makeBinaryWrapper "${wrapperBin}/bin/netskope-k8s-wrap" "$out/bin/${bin}" \
            --add-flags "--real=${pkg}/bin/${bin}" \
            --add-flags "--netskope-ca=${../certs/netskope-root.pem}" \
            --add-flags "--"
        '';
        meta = removeAttrs (pkg.meta or { }) [ "outputsToInstall" ];
      };
  };
})
