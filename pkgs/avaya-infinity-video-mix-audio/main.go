package main

import (
	"bytes"
	"encoding/binary"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"math"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode"
)

type audioPlan struct {
	ProjectDir              string                   `json:"project_dir"`
	Version                 string                   `json:"version"`
	DeliveryName            string                   `json:"delivery_name"`
	DeliveryPrefix          string                   `json:"delivery_prefix"`
	Title                   string                   `json:"title"`
	Label                   string                   `json:"label"`
	FPS                     int                      `json:"fps"`
	TargetSpeechOverMusicDB *float64                 `json:"target_speech_over_music_db"`
	MusicFile               string                   `json:"music_file"`
	LeadInS                 *float64         `json:"lead_in_s"`
	ChapterGapS             *float64         `json:"chapter_gap_s"`
	TailHoldS               *float64         `json:"tail_hold_s"`
	TTS                     *ttsConfig       `json:"tts"`
	AlignMissing            *bool            `json:"align_missing"`
	Chapters                []map[string]any `json:"chapters"`
}

type voiceItem struct {
	mp3Path     string
	speechStart float64
	duration    float64
}

type interval struct {
	start float64
	end   float64
}

type captionCue struct {
	start float64
	end   float64
	text  string
}

type tailCutoff struct {
	fadeStart   float64
	fadeEnd     float64
	lastAlnum   float64
}

type wavData struct {
	sampleRate int
	channels   int
	numFrames  int
	samples    []int16
}

var (
	datePrefixRe = regexp.MustCompile(`^\d{8}-.+`)
	videoSfxRe   = regexp.MustCompile(`(?i)-Video$`)
	loudnormRe   = regexp.MustCompile(`\{[\s\S]*"input_i"[\s\S]*?\}`)
)

func ffmpegBin() string {
	if v := strings.TrimSpace(os.Getenv("FFMPEG")); v != "" {
		return v
	}
	return "ffmpeg"
}

func ffprobeBin() string {
	if v := strings.TrimSpace(os.Getenv("FFPROBE")); v != "" {
		return v
	}
	return "ffprobe"
}

func defaultMusicPath() string {
	if v := strings.TrimSpace(os.Getenv("AVAYA_VIDEO_DEFAULT_MUSIC")); v != "" {
		return v
	}
	// Check relative to argv[0] before resolving symlinks (works for <skill>/scripts/mix-audio).
	if absArg, err := filepath.Abs(os.Args[0]); err == nil {
		cand := filepath.Join(filepath.Dir(filepath.Dir(absArg)), "assets", "audio", "default-instrumental-v2-5.mp3")
		if _, err := os.Stat(cand); err == nil {
			return cand
		}
	}
	if exe, err := os.Executable(); err == nil {
		if resolved, err := filepath.EvalSymlinks(exe); err == nil {
			cand := filepath.Join(filepath.Dir(filepath.Dir(resolved)), "assets", "audio", "default-instrumental-v2-5.mp3")
			if _, err := os.Stat(cand); err == nil {
				return cand
			}
		}
	}
	return ""
}

