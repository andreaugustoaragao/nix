# Shared corporate internal CAs + MITM TLS-intercepting proxy roots.
# Imported by NixOS/Darwin system PKI modules, FOD fetcher overlays,
# and `checks.<system>.work-tls-parity`.
[
  ./internal-root-2.pem
  ./internal-root-1.pem
  ./internal-intermediate.pem
  ./proxy-root.pem
  ./netskope-root.pem
]
