{
  pkgs,
  config,
  inputs,
  isWorkstation,
  isDarwinHost ? false,
  ...
}:

let
  # Enable Vulkan on the workstation (AMD RX 7900 XT via Mesa RADV) for
  # ~10x realtime transcription. Other hosts stay on the CPU build —
  # but in practice non-workstation hosts use the remote-whisper path
  # below and never invoke whisper-cli locally.
  whisperPkg =
    if isWorkstation then pkgs.whisper-cpp.override { vulkanSupport = true; } else pkgs.whisper-cpp;

  # On non-workstation hosts (prl-dev-vm, vmw-dev-vm) the
  # local CPU build of whisper-cli is hopelessly slow for real-time
  # call transcription. Point the script at the mac-work LaunchAgent
  # (darwin/services/whisper-server.nix) by default; users can
  # override at runtime by exporting WHISPER_SERVER_URL="" to force
  # the local-binary path, or by pointing it at a different host.
  #
  # Workstation keeps the empty default so the existing Vulkan path
  # stays the only one in play.
  defaultWhisperServerUrl =
    if isWorkstation then "" else "http://mac-work.local:8081/v1/audio/transcriptions";

  # Run speaker inference where it is available without sending workstation
  # recordings to the Mac's VM-only bridge.
  defaultDiarizationServerUrl =
    if isWorkstation then
      "local"
    else if isDarwinHost then
      "http://127.0.0.1:12018/v1/audio/diarizations"
    else
      "http://mac-work.local:8083/v1/audio/diarizations";

  speakerSegmentation = pkgs.fetchzip {
    url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-segmentation-models/sherpa-onnx-pyannote-segmentation-3-0.tar.bz2";
    hash = "sha256-hqaCTZJKZp6IHxYzgVBd9Bss6wC1qg+edB/v10BT1tA=";
  };
  speakerEmbedding = pkgs.fetchurl {
    url = "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/nemo_en_titanet_small.onnx";
    hash = "sha256-rUoYAkhdizTHItKp0EJJZi8uzl0op6A5BjyiL1FaeJ4=";
  };

  binPath = pkgs.lib.makeBinPath [
    pkgs.pipewire # pw-record; its PipeWire-native capture path avoids the
    # "Generic error in an external library" that `ffmpeg -f pulse` hits
    # against null-sink monitors when a loopback is consuming them too.
    pkgs.pulseaudio
    pkgs.ffmpeg
    whisperPkg
    pkgs.inotify-tools
    pkgs.jq
    pkgs.python3
    pkgs.curl
    pkgs.coreutils
    pkgs.gnused
    pkgs.gawk
    pkgs.procps
  ];

  # Emit [HH:MM:SS] (prefix) text lines from up to two whisper JSON
  # transcriptions (call and optional mic), sorted by time. Call lines
  # are unlabeled; mic lines are prefixed with "Me: ".
  # Args: call_json mic_json_or_- win_off emit_lo call_emit_hi
  #       mic_emit_hi started_at_epoch
  # If started_at_epoch > 0, timestamps are wall-clock (local time);
  # otherwise they're elapsed seconds from session start.
  mergePy = pkgs.writeText "record-call-merge.py" ''
    import json, sys, time
    call_src = sys.argv[1]
    mic_src = sys.argv[2]
    win_off = float(sys.argv[3])
    emit_lo = float(sys.argv[4])
    call_emit_hi = float(sys.argv[5])
    mic_emit_hi = float(sys.argv[6])
    started_at = float(sys.argv[7]) if len(sys.argv) > 7 else 0

    def load(path, prefix, emit_hi):
        if path == "-" or not path:
            return []
        try:
            with open(path) as f:
                data = json.load(f)
        except (FileNotFoundError, json.JSONDecodeError):
            return []

        # Two segment shapes:
        #   - whisper.cpp CLI (`-oj`): top-level "transcription" with
        #     {offsets:{from,to},text}, `from` is milliseconds.
        #   - whisper.cpp / OpenAI server (response_format=verbose_json):
        #     top-level "segments" with {start,end,text}, `start` is
        #     floating-point seconds.
        # record-call now consumes whichever shape its transcribe
        # backend produced — local whisper-cli vs remote whisper-server.
        if "transcription" in data:
            segments = [
                (s.get("offsets", {}).get("from", 0) / 1000.0, s.get("text", ""))
                for s in data["transcription"]
            ]
        elif "segments" in data:
            segments = [
                (float(s.get("start", 0)), s.get("text", ""))
                for s in data["segments"]
            ]
        else:
            return []

        out = []
        for t, text in segments:
            # One emitted line and offset per segment, including provider text
            # with embedded newlines or Unicode line separators.
            text = " ".join((text or "").split())
            if not text:
                continue
            abs_t = t + win_off
            if abs_t < emit_lo:
                continue
            if emit_hi >= 0 and abs_t >= emit_hi:
                continue
            out.append((abs_t, prefix, text))
        return out

    entries = load(call_src, "", call_emit_hi) + load(mic_src, "Me: ", mic_emit_hi)
    entries.sort(key=lambda e: e[0])
    offsets = []
    for t, prefix, text in entries:
        offsets.append(round(t * 1000))
        if started_at > 0:
            stamp = time.strftime("%H:%M:%S", time.localtime(started_at + t))
        else:
            h, rem = divmod(int(t), 3600)
            m, sec = divmod(rem, 60)
            stamp = f"{h:02d}:{m:02d}:{sec:02d}"
        print(f"[{stamp}] {prefix}{text}")
    if len(sys.argv) > 8:
        with open(sys.argv[8], "w") as sidecar:
            json.dump(offsets, sidecar)
  '';

  # Validate the backend response and reduce it to the stable
  # [start, end, speaker] contract consumed by the transcript aligner.
  diarizationResponsePy = pkgs.writeText "record-call-diarization-response.py" ''
    import json, math, sys

    try:
        with open(sys.argv[1]) as source:
            data = json.load(source)
        segments = data["speaker_segments"]
        if not isinstance(segments, list) or not segments:
            raise ValueError("speaker_segments is empty")

        normalized = []
        for segment in segments:
            start, end, speaker = segment["start"], segment["end"], segment["speaker"]
            if (
                not isinstance(start, (int, float))
                or isinstance(start, bool)
                or not math.isfinite(start)
                or not isinstance(end, (int, float))
                or isinstance(end, bool)
                or not math.isfinite(end)
                or start < 0
                or end <= start
                or not isinstance(speaker, str)
                or not speaker.strip()
            ):
                raise ValueError("invalid speaker segment")
            normalized.append({"start": float(start), "end": float(end), "speaker": speaker.strip()})
    except (OSError, json.JSONDecodeError, KeyError, TypeError, ValueError) as error:
        sys.stderr.write(f"Invalid diarization response: {error}\n")
        raise SystemExit(1)

    json.dump(normalized, sys.stdout)
  '';

  concatCallPy = pkgs.writeText "record-call-concat.py" ''
    import hashlib, json, math, pathlib, re, stat, sys, wave

    source_dir = pathlib.Path(sys.argv[1]).resolve()
    destination = pathlib.Path(sys.argv[2])
    with open(source_dir.parent / ".record-call/state.json") as handle:
        fragments = json.load(handle)["fragments"]["call"]
    if not isinstance(fragments, list) or not fragments:
        sys.stderr.write("No call fragments found\n")
        raise SystemExit(1)

    expected = (1, 2, 16000, "NONE")
    with wave.open(str(destination), "wb") as output:
        output.setparams((1, 2, 16000, 0, "NONE", "not compressed"))
        cursor = 0
        for fragment in sorted(fragments, key=lambda item: item["startMs"]):
            path = pathlib.Path(fragment["path"])
            start, end = fragment["startMs"], fragment["endMs"]
            if (path.is_symlink() or path.parent.resolve() != source_dir
                    or not re.fullmatch(r"call_\d{6}\.wav", path.name)
                    or not all(isinstance(value, (int, float)) and not isinstance(value, bool)
                               and math.isfinite(value) for value in (start, end))
                    or start < 0 or end <= start or not stat.S_ISREG(path.stat().st_mode)):
                raise SystemExit("Invalid call fragment")
            with path.open("rb") as content:
                if hashlib.file_digest(content, "sha256").hexdigest() != fragment["sha256"]:
                    raise SystemExit("Call fragment changed")
            with wave.open(str(path), "rb") as source:
                actual = (
                    source.getnchannels(),
                    source.getsampwidth(),
                    source.getframerate(),
                    source.getcomptype(),
                )
                if actual != expected or abs(source.getnframes() / 16 - (end - start)) > 1:
                    raise SystemExit("Invalid call fragment format")
                position = round(start * 16)
                while cursor < position:
                    padding = min(position - cursor, 65536)
                    output.writeframes(b"\0\0" * padding)
                    cursor += padding
                skip = max(0, cursor - position)
                if skip < source.getnframes():
                    source.setpos(skip)
                    output.writeframes(source.readframes(source.getnframes() - skip))
                    cursor = position + source.getnframes()
  '';

  # Align transcript.txt (with wall-clock [HH:MM:SS] stamps) against a
  # diarization JSON by prepending the active speaker to each line.
  # Args: transcript_path diar_json started_at_epoch out_path [elapsed_offsets_json]
  alignPy = pkgs.writeText "record-call-align.py" (builtins.readFile ./record-call-align.py);
  refinePy = pkgs.writeText "record-call-refine.py" (builtins.readFile ./record-call-refine.py);

  # Rewrite a transcript's [HH:MM:SS] timestamps as wall-clock local
  # time given a session start epoch. Args: transcript_path start_epoch
  retimePy = pkgs.writeText "record-call-retime.py" ''
    import re, sys, time
    path = sys.argv[1]
    epoch = int(sys.argv[2])
    pat = re.compile(r"^\[(\d\d):(\d\d):(\d\d)\] (.*)$")
    with open(path) as f:
        lines = f.readlines()
    with open(path, "w") as f:
        for ln in lines:
            m = pat.match(ln.rstrip("\n"))
            if not m:
                f.write(ln)
                continue
            h, mi, s, rest = m.groups()
            elapsed = int(h) * 3600 + int(mi) * 60 + int(s)
            stamp = time.strftime("%H:%M:%S", time.localtime(epoch + elapsed))
            f.write(f"[{stamp}] {rest}\n")
  '';

  # Group consecutive same-speaker lines into prose-style "turns" with
  # pause-based splits. Speaker change OR gap >= GAP seconds starts a
  # new turn. Speaker is derived from the line prefix:
  #   "Me: …"        → "Me"        (mic channel)
  #   "Speaker N: …" → "Speaker N" (post-diarization)
  #   bare           → "Them"      (call channel, undiarized)
  # Whisper-segment line breaks within a turn are rejoined into one
  # paragraph and re-wrapped at WRAP_COL — small punctuation/whitespace
  # artifacts from segment boundaries ("  word", " . next", duplicated
  # periods) are normalized in the process. Per-segment timestamps
  # within a turn are dropped; only the turn-header timestamp remains.
  # If you need timestamps at segment granularity, grep transcript.txt.
  # Args: <input.txt> <output.txt> [gap_seconds] [elapsed_offsets_json]
  turnsPy = pkgs.writeText "record-call-turns.py" ''
    import json, re, sys, textwrap

    LINE_RE = re.compile(r"^\[(\d\d):(\d\d):(\d\d)\] (.+)$")
    SPEAKER_RE = re.compile(r"^(Me|Speaker \d+|Unknown speaker): (.*)$")
    WRAP_COL = 80

    def parse(line):
        m = LINE_RE.match(line.rstrip("\n"))
        if not m:
            return None
        h, mi, s, body = m.groups()
        t = int(h) * 3600 + int(mi) * 60 + int(s)
        stamp = f"{h}:{mi}:{s}"
        sm = SPEAKER_RE.match(body)
        if sm:
            return t, stamp, sm.group(1), sm.group(2)
        return t, stamp, "Them", body

    def join_segments(segs):
        # Concatenate segments with single spaces, then clean up the
        # whisper-segment-boundary artifacts that look ugly in prose:
        #   - collapsed whitespace
        #   - space before punctuation (" ." → ".")
        #   - runs of repeated punctuation (". ." → ".", ", ," → ",")
        #   - orphan leading punctuation at the start of a segment
        #     joining onto a sentence-terminator from the previous
        #     (". 56.7" pattern from whisper restarting mid-stream)
        text = " ".join(s.strip() for s in segs if s and s.strip())
        text = re.sub(r"\s+", " ", text)
        text = re.sub(r"\s+([.,;:!?])", r"\1", text)
        # collapse ". ." ", ," etc. (any terminator immediately followed
        # by space + same/different terminator)
        for _ in range(3):
            text = re.sub(r"([.,;:!?])\s+([.,;:!?])", r"\2", text)
        return text.strip()

    src = sys.argv[1]
    dst = sys.argv[2]
    gap = int(sys.argv[3]) if len(sys.argv) > 3 else 8
    offsets = None
    if len(sys.argv) > 4:
        with open(sys.argv[4]) as sidecar:
            offsets = json.load(sidecar)
        if not isinstance(offsets, list):
            raise ValueError("invalid transcript offsets")

    turns = []  # [(header_stamp, speaker, [segment_text, ...])]
    last_t = None
    seg_count = 0
    for line in open(src):
        p = parse(line)
        if not p:
            continue
        t, stamp, spk, text = p
        if offsets is not None:
            if seg_count >= len(offsets) or not isinstance(offsets[seg_count], (int, float)) or offsets[seg_count] < 0:
                raise ValueError("invalid transcript offset")
            t = offsets[seg_count] / 1000
        seg_count += 1
        if turns and turns[-1][1] == spk and last_t is not None and 0 <= (t - last_t) < gap:
            turns[-1][2].append(text)
        else:
            turns.append((stamp, spk, [text]))
        last_t = t
    if offsets is not None and seg_count != len(offsets):
        raise ValueError("transcript offset count mismatch")

    with open(dst, "w") as f:
        for header_stamp, spk, segs in turns:
            f.write(f"[{header_stamp}] {spk}:\n")
            para = join_segments(segs)
            if para:
                f.write(textwrap.fill(
                    para,
                    width=WRAP_COL,
                    initial_indent="  ",
                    subsequent_indent="  ",
                    break_long_words=False,
                    break_on_hyphens=False,
                ) + "\n")
            f.write("\n")
    print(f"turns: {len(turns)} turns from {seg_count} lines")
  '';

  # Collapse near-duplicate consecutive lines within ±6s. Window overlaps
  # emit the same text in adjacent windows when a whisper segment spans
  # a boundary; this pass drops the duplicates.
  #
  # Two collapse signals:
  #   1. Overall SequenceMatcher ratio >= RATIO_THRESH (true near-duplicates).
  #   2. Largest matching block starts near the head of BOTH strings and
  #      covers >= PREFIX_COVER of the shorter — i.e. one line is
  #      approximately a prefix of the other. This catches the common
  #      window-overlap case where the earlier window cut off mid-word
  #      and the later window has the full sentence.
  # When a pair collapses, we drop the SHORTER line (the truncated one
  # with less whisper context); on equal length we drop the later.
  # Previously this dropped the chronologically-later line, which threw
  # away the BETTER transcription (e.g. "Mahender, Marcelo, um, Matt,
  # Alta," was kept while "Mahender, Marcelo, Matt Altapeter, you know,
  # the" was dropped — losing "Altapeter" entirely from the final).
  # RATIO_THRESH was also bumped from 0.65 → 0.78 to stop false-positive
  # collapses of distinct sentences sharing filler words ("any day in
  # that week is problematic" vs "Days in that week are problematic").
  dedupePy = pkgs.writeText "record-call-dedupe.py" ''
    import difflib, json, re, sys

    WIN_S = 6
    RATIO_THRESH = 0.78
    PREFIX_COVER = 0.6
    LINE_RE = re.compile(r"^\[(\d\d):(\d\d):(\d\d)\] (.+)$")
    # Speaker prefixes (from mergePy and the diarization aligner) should
    # not influence similarity — "Me: I am flexible." vs "I am flexible."
    # is the call channel echoing the mic and should still collapse.
    SPEAKER_RE = re.compile(r"^(?:Me|Speaker \d+): ")

    def parse(line):
        m = LINE_RE.match(line.rstrip("\n"))
        if not m:
            return None
        h, mi, s, text = m.groups()
        body = SPEAKER_RE.sub("", text).strip()
        return int(h) * 3600 + int(mi) * 60 + int(s), body

    def is_duplicate(a, b):
        if not a or not b:
            return False
        al, bl = a.lower(), b.lower()
        if difflib.SequenceMatcher(None, al, bl).ratio() >= RATIO_THRESH:
            return True
        short, long_ = (al, bl) if len(al) <= len(bl) else (bl, al)
        sm = difflib.SequenceMatcher(None, short, long_)
        blocks = [blk for blk in sm.get_matching_blocks() if blk.size > 0]
        if not blocks:
            return False
        biggest = max(blocks, key=lambda x: x.size)
        # Both strings start with (approximately) the same content, and
        # that prefix covers most of the shorter line.
        return (
            biggest.a <= 3
            and biggest.b <= 3
            and biggest.size >= PREFIX_COVER * len(short)
        )

    path = sys.argv[1]
    with open(path) as f:
        lines = f.readlines()
    parsed = [parse(ln) for ln in lines]
    if len(sys.argv) > 2:
        with open(sys.argv[2]) as sidecar:
            offsets = json.load(sidecar)
        if not isinstance(offsets, list) or len(offsets) != len(lines):
            raise ValueError("invalid transcript offsets")
        parsed = [(offsets[i] / 1000, value[1]) if value else None for i, value in enumerate(parsed)]
    drop = set()

    for i in range(len(parsed)):
        if i in drop or not parsed[i]:
            continue
        t1, text1 = parsed[i]
        for j in range(i + 1, len(parsed)):
            if j in drop or not parsed[j]:
                continue
            t2, text2 = parsed[j]
            if t2 - t1 > WIN_S:
                break
            if is_duplicate(text1, text2):
                # Drop the shorter line — the longer version typically
                # comes from the next window which had more whisper
                # context and produces a more complete transcription.
                # On tie, drop the later (preserve original order).
                if len(text2) > len(text1):
                    drop.add(i)
                    break  # i is gone, stop comparing against it
                else:
                    drop.add(j)

    kept = [ln for i, ln in enumerate(lines) if i not in drop]
    with open(path, "w") as f:
        f.writelines(kept)
    if len(sys.argv) > 2:
        # Preserve occurrence identity even when displayed lines repeat during
        # DST fallback. Text matching cannot recover which copy was retained.
        with open(sys.argv[2], "w") as sidecar:
            json.dump([offset for i, offset in enumerate(offsets) if i not in drop], sidecar)
    print(f"dedupe: dropped {len(drop)} duplicate line(s) of {len(lines)} total")
  '';

  diarizeScript = pkgs.writeShellScript "record-call-diarize" ''
    set -euo pipefail
    export PATH="${binPath}:$PATH"

    SRC="''${1:-}"
    SERVER_URL="''${2:-}"
    MODEL="''${3:-nemotron-speech-streaming-en-0.6b}"
    [ -d "$SRC" ] || { echo "Not a recording directory: $SRC" >&2; exit 1; }
    [ -n "$SERVER_URL" ] || { echo "Diarization server URL is empty" >&2; exit 1; }
    [ -f "$SRC/transcript.txt" ] || { echo "No transcript.txt in $SRC" >&2; exit 1; }

    EPOCH=""
    if [ -f "$SRC/.started-at" ]; then
      EPOCH=$(cat "$SRC/.started-at")
    else
      BASE=$(basename "$SRC")
      case "$BASE" in
        [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9])
          D="''${BASE%%-*}"; T="''${BASE##*-}"
          EPOCH=$(date -d "''${D:0:4}-''${D:4:2}-''${D:6:2} ''${T:0:2}:''${T:2:2}:''${T:4:2}" +%s 2>/dev/null)
          ;;
      esac
    fi
    [ -n "$EPOCH" ] || { echo "Cannot determine session start epoch" >&2; exit 1; }

    WORK=$(mktemp -d "$SRC/.record-call/diarization.XXXXXX")
    trap 'rm -rf "$WORK"' EXIT

    python3 ${concatCallPy} "$SRC/chunks" "$WORK/session.wav"

    echo "Running speaker diarization..."
    case "$SERVER_URL" in
      ${pkgs.lib.optionalString isWorkstation ''
        local)
          ${pkgs.lib.getExe' pkgs.sherpa-onnx "sherpa-onnx-offline-speaker-diarization"} \
            --segmentation.pyannote-model=${speakerSegmentation}/model.onnx \
            --embedding.model=${speakerEmbedding} \
            --segmentation.num-threads=4 --embedding.num-threads=4 \
            "$WORK/session.wav" | ${pkgs.lib.getExe pkgs.jq} -Rn '
              {speaker_segments: [inputs
                | capture("^(?<start>[0-9.]+) -- (?<end>[0-9.]+) (?<speaker>speaker_[0-9]+)$")
                | .start |= tonumber
                | .end |= tonumber]}
            ' > "$WORK/diarization.response.json"
          ;;
      ''}
      */v1/audio/diarizations)
        curl -fsS --max-time 7200 \
          -H "Content-Type: audio/wav" --data-binary "@$WORK/session.wav" \
          "$SERVER_URL" > "$WORK/diarization.response.json"
        ;;
      *)
        # Explicit legacy/provider overrides keep their existing API contract.
        curl -fsS --max-time 7200 \
          -F "file=@$WORK/session.wav" \
          -F "model=$MODEL" \
          -F "language=en" \
          -F "response_format=verbose_json" \
          -F "diarize=true" \
          "$SERVER_URL" > "$WORK/diarization.response.json"
        ;;
    esac

    python3 ${diarizationResponsePy} \
      "$WORK/diarization.response.json" > "$WORK/diarization.json"
    python3 ${alignPy} \
      "$SRC/transcript.txt" \
      "$WORK/diarization.json" \
      "$EPOCH" \
      "$WORK/transcript.diarized.txt" \
      "$SRC/transcript.offsets.json"
    python3 ${refinePy} \
      "$SRC/transcript.txt" "$WORK/transcript.diarized.alignment.json" \
      "$WORK/session.wav" "$WORK/diarization.words.json" \
      --server "''${RECORD_CALL_ALIGNMENT_SERVER:-}" \
      --model "''${RECORD_CALL_ALIGNMENT_MODEL:-}"
    python3 ${alignPy} \
      "$SRC/transcript.txt" "$WORK/diarization.json" "$EPOCH" \
      "$WORK/transcript.diarized.txt" "$SRC/transcript.offsets.json" \
      "$WORK/diarization.words.json"
    python3 ${turnsPy} \
      "$WORK/transcript.diarized.txt" \
      "$WORK/transcript.diarized.turns.txt" \
      "''${RECORD_CALL_TURN_GAP_SEC:-8}" \
      "$WORK/transcript.diarized.offsets.json" >/dev/null

    mv "$WORK/diarization.response.json" "$SRC/diarization.response.json"
    mv "$WORK/diarization.json" "$SRC/diarization.json"
    mv "$WORK/diarization.words.json" "$SRC/diarization.words.json"
    mv "$WORK/transcript.diarized.txt" "$SRC/transcript.diarized.txt"
    mv "$WORK/transcript.diarized.turns.txt" "$SRC/transcript.diarized.turns.txt"
    mv "$WORK/transcript.diarized.offsets.json" "$SRC/transcript.diarized.offsets.json"
    mv "$WORK/transcript.diarized.alignment.json" "$SRC/transcript.diarized.alignment.json"
  '';

  sessionConfig = pkgs.writeText "record-call-session-config.json" (
    builtins.toJSON {
      python = "${pkgs.python3}/bin/python3";
      pwRecord = "${pkgs.pipewire}/bin/pw-record";
      pactl = "${pkgs.pulseaudio}/bin/pactl";
      ffmpeg = "${pkgs.ffmpeg}/bin/ffmpeg";
      whisper = "${whisperPkg}/bin/whisper-cli";
      curl = "${pkgs.curl}/bin/curl";
      systemdRun = "${pkgs.systemd}/bin/systemd-run";
      systemctl = "${pkgs.systemd}/bin/systemctl";
      notifySend = "${pkgs.libnotify}/bin/notify-send";
      tail = "${pkgs.coreutils}/bin/tail";
      merge = mergePy;
      dedupe = dedupePy;
      turns = turnsPy;
      align = alignPy;
      diarize = diarizeScript;
      diarizationModel = "nemotron-speech-streaming-en-0.6b";
      inherit defaultWhisperServerUrl defaultDiarizationServerUrl;
      vaultDir = "${config.home.homeDirectory}/projects/work/notes";
      workIntakeStateDir = "${config.xdg.dataHome}/fulcrum-v2/work-intake";
    }
  );

  callRecorderV2 = inputs.call-recorder.packages.${pkgs.stdenv.hostPlatform.system}.default;