func runFFmpeg(args ...string) error {
	cmd := exec.Command(ffmpegBin(), args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("ffmpeg failed (%v): %s", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}

func probeDuration(path string) (float64, error) {
	cmd := exec.Command(
		ffprobeBin(),
		"-v", "error",
		"-show_entries", "format=duration",
		"-of", "default=nw=1:nk=1",
		path,
	)
	out, err := cmd.Output()
	if err != nil {
		return 0, fmt.Errorf("ffprobe %s: %w", path, err)
	}
	val, err := strconv.ParseFloat(strings.TrimSpace(string(out)), 64)
	if err != nil {
		return 0, fmt.Errorf("parse duration for %s (%q): %w", path, strings.TrimSpace(string(out)), err)
	}
	return val, nil
}

func downloadFile(rawURL, dest string) error {
	if st, err := os.Stat(dest); err == nil && st.Size() > 1000 {
		return nil
	}
	req, err := http.NewRequest(http.MethodGet, rawURL, nil)
	if err != nil {
		return err
	}
	req.Header.Set("User-Agent", "Mozilla/5.0")
	client := &http.Client{Timeout: 120 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("download %s: HTTP %d", rawURL, resp.StatusCode)
	}
	data, err := io.ReadAll(resp.Body)
	if err != nil {
		return err
	}
	return os.WriteFile(dest, data, 0o644)
}

func readWAVSamples(path string) (*wavData, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	if len(raw) < 12 || string(raw[0:4]) != "RIFF" || string(raw[8:12]) != "WAVE" {
		return nil, fmt.Errorf("%s: not a RIFF WAVE file", path)
	}
	var (
		sampleRate int
		channels   int
		bitsPerSmp int
		pcmBytes   []byte
	)
	off := 12
	for off+8 <= len(raw) {
		chunkID := string(raw[off : off+4])
		chunkSize := int(binary.LittleEndian.Uint32(raw[off+4 : off+8]))
		off += 8
		if off+chunkSize > len(raw) {
			return nil, fmt.Errorf("%s: truncated WAV chunk %q", path, chunkID)
		}
		chunk := raw[off : off+chunkSize]
		switch chunkID {
		case "fmt ":
			if len(chunk) < 16 {
				return nil, fmt.Errorf("%s: short fmt chunk", path)
			}
			audioFmt := binary.LittleEndian.Uint16(chunk[0:2])
			if audioFmt != 1 {
				return nil, fmt.Errorf("%s: unsupported WAV format %d (expected PCM=1)", path, audioFmt)
			}
			channels = int(binary.LittleEndian.Uint16(chunk[2:4]))
			sampleRate = int(binary.LittleEndian.Uint32(chunk[4:8]))
			bitsPerSmp = int(binary.LittleEndian.Uint16(chunk[14:16]))
		case "data":
			pcmBytes = chunk
		}
		off += chunkSize
		if chunkSize%2 == 1 && off < len(raw) {
			off++
		}
	}
	if sampleRate <= 0 || channels <= 0 || bitsPerSmp != 16 || len(pcmBytes) == 0 {
		return nil, fmt.Errorf("%s: invalid or non-16-bit PCM WAV (sr=%d ch=%d bits=%d data=%d)", path, sampleRate, channels, bitsPerSmp, len(pcmBytes))
	}
	numSamples := len(pcmBytes) / 2
	samples := make([]int16, numSamples)
	for i := range numSamples {
		samples[i] = int16(binary.LittleEndian.Uint16(pcmBytes[i*2 : i*2+2]))
	}
	return &wavData{
		sampleRate: sampleRate,
		channels:   channels,
		numFrames:  numSamples / channels,
		samples:    samples,
	}, nil
}

func roundN(v float64, decimals int) float64 {
	pow := math.Pow(10, float64(decimals))
	return math.Round(v*pow) / pow
}

func isAlnumString(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if !unicode.IsLetter(r) && !unicode.IsDigit(r) {
			return false
		}
	}
	return true
}

func detectCleanTailCutoff(mp3Path string, dur float64) *tailCutoff {
	ext := filepath.Ext(mp3Path)
	stem := strings.TrimSuffix(filepath.Base(mp3Path), ext)
	tsPath := filepath.Join(filepath.Dir(mp3Path), stem+".timestamps.json")
	raw, err := os.ReadFile(tsPath)
	if err != nil {
		return nil
	}

	var parsed map[string]any
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return nil
	}
	al := parsed
	if sub, ok := parsed["alignment"].(map[string]any); ok && sub != nil {
		al = sub
	} else if sub, ok := parsed["normalized_alignment"].(map[string]any); ok && sub != nil {
		al = sub
	}
	charsRaw, _ := al["characters"].([]any)
	endsRaw, _ := al["character_end_times_seconds"].([]any)
	if len(charsRaw) == 0 || len(endsRaw) == 0 {
		return nil
	}
	nPair := min(len(charsRaw), len(endsRaw))
	foundAlnum := false
	lastAlnumEnd := 0.0
	for i := range nPair {
		chStr, ok1 := charsRaw[i].(string)
		endVal, ok2 := endsRaw[i].(float64)
		if !ok1 || !ok2 {
			continue
		}
		if isAlnumString(chStr) {
			if !foundAlnum || endVal > lastAlnumEnd {
				lastAlnumEnd = endVal
				foundAlnum = true
			}
		}
	}
	if !foundAlnum {
		return nil
	}
	if dur-lastAlnumEnd < 0.08 {
		return nil
	}

	valleySet := false
	valleyT := 0.0

	tmpFile, err := os.CreateTemp("", "avaya-tail-*.wav")
	if err == nil {
		tmpPath := tmpFile.Name()
		_ = tmpFile.Close()
		defer os.Remove(tmpPath)
		if err := runFFmpeg(
			"-hide_banner", "-loglevel", "error", "-y",
			"-i", mp3Path, "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", tmpPath,
		); err == nil {
			if wd, err := readWAVSamples(tmpPath); err == nil {
				win := int(float64(wd.sampleRate) * 0.02)
				scanStart := math.Max(0.0, lastAlnumEnd)
				scanEnd := math.Min(dur, lastAlnumEnd+0.16)
				quietStreak := 0
				for t := scanStart; t+0.02 <= scanEnd; t += 0.02 {
					i0 := int(t * float64(wd.sampleRate))
					i1 := min(i0+win, wd.numFrames)
					if i1 > i0 {
						sumSq := 0.0
						for idx := i0; idx < i1; idx++ {
							s := float64(wd.samples[idx]) / 32768.0
							sumSq += s * s
						}
						rms := math.Sqrt(sumSq / float64(i1-i0))
						db := 20.0 * math.Log10(math.Max(rms, 1e-7))
						if db < -50.0 {
							quietStreak++
							if quietStreak >= 2 {
								valleyT = t - 0.02
								valleySet = true
								break
							}
						} else {
							quietStreak = 0
						}
					}
				}
			}
		}
	}

	if !valleySet {
		valleyT = math.Min(dur-0.06, lastAlnumEnd+0.10)
	}
	fadeStart := math.Min(dur-0.05, valleyT+0.020)
	fadeEnd := math.Min(dur, fadeStart+0.045)
	if fadeEnd >= dur-0.02 || fadeStart <= 0.05 {
		return nil
	}
	return &tailCutoff{
		fadeStart: roundN(fadeStart, 3),
		fadeEnd:   roundN(fadeEnd, 3),
		lastAlnum: roundN(lastAlnumEnd, 3),
	}
}

