#!/usr/bin/env node
/**
 * Parallel isolated headless Chromium renderer for Avaya Infinity Video projects.
 * Renders deterministic playback.html?export=1&width=W via window.renderAt(t) across N workers,
 * stitches into a single H.264 CRF18 yuv420p +faststart MP4 with optional audio, runs a full
 * ffmpeg null decode check (0 errors required), and writes an adjacent .render.json receipt.
 */
import { createServer } from "node:http";
import { readFile, stat, mkdir, writeFile, rm, access } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { spawn, execFileSync } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";

const args = process.argv.slice(2);
const opts = {};
for (let i = 0; i < args.length; i += 2) {
  if (!args[i]?.startsWith("--") || !args[i + 1]) {
    throw new Error("Usage: render_fast.mjs --project DIR --out FILE [--width 1920 --fps 30 --workers 6 --audio MIX]");
  }
  opts[args[i].slice(2)] = args[i + 1];
}

const ROOT = path.resolve(opts.project || ".");
const OUT = path.resolve(opts.out || path.join(ROOT, "delivery/v001.mp4"));
const WIDTH = Number(opts.width || 1920);
const HEIGHT = (WIDTH * 9) / 16;
const FPS = Number(opts.fps || 30);
const WORKERS = Math.max(1, Math.min(12, Number(opts.workers || 6)));
const FFMPEG = process.env.FFMPEG || "ffmpeg";
const FFPROBE = process.env.FFPROBE || "ffprobe";

if (!Number.isInteger(WIDTH) || WIDTH < 320 || WIDTH > 7680 || WIDTH % 2 || !Number.isInteger(HEIGHT) || HEIGHT % 2) {
  throw new Error("Use even 16:9 dimensions (e.g. width 1280, 1920, 3840).");
}

try {
  await access(OUT);
  throw new Error("Output already exists; pick a new version filename: " + OUT);
} catch (e) {
  if (e.code !== "ENOENT") throw e;
}

async function loadPlaywright() {
  if (process.env.PLAYWRIGHT_MODULE) {
    const pw = await import(pathToFileURL(path.resolve(process.env.PLAYWRIGHT_MODULE)).href);
    return pw.chromium || pw.default?.chromium;
  }
  try {
    const pw = await import("playwright");
    return pw.chromium || pw.default?.chromium;
  } catch {
    const require = createRequire(import.meta.url);
    for (const candidate of [
      path.join(process.cwd(), "node_modules/playwright"),
      path.join(ROOT, "node_modules/playwright"),
    ]) {
      try {
        return require(candidate).chromium;
      } catch {}
    }
    throw new Error("Playwright not found. Set PLAYWRIGHT_MODULE or run from an environment with playwright installed.");
  }
}

const chromium = await loadPlaywright();
const mime = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
  ".wav": "audio/wav",
  ".mp3": "audio/mpeg",
  ".m4a": "audio/mp4",
  ".vtt": "text/vtt",
};

const server = createServer(async (req, res) => {
  try {
    const file = path.resolve(ROOT, "." + decodeURIComponent(new URL(req.url, "http://local").pathname));
    if (file !== ROOT && !file.startsWith(ROOT + path.sep)) {
      res.writeHead(403).end();
      return;
    }
    const target = (await stat(file)).isDirectory() ? path.join(file, "playback.html") : file;
    res.setHeader("Content-Type", mime[path.extname(target)] || "application/octet-stream");
    res.end(await readFile(target));
  } catch {
    res.writeHead(404).end("Not found");
  }
});

const began = Date.now();
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
const tmpDir = path.join(path.dirname(OUT), `.tmp-chunks-${Date.now()}`);
await mkdir(tmpDir, { recursive: true });
await mkdir(path.dirname(OUT), { recursive: true });

const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}),
});