in
{
  home.packages = [
    callRecorderV2
    (pkgs.writeShellApplication {
      name = "record-call";
      runtimeInputs = [ pkgs.coreutils ];
      text = ''
        engine_file="''${XDG_STATE_HOME:-$HOME/.local/state}/record-call/engine"
        if [ -f "$engine_file" ] && [ "$(tr -d '[:space:]' < "$engine_file")" = "v1" ] && command -v record-call-v1 >/dev/null 2>&1; then
          exec record-call-v1 "$@"
        fi
        exec record-call-v2 "$@"
      '';
    })
    (pkgs.writeShellScriptBin "record-call-v1" ''
            set -euo pipefail
            export PATH="${binPath}:$PATH"

            # Capture and finalization share one owned user-unit lifecycle.
            # Public status is structured; legacy session.env is never sourced.
            case "''${1:-help}" in
              start|stop|status|retry|salvage|retry-diarization|diarize|publish-inbox|organize|mark-processed|clear-processed|route|tail)
                export FULCRUM_VAULT_DIR="''${FULCRUM_VAULT_DIR:-''${WORK_INTAKE_VAULT_DIR:-${config.home.homeDirectory}/projects/work/notes}}"
                export WORK_INTAKE_VAULT_DIR="''${WORK_INTAKE_VAULT_DIR:-$FULCRUM_VAULT_DIR}"
                export FULCRUM_WORK_INTAKE_STATE_DIR="''${FULCRUM_WORK_INTAKE_STATE_DIR:-''${WORK_INTAKE_STATE_DIR:-${config.xdg.dataHome}/fulcrum-v2/work-intake}}"
                export WORK_INTAKE_STATE_DIR="''${WORK_INTAKE_STATE_DIR:-$FULCRUM_WORK_INTAKE_STATE_DIR}"
                exec python3 ${./record-call-session.py} --config ${sessionConfig} "$@"
                ;;
            esac

            # When set, transcription is delegated to a remote whisper.cpp
            # HTTP server (OpenAI Whisper API shape, response_format=verbose_json).
            # Defaults to mac-work's LaunchAgent on non-workstation hosts;
            # empty on workstation so the local Vulkan whisper-cli is used.
            # Override at runtime to force local (`WHISPER_SERVER_URL=`) or
            # point at a different server.
            WHISPER_SERVER_URL="''${WHISPER_SERVER_URL:-${defaultWhisperServerUrl}}"

            # ffmpeg writes fine-grained fragments; the watcher assembles
            # overlapping windows from them so Whisper sees ~7s of audio
            # either side of every emit boundary. 5s of overlap wasn't
            # enough in practice — whisper's segment timestamps sometimes
            # land just past the emit cutoff and words on the boundary
            # ("let" in "let me know") got lost between windows.
            FRAGMENT_SEC="''${RECORD_CALL_FRAGMENT_SEC:-5}"
            WINDOW_SEC="''${RECORD_CALL_WINDOW_SEC:-45}"
            ADVANCE_SEC="''${RECORD_CALL_ADVANCE_SEC:-30}"
            if [ "$ADVANCE_SEC" -gt "$WINDOW_SEC" ] \
               || [ $(( WINDOW_SEC % FRAGMENT_SEC )) -ne 0 ] \
               || [ $(( ADVANCE_SEC % FRAGMENT_SEC )) -ne 0 ]; then
              echo "Invalid chunking: WINDOW_SEC and ADVANCE_SEC must be multiples of FRAGMENT_SEC, and ADVANCE_SEC <= WINDOW_SEC (got ''${FRAGMENT_SEC}/''${WINDOW_SEC}/''${ADVANCE_SEC})" >&2
              exit 1
            fi
            MODEL_DIR="''${XDG_CACHE_HOME:-$HOME/.cache}/whisper-cpp"
            MODEL_NAME="ggml-large-v3-turbo.bin"
            MODEL_PATH="$MODEL_DIR/$MODEL_NAME"
            MODEL_URL="https://huggingface.co/ggerganov/whisper.cpp/resolve/main/$MODEL_NAME"
            VAD_MODEL_NAME="ggml-silero-v5.1.2.bin"
            VAD_MODEL_PATH="$MODEL_DIR/$VAD_MODEL_NAME"
            VAD_MODEL_URL="https://huggingface.co/ggml-org/whisper-vad/resolve/main/$VAD_MODEL_NAME"

            ensure_model() {
              # In remote mode the mac-work LaunchAgent owns the model
              # files — don't pollute this host's cache with a copy that
              # will never be loaded.
              if [ -n "$WHISPER_SERVER_URL" ]; then
                return 0
              fi
              if [ ! -f "$MODEL_PATH" ]; then
                echo "Downloading Whisper model ($MODEL_NAME, ~1.6GB)..."
                mkdir -p "$MODEL_DIR"
                curl -fL --progress-bar -o "$MODEL_PATH.tmp" "$MODEL_URL"
                mv "$MODEL_PATH.tmp" "$MODEL_PATH"
              fi
              if [ ! -f "$VAD_MODEL_PATH" ]; then
                echo "Downloading Silero VAD model ($VAD_MODEL_NAME, ~2MB)..."
                mkdir -p "$MODEL_DIR"
                curl -fL --progress-bar -o "$VAD_MODEL_PATH.tmp" "$VAD_MODEL_URL"
                mv "$VAD_MODEL_PATH.tmp" "$VAD_MODEL_PATH"
              fi
            }

            # Transcribe one 16kHz mono WAV to a json file at $2.json.
            # Local: whisper-cli with --vad against the workstation's
            # Vulkan-accelerated build, emits whisper.cpp "transcription"
            # shape. Remote: POST to whisper-server, emits OpenAI
            # "segments" shape. mergePy understands both.
            #
            # Args: <input.wav> <output_prefix> <model_path> <vad_model_path>
            transcribe_audio() {
              local in="$1" out_prefix="$2" model="$3" vad_model="$4"
              if [ -n "$WHISPER_SERVER_URL" ]; then
                # whisper-server's --vad applies to every request; client
                # doesn't pass it again. response_format=verbose_json so
                # we get segment-level start/end timestamps that mergePy
                # needs for window-relative emit filtering.
                curl -fsS --max-time 120 \
                  -F "file=@$in" \
                  -F "response_format=verbose_json" \
                  -F "language=en" \
                  -F "no_language_probabilities=true" \
                  "$WHISPER_SERVER_URL" \
                  > "$out_prefix.json"
              else
                whisper-cli -m "$model" -l en -nt -oj -of "$out_prefix" \
                  --vad --vad-model "$vad_model" \
                  -f "$in" </dev/null >/dev/null 2>&1
              fi
            }

            transcript_offsets() {
              OFFSETS="''${1%.txt}.offsets.json"
              if [ ! -f "$OFFSETS" ] && [ "$(basename "$1")" = "transcript.diarized.txt" ]; then
                OFFSETS="$(dirname "$1")/transcript.offsets.json"
              fi
            }

            cmd_turns() {
              # Group a transcript into speaker turns. Works on both
              # the line-per-segment transcript.txt and the
              # diarization-aligned transcript.diarized.txt.
              # Usage: record-call turns <dir-or-txt> [gap-seconds]
              SRC="''${1:-}"
              GAP="''${2:-''${RECORD_CALL_TURN_GAP_SEC:-8}}"
              if [ -z "$SRC" ]; then
                echo "Usage: record-call turns <dir-or-txt> [gap-seconds]" >&2
                exit 1
              fi
              if [ -d "$SRC" ]; then
                if [ -f "$SRC/transcript.diarized.txt" ]; then
                  IN="$SRC/transcript.diarized.txt"
                  OUT="$SRC/transcript.diarized.turns.txt"
                else
                  IN="$SRC/transcript.txt"
                  OUT="$SRC/transcript.turns.txt"
                fi
              else
                IN="$SRC"
                OUT="''${SRC%.txt}.turns.txt"
              fi
              [ -f "$IN" ] || { echo "Not a file: $IN" >&2; exit 1; }
              transcript_offsets "$IN"
              OFFSET_ARGS=()
              if [ -f "$OFFSETS" ]; then OFFSET_ARGS=("$OFFSETS"); fi
              python3 ${turnsPy} "$IN" "$OUT" "$GAP" "''${OFFSET_ARGS[@]}"
              echo "Wrote: $OUT"
            }

            cmd_dedupe() {
              SRC="''${1:-}"
              if [ -z "$SRC" ]; then
                echo "Usage: record-call dedupe <output-dir-or-transcript>" >&2
                exit 1
              fi
              if [ -d "$SRC" ]; then
                SRC="$SRC/transcript.txt"
              fi
              [ -f "$SRC" ] || { echo "Not a file: $SRC" >&2; exit 1; }
              cp -f "$SRC" "$SRC.raw"
              transcript_offsets "$SRC"
              OFFSET_ARGS=()
              if [ -f "$OFFSETS" ]; then
                # A manually edited diarized copy gets its own offsets; never
                # shorten the raw transcript's shared timestamp sidecar.
                OWN_OFFSETS="''${SRC%.txt}.offsets.json"
                if [ "$OFFSETS" != "$OWN_OFFSETS" ]; then cp "$OFFSETS" "$OWN_OFFSETS"; fi
                OFFSETS="$OWN_OFFSETS"
                cp -f "$OFFSETS" "$OFFSETS.raw"
                OFFSET_ARGS=("$OFFSETS")
              fi
              python3 ${dedupePy} "$SRC" "''${OFFSET_ARGS[@]}"
              echo "Raw backup: $SRC.raw"
            }

            cmd_transcribe() {
              # Offline: transcribe an existing WAV to [HH:MM:SS] text lines.
              SRC="''${1:-}"
              [ -n "$SRC" ] && [ -f "$SRC" ] || { echo "Usage: record-call transcribe <audio>" >&2; exit 1; }
              ensure_model
              WORK="$(mktemp -d)"
              trap 'rm -rf "$WORK"' EXIT
              ffmpeg -hide_banner -loglevel error -y -i "$SRC" \
                -ac 1 -ar 16000 -c:a pcm_s16le "$WORK/mono.wav"
              transcribe_audio "$WORK/mono.wav" "$WORK/out" "$MODEL_PATH" "$VAD_MODEL_PATH"
              python3 ${mergePy} "$WORK/out.json" - 0 0 -1 -1 0
            }

            cmd_retime() {
              # Rewrite a transcript's timestamps as wall-clock times.
              # Usage: record-call retime <dir-or-txt> [--start EPOCH]
              SRC="''${1:-}"
              [ -n "$SRC" ] || { echo "Usage: record-call retime <dir-or-txt>" >&2; exit 1; }
              if [ -d "$SRC" ]; then TXT="$SRC/transcript.txt"; else TXT="$SRC"; fi
              [ -f "$TXT" ] || { echo "Not a file: $TXT" >&2; exit 1; }
              EPOCH=""
              if [ "''${2:-}" = "--start" ] && [ -n "''${3:-}" ]; then
                EPOCH="$3"
              elif [ -d "$SRC" ] && [ -f "$SRC/.started-at" ]; then
                EPOCH=$(cat "$SRC/.started-at")
              else
                # Parse from output dir name: YYYYMMDD-HHMMSS
                BASE=$(basename "$(dirname "$TXT")")
                case "$BASE" in
                  [0-9][0-9][0-9][0-9][0-9][0-9][0-9][0-9]-[0-9][0-9][0-9][0-9][0-9][0-9])
                    DATE_STR="''${BASE%%-*}"
                    TIME_STR="''${BASE##*-}"
                    EPOCH=$(date -d "''${DATE_STR:0:4}-''${DATE_STR:4:2}-''${DATE_STR:6:2} ''${TIME_STR:0:2}:''${TIME_STR:2:2}:''${TIME_STR:4:2}" +%s 2>/dev/null)
                    ;;
                esac
              fi
              [ -n "$EPOCH" ] || { echo "cannot determine start epoch; pass '--start <epoch>'" >&2; exit 1; }
              cp -f "$TXT" "$TXT.bak"
              python3 ${retimePy} "$TXT" "$EPOCH"
              echo "Retimed from epoch $EPOCH. Backup: $TXT.bak"
            }

            usage() {
              cat <<EOF
      record-call — capture browser conference calls locally and transcribe with Whisper.

      Usage:
        record-call start [output-dir]   Begin recording (default: ~/recordings/calls/<ts>)
        record-call route                Move browser streams to Record-Call-Sink
        record-call status [--json]      Show recording/finalization/readiness
        record-call tail                 Follow the live transcript
        record-call stop                 Stop capture; finalize in its owned user unit
        record-call retry <dir>          Resume failed retained transcription
        record-call salvage <dir>        Transcribe verified audio after an unknown capture end
        record-call retry-diarization <dir> Retry participant labeling only
        record-call publish-inbox <dir>  Publish or retry vault call-transcript inbox drop
        record-call organize <dir>       Refresh transcript/diarization folder labels
        record-call transcribe <wav>     Offline: transcribe an existing audio file
        record-call dedupe <dir|txt>     Collapse near-duplicate lines within ~6s
        record-call turns <dir|txt> [gap]   Group lines into speaker turns (default gap=8s)
        record-call retime <dir|txt>     Rewrite timestamps as wall-clock (HH:MM:SS local)
        record-call diarize <dir>        Re-run participant labeling

      How it works:
        * Creates a uniquely owned PipeWire null-sink with a loopback to your
          default output so you still hear the call.
        * The recording owner routes matching browser streams every second,
          including tabs opened/refreshed mid-session.
        * pw-record captures both the sink's monitor (the call) and the
          default source (your mic), piping each into ffmpeg's segment muxer
          as ''${FRAGMENT_SEC}s call_*.wav and mic_*.wav fragments under chunks/.
        * A background watcher assembles overlapping ''${WINDOW_SEC}s windows every
          ''${ADVANCE_SEC}s and transcribes each via whisper-cli. Overlap gives
          Whisper context around word boundaries; the merge step emits only
          each window's authoritative ''${ADVANCE_SEC}s slice.
        * Both sides use Silero VAD so silent stretches aren't hallucinated
          into "you" / "Thanks for watching." lines. The user's mic is
          prefixed "Me:"; the call side is unlabeled.
        * At stop, capture ends immediately and final partial audio is retained.
          Verified transcripts with complete coverage or only brief, located
          audio gaps publish a ready recording.json. Gap details remain in
          coverage; failed work remains incomplete and can be retried without
          duplicate text.

      If a stream isn't auto-routed, move it to Record-Call-Sink via
      pavucontrol (Playback tab) or by running 'record-call route'.
      EOF
            }

            CMD="''${1:-help}"
            shift || true
            case "$CMD" in
              transcribe)  cmd_transcribe "$@" ;;
              dedupe)      cmd_dedupe "$@" ;;
              turns)       cmd_turns "$@" ;;
              retime)      cmd_retime "$@" ;;
              help|-h|--help) usage ;;
              *) usage; exit 1 ;;
            esac
    '')

    (pkgs.writeShellScriptBin "record-call-test" ''
      set -euo pipefail
      export PATH="${
        pkgs.lib.makeBinPath [
          pkgs.espeak-ng
          pkgs.pulseaudio
          pkgs.ffmpeg
          pkgs.coreutils
          pkgs.gnugrep
          pkgs.jq
        ]
      }:$PATH"

      PASS=0; FAIL=0

      step() { printf '\n==> %s\n' "$*"; }
      ok()   { printf '    PASS: %s\n' "$*"; PASS=$((PASS + 1)); }
      ng()   { printf '    FAIL: %s\n' "$*"; FAIL=$((FAIL + 1)); }

      # ----- Test 1: offline transcribe -----
      step "Offline transcribe (model + Vulkan + merge)"
      W=$(mktemp -d)
      espeak-ng -v en+f3 -s 150 -w "$W/clip.wav" \
        "Hello, this is the offline transcribe self-test verifying the whisper pipeline." 2>/dev/null
      OUT=$(record-call transcribe "$W/clip.wav" 2>&1 || true)
      echo "$OUT" | sed 's/^/    /'
      if echo "$OUT" | grep -qE '^\[[0-9:]+\] .+'; then
        ok "transcript line produced"
      else
        ng "no transcript line produced"
      fi
      rm -rf "$W"

      # ----- Test 2: live capture -----
      step "Live capture (PipeWire sink + pw-record + segmenter + watcher)"
      if record-call status --json | jq -e '.status == "recording" or .status == "starting" or .status == "finalizing"' >/dev/null; then
        ng "another record-call session already active — run 'record-call stop' first"
      else
        TDIR=$(mktemp -d)
        # Small fragments so the test doesn't wait a full real window.
        export RECORD_CALL_FRAGMENT_SEC=2
        export RECORD_CALL_WINDOW_SEC=4
        export RECORD_CALL_ADVANCE_SEC=2
        record-call start "$TDIR" >/dev/null
        for _ in $(seq 1 50); do
          record-call status --json | jq -e '.status == "recording"' >/dev/null && break
          sleep 0.2
        done
        TEST_SINK=$(record-call status --json | jq -r '.sinkName')
        W=$(mktemp -d)
        espeak-ng -v en+f3 -s 150 -w "$W/clip.wav" \
          "This is an automated live capture test of the record call pipeline." 2>/dev/null
        # Play twice so we straddle at least one finalized chunk.
        # paplay hangs on final drain against null-sinks in PipeWire — wrap
        # in `timeout` so it exits once the clip has been written.
        timeout 6 paplay --device="$TEST_SINK" "$W/clip.wav" 2>/dev/null || true
        sleep 1
        timeout 6 paplay --device="$TEST_SINK" "$W/clip.wav" 2>/dev/null || true
        sleep 10
        record-call stop >/dev/null
        for _ in $(seq 1 120); do
          record-call status --json | jq -e '.status == "ready" or .status == "incomplete"' >/dev/null && break
          sleep 1
        done
        echo "    transcript:"
        sed 's/^/      /' "$TDIR/transcript.txt" 2>/dev/null || true
        if [ -s "$TDIR/transcript.txt" ] && grep -qiE 'test|record|pipeline' "$TDIR/transcript.txt"; then
          ok "live transcript contains expected content"
        else
          ng "live transcript empty or missing expected content (see $TDIR)"
        fi
        rm -rf "$W"
      fi

      printf '\n== Results: %d passed, %d failed ==\n' "$PASS" "$FAIL"
      [ "$FAIL" = 0 ]
    '')

    (pkgs.writeShellScriptBin "record-call-v2" ''
      set -euo pipefail
      export PATH="${binPath}:$PATH"
      export WHISPER_SERVER_URL="''${WHISPER_SERVER_URL-${defaultWhisperServerUrl}}"
      export DIARIZATION_SERVER_URL="''${DIARIZATION_SERVER_URL-${defaultDiarizationServerUrl}}"
      export DIARIZATION_MODEL="''${DIARIZATION_MODEL-nemotron-speech-streaming-en-0.6b}"
      ${pkgs.lib.optionalString isWorkstation ''
        export RECORD_CALL_SHERPA_BIN="''${RECORD_CALL_SHERPA_BIN-${pkgs.lib.getExe' pkgs.sherpa-onnx "sherpa-onnx-offline-speaker-diarization"}}"
        export RECORD_CALL_SHERPA_SEGMENTATION="''${RECORD_CALL_SHERPA_SEGMENTATION-${speakerSegmentation}/model.onnx}"
        export RECORD_CALL_SHERPA_EMBEDDING="''${RECORD_CALL_SHERPA_EMBEDDING-${speakerEmbedding}}"
      ''}
      export FULCRUM_VAULT_DIR="''${FULCRUM_VAULT_DIR:-''${WORK_INTAKE_VAULT_DIR:-${config.home.homeDirectory}/projects/work/notes}}"
      export WORK_INTAKE_VAULT_DIR="''${WORK_INTAKE_VAULT_DIR:-$FULCRUM_VAULT_DIR}"
      export FULCRUM_WORK_INTAKE_STATE_DIR="''${FULCRUM_WORK_INTAKE_STATE_DIR:-''${WORK_INTAKE_STATE_DIR:-${config.xdg.dataHome}/fulcrum-v2/work-intake}}"
      export WORK_INTAKE_STATE_DIR="''${WORK_INTAKE_STATE_DIR:-$FULCRUM_WORK_INTAKE_STATE_DIR}"
      exec "${callRecorderV2}/bin/call-recorder" "$@"
    '')

    (pkgs.writeShellScriptBin "record-call-ab" ''
      set -euo pipefail
      export PATH="${
        pkgs.lib.makeBinPath [
          pkgs.coreutils
          pkgs.diffutils
          pkgs.jq
        ]
      }:$PATH"
      STATE_DIR="''${XDG_STATE_HOME:-$HOME/.local/state}/record-call"
      ENGINE_FILE="$STATE_DIR/engine"
      V2_BIN="${callRecorderV2}/bin/call-recorder"

      current_engine() {
        if [ -f "$ENGINE_FILE" ]; then
          val="$(tr -d '[:space:]' < "$ENGINE_FILE")"
          if [ "$val" = "v2" ] || [ "$val" = "v1" ]; then
            echo "$val"
            return
          fi
        fi
        echo "v2"
      }

      cmd="''${1:-status}"
      shift || true
      case "$cmd" in
        status)
          eng="$(current_engine)"
          v2_ver="$("$V2_BIN" --version 2>/dev/null || echo installed) ($V2_BIN)"
          echo "Active engine (Noctalia bar): $eng"
          echo "V1 binary: $(command -v record-call-v1 || echo missing)"
          echo "V2 binary: $v2_ver"
          if [ "$eng" = "v2" ]; then
            echo "Current status: $(record-call-v2 status --json | jq -c '{status, outputDir, canStartRecording}')"
          else
            echo "Current status: $(record-call-v1 status --json | jq -c '{status, outputDir, canStartRecording}')"
          fi
          ;;
        stream)
          eng="$(current_engine)"
          if [ "$eng" = "v2" ]; then
            exec record-call-v2 stream "$@"
          else
            printf '{"code":"unsupported_v1_streaming","message":"Live utterance streaming requires call-recorder v2 (run: record-call-ab use v2)"}\n' >&2
            exit 2
          fi
          ;;
        use)
          target="''${1:-}"
          if [ "$target" != "v1" ] && [ "$target" != "v2" ]; then
            echo "Usage: record-call-ab use <v1|v2>" >&2
            exit 1
          fi
          cur_st="$(record-call status --json 2>/dev/null | jq -r '.status // "idle"')"
          case "$cur_st" in
            starting|recording|finalizing)
              echo "Cannot switch engine while a recording is $cur_st" >&2
              exit 1
              ;;
          esac
          mkdir -p "$STATE_DIR"
          printf '%s\n' "$target" > "$ENGINE_FILE.tmp"
          mv "$ENGINE_FILE.tmp" "$ENGINE_FILE"
          echo "Switched active engine to $target (Noctalia bar uses $target immediately)."
          ;;
        compare)
          dir="''${1:-}"
          mode="''${2:-}"
          if [ -z "$dir" ] || [ ! -d "$dir" ]; then
            echo "Usage: record-call-ab compare <recording-dir> [--live]" >&2
            exit 1
          fi
          echo "=== status --json parity ($dir) ==="
          v1_json="$(record-call-v1 status "$dir" --json | jq -S .)"
          v2_json="$(record-call-v2 status "$dir" --json | jq -S .)"
          if [ "$v1_json" = "$v2_json" ]; then
            echo "status --json: EXACT MATCH ($(printf '%s\n' "$v1_json" | jq 'length') keys)"
          else
            echo "status --json diffs (v1 vs v2):"
            diff -u <(printf '%s\n' "$v1_json") <(printf '%s\n' "$v2_json") || true
          fi
          if [ -f "$dir/transcript.diarized.alignment.json" ]; then
            echo "=== alignment parity ==="
            record-call-v2 replay --parity-only "$dir"
            if [ "$mode" = "--live" ]; then
              echo "=== live refinement replay (V2) ==="
              record-call-v2 replay "$dir"
            fi
          else
            echo "No diarization alignment found in $dir (skipping alignment parity)."
          fi
          ;;
        *)
          echo "Usage: record-call-ab <status | use v1|v2 | compare <dir> [--live] | stream --json [--from-seq N] [--recording-id ID]>" >&2
          exit 1
          ;;
      esac
    '')
  ];
}