func wavVoicedRMSDB(voiceWAV, musicWAV string, intervals []interval) (float64, float64, error) {
	v, err := readWAVSamples(voiceWAV)
	if err != nil {
		return 0, 0, err
	}
	m, err := readWAVSamples(musicWAV)
	if err != nil {
		return 0, 0, err
	}
	if v.sampleRate != m.sampleRate {
		return 0, 0, fmt.Errorf("sample rate mismatch: voice=%d music=%d", v.sampleRate, m.sampleRate)
	}
	var vSum, mSum float64
	count := 0
	for _, iv := range intervals {
		i0 := max(0, int(iv.start*float64(v.sampleRate)))
		i1 := min(int(iv.end*float64(v.sampleRate)), v.numFrames, m.numFrames)
		for i := i0; i < i1; i += 4 {
			v0 := float64(v.samples[i*v.channels]) / 32768.0
			m0 := float64(m.samples[i*m.channels]) / 32768.0
			vSum += v0 * v0
			mSum += m0 * m0
			count++
		}
	}
	denom := float64(max(count, 1))
	vDB := 10.0 * math.Log10(math.Max(vSum/denom, 1e-12))
	mDB := 10.0 * math.Log10(math.Max(mSum/denom, 1e-12))
	return vDB, mDB, nil
}

func medianFloat(vals []float64) float64 {
	cp := make([]float64, len(vals))
	copy(cp, vals)
	sort.Float64s(cp)
	n := len(cp)
	if n == 0 {
		return 0
	}
	if n%2 == 1 {
		return cp[n/2]
	}
	return (cp[n/2-1] + cp[n/2]) / 2.0
}

func verifyMusicContinuity(musicWAV string, totalDuration float64) (map[string]any, error) {
	wd, err := readWAVSamples(musicWAV)
	if err != nil {
		return nil, err
	}
	type winRMS struct {
		sec int
		db  float64
	}
	var windows []winRMS
	startS := 10
	endS := max(startS+10, int(totalDuration)-10)
	for sec := startS; sec < endS; sec += 10 {
		i0 := sec * wd.sampleRate
		i1 := min((sec+10)*wd.sampleRate, wd.numFrames)
		if i1-i0 < wd.sampleRate*4 {
			continue
		}
		sq := 0.0
		for i := i0; i < i1; i += 8 {
			s := float64(wd.samples[i*wd.channels]) / 32768.0
			sq += s * s
		}
		cnt := max((i1-i0)/8, 1)
		db := 10.0 * math.Log10(math.Max(sq/float64(cnt), 1e-12))
		windows = append(windows, winRMS{sec: sec, db: db})
	}
	if len(windows) == 0 {
		return map[string]any{
			"checked_windows": 0,
			"min_db":          nil,
			"median_db":       nil,
		}, nil
	}
	dbs := make([]float64, len(windows))
	minWin := windows[0]
	for i, w := range windows {
		dbs[i] = w.db
		if w.db < minWin.db {
			minWin = w
		}
	}
	med := medianFloat(dbs)
	if med-minWin.db > 7.0 {
		return nil, fmt.Errorf(
			"music continuity check FAILED: window at %ds dropped to %.1f dBFS (median %.1f dBFS, drop %.1f dB > 7.0 dB). Check loop trim/crossfade!",
			minWin.sec, minWin.db, med, med-minWin.db,
		)
	}
	return map[string]any{
		"checked_windows": len(windows),
		"min_db":          roundN(minWin.db, 2),
		"min_at_s":        minWin.sec,
		"median_db":       roundN(med, 2),
	}, nil
}

