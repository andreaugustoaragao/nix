---
name: avaya-infinity-video
description: Create or revise narrated videos in a light Avaya/Infinity style with a perspective dot-wave background, stable content, gentle transitions, ElevenLabs voiceover and instrumental music. Use for branded explainers, launches and technical overviews when this style is requested; not for slide decks or song-led jingles.
---

# Avaya Infinity Video

Make a clear, lively film with a white/cyan/lavender stage, an animated dotted surface and crisp, upright content. The subject comes from the current request; no previous product, feature claims, partner claims or test results carry over.

## Defining style

- Use the light Avaya/Infinity palette, Oxygen typography, dark reading text, cyan highlights and restrained lavender/purple depth. Read [visual direction](references/visual-direction.md) for tokens and proportions.
- Keep the supplied red Avaya logo fixed at the top-left across scenes, with its aspect ratio and clear space intact. Optional subject text sits at the top-right.
- Keep the **perspective dot wave visibly moving** in open areas: a broad, softly undulating dotted fabric, with small/dense far dots and larger/spaced near dots. Always use `assets/starter/wave.js`; do not replace it with a flat particle grid or drifting screen.
- No decorative background words, code, VHS text distortion or scanlines. Actual titles, captions, diagrams and UI remain clear and steady.
- Use the 3D animated Infinity ribbon (`AvayaKit.infinity` — sculpted cyan-to-lavender tube with a subtle, continuously flowing luminous sheen) sparingly as an opening/closing accent or when it explains the subject. Keep it restrained; it is not a watermark or recurring transition.
- Prefer stationary dissolves of about 0.5–0.8 seconds and small local reveals. Keep the camera fixed during reading. Avoid full-canvas pans, flying screens, repeated zooms, tilted interfaces and abrupt background resets.
- Make it feel like a video through meaningful actions, timed diagram construction, close detail and varied compositions. Do not fill every scene with another title and bullet list. Let evidence occupy most of a scene when it needs inspection.

These are style defaults. Later user instructions take precedence. Do not silently combine them with another skill's dark or distorted-text treatment.

## Shape the story

Infer audience, purpose, duration, assets and approvals from the request. Ask only for information that materially blocks useful work. Use a short opening, distinct points, evidence or demonstrations, and a concise close. Do not force a walkthrough, architecture section or other subject-specific chapter into every film.

For a new five-minute explanation, start around 600–700 spoken words and adjust after speech generation. For a style check, create a 15–30 second representative section. Reduce repetition rather than rushing speech. Record a scene plan with exact narration, visual, source, cue phrase, reading hold and evidence status. Distinguish demonstrated facts, illustrations and future plans.

## Narration voice and music (ElevenLabs or local VoxCPM2 F16)

Use ElevenLabs for **both narration and instrumental background music** by default for branded client work, or **local VoxCPM2 F16 (`local-tts`)** for offline/zero-cost narration on `workstation` when requested or preferred (reusing the bundled instrumental stem or another approved music track). Read [audio production](references/audio-production.md) before generation/mixing.

