"""Recheck uncertain passages against context audio, without replacing text.

Whisper.cpp's older VAD responses mix compressed token times with original
segment times. Request bounded excerpts with VAD disabled, then accept only
unique, matching word sequences. Unmatched words remain explicitly unknown.
"""

import argparse
from difflib import SequenceMatcher
import hashlib
import json
import math
from pathlib import Path
import re
import subprocess
import tempfile
import time
import wave


def finite(value):
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def normalized(text):
    return "".join(c for c in text.casefold() if c.isalnum())


def timed_words(data, origin, duration):
    """Join model subwords before matching the original whitespace words."""
    tokens = []
    if "segments" in data:
        for segment in data["segments"]:
            tokens.extend((w["word"], w["start"], w["end"])
                          for w in segment.get("words", []))
    else:
        for segment in data.get("transcription", []):
            tokens.extend((w["text"], w["offsets"]["from"] / 1000, w["offsets"]["to"] / 1000)
                          for w in segment.get("tokens", []) if not w["text"].startswith("[_"))
    text, spans = "", []
    last_valid_end = origin
    valid_tokens = 0
    for token, start, end in tokens:
        if not finite(start) or not finite(end) or start < 0 or end > duration + 0.1:
            raise ValueError("invalid refinement timing")
        # Newer whisper.cpp server builds occasionally emit an inverted or
        # slightly back-stepped token (end < start) at segment boundaries.
        # Never guess or swap its timestamp: mark only that token untimed so
        # valid surrounding words in the clip remain usable.
        abs_start, abs_end = origin + start, origin + end
        if end < start or abs_start < last_valid_end:
            spans.append((len(text), len(text) + len(token), None, None))
        else:
            spans.append((len(text), len(text) + len(token), abs_start, abs_end))
            last_valid_end = abs_end
            valid_tokens += 1
        text += token
    if tokens and not valid_tokens:
        raise ValueError("invalid refinement timing")
    result = []
    for match in re.finditer(r"\S+", text):
        hits = [w for w in spans if min(match.end(), w[1]) > max(match.start(), w[0])]
        key = normalized(match.group())
        if not key or not hits:
            continue
        if all(w[2] is not None for w in hits) and hits[-1][3] > hits[0][2]:
            result.append({"key": key, "start": hits[0][2], "end": hits[-1][3]})
        else:
            result.append({"key": key, "start": None, "end": None})
    return result


def match_words(reference, observed):
    """Use unique exact phrase anchors, never a guessed replacement word."""
    left = [normalized(w["text"]) for w in reference]
    right = [w["key"] for w in observed]
    result = {}
    for block in SequenceMatcher(None, left, right, autojunk=False).get_matching_blocks():
        if not block.size:
            continue
        phrase = left[block.a:block.a + block.size]
        # A short, repeated acknowledgment is insufficient evidence of which
        # occurrence was heard. Surrounding words must disambiguate it.
        if block.size < 3 and (len(left) != block.size or not all(phrase)):
            continue
        if any(sum(seq[i:i + len(phrase)] == phrase for i in range(len(seq) - len(phrase) + 1)) != 1
               for seq in (left, right)):
            continue
        for i in range(block.size):
            source = reference[block.a + i]
            word = observed[block.b + i]
            if word["start"] is None or word["end"] is None:
                continue
            if word["end"] < source["start"] - 1 or word["start"] > source["end"] + 1:
                continue
            result[block.a + i] = {"text": source["text"], "start": word["start"], "end": word["end"]}
    return result


MAX_CLIP_SEC = 45.0
MAX_BRIDGE_SEC = 6.0
MAX_REQUESTS = 64
MIN_AUDIO_BUDGET_SEC = 300.0
MAX_AUDIO_BUDGET_SEC = 900.0
AUDIO_BUDGET_FRACTION = 0.40


def audio_budget(duration):
    return min(MAX_AUDIO_BUDGET_SEC, max(MIN_AUDIO_BUDGET_SEC, duration * AUDIO_BUDGET_FRACTION))


def plan(report, duration, *, max_bridge=MAX_BRIDGE_SEC, max_clip=MAX_CLIP_SEC):
    intervals = sorted({(max(0, r["sourceOffsetMs"] / 1000 - 2),
                         min(duration, r["sourceEndMs"] / 1000 + 2))
                        for r in report["rows"] if r["speaker"] is None and r["sourceEndMs"] is not None})
    windows = []
    for start, end in intervals:
        # Do not run a second full-call ASR. Long/pathological segments retain
        # unknown labels rather than generating unbounded background work.
        if end <= start or end - start > max_clip:
            continue
        if windows and start <= windows[-1][1] + max_bridge and end - windows[-1][0] <= max_clip:
            windows[-1] = (windows[-1][0], max(end, windows[-1][1]))
        else:
            windows.append((start, end))
    return windows