func buildSeamlessMusicBus(musicFile string, totalDuration float64, outWAV string) (map[string]any, error) {
	musicDur, err := probeDuration(musicFile)
	if err != nil {
		return nil, err
	}
	fadeOutStart := math.Max(0.0, totalDuration-3.6)

	if totalDuration <= musicDur-1.0 {
		fc := fmt.Sprintf(
			"[0:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:%.3f,asetpts=PTS-STARTPTS,afade=t=in:st=0:d=1.4,afade=t=out:st=%.3f:d=3.6[m]",
			totalDuration, fadeOutStart,
		)
		if err := runFFmpeg(
			"-hide_banner", "-loglevel", "error", "-y",
			"-i", musicFile,
			"-filter_complex", fc,
			"-map", "[m]", "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", outWAV,
		); err != nil {
			return nil, err
		}
		return map[string]any{"copies": 1, "crossfade_s": 0}, nil
	}

	introTrim := math.Min(12.0, musicDur*0.12)
	outroTrim := math.Min(14.0, musicDur*0.14)
	xfade := math.Min(8.0, (musicDur-introTrim-outroTrim)*0.2)
	firstLen := musicDur - outroTrim
	bodyLen := musicDur - introTrim - outroTrim
	if bodyLen <= xfade+5.0 {
		introTrim, outroTrim, xfade = 0.0, 0.0, 4.0
		firstLen = musicDur
		bodyLen = musicDur
	}

	covered := firstLen
	copies := 1
	for covered < totalDuration+6.0 {
		copies++
		covered += bodyLen - xfade
	}

	var args []string
	args = append(args, "-hide_banner", "-loglevel", "error", "-y")
	var filters []string
	for idx := range copies {
		args = append(args, "-i", musicFile)
		switch {
		case idx == 0:
			filters = append(filters, fmt.Sprintf(
				"[%d:a]aresample=48000,aformat=channel_layouts=stereo,atrim=0:%.3f,asetpts=PTS-STARTPTS[s%d]",
				idx, firstLen, idx,
			))
		case idx < copies-1:
			filters = append(filters, fmt.Sprintf(
				"[%d:a]aresample=48000,aformat=channel_layouts=stereo,atrim=%.3f:%.3f,asetpts=PTS-STARTPTS[s%d]",
				idx, introTrim, musicDur-outroTrim, idx,
			))
		default:
			filters = append(filters, fmt.Sprintf(
				"[%d:a]aresample=48000,aformat=channel_layouts=stereo,atrim=%.3f:%.3f,asetpts=PTS-STARTPTS[s%d]",
				idx, introTrim, musicDur, idx,
			))
		}
	}

	prev := "s0"
	for idx := 1; idx < copies; idx++ {
		nxt := fmt.Sprintf("x%d", idx)
		filters = append(filters, fmt.Sprintf("[%s][s%d]acrossfade=d=%.2f:c1=qsin:c2=qsin[%s]", prev, idx, xfade, nxt))
		prev = nxt
	}
	filters = append(filters, fmt.Sprintf(
		"[%s]atrim=0:%.3f,asetpts=PTS-STARTPTS,afade=t=in:st=0:d=1.4,afade=t=out:st=%.3f:d=3.6[m]",
		prev, totalDuration, fadeOutStart,
	))

	args = append(args,
		"-filter_complex", strings.Join(filters, ";"),
		"-map", "[m]", "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", outWAV,
	)
	if err := runFFmpeg(args...); err != nil {
		return nil, err
	}
	return map[string]any{
		"copies":       copies,
		"crossfade_s":  roundN(xfade, 2),
		"intro_trim_s": roundN(introTrim, 2),
		"outro_trim_s": roundN(outroTrim, 2),
	}, nil
}

func measureLoudnorm(path string) (map[string]any, error) {
	cmd := exec.Command(
		ffmpegBin(),
		"-hide_banner", "-i", path,
		"-af", "loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json",
		"-f", "null", "-",
	)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("loudnorm measure %s: %w (%s)", path, err, strings.TrimSpace(stderr.String()))
	}
	match := loudnormRe.FindString(stderr.String())
	if match == "" {
		return map[string]any{}, nil
	}
	var out map[string]any
	if err := json.Unmarshal([]byte(match), &out); err != nil {
		return nil, err
	}
	return out, nil
}

func fmtSRT(sec float64) string {
	ms := int64(math.Round(sec * 1000.0))
	if ms < 0 {
		ms = 0
	}
	h := ms / 3600000
	ms %= 3600000
	m := ms / 60000
	ms %= 60000
	s := ms / 1000
	ms %= 1000
	return fmt.Sprintf("%02d:%02d:%02d,%03d", h, m, s, ms)
}

func fmtVTT(sec float64) string {
	return strings.ReplaceAll(fmtSRT(sec), ",", ".")
}

func deriveDeliveryName(plan audioPlan, projDir string) string {
	if plan.DeliveryName != "" {
		return plan.DeliveryName
	}
	version := plan.Version
	if version == "" {
		version = "v001"
	}
	prefix := plan.DeliveryPrefix
	base := filepath.Base(projDir)
	if prefix == "" && datePrefixRe.MatchString(base) {
		prefix = videoSfxRe.ReplaceAllString(base, "")
	}
	if prefix != "" {
		return fmt.Sprintf("%s-%s", prefix, version)
	}
	return version
}

func stringField(m map[string]any, key string) string {
	v, _ := m[key].(string)
	return v
}