- **Voice selection:** For ElevenLabs, choose a warm, clear, conversational voice available in your account (confirm the preferred voice ID on first use or reuse an approved project voice; Marcos's saved preference is **Brittney – Social Media Voice**, ID `kPzsL2i3teMYv0FxEYQ6`). Verify availability; never silently substitute. Generate by chapter so small revisions only re-generate changed chapters. **Never pass `next_text`** to ElevenLabs chapter TTS calls (it causes trailing inhale/gasp bleed); `avaya-infinity-video-mix-audio` (`scripts/mix-audio`) also applies automatic alignment-aware tail gating from `<stem>.timestamps.json`.
- **Local VoxCPM2 F16 (`local-tts`):** On `workstation`, `avaya-infinity-video-mix-audio` supports `"tts": { "provider": "local-tts", ... }` with per-chapter `"narration"` in `audio-plan.json` (using a saved voice preset in `~/.local/share/tts/voxcpm2/voices/`, explicit continuation clip, or Voice Design `style`) and automatically generates missing `<stem>.timestamps.json` via local `whisper-cli` (`--align-missing` is also available for pre-recorded chapters) for alignment-driven captions and tail-gating.
- **Reusable default instrumental score:** An approved, warm modern ElevenLabs Music v2.5 instrumental stem is bundled at `assets/audio/default-instrumental-v2-5.mp3` (260s, no vocals). Reuse it by default for consistent look-and-feel at zero extra music credits, or generate a custom ElevenLabs Music track when requested.
- **Anti-dropout music tiling for long videos (mandatory):** Never let background music stop, fade out early, or dip into silence mid-video when narration exceeds the music track length. Always mix through `avaya-infinity-video-mix-audio` (`scripts/mix-audio`), which dynamically tiles as many copies as needed for any video length, trims quiet intro/outro tails on intermediate splices with 8-second equal-power crossfades, calibrates voiced RMS strictly to **20 dB below speech** with gentle sidechain ducking, masters to **−16.0 LUFS / ≤ −1.5 dBTP**, and runs an automated **10-second-window music continuity check** that fails loudly if any interior segment drops > 7 dB below median.

Align captions and visual cues to actual recorded words. Recompute timing after audio changes. For visual-only changes, reuse the accepted mix when timing is unchanged. Honor “do not render yet”; an already-authorized full render needs no extra approval ritual.

## Build and validate (fast workflow)

1. **Scaffold project:** Copy `assets/starter/` into a new versioned task output folder (never develop inside the skill). The starter includes `wave.js` (moving perspective dot wave), `renderer.js` (exposing `window.AvayaKit` reusable drawing primitives + `window.CUSTOM_SCENES` extension hook), `playback.html`, licensed Oxygen fonts, and `assets/avaya.png`.
2. **Generate chapters & mix broadcast audio:** Create `audio-plan.json` and run `avaya-infinity-video-mix-audio --plan /abs/path/audio-plan.json` (or `<skill-dir>/scripts/mix-audio --plan /abs/path/audio-plan.json`). This builds `delivery/YYYYMMDD-<Topic-Name>-<ver>-master.m4a`, `.srt`, `.vtt`, `-chapters.json`, `scene-data.js`, and `audio/audio-manifest-<ver>.json` (auto-derived from `delivery_name`, `delivery_prefix`, or a `YYYYMMDD-*` project folder name) with verified voiced RMS separation and music continuity.
3. **Pre-flight visual QA (3 seconds — mandatory before full render):** Run `avaya-infinity-video-preflight --project /abs/project --out /abs/project/qa` (or `node <skill-dir>/scripts/preflight_qa.mjs ...`) and visually inspect every generated chapter PNG (plus wave-motion frames) with image inspection tools to fix any text wrapping, overlap, pill collisions, or screenshot crop issues *before* encoding video.
4. **Parallel fast render:** Run `avaya-infinity-video-render-fast --project /abs/project --out /abs/project/delivery/YYYYMMDD-<Topic-Name>-v001.mp4 --workers 6` (or `avaya-infinity-video-render` for single-worker `--start/--duration` short clips). `render_fast.mjs` renders in isolated headless Chromium, encodes H.264 CRF18 `yuv420p` `+faststart` with 48 kHz stereo AAC, runs a mandatory `ffmpeg -v error ... -f null -` decode check, and writes a `.render.json` receipt.
5. **Final verification & delivery:** Name all deliverables `YYYYMMDD-<Topic-Name>-v[version]` (e.g. `20260115-Product-Overview-v001.mp4`, `.srt`, `.vtt`, `-chapters.json`, `-master.m4a`, `.render.json`). Verify `ffprobe` streams, duration, dimensions, fps, captions, music continuity across the full duration, and final frame. Deliver the MP4, editable preview/source, captions/transcript, chapters, and audio manifest. Preserve prior versions and originals. Embed key QA frames using absolute paths and reveal the finished MP4 in the file manager when helpful. Do not publish, send to others, or change accounts as a side effect.

Read [production](references/production.md) for script options, `AvayaKit` primitives, and runtime overrides.

Example: “Use $avaya-infinity-video to create a four-minute engineering overview of this platform, with warm conversational narration, ElevenLabs instrumental music and the animated dot wave.”