def select_windows(windows, report=None, *, max_requests=MAX_REQUESTS, budget=MIN_AUDIO_BUDGET_SEC):
    """Pick up to max_requests / budget seconds distributed across the full call.

    Returns windows in timeline-interleaved execution order so that even if a
    wall-clock deadline stops refinement early, covered clips remain spread
    across early, middle, and late parts of the call rather than truncating the tail.
    """
    if not windows or max_requests <= 0 or budget <= 0:
        return []
    unresolved = [
        (r["sourceOffsetMs"] / 1000, r["sourceEndMs"] / 1000)
        for r in (report or {}).get("rows", [])
        if r.get("speaker") is None and r.get("sourceEndMs") is not None
    ]

    def weight(window):
        start, end = window
        return sum(1 for a, b in unresolved if a >= start and b <= end)

    total_audio = sum(end - start for start, end in windows)
    avg_len = total_audio / len(windows)
    est_by_budget = max(1, int(budget // avg_len)) if total_audio > budget else len(windows)
    # Size strata to the effective selection count (bounded by both max_requests
    # and audio budget) so one pass across strata spreads picks end-to-end.
    strata_count = max(1, min(max_requests, len(windows), est_by_budget))
    strata = [[] for _ in range(strata_count)]
    for idx, window in enumerate(windows):
        stratum = (idx * strata_count) // len(windows)
        strata[stratum].append((weight(window), idx, window))
    for bucket in strata:
        bucket.sort(key=lambda item: (-item[0], item[1]))

    # Visit strata in midpoint-subdivision order (0, last, mid, 1/4, 3/4, ...)
    # so even an early wall-clock deadline covers start, middle, and end evenly.
    order = [0]
    if strata_count > 1:
        order.append(strata_count - 1)
    queue = [(0, strata_count - 1)]
    while queue:
        lo, hi = queue.pop(0)
        if hi - lo > 1:
            mid = (lo + hi) // 2
            order.append(mid)
            queue.append((lo, mid))
            queue.append((mid, hi))

    selected = []
    remaining = float(budget)
    progressed = True
    while progressed and len(selected) < max_requests:
        progressed = False
        for s_idx in order:
            bucket = strata[s_idx]
            if len(selected) >= max_requests:
                break
            while bucket:
                _, _, window = bucket.pop(0)
                length = window[1] - window[0]
                if length <= remaining:
                    selected.append(window)
                    remaining -= length
                    progressed = True
                    break
    return selected


def run(args):
    source = Path(args.transcript)
    report = json.loads(Path(args.report).read_text())
    digest = hashlib.sha256(source.read_bytes()).hexdigest()
    if report["sourceSha256"] != digest:
        raise ValueError("refinement source changed")
    rows = {}
    lines = source.read_text().splitlines()
    for row in report["rows"]:
        if row["sourceEndMs"] is not None:
            rows[row["sourceLine"]] = row
    result = {"version": 1, "sourceSha256": digest, "entries": [], "requests": []}
    entries = {}
    deadline = time.monotonic() + 300
    with wave.open(args.audio) as audio, tempfile.TemporaryDirectory(prefix="record-call-align-") as temporary:
        if audio.getparams()[:3] != (1, 2, 16000):
            raise ValueError("invalid refinement audio")
        duration = audio.getnframes() / 16000
        budget = audio_budget(duration)
        chosen = select_windows(plan(report, duration), report, max_requests=MAX_REQUESTS, budget=budget)
        for start, end in chosen:
            if time.monotonic() >= deadline:
                break
            request = {"start": start, "end": end, "status": "failed"}
            result["requests"].append(request)
            clip = Path(temporary) / "clip.wav"
            with wave.open(str(clip), "wb") as target:
                target.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
                audio.setpos(round(start * 16000))
                target.writeframes(audio.readframes(round((end - start) * 16000)))
            request["audioSha256"] = hashlib.sha256(clip.read_bytes()).hexdigest()
            try:
                timeout = max(1, min(60, deadline - time.monotonic()))
                if args.server:
                    command = [args.curl, "-fsS", "--max-time", str(int(timeout)), "-F", f"file=@{clip}",
                               "-F", "response_format=verbose_json", "-F", "language=en",
                               "-F", "vad=false", "-F", "no_timestamps=false", "-F", "temperature=0", args.server]
                    payload = subprocess.run(command, check=True, capture_output=True, timeout=timeout).stdout
                elif args.model:
                    prefix = Path(temporary) / "response"
                    subprocess.run([args.whisper, "-m", args.model, "-f", str(clip), "-l", "en",
                                    "-ojf", "-of", str(prefix)], check=True, capture_output=True, timeout=timeout)
                    payload = prefix.with_suffix(".json").read_bytes()
                else:
                    break
                observed = timed_words(json.loads(payload), start, end - start)
                reference = []
                for index, row in sorted(rows.items()):
                    a, b = row["sourceOffsetMs"] / 1000, row["sourceEndMs"] / 1000
                    if a < start or b > end:
                        continue
                    text = lines[index].split("] ", 1)[1]
                    for word_index, word in enumerate(text.split()):
                        reference.append({"text": word, "start": a, "end": b,
                                          "sourceLine": index, "wordIndex": word_index})
                    entries.setdefault(index, {"offsetMs": row["sourceOffsetMs"], "text": text,
                                               "words": [None] * len(text.split())})
                matches = match_words(reference, observed)
                for index, word in matches.items():
                    ref = reference[index]
                    entries[ref["sourceLine"]]["words"][ref["wordIndex"]] = word
                request.update(status="ready", matchedWords=len(matches), response=payload.decode(),
                               responseSha256=hashlib.sha256(payload).hexdigest())
            except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError):
                # Refinement is best effort. Diarization and the original
                # transcript remain usable if the ASR endpoint is unavailable.
                continue
    result["entries"] = [entries[k] for k in sorted(entries)]
    Path(args.output).write_text(json.dumps(result, sort_keys=True) + "\n")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    for name in ("transcript", "report", "audio", "output"):
        parser.add_argument(name)
    parser.add_argument("--server", default="")
    parser.add_argument("--model", default="")
    parser.add_argument("--curl", default="curl")
    parser.add_argument("--whisper", default="whisper-cli")
    run(parser.parse_args())
