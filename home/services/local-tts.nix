{
  config,
  pkgs,
  lib,
  ...
}:

let
  voxcpm2 = pkgs.callPackage ../../pkgs/voxcpm2-rocm.nix { };

  modelDir = "${config.home.homeDirectory}/.local/share/tts/voxcpm2";
  voicesDir = "${modelDir}/voices";

  hfRepo = "DennisHuang648/VoxCPM2-GGUF";
  hfRev = "169f64d8b98bbaab1761e4ca3a83e6af653456cc";

  baseLmFile = "VoxCPM2-BaseLM-F16.gguf";
  acousticFile = "VoxCPM2-Acoustic-F16.gguf";

  baseLmPath = "${modelDir}/${baseLmFile}";
  acousticPath = "${modelDir}/${acousticFile}";

  baseLmSha256 = "8be62e899f8f32b3c2109c99950b46671135a8f40b27b1df720f6823d36cc59e";
  acousticSha256 = "5bde898488ad635ff55d24da53543768fa33d5e5cdc538ce190e5ef831038e85";

  baseLmUrl = "https://huggingface.co/${hfRepo}/resolve/${hfRev}/${baseLmFile}?download=true";
  acousticUrl = "https://huggingface.co/${hfRepo}/resolve/${hfRev}/${acousticFile}?download=true";

  bindHost = "127.0.0.1";
  port = 8089;
  baseUrl = "http://${bindHost}:${toString port}";

  localTtsDownload = pkgs.writeShellApplication {
    name = "local-tts-download";
    runtimeInputs = [
      pkgs.aria2
      pkgs.coreutils
      pkgs.openssl
    ];
    text = ''
      mkdir -p ${lib.escapeShellArg modelDir} ${lib.escapeShellArg voicesDir}

      verify_sha256() {
        local path="$1" expected="$2" label="$3"
        local actual
        actual="$(openssl dgst -sha256 -r "$path" | cut -d' ' -f1)"
        if [ "$actual" != "$expected" ]; then
          echo "SHA-256 mismatch for $label ($path): got $actual expected $expected" >&2
          return 1
        fi
      }

      fetch_verified() {
        local dest="$1" url="$2" expected="$3" label="$4"
        if [ -s "$dest" ]; then
          verify_sha256 "$dest" "$expected" "$label"
          return 0
        fi
        local dir base
        dir="$(dirname "$dest")"
        base="$(basename "$dest")"
        echo "Downloading $label -> $dest"
        aria2c \
          --max-connection-per-server=16 \
          --split=16 \
          --min-split-size=8M \
          --file-allocation=none \
          --continue=true \
          --dir="$dir" \
          --out="$base.tmp" \
          "$url"
        if ! verify_sha256 "$dest.tmp" "$expected" "$label"; then
          rm -f "$dest.tmp" "$dest.tmp.aria2"
          exit 1
        fi
        rm -f "$dest.tmp.aria2"
        mv "$dest.tmp" "$dest"
      }

      fetch_verified ${lib.escapeShellArg baseLmPath} ${lib.escapeShellArg baseLmUrl} ${lib.escapeShellArg baseLmSha256} "VoxCPM2 BaseLM F16"
      fetch_verified ${lib.escapeShellArg acousticPath} ${lib.escapeShellArg acousticUrl} ${lib.escapeShellArg acousticSha256} "VoxCPM2 Acoustic F16"

      echo "VoxCPM2 F16 ready in ${modelDir}"
    '';
  };

  localTtsStart = pkgs.writeShellApplication {
    name = "local-tts-start";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.curl
      pkgs.systemd
      localTtsDownload
    ];
    text = ''
      if [ ! -s ${lib.escapeShellArg baseLmPath} ] || [ ! -s ${lib.escapeShellArg acousticPath} ]; then
        local-tts-download
      fi

      systemctl --user start local-tts.service

      for _ in $(seq 1 120); do
        if curl -fsS --max-time 2 ${lib.escapeShellArg "${baseUrl}/health"} >/dev/null 2>&1; then
          echo "local-tts.service ready at ${baseUrl}"
          exit 0
        fi
        if ! systemctl --user is-active --quiet local-tts.service; then
          echo "local-tts.service failed to stay active" >&2
          echo "Run: local-tts-logs" >&2
          exit 1
        fi
        sleep 0.5
      done

      echo "local-tts.service did not become ready within 60s" >&2
      echo "Run: local-tts-logs" >&2
      exit 1
    '';
  };

  localTtsStop = pkgs.writeShellApplication {
    name = "local-tts-stop";
    runtimeInputs = [ pkgs.systemd ];
    text = ''
      exec systemctl --user stop local-tts.service
    '';
  };

  localTtsLogs = pkgs.writeShellApplication {
    name = "local-tts-logs";
    runtimeInputs = [ pkgs.systemd ];
    text = ''
      exec journalctl --user -u local-tts.service -f
    '';
  };

  localTtsCli = pkgs.writeShellApplication {
    name = "local-tts";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.curl
      pkgs.ffmpeg-headless
      pkgs.jq
      pkgs.mpv
      pkgs.systemd
      pkgs.whisper-cpp
      voxcpm2
      localTtsDownload
    ];
    text = ''
      MODEL_DIR=${lib.escapeShellArg modelDir}
      VOICES_DIR=${lib.escapeShellArg voicesDir}
      BASE_LM=${lib.escapeShellArg baseLmPath}
      ACOUSTIC=${lib.escapeShellArg acousticPath}
      BASE_URL=${lib.escapeShellArg baseUrl}

      usage() {
        cat <<'EOF'
      Usage:
        local-tts status
        local-tts voices
        local-tts say [options] <text>

      Options for `say`:
        -o, --output <path>       Output WAV path (default: out.wav)
        --voice <name>            Saved voice preset from ~/.local/share/tts/voxcpm2/voices/<name>.wav
                                  (uses <name>.txt for continuation cloning when present)
        --style <description>     Natural-language style/voice tag (Voice Design or with --ref)
        --prompt-wav <wav>        Reference WAV for Ultimate Cloning (continuation; requires --prompt-text)
        --prompt-text <text>      Exact transcript of --prompt-wav
        --ref <wav>               Reference WAV for timbre-only cloning
        --seed <N>                Random seed (default: 42)
        --steps <N>               Max decode steps (default: 300)
        --cfg <F>                 CFG guidance scale (default: 2.0)
        --timesteps <N>           CFM inference timesteps (default: 10)
        --check [lang]            Run CPU whisper-cli round-trip transcript check (default: auto)
        --play                    Play generated WAV with mpv
        --oneshot                 Bypass warm HTTP server and run voxcpm2-cli directly on GPU 1
      EOF
      }

      cmd_status() {
        local state="inactive"
        if systemctl --user is-active --quiet local-tts.service; then
          state="active"
        fi
        local health="down"
        if curl -fsS --max-time 2 "$BASE_URL/health" >/dev/null 2>&1; then
          health="ok"
        fi
        local lm_ok="missing"
        if [ -s "$BASE_LM" ]; then lm_ok="present"; fi
        local ac_ok="missing"
        if [ -s "$ACOUSTIC" ]; then ac_ok="present"; fi
        local vcount=0
        if [ -d "$VOICES_DIR" ]; then
          for f in "$VOICES_DIR"/*.wav; do
            if [ -e "$f" ]; then
              vcount=$((vcount + 1))
            fi
          done
        fi
        echo "service:  $state (local-tts.service, ROCR_VISIBLE_DEVICES=1)"
        echo "endpoint: $BASE_URL ($health)"
        echo "weights:  BaseLM-F16=$lm_ok, Acoustic-F16=$ac_ok ($MODEL_DIR)"
        echo "voices:   $vcount in $VOICES_DIR"
      }

      cmd_voices() {
        mkdir -p "$VOICES_DIR"
        local found=0
        for wav in "$VOICES_DIR"/*.wav; do
          if [ ! -e "$wav" ]; then
            continue
          fi
          found=1
          local name txt
          name="$(basename "$wav" .wav)"
          txt="$VOICES_DIR/$name.txt"
          if [ -s "$txt" ]; then
            echo "$name (continuation: .wav + .txt)"
          else
            echo "$name (timbre-only: .wav)"
          fi
        done
        if [ "$found" -eq 0 ]; then
          echo "No saved voices in $VOICES_DIR"
          echo "Add <name>.wav (and optional <name>.txt transcript) to use --voice <name>."
        fi
      }

      tmp_b64=""
      cleanup() {
        if [ -n "$tmp_b64" ]; then
          rm -f "$tmp_b64"
        fi
      }
      trap cleanup EXIT

      cmd_say() {
        local output="out.wav"
        local voice=""
        local style=""
        local prompt_wav=""
        local prompt_text=""
        local ref_wav=""
        local seed="42"
        local steps="300"
        local cfg="2.0"
        local timesteps="10"
        local do_check=0
        local check_lang="auto"
        local do_play=0
        local oneshot=0
        local text=""

        while [ $# -gt 0 ]; do
          case "$1" in
            -h|--help)
              usage
              return 0
              ;;
            -o|--output)
              if [ $# -lt 2 ]; then echo "Missing value for $1" >&2; return 2; fi
              output="$2"
              shift 2
              ;;
            --voice)
              if [ $# -lt 2 ]; then echo "Missing value for $1" >&2; return 2; fi
              voice="$2"
              shift 2
              ;;
            --style)
              if [ $# -lt 2 ]; then echo "Missing value for $1" >&2; return 2; fi
              style="$2"
              shift 2
              ;;
            --prompt-wav)
              if [ $# -lt 2 ]; then echo "Missing value for $1" >&2; return 2; fi
              prompt_wav="$2"
              shift 2
              ;;
            --prompt-text)
              if [ $# -lt 2 ]; then echo "Missing value for $1" >&2; return 2; fi
              prompt_text="$2"
              shift 2
              ;;
            --ref)
              if [ $# -lt 2 ]; then echo "Missing value for $1" >&2; return 2; fi
              ref_wav="$2"
              shift 2
              ;;
            --seed)
              if [ $# -lt 2 ]; then echo "Missing value for $1" >&2; return 2; fi
              seed="$2"
              shift 2
              ;;
            --steps)
              if [ $# -lt 2 ]; then echo "Missing value for $1" >&2; return 2; fi
              steps="$2"
              shift 2
              ;;
            --cfg)
              if [ $# -lt 2 ]; then echo "Missing value for $1" >&2; return 2; fi
              cfg="$2"
              shift 2
              ;;
            --timesteps)
              if [ $# -lt 2 ]; then echo "Missing value for $1" >&2; return 2; fi
              timesteps="$2"
              shift 2
              ;;
            --check)
              do_check=1
              if [ $# -ge 3 ] && [[ "$2" =~ ^(auto|[a-z]{2}(-[A-Z]{2})?)$ ]]; then
                check_lang="$2"
                shift 2
              else
                shift
              fi
              ;;
            --play)
              do_play=1
              shift
              ;;
            --oneshot)
              oneshot=1
              shift
              ;;
            --)
              shift
              if [ $# -gt 0 ]; then
                text="$*"
              fi
              break
              ;;
            -*)
              echo "Unknown option: $1" >&2
              usage >&2
              return 2
              ;;
            *)
              if [ -n "$text" ]; then
                text="$text $1"
              else
                text="$1"
              fi
              shift
              ;;
          esac
        done

        if [ -z "$text" ]; then
          echo "Error: missing text to synthesize" >&2
          usage >&2
          return 2
        fi

        if [ -n "$voice" ]; then
          if [ -n "$prompt_wav" ] || [ -n "$prompt_text" ] || [ -n "$ref_wav" ]; then
            echo "Error: --voice cannot be combined with --prompt-wav, --prompt-text, or --ref" >&2
            return 2
          fi
          local voice_wav="$VOICES_DIR/$voice.wav"
          local voice_txt="$VOICES_DIR/$voice.txt"
          if [ ! -s "$voice_wav" ]; then
            echo "Error: voice '$voice' not found at $voice_wav" >&2
            return 1
          fi
          if [ -s "$voice_txt" ]; then
            prompt_wav="$voice_wav"
            prompt_text="$(cat "$voice_txt")"
          else
            ref_wav="$voice_wav"
          fi
        fi

        if [ -n "$prompt_wav" ] && [ -n "$ref_wav" ]; then
          echo "Error: --prompt-wav and --ref are mutually exclusive" >&2
          return 2
        fi
        if [ -n "$prompt_wav" ] && [ -z "$prompt_text" ]; then
          echo "Error: --prompt-wav requires --prompt-text" >&2
          return 2
        fi
        if [ -z "$prompt_wav" ] && [ -n "$prompt_text" ]; then
          echo "Error: --prompt-text requires --prompt-wav" >&2
          return 2
        fi
        if [ -n "$style" ] && [ -n "$prompt_wav" ]; then
          echo "Error: --style cannot be combined with continuation cloning (--prompt-wav or a --voice with .txt)" >&2
          return 2
        fi
        if [ -n "$prompt_wav" ] && [ ! -s "$prompt_wav" ]; then
          echo "Error: prompt WAV not found: $prompt_wav" >&2
          return 1
        fi
        if [ -n "$ref_wav" ] && [ ! -s "$ref_wav" ]; then
          echo "Error: reference WAV not found: $ref_wav" >&2
          return 1
        fi

        local full_input="$text"
        if [ -n "$style" ]; then
          full_input="($style)$text"
        fi

        local out_dir
        out_dir="$(dirname "$output")"
        mkdir -p "$out_dir"

        local use_server=0
        if [ "$oneshot" -eq 0 ] && curl -fsS --max-time 2 "$BASE_URL/health" >/dev/null 2>&1; then
          use_server=1
        fi

        if [ "$use_server" -eq 1 ]; then
          local payload
          if [ -n "$prompt_wav" ]; then
            tmp_b64="$(mktemp)"
            base64 -w0 "$prompt_wav" > "$tmp_b64"
            payload="$(jq -n \
              --arg input "$full_input" \
              --arg prompt_text "$prompt_text" \
              --rawfile ref "$tmp_b64" \
              --argjson seed "$seed" \
              --argjson max_steps "$steps" \
              --argjson cfg_value "$cfg" \
              --argjson inference_timesteps "$timesteps" \
              '{model: "voxcpm", input: $input, voice: "default", reference_audio: ($ref | rtrimstr("\n")), prompt_text: $prompt_text, seed: $seed, max_steps: $max_steps, cfg_value: $cfg_value, inference_timesteps: $inference_timesteps}')"
          elif [ -n "$ref_wav" ]; then
            tmp_b64="$(mktemp)"
            base64 -w0 "$ref_wav" > "$tmp_b64"
            payload="$(jq -n \
              --arg input "$full_input" \
              --rawfile ref "$tmp_b64" \
              --argjson seed "$seed" \
              --argjson max_steps "$steps" \
              --argjson cfg_value "$cfg" \
              --argjson inference_timesteps "$timesteps" \
              '{model: "voxcpm", input: $input, voice: "default", reference_audio: ($ref | rtrimstr("\n")), seed: $seed, max_steps: $max_steps, cfg_value: $cfg_value, inference_timesteps: $inference_timesteps}')"
          else
            payload="$(jq -n \
              --arg input "$full_input" \
              --argjson seed "$seed" \
              --argjson max_steps "$steps" \
              --argjson cfg_value "$cfg" \
              --argjson inference_timesteps "$timesteps" \
              '{model: "voxcpm", input: $input, voice: "default", seed: $seed, max_steps: $max_steps, cfg_value: $cfg_value, inference_timesteps: $inference_timesteps}')"
          fi

          local http_code
          http_code="$(printf '%s' "$payload" | curl -sS -o "$output" -w '%{http_code}' \
            -H 'Content-Type: application/json' \
            --data-binary @- \
            "$BASE_URL/v1/audio/speech")"
          if [ "$http_code" != "200" ]; then
            echo "local-tts: server returned HTTP $http_code" >&2
            head -c 512 "$output" >&2 || true
            echo "" >&2
            rm -f "$output"
            return 1
          fi
          echo "Saved (server): $output"
        else
          if [ ! -s "$BASE_LM" ] || [ ! -s "$ACOUSTIC" ]; then
            local-tts-download
          fi
          local -a cli_args=(
            -t "$full_input"
            --steps "$steps"
            --timesteps "$timesteps"
            --cfg "$cfg"
            --seed "$seed"
            -o "$output"
          )
          if [ -n "$prompt_wav" ]; then
            cli_args+=(--prompt-wav "$prompt_wav" --prompt-text "$prompt_text")
          elif [ -n "$ref_wav" ]; then
            cli_args+=(-r "$ref_wav")
          fi
          env -u HSA_OVERRIDE_GFX_VERSION ROCR_VISIBLE_DEVICES=1 \
            voxcpm2-cli "''${cli_args[@]}" "$BASE_LM" "$ACOUSTIC"
          echo "Saved (oneshot): $output"
        fi

        if [ "$do_check" -eq 1 ]; then
          local wmodel="$HOME/.cache/whisper-cpp/ggml-large-v3-turbo.bin"
          if [ ! -s "$wmodel" ]; then
            echo "warning: whisper model not found at $wmodel; skipping --check" >&2
          else
            echo "--- whisper check ($check_lang) ---"
            ffmpeg -nostdin -v error -i "$output" -ar 16000 -ac 1 -f wav - | \
              whisper-cli -otxt -of - -np -nt -ng -t 4 -l "$check_lang" -m "$wmodel" -f -
            echo ""
          fi
        fi

        if [ "$do_play" -eq 1 ]; then
          mpv "$output"
        fi
      }

      if [ $# -lt 1 ]; then
        usage >&2
        exit 2
      fi

      subcmd="$1"
      shift
      case "$subcmd" in
        status)
          cmd_status "$@"
          ;;
        voices)
          cmd_voices "$@"
          ;;
        say)
          cmd_say "$@"
          ;;
        -h|--help|help)
          usage
          ;;
        *)
          echo "Unknown subcommand: $subcmd" >&2
          usage >&2
          exit 2
          ;;
      esac
    '';
  };

  localTtsRecord = pkgs.writeShellApplication {
    name = "local-tts-record";
    runtimeInputs = [
      pkgs.coreutils
      pkgs.ffmpeg-headless
      pkgs.gawk
      pkgs.mpv
      pkgs.pipewire
      pkgs.whisper-cpp
      localTtsCli
    ];
    text = ''
      VOICES_DIR=${lib.escapeShellArg voicesDir}

      usage() {
        cat <<'EOF'
      Usage:
        local-tts-record <voice-name> [--lang pt|en|auto] [--from-file <audio>] [--force] [--no-test]

      Records (or imports) a clean 48 kHz mono reference clip, drafts its exact
      transcript via CPU whisper-cli, lets you review/edit/play/re-record, and
      saves <voice-name>.wav + <voice-name>.txt into:
        ~/.local/share/tts/voxcpm2/voices/
      EOF
      }

      if [ $# -lt 1 ]; then
        usage >&2
        exit 2
      fi
      if [ "$1" = "-h" ] || [ "$1" = "--help" ]; then
        usage
        exit 0
      fi

      name="$1"
      shift
      if ! [[ "$name" =~ ^[A-Za-z0-9._-]+$ ]]; then
        echo "Error: invalid voice name '$name' (allowed: letters, digits, ., _, -)" >&2
        exit 2
      fi

      lang=""
      from_file=""
      force=0
      run_test=1

      while [ $# -gt 0 ]; do
        case "$1" in
          --lang)
            if [ $# -lt 2 ]; then echo "Missing value for --lang" >&2; exit 2; fi
            lang="$2"
            shift 2
            ;;
          --from-file)
            if [ $# -lt 2 ]; then echo "Missing value for --from-file" >&2; exit 2; fi
            from_file="$2"
            shift 2
            ;;
          --force)
            force=1
            shift
            ;;
          --no-test)
            run_test=0
            shift
            ;;
          -h|--help)
            usage
            exit 0
            ;;
          *)
            echo "Unknown option: $1" >&2
            usage >&2
            exit 2
            ;;
        esac
      done

      if [ -z "$lang" ]; then
        case "$name" in
          *-pt|*_pt) lang="pt" ;;
          *-en|*_en) lang="en" ;;
          *) lang="auto" ;;
        esac
      fi

      dest_wav="$VOICES_DIR/$name.wav"
      dest_txt="$VOICES_DIR/$name.txt"
      mkdir -p "$VOICES_DIR"

      if [ -e "$dest_wav" ] && [ "$force" -eq 0 ]; then
        if [ -t 0 ]; then
          read -r -p "Voice '$name' already exists. Overwrite? [y/N] " confirm
          case "$confirm" in
            y|Y|yes|YES) ;;
            *) echo "Aborted."; exit 0 ;;
          esac
        else
          echo "Error: voice '$name' already exists (pass --force to overwrite)" >&2
          exit 1
        fi
      fi

      if [ -n "$from_file" ] && [ ! -s "$from_file" ]; then
        echo "Error: source audio not found: $from_file" >&2
        exit 1
      fi

      tmp_dir="$(mktemp -d)"
      rec_pid=""
      cleanup() {
        if [ -n "$rec_pid" ]; then
          kill -INT "$rec_pid" 2>/dev/null || true
          wait "$rec_pid" 2>/dev/null || true
        fi
        rm -rf "$tmp_dir"
      }
      trap cleanup EXIT

      raw_wav="$tmp_dir/raw.wav"
      clean_wav="$tmp_dir/clean.wav"
      draft_txt="$tmp_dir/draft.txt"
      test_wav="$tmp_dir/test.wav"
      wmodel="''${WHISPER_MODEL:-$HOME/.cache/whisper-cpp/ggml-large-v3-turbo.bin}"

      if [ ! -s "$wmodel" ]; then
        echo "Error: whisper model not found at $wmodel" >&2
        exit 1
      fi

      print_sample_script() {
        echo ""
        if [ "$lang" = "pt" ]; then
          cat <<'EOF'
      Sugestão de leitura (15–20s, tom natural de narrador, ambiente silencioso):
        "Olá, eu sou o André. Este áudio serve como referência limpa da minha voz
         para narrações locais em português, com ritmo natural, claro e pausas
         confortáveis para vídeos técnicos e explicações do dia a dia."
      EOF
        else
          cat <<'EOF'
      Suggested sample (15-20s, natural narrator tone, quiet room):
        "Hi, I'm Andre. This recording is a clean reference of my voice for local
         narration in English, keeping a steady, warm, conversational pace with
         natural pauses for technical walkthroughs and clear explainers."
      EOF
        fi
        echo ""
      }

      prepare_clip() {
        local src="$1"
        ffmpeg -nostdin -hide_banner -loglevel error -y \
          -i "$src" \
          -af "highpass=f=70,silenceremove=start_periods=1:start_threshold=-45dB,areverse,silenceremove=start_periods=1:start_threshold=-45dB,areverse" \
          -ar 48000 -ac 1 -c:a pcm_s16le "$clean_wav"

        local dur vol_out mean_db max_db
        dur="$(ffprobe -v error -show_entries format=duration -of default=nw=1:nk=1 "$clean_wav")"
        vol_out="$(ffmpeg -nostdin -hide_banner -i "$clean_wav" -af volumedetect -f null - 2>&1 || true)"
        mean_db="$(printf '%s\n' "$vol_out" | awk -F': ' '/mean_volume/{print $2; exit}')"
        max_db="$(printf '%s\n' "$vol_out" | awk -F': ' '/max_volume/{print $2; exit}')"
        echo "Cleaned clip: ''${dur}s | mean=''${mean_db:-n/a} | max=''${max_db:-n/a}"

        awk -v d="$dur" 'BEGIN {
          if (d < 5.0) print "Warning: clip is shorter than 5s; 15-20s gives much better narrator consistency." > "/dev/stderr";
          if (d > 30.0) print "Warning: clip exceeds 30s; consider trimming to 15-20s for faster continuation." > "/dev/stderr";
        }'
        if [ -n "$max_db" ]; then
          awk -v m="$max_db" 'BEGIN {
            val = m + 0;
            if (val >= -0.5) print "Warning: peak is near clipping (" m "); lower mic gain if you hear distortion." > "/dev/stderr";
          }'
        fi

        echo "Transcribing draft with whisper-cli ($lang)..."
        ffmpeg -nostdin -v error -i "$clean_wav" -ar 16000 -ac 1 -f wav - | \
          whisper-cli -otxt -of - -np -nt -ng -t 4 -l "$lang" -m "$wmodel" -f - > "$draft_txt"
        echo ""
        echo "--- Draft transcript ---"
        cat "$draft_txt"
        echo "------------------------"
      }

      record_take() {
        if [ -n "$from_file" ]; then
          prepare_clip "$from_file"
          return 0
        fi
        print_sample_script
        read -r -p "Press Enter to start recording..." _
        rm -f "$raw_wav"
        pw-record --rate=48000 --channels=1 --format=s16 "$raw_wav" &
        rec_pid=$!
        read -r -p "Recording... press Enter to stop." _
        kill -INT "$rec_pid" 2>/dev/null || true
        wait "$rec_pid" 2>/dev/null || true
        rec_pid=""
        if [ ! -s "$raw_wav" ]; then
          echo "Error: recording file is empty" >&2
          exit 1
        fi
        prepare_clip "$raw_wav"
      }

      record_take

      if [ -t 0 ]; then
        while true; do
          echo ""
          if [ -n "$from_file" ]; then
            read -r -p "[Enter] save / [e] edit transcript / [p] play / [q] quit: " choice
          else
            read -r -p "[Enter] save / [e] edit transcript / [p] play / [r] re-record / [q] quit: " choice
          fi
          case "$choice" in
            "")
              break
              ;;
            e|E)
              editor="''${EDITOR:-vi}"
              "$editor" "$draft_txt"
              echo "--- Updated transcript ---"
              cat "$draft_txt"
              echo "--------------------------"
              ;;
            p|P)
              mpv "$clean_wav"
              ;;
            r|R)
              if [ -n "$from_file" ]; then
                echo "Cannot re-record when using --from-file."
              else
                record_take
              fi
              ;;
            q|Q)
              echo "Aborted; nothing saved."
              exit 0
              ;;
            *)
              echo "Unrecognized choice: $choice"
              ;;
          esac
        done
      fi

      transcript="$(awk '{$1=$1; print}' "$draft_txt" | tr '\n' ' ' | awk '{$1=$1; print}')"
      if [ -z "$transcript" ]; then
        echo "Error: transcript is empty; aborting." >&2
        exit 1
      fi

      cp "$clean_wav" "$dest_wav.tmp"
      printf '%s\n' "$transcript" > "$dest_txt.tmp"
      mv "$dest_wav.tmp" "$dest_wav"
      mv "$dest_txt.tmp" "$dest_txt"

      echo "Saved voice '$name':"
      echo "  WAV: $dest_wav"
      echo "  TXT: $dest_txt"

      if [ "$run_test" -eq 1 ]; then
        test_text="This is a quick narration test using your saved voice preset."
        if [ "$lang" = "pt" ]; then
          test_text="Este é um teste rápido de narração usando sua voz salva localmente."
        fi
        echo "Generating quick audition clip..."
        local-tts say --voice "$name" --check "$lang" -o "$test_wav" "$test_text"
        if [ -t 0 ]; then
          mpv "$test_wav"
        fi
      fi
    '';
  };
in
{
  home = {
    packages = [
      voxcpm2
      localTtsDownload
      localTtsStart
      localTtsStop
      localTtsLogs
      localTtsCli
      localTtsRecord
    ];

    sessionVariables = {
      LOCAL_TTS_URL = baseUrl;
      LOCAL_TTS_VOICES_DIR = voicesDir;
    };

    file.".local/share/tts/voxcpm2/voices/.keep".text = "";
  };

  # On-demand unit (no Install.WantedBy): leaves ~8.5 GiB VRAM free on the
  # RX 7900 GRE display/Sunshine GPU while idle. Start with `local-tts-start`
  # for warm batch synthesis; `local-tts say` also runs oneshot when stopped.
  systemd.user.services.local-tts = {
    Unit = {
      Description = "Local VoxCPM2 F16 TTS server on RX 7900 GRE (GPU 1)";
      After = [ "network-online.target" ];
    };
    Service = {
      Type = "exec";
      Environment = [
        "ROCR_VISIBLE_DEVICES=1"
      ];
      UnsetEnvironment = [ "HSA_OVERRIDE_GFX_VERSION" ];
      ExecStartPre = [
        "${pkgs.coreutils}/bin/test -s ${lib.escapeShellArg baseLmPath}"
        "${pkgs.coreutils}/bin/test -s ${lib.escapeShellArg acousticPath}"
      ];
      ExecStart = lib.escapeShellArgs [
        "${voxcpm2}/bin/llama-tts-server"
        "--voxcpm2-base-lm"
        baseLmPath
        "--voxcpm2-acoustic"
        acousticPath
        "--host"
        bindHost
        "--port"
        (toString port)
      ];
      NoNewPrivileges = true;
      LimitCORE = 0;
      TimeoutStopSec = "30s";
      KillSignal = "SIGTERM";
      Restart = "on-failure";
      RestartSec = "5s";
    };
  };
}
