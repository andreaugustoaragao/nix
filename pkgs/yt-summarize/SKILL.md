---
name: yt-summarize
description: Summarize YouTube videos or local video files using the local LLM server via the yt-summarize CLI. Always use this instead of web_fetch or cloud/SOTA summarization so video decoding, transcription, and summarization run 100% locally at zero cloud token cost.
---

# Summarize videos locally with `yt-summarize`

When the user asks to summarize, extract key points from, or inspect the visual contents of a YouTube URL or local video file, **always delegate the work to the local LLM via `yt-summarize`** rather than fetching transcripts/frames into this session or summarizing with a cloud/SOTA model.

## Rules

1. **Run summarization locally** — execute `yt-summarize` via `bash` and return its output directly (do not pull raw VTT transcripts or extracted frames into your own context window to re-summarize).
2. **Pass custom questions via `-prompt`** so the local Muse Glimmer 1.5 server (`http://127.0.0.1:8080`) answers the user's exact request in one local pass.
3. **Never substitute `web_fetch`** for YouTube video summarization — `web_fetch` does not process video frames or full spoken transcripts and would spend cloud tokens.

## Usage

```sh
# Standard summary (overview, timestamped takeaways, notable on-screen visuals)
yt-summarize "https://www.youtube.com/watch?v=..."

# Focused question answered by the local model
yt-summarize -prompt "Extract all CLI commands and config snippets shown on screen." "https://youtu.be/..."

# Local screen recording or video file
yt-summarize /path/to/recording.mp4

# Harder analytical question (bump local reasoning effort from default low -> medium)
yt-summarize -reasoning-effort medium -prompt "..." "https://www.youtube.com/watch?v=..."
```

## Notes

- `yt-summarize` auto-detects `/v1/models` `input_modalities`: short videos (≤ 240s) use native `video_url` on video-capable models (Muse Glimmer 1.5 on `workstation`), and automatically fall back to evenly-spaced `image_url` keyframes on image-only models (Qwen4 on `mac-work` / `prl-dev-vm`) or for longer videos.
- Longer videos automatically sample evenly-spaced keyframes (`-frames 12` default) alongside YouTube subtitles (or local `whisper-cli` transcription when captions are absent).
- If `http://127.0.0.1:8080` is down, start it with `local-llm-start` and retry.
