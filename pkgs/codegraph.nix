{
  lib,
  stdenv,
  fetchurl,
  makeWrapper,
  autoPatchelfHook,
  zlib,
}:
let
  version = "1.6.7";
  sources = {
    x86_64-linux = {
      url = "https://github.com/colbymchenry/codegraph/releases/download/v${version}/codegraph-linux-x64.tar.gz";
      hash = "sha256-VZEL74BTmXxf/QIk6H1lQ6SY8K16wyBFj7M99mIhehY=";
    };
    aarch64-linux = {
      url = "https://github.com/colbymchenry/codegraph/releases/download/v${version}/codegraph-linux-arm64.tar.gz";
      hash = "sha256-vBYoocGu1Y2wiXb8v38pfJoWa2oRLAnKCMWIVJxOTew=";
    };
    x86_64-darwin = {
      url = "https://github.com/colbymchenry/codegraph/releases/download/v${version}/codegraph-darwin-x64.tar.gz";
      hash = "sha256-eUjf6kp01jv7aMcACR3onb03LnbEe6nOVv7LAhr6Qw4=";
    };
    aarch64-darwin = {
      url = "https://github.com/colbymchenry/codegraph/releases/download/v${version}/codegraph-darwin-arm64.tar.gz";
      hash = "sha256-du0INexgXufDVCMlwzrzWOU/dduSgOrh7qZjb2L3VC4=";
    };
  };
  source = sources.${stdenv.hostPlatform.system};
in
stdenv.mkDerivation {
  pname = "codegraph";
  inherit version;
  src = fetchurl source;

  nativeBuildInputs = [
    makeWrapper
  ]
  ++ lib.optionals stdenv.hostPlatform.isLinux [ autoPatchelfHook ];

  buildInputs = lib.optionals stdenv.hostPlatform.isLinux [
    zlib
    stdenv.cc.cc.lib
  ];

  dontBuild = true;
  dontConfigure = true;

  installPhase = ''
    runHook preInstall
    mkdir -p "$out/share/codegraph" "$out/bin"
    cp -R bin lib node "$out/share/codegraph/"
    makeWrapper "$out/share/codegraph/bin/codegraph" "$out/bin/codegraph" \
      --set DO_NOT_TRACK 1 \
      --set CODEGRAPH_TELEMETRY 0 \
      --set CODEGRAPH_NO_UPDATE_CHECK 1
    runHook postInstall
  '';

  doInstallCheck = true;
  installCheckPhase = ''
    "$out/bin/codegraph" --version | grep -Fx '${version}'
    HOME="$TMPDIR/home" "$out/bin/codegraph" telemetry status | grep -qi 'off\|disabled'
  '';

  meta = {
    description = "Local semantic code knowledge graph and MCP server for AI coding agents";
    homepage = "https://github.com/colbymchenry/codegraph";
    license = lib.licenses.mit;
    mainProgram = "codegraph";
    platforms = builtins.attrNames sources;
  };
}