func stringSliceField(m map[string]any, key string) []string {
	raw, ok := m[key].([]any)
	if !ok {
		return nil
	}
	out := make([]string, 0, len(raw))
	for _, item := range raw {
		if s, ok := item.(string); ok {
			out = append(out, s)
		}
	}
	return out
}

func run(planFile, defaultMusicOverride string, alignMissingFlag bool) error {
	planPath, err := filepath.Abs(planFile)
	if err != nil {
		return err
	}
	rawPlan, err := os.ReadFile(planPath)
	if err != nil {
		return err
	}
	var plan audioPlan
	if err := json.Unmarshal(rawPlan, &plan); err != nil {
		return fmt.Errorf("parse plan JSON: %w", err)
	}
	if len(plan.Chapters) == 0 {
		return errors.New("plan must define at least one chapter")
	}

	proj := filepath.Dir(planPath)
	if plan.ProjectDir != "" {
		proj, err = filepath.Abs(plan.ProjectDir)
		if err != nil {
			return err
		}
	}
	version := plan.Version
	if version == "" {
		version = "v001"
	}
	deliveryName := deriveDeliveryName(plan, proj)
	title := plan.Title
	if title == "" {
		title = "Avaya Infinity Video"
	}
	fps := plan.FPS
	if fps <= 0 {
		fps = 30
	}
	targetDiff := 20.0
	if plan.TargetSpeechOverMusicDB != nil {
		targetDiff = *plan.TargetSpeechOverMusicDB
	}
	leadIn := 0.85
	if plan.LeadInS != nil {
		leadIn = *plan.LeadInS
	}
	gap := 1.05
	if plan.ChapterGapS != nil {
		gap = *plan.ChapterGapS
	}
	tailHold := 3.8
	if plan.TailHoldS != nil {
		tailHold = *plan.TailHoldS
	}

	origDir := filepath.Join(proj, "audio", "originals")
	deliveryDir := filepath.Join(proj, "delivery")
	if err := os.MkdirAll(origDir, 0o755); err != nil {
		return err
	}
	if err := os.MkdirAll(deliveryDir, 0o755); err != nil {
		return err
	}

	musicFile := defaultMusicOverride
	if plan.MusicFile != "" {
		musicFile, err = filepath.Abs(plan.MusicFile)
		if err != nil {
			return err
		}
	} else if musicFile == "" {
		musicFile = defaultMusicPath()
	}
	if musicFile == "" {
		return errors.New("music_file not specified and default instrumental stem not found (set --default-music or AVAYA_VIDEO_DEFAULT_MUSIC)")
	}
	if _, err := os.Stat(musicFile); err != nil {
		return fmt.Errorf("music stem not found: %s", musicFile)
	}

	shouldAlign := alignMissingFlag ||
		(plan.AlignMissing != nil && *plan.AlignMissing) ||
		(plan.TTS != nil && plan.TTS.Provider == "local-tts" && (plan.AlignMissing == nil || *plan.AlignMissing))
	if plan.TTS != nil && plan.TTS.Provider != "" && plan.TTS.Provider != "local-tts" {
		return fmt.Errorf("unsupported tts.provider %q (expected \"local-tts\")", plan.TTS.Provider)
	}

	cursor := 0.0
	scenes := make([]map[string]any, 0, len(plan.Chapters))
	voiceItems := make([]voiceItem, 0, len(plan.Chapters))
	voicedIntervals := make([]interval, 0, len(plan.Chapters))
	var captions []captionCue
	alignedCapCount := 0
	fallbackCapCount := 0

	for idx, ch := range plan.Chapters {
		chFile := stringField(ch, "file")
		if chFile == "" {
			return fmt.Errorf("chapter %d missing required \"file\" field", idx+1)
		}
		mp3 := filepath.Join(origDir, chFile)
		if chURL := stringField(ch, "url"); chURL != "" {
			if err := downloadFile(chURL, mp3); err != nil {
				return err
			}
		} else if _, statErr := os.Stat(mp3); os.IsNotExist(statErr) && plan.TTS != nil && plan.TTS.Provider == "local-tts" {
			fmt.Printf("  ch%02d: synthesizing via local-tts -> %s\n", idx+1, filepath.Base(mp3))
			if err := synthesizeChapterLocalTTS(plan.TTS, ch, mp3); err != nil {
				return fmt.Errorf("chapter %d local-tts: %w", idx+1, err)
			}
		}
		if _, err := os.Stat(mp3); err != nil {
			return fmt.Errorf("missing chapter audio: %s", mp3)
		}
		if shouldAlign {
			tsPath := timestampsPathFor(mp3)
			if _, statErr := os.Stat(tsPath); os.IsNotExist(statErr) {
				lang := stringField(ch, "language")
				if lang == "" && plan.TTS != nil {
					lang = plan.TTS.Language
				}
				doc, err := whisperAlignFile(mp3, lang, "")
				if err != nil {
					return fmt.Errorf("chapter %d align: %w", idx+1, err)
				}
				preview := doc.Text
				if len(preview) > 96 {
					preview = preview[:96] + "..."
				}
				fmt.Printf("    aligned %s -> %s (%d words: %q)\n",
					filepath.Base(mp3), filepath.Base(tsPath), len(doc.Words), preview)
			}
		}
		dur, err := probeDuration(mp3)
		if err != nil {
			return err
		}
		kind := stringField(ch, "kind")
		fmt.Printf("  ch%02d (%s): %.3fs [%s]\n", idx+1, kind, dur, filepath.Base(mp3))

		sceneStart := cursor
		speechStart := sceneStart + 0.45
		if idx == 0 {
			speechStart = sceneStart + leadIn
		}
		speechEnd := speechStart + dur
		isLast := idx == len(plan.Chapters)-1
		sceneEnd := speechEnd + (gap - 0.45)
		if isLast {
			sceneEnd = speechEnd + tailHold
		}

		voiceItems = append(voiceItems, voiceItem{mp3Path: mp3, speechStart: speechStart, duration: dur})
		voicedIntervals = append(voicedIntervals, interval{start: speechStart + 0.15, end: speechEnd - 0.15})

		chCaps := stringSliceField(ch, "captions")
		if len(chCaps) > 0 {
			if words, ok := loadAlignmentWords(mp3); ok {
				if cues, aligned := alignCaptionsToWords(chCaps, words, speechStart, speechEnd); aligned {
					captions = append(captions, cues...)
					alignedCapCount += len(cues)
				} else {
					weights := make([]int, len(chCaps))
					totW := 0
					for i, c := range chCaps {
						w := max(len(strings.Fields(c)), 4)
						weights[i] = w
						totW += w
					}
					cCur := speechStart
					for i, cText := range chCaps {
						cDur := dur * (float64(weights[i]) / float64(totW))
						captions = append(captions, captionCue{
							start: cCur,
							end:   math.Min(cCur+cDur, speechEnd),
							text:  cText,
						})
						cCur += cDur
					}
					fallbackCapCount += len(chCaps)
				}
			} else {
				weights := make([]int, len(chCaps))
				totW := 0
				for i, c := range chCaps {
					w := max(len(strings.Fields(c)), 4)
					weights[i] = w
					totW += w
				}
				cCur := speechStart
				for i, cText := range chCaps {
					cDur := dur * (float64(weights[i]) / float64(totW))
					captions = append(captions, captionCue{
						start: cCur,
						end:   math.Min(cCur+cDur, speechEnd),
						text:  cText,
					})
					cCur += cDur
				}
				fallbackCapCount += len(chCaps)
			}
		}

		chID := stringField(ch, "id")
		if chID == "" {
			chID = fmt.Sprintf("ch%02d", idx+1)
		}
		sceneEntry := map[string]any{
			"id":          chID,
			"kind":        kind,
			"title":       ch["title"],
			"start":       roundN(sceneStart, 3),
			"end":         roundN(sceneEnd, 3),
			"speechStart": roundN(speechStart, 3),
			"speechEnd":   roundN(speechEnd, 3),
		}
		for k, v := range ch {
			switch k {
			case "file", "url", "captions",
				"narration", "voice", "style", "prompt_wav", "prompt_text",
				"reference_wav", "seed", "steps", "cfg", "timesteps", "language":
				continue
			}
			if _, exists := sceneEntry[k]; !exists {
				sceneEntry[k] = v
			}
		}
		scenes = append(scenes, sceneEntry)
		cursor = sceneEnd
	}

	totalDuration := roundN(cursor, 3)
	fmt.Printf("\nTotal timeline duration: %.2fs\n", totalDuration)

	// 1) Voice bus with alignment-aware tail gating.
	voiceWAV := filepath.Join(proj, "audio", fmt.Sprintf("voice_bus_%s.wav", version))
	voiceArgs := []string{"-hide_banner", "-loglevel", "error", "-y"}
	var voiceFilters, mixLabels []string
	var tailGates []map[string]any
	for i, item := range voiceItems {
		voiceArgs = append(voiceArgs, "-i", item.mp3Path)
		ms := int64(math.Round(item.speechStart * 1000.0))
		if gate := detectCleanTailCutoff(item.mp3Path, item.duration); gate != nil {
			fDur := math.Max(0.015, gate.fadeEnd-gate.fadeStart)
			voiceFilters = append(voiceFilters, fmt.Sprintf(
				"[%d:a]aresample=48000,aformat=channel_layouts=stereo,afade=t=out:st=%.3f:d=%.3f:curve=hsin,atrim=0:%.3f,apad=whole_dur=%.3f,adelay=%d|%d[v%d]",
				i, gate.fadeStart, fDur, gate.fadeEnd, item.duration, ms, ms, i,
			))
			tailGates = append(tailGates, map[string]any{
				"file":             filepath.Base(item.mp3Path),
				"last_alnum_end_s": gate.lastAlnum,
				"fade_start_s":     gate.fadeStart,
				"fade_end_s":       gate.fadeEnd,
				"duration_s":       roundN(item.duration, 3),
			})
			fmt.Printf("    tail-gate %s: alnum_end=%.3fs -> fade %.3fs..%.3fs (dur=%.3fs)\n",
				filepath.Base(item.mp3Path), gate.lastAlnum, gate.fadeStart, gate.fadeEnd, item.duration)
		} else {
			voiceFilters = append(voiceFilters, fmt.Sprintf(
				"[%d:a]aresample=48000,aformat=channel_layouts=stereo,adelay=%d|%d[v%d]",
				i, ms, ms, i,
			))
		}
		mixLabels = append(mixLabels, fmt.Sprintf("[v%d]", i))
	}
	voiceFilters = append(voiceFilters, fmt.Sprintf(
		"%samix=inputs=%d:normalize=0:dropout_transition=0,apad=whole_dur=%.3f,atrim=0:%.3f,highpass=f=65[voice]",
		strings.Join(mixLabels, ""), len(voiceItems), totalDuration, totalDuration,
	))
	voiceArgs = append(voiceArgs,
		"-filter_complex", strings.Join(voiceFilters, ";"),
		"-map", "[voice]", "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", voiceWAV,
	)
	if err := runFFmpeg(voiceArgs...); err != nil {
		return err
	}

	// 2) Seamless continuous music bus + continuity check.
	musicRawWAV := filepath.Join(proj, "audio", fmt.Sprintf("music_raw_%s.wav", version))
	loopInfo, err := buildSeamlessMusicBus(musicFile, totalDuration, musicRawWAV)
	if err != nil {
		return err
	}
	continuity, err := verifyMusicContinuity(musicRawWAV, totalDuration)
	if err != nil {
		return err
	}
	fmt.Printf("Music tiling: %v | Continuity check PASS: %v\n", loopInfo, continuity)

	// 3) Voiced RMS calibration + smooth sidechain ducking.
	vDB, mDB, err := wavVoicedRMSDB(voiceWAV, musicRawWAV, voicedIntervals)
	if err != nil {
		return err
	}
	gainDB := (vDB - targetDiff) - mDB
	musicCalWAV := filepath.Join(proj, "audio", fmt.Sprintf("music_calibrated_%s.wav", version))
	if err := runFFmpeg(
		"-hide_banner", "-loglevel", "error", "-y",
		"-i", musicRawWAV, "-i", voiceWAV,
		"-filter_complex", fmt.Sprintf(
			"[0:a]volume=%.2fdB,lowpass=f=11000[mg];[mg][1:a]sidechaincompress=threshold=0.02:ratio=2.2:attack=25:release=320:makeup=1[mduck]",
			gainDB,
		),
		"-map", "[mduck]", "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", musicCalWAV,
	); err != nil {
		return err
	}
	vDB2, mDB2, err := wavVoicedRMSDB(voiceWAV, musicCalWAV, voicedIntervals)
	if err != nil {
		return err
	}
	trimDB := (vDB2 - targetDiff) - mDB2
	if math.Abs(trimDB) > 0.35 {
		musicCal2 := filepath.Join(proj, "audio", fmt.Sprintf("music_calibrated_final_%s.wav", version))
		if err := runFFmpeg(
			"-hide_banner", "-loglevel", "error", "-y",
			"-i", musicCalWAV, "-af", fmt.Sprintf("volume=%.2fdB", trimDB),
			"-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", musicCal2,
		); err != nil {
			return err
		}
		musicCalWAV = musicCal2
		vDB2, mDB2, err = wavVoicedRMSDB(voiceWAV, musicCalWAV, voicedIntervals)
		if err != nil {
			return err
		}
	}
	fmt.Printf("Voiced RMS verified: voice=%.2f dBFS, music=%.2f dBFS (diff=%.2f dB)\n", vDB2, mDB2, vDB2-mDB2)

	// 4) Mix + 2-pass linear loudnorm (-16 LUFS / <= -1.5 dBTP).
	mixPre := filepath.Join(proj, "audio", fmt.Sprintf("mix_pre_%s.wav", version))
	if err := runFFmpeg(
		"-hide_banner", "-loglevel", "error", "-y",
		"-i", voiceWAV, "-i", musicCalWAV,
		"-filter_complex", "[0:a][1:a]amix=inputs=2:normalize=0:dropout_transition=0[mix]",
		"-map", "[mix]", "-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", mixPre,
	); err != nil {
		return err
	}
	stats1, err := measureLoudnorm(mixPre)
	if err != nil {
		return err
	}
	masterWAV := filepath.Join(proj, "audio", fmt.Sprintf("master_%s.wav", version))
	masterM4A := filepath.Join(deliveryDir, fmt.Sprintf("%s-master.m4a", deliveryName))
	lnFilter := fmt.Sprintf(
		"loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=%v:measured_TP=%v:measured_LRA=%v:measured_thresh=%v:offset=%v:linear=true",
		stats1["input_i"], stats1["input_tp"], stats1["input_lra"], stats1["input_thresh"], stats1["target_offset"],
	)
	if err := runFFmpeg(
		"-hide_banner", "-loglevel", "error", "-y",
		"-i", mixPre, "-af", lnFilter,
		"-ar", "48000", "-ac", "2", "-c:a", "pcm_s16le", masterWAV,
	); err != nil {
		return err
	}
	if err := runFFmpeg(
		"-hide_banner", "-loglevel", "error", "-y",
		"-i", masterWAV, "-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2", masterM4A,
	); err != nil {
		return err
	}
	stats2, err := measureLoudnorm(masterWAV)
	if err != nil {
		return err
	}
	fmt.Printf("Master loudnorm verified: I=%v LUFS, TP=%v dBTP, LRA=%v LU\n",
		stats2["input_i"], stats2["input_tp"], stats2["input_lra"])

	// 5) Emit captions, chapters, scene-data.js, and manifest.
	if len(captions) > 0 {
		var srtLines []string
		vttLines := []string{"WEBVTT", ""}
		for idx, c := range captions {
			srtLines = append(srtLines, strconv.Itoa(idx+1), fmt.Sprintf("%s --> %s", fmtSRT(c.start), fmtSRT(c.end)), c.text, "")
			vttLines = append(vttLines, fmt.Sprintf("%s --> %s", fmtVTT(c.start), fmtVTT(c.end)), c.text, "")
		}
		if err := os.WriteFile(filepath.Join(deliveryDir, deliveryName+".srt"), []byte(strings.Join(srtLines, "\n")), 0o644); err != nil {
			return err
		}
		if err := os.WriteFile(filepath.Join(deliveryDir, deliveryName+".vtt"), []byte(strings.Join(vttLines, "\n")), 0o644); err != nil {
			return err
		}
	}

	chaptersJSON, err := json.MarshalIndent(scenes, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(deliveryDir, fmt.Sprintf("%s-chapters.json", deliveryName)), chaptersJSON, 0o644); err != nil {
		return err
	}

	projectObj := map[string]any{
		"title":    title,
		"label":    plan.Label,
		"duration": totalDuration,
		"fps":      fps,
		"audio":    fmt.Sprintf("delivery/%s-master.m4a", deliveryName),
		"scenes":   scenes,
	}
	projectJSON, err := json.MarshalIndent(projectObj, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(proj, "scene-data.js"), append([]byte("window.PROJECT = "), append(projectJSON, []byte(";\n")...)...), 0o644); err != nil {
		return err
	}

	if tailGates == nil {
		tailGates = []map[string]any{}
	}
	captionTiming := "none"
	switch {
	case alignedCapCount > 0 && fallbackCapCount == 0:
		captionTiming = "aligned"
	case alignedCapCount > 0 && fallbackCapCount > 0:
		captionTiming = "mixed"
	case fallbackCapCount > 0:
		captionTiming = "word_weight"
	}
	manifest := map[string]any{
		"version":                     version,
		"delivery_name":               deliveryName,
		"title":                       title,
		"caption_timing":              captionTiming,
		"music_source":                musicFile,
		"music_tiling":                loopInfo,
		"music_continuity":            continuity,
		"total_duration_s":            totalDuration,
		"voiced_rms_voice_dbfs":       roundN(vDB2, 2),
		"voiced_rms_music_dbfs":       roundN(mDB2, 2),
		"voiced_speech_over_music_db": roundN(vDB2-mDB2, 2),
		"loudnorm":                    stats2,
		"tail_gates":                  tailGates,
		"chapters":                    scenes,
	}
	manifestJSON, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		return err
	}
	if err := os.WriteFile(filepath.Join(proj, "audio", fmt.Sprintf("audio-manifest-%s.json", version)), manifestJSON, 0o644); err != nil {
		return err
	}
	fmt.Printf("\nAudio mix complete: %s\n", masterM4A)
	return nil
}

func main() {
	planPath := flag.String("plan", "", "Path to audio-plan.json inside the output video project")
	defaultMusic := flag.String("default-music", "", "Optional path to default instrumental music stem")
	alignMissing := flag.Bool("align-missing", false, "Generate missing <stem>.timestamps.json files via local whisper-cli")
	flag.Parse()
	if strings.TrimSpace(*planPath) == "" {
		fmt.Fprintln(os.Stderr, "usage: avaya-infinity-video-mix-audio --plan <audio-plan.json> [--default-music <file>] [--align-missing]")
		os.Exit(2)
	}
	if err := run(*planPath, *defaultMusic, *alignMissing); err != nil {
		fmt.Fprintf(os.Stderr, "avaya-infinity-video-mix-audio: %v\n", err)
		os.Exit(1)
	}
}
