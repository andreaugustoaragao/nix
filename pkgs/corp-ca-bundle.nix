{ pkgs }:

let
  certs = [
    ../certs/internal-root-2.pem
    ../certs/internal-root-1.pem
    ../certs/internal-intermediate.pem
    ../certs/proxy-root.pem
    ../certs/netskope-root.pem
  ];
in
pkgs.runCommand "corp-ca-bundle.pem" { } ''
  cat ${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt ${
    builtins.concatStringsSep " " (map (p: "${p}") certs)
  } > $out
''
