# Folio, Vereda, and Vitals releases

The workstation and `prl-dev-vm` install these applications from public
[GitHub binary releases](https://github.com/andrearagao/desktop-releases/releases).
Application source remains private. Installation requires neither a local source
checkout nor GitHub credentials.

Each application has an independent version and two native archives, for
`aarch64-linux` and `x86_64-linux`. The archives contain the executable, desktop
assets, a source-revision manifest, and dependency license notices. Nix patches
the ELF interpreter and library paths and supplies runtime libraries.

`pkgs/desktop-releases.json` pins the application versions, source revisions, and
archive hashes. These are custom package pins. `nix flake update` does not update
them, and the installed applications do not replace themselves.

## Update an application

1. Build the committed source revision on the target native architecture using
   the [release tools](https://github.com/andrearagao/desktop-releases).
2. Publish both archives together, or publish one architecture at a time with
   `publish.py <app> <version> --system <system>`. Running `publish.py` against
   an existing tag refuses to overwrite existing `.tar.gz` assets and merges
   `SHA256SUMS` and `release.json` for matching `sourceRevision` builds.
3. Update the Nix pin (pass `--system` to pin only one architecture without
   disturbing the other host's pin), for example:

   ```sh
   python3 scripts/update-desktop-release.py folio 0.1.1
   python3 scripts/update-desktop-release.py vitals 0.1.3 --system x86_64-linux
   ```

   This command checks each downloaded archive against the release checksums
   before updating `pkgs/desktop-releases.json`. Entries use per-system pins
   under `systems.<system>` (legacy flat entries with `version`, `sourceRevision`,
   and `hashes` remain supported and are converted when updated).
4. Run the repository checks, build the affected host, and activate its reviewed
   system closure through normal GUI authentication.

## Desktop integration

Folio keeps the `folio` command and `local.folio.Reader.desktop` identity. It is
the Markdown viewer and opens selected files with `folio -- FILE`. Rune is its
UI implementation. Explicit software rendering remains available through
`folio --software` when the host provides the Lavapipe driver.

Vereda is the directory handler, D-Bus file manager, and file chooser portal.
Vitals includes its own application launcher. None of these launchers invokes
Cargo, Nix, or a development checkout.

The workstation uses native Noctalia with Ghostty as its default terminal. The
VM retains Kitty. Workstation hardware services and existing container workloads
remain configured independently of these application choices.