try {
  const probeCtx = await browser.newContext({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1 });
  const probePage = await probeCtx.newPage();
  await probePage.goto(`${origin}/playback.html?export=1&width=${WIDTH}`);
  await probePage.evaluate(() => window.sceneReady);
  const info = await probePage.evaluate(() => window.videoInfo);
  await probeCtx.close();

  const duration = Number(info.duration);
  const totalFrames = Math.ceil(duration * FPS);
  const audioPath = opts.audio ? path.resolve(opts.audio) : info.audio ? path.resolve(ROOT, info.audio) : null;

  if (audioPath) {
    await access(audioPath);
    const audioDur = Number(
      execFileSync(FFPROBE, ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", audioPath], {
        encoding: "utf8",
      }).trim()
    );
    if (audioDur > duration + 0.15) {
      throw new Error(`Audio (${audioDur.toFixed(2)}s) outlasts timeline (${duration.toFixed(2)}s). Extend timeline first.`);
    }
  }

  console.log(`Rendering ${totalFrames} frames (${duration.toFixed(3)}s @ ${FPS}fps, ${WIDTH}x${HEIGHT}) across ${WORKERS} workers...`);

  const chunkSize = Math.ceil(totalFrames / WORKERS);
  const jobs = [];
  for (let w = 0; w < WORKERS; w++) {
    const startF = w * chunkSize;
    const endF = Math.min(totalFrames, startF + chunkSize);
    if (startF >= endF) break;
    jobs.push({ idx: w, startF, endF });
  }

  async function renderChunk({ idx, startF, endF }) {
    const chunkPath = path.join(tmpDir, `chunk-${String(idx).padStart(2, "0")}.mp4`);
    const ctx = await browser.newContext({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1 });
    await ctx.route("**/*", (route) => (route.request().url().startsWith(origin + "/") ? route.continue() : route.abort()));
    const page = await ctx.newPage();
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto(`${origin}/playback.html?export=1&width=${WIDTH}`);
    await page.evaluate(() => window.sceneReady);

    const enc = spawn(
      FFMPEG,
      [
        "-hide_banner", "-loglevel", "error", "-y",
        "-f", "image2pipe", "-vcodec", "mjpeg", "-framerate", String(FPS), "-i", "pipe:0",
        "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p",
        chunkPath,
      ],
      { stdio: ["pipe", "ignore", "pipe"] }
    );
    let stderr = "";
    enc.stderr.on("data", (d) => (stderr += d.toString()));
    const done = new Promise((res) => enc.once("close", res));

    for (let f = startF; f < endF; f++) {
      await page.evaluate((t) => window.renderAt(t), f / FPS);
      const buf = await page.locator("#stage").screenshot({ type: "jpeg", quality: 96, animations: "disabled" });
      if (!enc.stdin.write(buf)) await once(enc.stdin, "drain");
      if (errors.length) throw new Error(`[worker ${idx}] pageerror: ${errors.join("; ")}`);
      if ((f - startF) % 150 === 0) {
        console.log(`[worker ${idx}] frame ${f}/${endF} (total ${totalFrames})`);
      }
    }
    enc.stdin.end();
    const code = await done;
    await ctx.close();
    if (code !== 0) throw new Error(`[worker ${idx}] ffmpeg exit ${code}: ${stderr}`);
    return chunkPath;
  }

  const chunks = await Promise.all(jobs.map(renderChunk));
  const listFile = path.join(tmpDir, "concat.txt");
  await writeFile(listFile, chunks.map((c) => `file '${c.replace(/'/g, "'\\''")}'`).join("\n") + "\n");

  const muxArgs = ["-hide_banner", "-loglevel", "error", "-y", "-f", "concat", "-safe", "0", "-i", listFile];
  if (audioPath) {
    muxArgs.push("-i", audioPath, "-map", "0:v:0", "-map", "1:a:0", "-c:v", "copy", "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", "-shortest");
  } else {
    muxArgs.push("-map", "0:v:0", "-c:v", "copy", "-an");
  }
  muxArgs.push("-movflags", "+faststart", OUT);
  execFileSync(FFMPEG, muxArgs, { stdio: "inherit" });

  // Mandatory full null decode check
  execFileSync(FFMPEG, ["-hide_banner", "-v", "error", "-i", OUT, "-f", "null", "-"], { stdio: "inherit" });

  const receipt = {
    output: OUT,
    width: WIDTH,
    height: HEIGHT,
    fps: FPS,
    frames: totalFrames,
    duration: totalFrames / FPS,
    audio: audioPath,
    workers: jobs.length,
    elapsedSeconds: Number(((Date.now() - began) / 1000).toFixed(2)),
    checks: "Rendered in isolated headless Chromium; full ffmpeg null decode verified (0 errors); human listening review pending.",
  };
  await writeFile(OUT + ".render.json", JSON.stringify(receipt, null, 2) + "\n");
  console.log("RENDER COMPLETE:", JSON.stringify(receipt, null, 2));
} finally {
  await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  await browser.close();
  await new Promise((res) => server.close(res));
}
