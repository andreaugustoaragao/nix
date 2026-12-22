{ writeTextDir }:

# Python 3.13+ enables OpenSSL VERIFY_X509_STRICT on ssl.create_default_context(),
# which rejects Netskope's root CA (certs/netskope-root.pem, issued 2022) because
# it omits the X509v3 Key Usage extension. Clearing only VERIFY_X509_STRICT keeps
# full signature, chain, expiry, hostname/SAN, and Basic Constraints verification.
writeTextDir "sitecustomize.py" ''
  import ssl

  _strict = getattr(ssl, "VERIFY_X509_STRICT", 0)
  if _strict:
      _orig_create_default_context = ssl.create_default_context

      def _netskope_create_default_context(*args, **kwargs):
          ctx = _orig_create_default_context(*args, **kwargs)
          ctx.verify_flags &= ~_strict
          return ctx

      ssl.create_default_context = _netskope_create_default_context
      if getattr(ssl, "_create_default_https_context", None) is _orig_create_default_context:
          ssl._create_default_https_context = _netskope_create_default_context
''
