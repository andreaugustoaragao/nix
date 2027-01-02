{
  appimageTools,
  code-cursor,
  fetchurl,
  lib,
  stdenv,
}:

let
  pname = "grok-build-desktop";
  version = "3.37.16";
  sources = {
    x86_64-linux = {
      arch = "x64";
      filenameArch = "x86_64";
      hash = "sha256-n5Y53QUVkIyhqU4b2g8YcZcKJT4U9CV37MA2cZDsalM=";
    };
    aarch64-linux = {
      arch = "arm64";
      filenameArch = "aarch64";
      hash = "sha256-j7eU9GQ17J+Yxath8gsLw0kctYi4/Ih0qBpyG4LElA8=";
    };
  };
  source = sources.${stdenv.hostPlatform.system};
  src = fetchurl {
    url = "https://downloads.cursor.com/production/b7b4243f6016b72ab537fdd4a5a646f1efb5997d/linux/${source.arch}/Cursor-${version}-${source.filenameArch}.AppImage";
    inherit (source) hash;
  };
in
code-cursor.overrideAttrs (old: {
  inherit pname version;
  src = appimageTools.extract { inherit pname version src; };

  # The upstream Linux build still uses Cursor's executable and data paths.
  sourceRoot = "${pname}-${version}-extracted/usr/share/cursor";
  postPatch =
    builtins.replaceStrings
      [ "resources/app/node_modules/@vscode/ripgrep/bin/rg" ]
      [ "resources/app/node_modules/@cursor/ripgrep-linux-${source.arch}/bin/rg" ]
      (old.postPatch or "");
  postInstall = (old.postInstall or "") + ''
    ln -s cursor "$out/bin/grok-build"
  '';
  preFixup = (old.preFixup or "") + ''
    substituteInPlace "$out/share/applications/cursor.desktop" \
      --replace-fail 'Name=Cursor' 'Name=Grok Build' \
      --replace-fail 'Exec=cursor ' 'Exec=grok-build ' \
      --replace-fail 'Keywords=vscode' 'Keywords=grok;cursor'
    substituteInPlace "$out/share/applications/cursor-url-handler.desktop" \
      --replace-fail 'Name=Cursor - URL Handler' 'Name=Grok Build - URL Handler' \
      --replace-fail 'Exec=cursor ' 'Exec=grok-build '
  '';

  meta = old.meta // {
    description = "Grok Build AI code editor";
    homepage = "https://grok.com/product/build";
    platforms = builtins.attrNames sources;
    mainProgram = "grok-build";
    license = lib.licenses.unfree;
  };
})
