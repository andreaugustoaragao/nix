{ pkgs, ... }:

let
  # Corporate internal CAs + the MITM TLS-intercepting proxy root.
  # nix-darwin's `security.pki.certificateFiles` writes
  # `/etc/ssl/certs/ca-certificates.crt`, which `nix`, OpenSSL, curl, and git
  # consult even when `sudo` or non-login shells strip user environment
  # variables. macOS GUI apps still use the system keychain.
  certs = import ../certs/corp.nix;

  caBundle = "/etc/ssl/certs/ca-certificates.crt";
  pythonNetskopeSsl = pkgs.callPackage ../pkgs/python-netskope-ssl.nix { };
in
{
  security.pki.certificateFiles = certs;

  # Pin `ssl-cert-file` in `/etc/nix/nix.conf` so `sudo` or clean-environment
  # `nix` / `darwin-rebuild` invocations always use the combined bundle.
  nix.settings.ssl-cert-file = caBundle;

  # Export the combined bundle to user-space tooling (curl/git/node/python)
  # and launchd services that inherit `config.environment.variables`.
  environment.variables = {
    SSL_CERT_FILE = caBundle;
    NIX_SSL_CERT_FILE = caBundle;
    GIT_SSL_CAINFO = caBundle;
    CURL_CA_BUNDLE = caBundle;
    NODE_EXTRA_CA_CERTS = caBundle;
    REQUESTS_CA_BUNDLE = caBundle;
    PYTHONPATH = "${pythonNetskopeSsl}";
  };

  # Match system/default.nix: scope the Netskope/corporate CA bundle strictly
  # to FOD fetchers so sandboxed or NIX_SSL_CERT_FILE-less fetches succeed
  # without invalidating non-FOD binary cache paths.
  nixpkgs.overlays = [
    (_final: prev: {
      fetchgit = prev.fetchgit.override {
        cacert = prev.cacert.override {
          extraCertificateFiles = certs;
        };
      };
      fetchurl = prev.fetchurl.override {
        cacert = prev.cacert.override {
          extraCertificateFiles = certs;
        };
      };
    })
  ];
}
