#!/usr/bin/env node
/**
 * 3-second Pre-Flight Visual QA Snapshotter for Avaya Infinity Video projects.
 * Snaps 1 full-res PNG at the midpoint of every scene in window.PROJECT.scenes plus
 * a t=5s and t=9s wave-motion pair so layouts, text wrapping, pills, and crops are
 * visually inspected BEFORE running the full multi-minute MP4 render.
 */
import { createServer } from "node:http";
import { readFile, stat, mkdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { once } from "node:events";
import { createRequire } from "node:module";

const args = process.argv.slice(2);
const opts = {};
for (let i = 0; i < args.length; i += 2) {
  opts[args[i].replace(/^--/, "")] = args[i + 1];
}
const ROOT = path.resolve(opts.project || ".");
const OUT_DIR = path.resolve(opts.out || path.join(ROOT, "qa"));
const WIDTH = Number(opts.width || 1920);
const HEIGHT = (WIDTH * 9) / 16;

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
await mkdir(OUT_DIR, { recursive: true });

const mime = {
  ".html": "text/html", ".js": "text/javascript", ".css": "text/css",
  ".png": "image/png", ".jpg": "image/jpeg", ".svg": "image/svg+xml",
  ".woff2": "font/woff2", ".m4a": "audio/mp4", ".mp3": "audio/mpeg", ".wav": "audio/wav",
};
const server = createServer(async (req, res) => {
  try {
    const file = path.resolve(ROOT, "." + decodeURIComponent(new URL(req.url, "http://local").pathname));
    const target = (await stat(file)).isDirectory() ? path.join(file, "playback.html") : file;
    res.setHeader("Content-Type", mime[path.extname(target)] || "application/octet-stream");
    res.end(await readFile(target));
  } catch {
    res.writeHead(404).end("Not found");
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({
  headless: true,
  ...(process.env.CHROMIUM_EXECUTABLE ? { executablePath: process.env.CHROMIUM_EXECUTABLE } : {}),
});
try {
  const ctx = await browser.newContext({ viewport: { width: WIDTH, height: HEIGHT }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  const errs = [];
  page.on("pageerror", (e) => errs.push(e.message));
  await page.goto(`${origin}/playback.html?export=1&width=${WIDTH}`);
  await page.evaluate(() => window.sceneReady);
  const project = await page.evaluate(() => window.PROJECT);

  for (let i = 0; i < project.scenes.length; i++) {
    const s = project.scenes[i];
    const t = Number(((s.start + s.end) / 2).toFixed(2));
    await page.evaluate((sec) => window.renderAt(sec), t);
    const id = s.id || `ch${String(i + 1).padStart(2, "0")}`;
    const out = path.join(OUT_DIR, `preflight_${id}_${s.kind}.png`);
    await page.screenshot({ path: out });
    console.log(`Snapped ${id} (${s.kind}) @ t=${t}s -> ${out}`);
  }
  if (project.duration >= 10) {
    for (const sec of [4.0, 8.0]) {
      await page.evaluate((t) => window.renderAt(t), sec);
      const out = path.join(OUT_DIR, `preflight_wave_t0${sec}.png`);
      await page.screenshot({ path: out });
      console.log(`Snapped wave motion frame @ t=${sec}s -> ${out}`);
    }
  }
  if (errs.length) {
    console.error("Page errors detected:", errs);
    process.exitCode = 1;
  }
} finally {
  await browser.close();
  server.close();
}
