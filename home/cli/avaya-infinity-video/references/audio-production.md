# ElevenLabs voice and instrumental score

## Access and speech

Discover connected ElevenLabs tools first. If insufficient, use an existing authorized API integration. Keep credentials in the configured secret store/environment, never in files, logs or command arguments. Report actual authentication failures and the supported reconnection route; verify success before claiming access is restored.

Creating this skill does not authorize paid generation. A requested narrated video/sample authorizes generation within that scope. Preserve accepted files and avoid full-track retries. After an ambiguous timeout, inspect generation history/output before another potentially billed request.

Choose a warm, confident, conversational ElevenLabs voice available in your account (speed around 1.0); confirm the preferred voice ID on first use or reuse an approved project voice. Marcos's saved preference is **Brittney – Social Media Voice**, ID `kPzsL2i3teMYv0FxEYQ6`, with prior starting settings stability 0.6 / similarity 0.75 when supported. Verify current account/model capabilities and supported settings. Never hard-code an old model or silently change voice. Use the highest practical supported original format and preserve it.

For a new voice/style, generate a representative 15–25 second passage containing names, acronyms and numbers. Do not force repeat approval of an accepted voice. Write short sentences and natural pauses; generate by chapter. Record exact script, pronunciation decisions, voice/model/settings, original filenames and measured durations. Use `previous_text` sparingly if needed for tone continuity, **never pass `next_text`** to ElevenLabs chapter calls (passing `next_text` causes `eleven_multilingual_v2` to synthesize an audible trailing inhale/gasp of the next chapter's opening sound). `avaya-infinity-video-mix-audio` (`scripts/mix-audio`) also applies automatic alignment-aware tail gating using `<stem>.timestamps.json` to fade cleanly to silence after the final consonant release while preserving exact chapter durations.

The official [speech-with-timestamps endpoint](https://elevenlabs.io/docs/api-reference/text-to-speech/convert-with-timestamps) provides audio and character alignment. Build word/caption cues from that alignment and check key onsets. Add chapter offsets and intentional holds once. Word count is only a planning estimate; final timing comes from speech. Read current documentation when implementing the API.

## Music & Anti-Dropout Long-Video Tiling

An approved, reusable ElevenLabs Music v2.5 instrumental bed (`assets/audio/default-instrumental-v2-5.mp3`, 260.04s, warm modern electronic/mallet groove, no vocals) is bundled with this skill. Reuse it by default for consistent sonic identity at zero extra music credits, or generate a new ElevenLabs track using this prompt adjusted for the current story and length:

> Instrumental background score for a clear, optimistic technology explainer. Warm modern electronic production, 100 BPM feel, soft piano or mallet accents, gentle rounded synth plucks, light organic percussion and restrained warm bass. Spacious and polished, with subtly evolving layers and smooth transitions. Leave the center and speech frequencies open for continuous narration. Understated confidence and forward movement, no dramatic drops or sharp stingers. Begin gently, build slightly through the middle and resolve naturally with a clean ending. No lyrics, vocals, choir or vocal chops. Avoid ominous drones, suspense, eerie bells, aggressive bass and repetitive stock-corporate fanfare.

**Mandatory rule for long videos (never let music stop or fade out mid-video):**
- Single-copy music beds stop prematurely on films longer than the source track (~4:20), and naive head-to-tail loops create an audible dip/gap where Copy 1's resolving outro meets Copy 2's quiet intro.
- Always run `avaya-infinity-video-mix-audio` (`scripts/mix-audio`), which automatically computes the exact number of copies required for **any** duration (even 10–30+ minutes), trims the quiet outro tail (`~14s`) on outgoing copies and quiet intro (`~12s`) on incoming copies, joins every seam with an **8-second equal-power (`qsin`) crossfade**, keeps the true gentle fade-in only at `t = 0` and a clean `3.6s` fade-out only at the true end, and enforces an automated **10-second-window continuity check** (failing loudly if any interior window drops > 7 dB below median music RMS).

The official [music compose endpoint](https://elevenlabs.io/docs/api-reference/music/compose) accepts a prompt or composition plan. In prompt mode use `force_instrumental: true` and the intended `music_length_ms`. Do not mix these prompt-mode fields with a composition plan; follow its current schema. Record prompt, model, duration and generation identifier.

## Mix and synchronization

Keep narration/music originals and working stems separate. Place narration on the authoritative timeline, preserving pauses. Start music gently; approximately 1.4–2.5 seconds fade-in and 3.0–3.6 seconds fade-out are useful starting points. Never cut the last word to hit arbitrary timing.

Keep music roughly **18–22 dB below voice during voiced intervals** (`avaya-infinity-video-mix-audio` targets `20.0 dB` automatically). Measure both stems over the same voiced intervals with RMS or short-term loudness; whole-file RMS with silence can mislead. Apply gentle sidechain ducking (`threshold=0.02:ratio=2.2:attack=25:release=320`) with a slow enough release to avoid pumping.

Initial delivery target: **−16.0 LUFS stereo, true peak ≤ −1.5 dBTP** via 2-pass linear `loudnorm`. Measure the encoded output. Normalization does not prove intelligibility or musical suitability. Preserve stereo; avoid duplicate tracks, delays, artificial widening or auto-gain that undoes balance.

Make one authoritative stereo mix. Both player and export use it; do not synchronize two audio elements. Reuse accepted audio for timing-preserving visual edits.

Deliver an encoded listening sample when useful. Waveforms, loudness and muted playback are technical evidence, not listening/pronunciation approval. Do not use the user's physical audio device as an automated test fallback.
