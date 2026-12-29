# Starter, Audio Mixing, Pre-Flight QA, and Export

Copy `assets/starter/` to a new versioned output project; keep the skill unchanged. The starter is a **silent illustrative sample**, not completed speech, real product footage or factual evidence.

## Project contract

`scene-data.js` defines `window.PROJECT`:

- `sample`, `label`, `duration`, `fps`, optional relative `audio` pointing to one final stereo mix, and optional `images` array of extra local image paths to preload.
- Contiguous `scenes` with `start`, `end`, `kind`, `eyebrow`, `title` (string or line array), `subtitle` and optional `infinity`.
- Built-in kinds: `title`, `feature`, `flow`, `closing`.
- Custom scenes: `renderer.js` exposes `window.AvayaKit` (`C`, `card`, `pill`, `arrow`, `drawWrapped`, `drawHeader`, `drawCaveatStrip`, `drawBarRow`, `drawBrowserFrame`, `infinity(t, cx, cy, rx, ry, opts)` [3D depth-sorted cyan-to-lavender ribbon with subtle running luminous sheen], `contain`, `alpha`, `fade`, `ease`) and dispatches any custom `kind` registered on `window.CUSTOM_SCENES[kind] = (scene, u, kit) => { ... }` so custom explainer compositions inherit the exact Avaya Infinity look, moving dot wave, red top-left logo, progress bar, and 0.7s stationary cross-dissolves automatically.
- Optional `captions`: `{start,end,text}` using actual audio-based absolute times. Leave empty for sidecar-only `.srt`/`.vtt` captions.
- Assets are relative; fonts and logo are local. Add only media for the current task.

`window.sceneReady` resolves after fonts/images load. `window.videoInfo` exposes duration/fps/audio/sample. `window.renderAt(seconds)` draws deterministically. Global time drives `AvayaWave.draw(g, t)` continuously across boundaries; stationary crossfades affect scene content only.

## Runtime

Runtime dependencies are provisioned via Nix Home Manager: Node.js, Python 3, Playwright (`PLAYWRIGHT_MODULE`), headless Chromium (`CHROMIUM_EXECUTABLE`), FFmpeg, FFprobe, and the compiled Go audio mixer (`avaya-infinity-video-mix-audio`). Prefer the installed `avaya-infinity-video-{mix-audio,preflight,render,render-fast}` commands on `PATH`, which pre-bind the Nix runtime paths even inside shells started prior to activation.

Optional environment overrides: `PLAYWRIGHT_MODULE` (absolute ESM path), `CHROMIUM_EXECUTABLE` (verified headless binary), `FFMPEG`, `FFPROBE`, and `AVAYA_VIDEO_DEFAULT_MUSIC`.

Preview with a loopback static server, for example `python3 -m http.server 18780 --bind 127.0.0.1` from the copied project, using a free owned port. Automated review uses an isolated headless context, not a user profile.

## Step 1 — Broadcast audio mix (with anti-dropout music tiling)

Create `audio-plan.json` in your output project:

```json
{
  "version": "v001",
  "title": "My Explainer Title",
  "label": "AVAYA INFINITY · OVERVIEW",
  "fps": 30,
  "chapters": [
    {
      "id": "ch01",
      "kind": "title",
      "title": ["My Explainer Title"],
      "file": "ch01_opening.mp3",
      "captions": ["First caption sentence.", "Second caption sentence."]
    }
  ]
}
```

Optional keys: `music_file` (defaults to bundled `assets/audio/default-instrumental-v2-5.mp3`), `target_speech_over_music_db` (default `20.0`), `lead_in_s` (`0.85`), `chapter_gap_s` (`1.05`), `tail_hold_s` (`3.8`), `align_missing` (generate missing `<stem>.timestamps.json` via local `whisper-cli`; defaults to `true` when `tts.provider` is `"local-tts"`), and `tts`:

```json
{
  "tts": {
    "provider": "local-tts",
    "voice": "andre-en",
    "language": "en",
    "seed": 42,
    "steps": 300
  }
}
```

Per-chapter optional keys for local synthesis: `narration` (synthesized into `audio/originals/<file>` only when that file does not yet exist), `voice`, `style` (Voice Design or timbre-only cloning — mutually exclusive with continuation `.txt`), `prompt_wav`, `prompt_text`, `reference_wav`, `language`, `seed`, `steps`, `cfg`, and `timesteps`. Pass `--align-missing` on the CLI to force local `whisper-cli` timestamp generation for any pre-recorded chapters lacking `<stem>.timestamps.json`.

Run:

```sh
avaya-infinity-video-mix-audio \
  --plan /absolute/output-project/audio-plan.json
```

This dynamically tiles music for **any** duration (trimming quiet intro/outro tails on internal splice seams with 8-second equal-power crossfades), runs a 10-second-window music continuity assertion, calibrates music to ~20 dB below voiced speech with smooth sidechain ducking, normalizes to `-16.0 LUFS / <= -1.5 dBTP`, and generates `delivery/<delivery_name>-master.m4a`, `.srt`, `.vtt`, `-chapters.json`, `scene-data.js`, and `audio/audio-manifest-<ver>.json`. By default `<delivery_name>` follows `YYYYMMDD-<Topic-Name>-<ver>` (set explicitly via `delivery_name` or `delivery_prefix`, or auto-derived from a `YYYYMMDD-*` project directory name by stripping any trailing `-Video`).

## Step 2 — 3-second Pre-Flight Visual QA (before full render)

```sh
avaya-infinity-video-preflight \
  --project /absolute/output-project \
  --out /absolute/output-project/qa \
  --width 1920
```

Inspect every emitted `preflight_*.png` with image inspection tools to catch wrapping, collisions, or crop glitches in 3 seconds rather than after a multi-minute render.

## Step 3 — Parallel Fast Export (full video) or Single-Worker Clip

Full video (6 parallel Chromium workers, ~2–3 min for a 6-minute 1080p30 film):

```sh
avaya-infinity-video-render-fast \
  --project /absolute/output-project \
  --out /absolute/output-project/delivery/YYYYMMDD-Topic-Name-v001.mp4 \
  --width 1920 --fps 30 --workers 6
```

Short passage preview (`--start 4 --duration 6`):

```sh
avaya-infinity-video-render \
  --project /absolute/output-project \
  --out /absolute/output-project/delivery/preview.mp4 \
  --width 1920 --fps 30 --start 4 --duration 6
```

Both exporters use an ephemeral loopback server, block remote resources, refuse to overwrite existing files, encode H.264 CRF18 `yuv420p` `+faststart`, and write an adjacent `.render.json` receipt. `render_fast.mjs` also runs a mandatory full `ffmpeg -v error ... -f null -` decode check before completing.

## Review

Check pre-flight frames and moving wave pair (`t=4s` vs `t=8s`). Verify logo and settled foreground stay fixed while the perspective dot wave gently undulates. Inspect joins, dense text, imagery, captions and the actual last frame.

For full delivery, inspect `ffprobe` duration/dimensions/fps/frame count, one intended audio stream, music continuity across the full duration, and caption tails. Report only verified checks; listening and human style approval remain distinct from automated checks.

## Assets

Oxygen 300/400/700 includes its SIL Open Font License at `assets/OFL.txt`. The supplied Avaya mark remains an Avaya trademark, used for requested branded output; this is not an official brand template. `assets/audio/default-instrumental-v2-5.mp3` is an approved reusable ElevenLabs Music v2.5 instrumental bed (260s, no vocals). No product screenshots, customer data, or credentials are bundled.
