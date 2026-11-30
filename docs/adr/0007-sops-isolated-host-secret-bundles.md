# Isolate host secrets in scoped SOPS/age Secret Bundles

All secrets in this public repository are encrypted with `sops-nix` and split into recipient-scoped Secret Bundles (`secrets/secrets.yaml`, `secrets/maui.yaml`, `secrets/tala.yaml`, `secrets/bitwarden.yaml`, and the minimal Build Worker bundle) rather than one shared file. Each Host decrypts only its own bundle into `/run/secrets/` at runtime, preventing a compromised Build Worker, server, or workstation from reading another Host's credentials and keeping plaintext out of `/nix/store`.
