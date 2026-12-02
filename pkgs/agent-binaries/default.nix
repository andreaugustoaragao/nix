{
  lib,
  stdenv,
  stdenvNoCC,
  fetchurl,
  buildNpmPackage,
  makeWrapper,
  autoPatchelfHook,
  nodejs_26,
  ripgrep,
  fd,
  zlib,
  libxcb,
}:
let
  releases = builtins.fromJSON (builtins.readFile ./releases.json);
  system = stdenv.hostPlatform.system;
  cursorSource = releases.cursor.sources.${system};
in
{
  codex = stdenvNoCC.mkDerivation {
    pname = "codex";
    inherit (releases.codex) version;
    src = fetchurl releases.codex.sources.${system};
    launcher = fetchurl {
      url = "https://registry.npmjs.org/@openai/codex/-/codex-${releases.codex.version}.tgz";
      hash = "sha512-yHf/6wbw4Zvha2M2ylDhDrU9FgfKLYgV6xSzSjlz3gxQNsiVLkXo+fPGwBqvP0A5geLtZs9wAbq+1v7+ZVWJ0g==";
    };
    nativeBuildInputs = [ makeWrapper ];
    dontBuild = true;
    installPhase = ''
      runHook preInstall
      mkdir -p "$out/lib/codex" "$out/bin"
      cp -R vendor "$out/lib/codex/"
      tar -xzf "$launcher" --strip-components=1 -C "$out/lib/codex"
      makeWrapper ${nodejs_26}/bin/node "$out/bin/codex" \
        --add-flags "$out/lib/codex/bin/codex.js" \
        --prefix PATH : ${lib.makeBinPath [ ripgrep ]}
      runHook postInstall
    '';
    doInstallCheck = true;
    installCheckPhase = ''
      "$out/bin/codex" --version | grep -Fx 'codex-cli ${releases.codex.version}'
    '';
    meta.platforms = builtins.attrNames releases.codex.sources;
  };

  pi = buildNpmPackage {
    pname = "pi-coding-agent";
    inherit (releases.pi) version npmDepsHash;
    src = builtins.path {
      name = "pi-install-lock";
      path = ./.;
      filter =
        path: _type:
        builtins.elem (baseNameOf path) [
          "package.json"
          "package-lock.json"
        ];
    };
    nodejs = nodejs_26;
    nativeBuildInputs = [
      makeWrapper
    ]
    ++ lib.optionals stdenv.hostPlatform.isLinux [ autoPatchelfHook ];
    buildInputs = lib.optionals stdenv.hostPlatform.isLinux [ libxcb ];
    dontNpmBuild = true;
    npmRebuildFlags = [ "--ignore-scripts" ];
    installPhase = ''
      runHook preInstall
      mkdir -p "$out/lib" "$out/bin"
      cp -R node_modules "$out/lib/"
      ${lib.optionalString stdenv.hostPlatform.isLinux ''
        find "$out/lib/node_modules/@earendil-works/pi-tui/native/linux/prebuilds" -mindepth 1 -maxdepth 1 -type d \
          ! -name '${if stdenv.hostPlatform.isAarch64 then "linux-arm64" else "linux-x64"}' -exec rm -r {} +
      ''}
      ${lib.optionalString stdenv.hostPlatform.isDarwin ''
        rm -rf "$out/lib/node_modules/@earendil-works/pi-tui/native/linux"
      ''}
      makeWrapper ${nodejs_26}/bin/node "$out/bin/pi" \
        --add-flags "$out/lib/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js" \
        --prefix NODE_PATH : "$out/lib/node_modules" \
        --prefix PATH : ${
          lib.makeBinPath [
            ripgrep
            fd
          ]
        }
      runHook postInstall
    '';
    doInstallCheck = true;
    installCheckPhase = ''
      "$out/bin/pi" --version | grep -Fx '${releases.pi.version}'
      cat > "$TMPDIR/pi-read-check.mjs" <<'JS'
      import assert from "node:assert/strict";
      import fs, { readFile, readdir, mkdtemp, writeFile, rm } from "node:fs/promises";
      import { syncBuiltinESMExports } from "node:module";
      import { tmpdir } from "node:os";
      import { join } from "node:path";
      import { pathToFileURL } from "node:url";
      const modules = process.argv[2];
      const agent = join(modules, "@earendil-works/pi-coding-agent");
      const { CodemodeSandbox, loadQuickJSWasm } = await import(pathToFileURL(join(modules, "@earendil-works/pi-codemode/dist/index.js")));
      const wasmModule = await loadQuickJSWasm();
      // Codemode workers unref themselves. Keep the check alive through worker
      // shutdown and fail the build if an assertion or wait never completes.
      process.exitCode = 1;
      const deadline = setTimeout(() => {
        console.error("Pi read cancellation check timed out");
        process.exit(1);
      }, 60000);
      const errors = [];
      const uncaught = error => { console.error(error); errors.push(error); };
      process.on("uncaughtException", uncaught); process.on("unhandledRejection", uncaught);
      const dir = await mkdtemp(join(tmpdir(), "t029-native-read-fixture-"));
      const file = join(dir, "large.txt"); await writeFile(file, "line\n".repeat(100000));
      const bundleDir = join(agent, "dist/bundle/chunks");
      const bundles = [];
      for (const name of await readdir(bundleDir)) {
        if (!name.endsWith(".js")) continue;
        const path = join(bundleDir, name), text = await readFile(path, "utf8");
        if (text.includes("async function*readLocalFileChunks")) bundles.push(path);
      }
      assert.equal(bundles.length, 1);
      const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
      const fdCount = async () => process.platform === "linux" ? (await readdir("/proc/self/fd")).length : null;
      const warmWorkers = [];
      const warm = new CodemodeSandbox({ wasm: wasmModule, onWorkerStarted: promise => warmWorkers.push(promise) });
      assert.equal((await warm.execute("return 1")).ok, true);
      await warm.close(); await Promise.all(warmWorkers);
      const baseline = await fdCount();
      const open = fs.open;
      try {
        for (const sourcePath of [join(agent, "dist/core/tools/read.js"), ...bundles]) {
          const { createReadTool } = await import(pathToFileURL(sourcePath));
          const readTool = createReadTool(dir);
          assert.match((await readTool.execute("read", { path: file })).content[0].text, /^line/);
          await assert.rejects(readTool.execute("missing", { path: "missing" }), { code: "ENOENT" });
          await assert.rejects(readTool.execute("directory", { path: "." }), { code: "EISDIR" });
          const pre = new AbortController();
          pre.abort();
          await assert.rejects(readTool.execute("pre-abort", { path: file }, pre.signal), /aborted/i);

          // The first open sniffs the file type. Pause the second open, for the
          // stream, before it attaches a listener so cancellation hits the old race.
          for (let iteration = 0; iteration < 50; iteration++) {
            const opened = Promise.withResolvers();
            const resume = Promise.withResolvers();
            const closed = Promise.withResolvers();
            let opens = 0;
            fs.open = async (path, ...args) => {
              const handle = await open(path, ...args);
              if (path !== file || ++opens !== 2) return handle;
              const close = handle.close.bind(handle);
              handle.close = async () => {
                await close();
                closed.resolve();
              };
              opened.resolve(true);
              await resume.promise;
              return handle;
            };
            syncBuiltinESMExports();
            const workers = [];
            const sandbox = new CodemodeSandbox({ wasm: wasmModule, onWorkerStarted: promise => workers.push(promise),
              tools: [
                { name: "read", execute: (_args, ctx) => readTool.execute("read", { path: file }, ctx.signal) },
                { name: "waitForOpen", execute: () => opened.promise },
              ] });
            try {
              const result = await sandbox.execute('tools.read({}); await tools.waitForOpen({}); return "finished";');
              assert.equal(result.ok, true, JSON.stringify(result));
              assert.equal(result.calls.find(call => call.name === "read")?.status, "cancelled");
            } finally {
              resume.resolve();
              await sandbox.close();
              await Promise.all(workers);
            }
            await closed.promise;
          }
          fs.open = open;
          syncBuiltinESMExports();
          console.log("Read cancellation verified for", sourcePath);
        }
        await sleep(25); assert.deepEqual(errors, []); assert.equal(await fdCount(), baseline);
      } finally {
        fs.open = open;
        syncBuiltinESMExports();
        await rm(dir, { recursive: true, force: true });
        process.off("uncaughtException", uncaught); process.off("unhandledRejection", uncaught);
      }
      clearTimeout(deadline);
      process.exitCode = 0;
      JS
      ${nodejs_26}/bin/node "$TMPDIR/pi-read-check.mjs" "$out/lib/node_modules"
      ${lib.optionalString stdenv.hostPlatform.isLinux ''
        env -u LD_LIBRARY_PATH ${nodejs_26}/bin/node -e 'require(process.argv[1])' \
          "$out/lib/node_modules/@earendil-works/pi-tui/native/linux/prebuilds/${
            if stdenv.hostPlatform.isAarch64 then "linux-arm64" else "linux-x64"
          }/linux-platform-x11.node"
      ''}
    '';
    meta = {
      platforms = lib.platforms.unix;
      mainProgram = "pi";
    };
  };

  cursor-agent = stdenv.mkDerivation {
    pname = "cursor-agent";
    inherit (releases.cursor) version;
    src = fetchurl cursorSource;
    nativeBuildInputs = [
      makeWrapper
    ]
    ++ lib.optionals stdenv.hostPlatform.isLinux [ autoPatchelfHook ];
    buildInputs = lib.optionals stdenv.hostPlatform.isLinux [
      zlib
      stdenv.cc.cc.lib
    ];
    dontBuild = true;
    installPhase = ''
      runHook preInstall
      mkdir -p "$out/share/cursor-agent" "$out/bin"
      cp -R . "$out/share/cursor-agent/"
      makeWrapper "$out/share/cursor-agent/cursor-agent" "$out/bin/cursor-agent" \
        --set AGENT_CLI_UPDATE_CHECK_URL ${
          lib.escapeShellArg (
            "data:application/json,"
            + builtins.toJSON {
              inherit (releases.cursor) version;
              inherit (cursorSource) url;
            }
          )
        }
      ln -s cursor-agent "$out/bin/agent"
      runHook postInstall
    '';
    doInstallCheck = true;
    installCheckPhase = ''
      "$out/bin/cursor-agent" --version | grep -Fx '${releases.cursor.version}'
    '';
    meta = {
      platforms = builtins.attrNames releases.cursor.sources;
      license = lib.licenses.unfree;
    };
  };
}
