{ pkgs, ... }:

let
  bundle = pkgs.callPackage ../pkgs/corp-ca-bundle.nix { };
in
{
  # Make the bundle available system-wide so curl/git/etc. trust the
  # corporate CAs without per-user setup. macOS GUI apps still use
  # the system keychain.
  environment.variables = {
    SSL_CERT_FILE = "${bundle}";
    NIX_SSL_CERT_FILE = "${bundle}";
    GIT_SSL_CAINFO = "${bundle}";
    CURL_CA_BUNDLE = "${bundle}";
    NODE_EXTRA_CA_CERTS = "${bundle}";
    REQUESTS_CA_BUNDLE = "${bundle}";
  };
}
