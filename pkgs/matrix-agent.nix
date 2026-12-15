{
  lib,
  buildNpmPackage,
  nodejs_24,
  makeWrapper,
}:
buildNpmPackage {
  pname = "matrix-agent";
  version = "1.0.0";
  nodejs = nodejs_24;
  src = lib.fileset.toSource {
    root = ./matrix-agent;
    fileset = lib.fileset.unions [
      ./matrix-agent/package.json
      ./matrix-agent/package-lock.json
      ./matrix-agent/harness.mjs
      ./matrix-agent/analysis.mjs
      ./matrix-agent/agent.test.mjs
      ./matrix-agent/queue.mjs
      ./matrix-agent/server.mjs
      ./matrix-agent/knowledge.md
    ];
  };
  npmDepsHash = "sha256-yb66lSs+TSIFuY99YESADF7CbxesEsn30FllC2h+8BM=";
  npmFlags = [ "--ignore-scripts" ];
  dontNpmBuild = true;
  doCheck = true;
  checkPhase = "node --test agent.test.mjs";
  nativeBuildInputs = [ makeWrapper ];
  installPhase = ''
    mkdir -p $out/lib/agent
    cp -r node_modules *.mjs knowledge.md $out/lib/agent/
    makeWrapper ${nodejs_24}/bin/node $out/bin/matrix-agent --add-flags "$out/lib/agent/server.mjs"
  '';
}
