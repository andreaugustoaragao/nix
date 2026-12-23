package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

type config struct {
	endpoint        string
	model           string
	reasoningEffort string
	maxTokens       int
	prompt          string
	videoMaxSec     float64
	frames          int
	whisperModel    string
	noVideo         bool
	keepTemp        bool
}

type videoMeta struct {
	Title       string  `json:"title"`
	Channel     string  `json:"channel"`
	Duration    float64 `json:"duration"`
	Description string  `json:"description"`
	Chapters    []struct {
		StartTime float64 `json:"start_time"`
		Title     string  `json:"title"`
	} `json:"chapters"`
}

var (
	vttTimeRe = regexp.MustCompile(`^(\d{2}:)?(\d{2}):(\d{2})\.\d{3}\s*-->`)
	htmlTagRe = regexp.MustCompile(`<[^>]+>`)
)

func formatTS(sec float64) string {
	s := int(sec)
	if s >= 3600 {
		return fmt.Sprintf("%d:%02d:%02d", s/3600, (s%3600)/60, s%60)
	}
	return fmt.Sprintf("%02d:%02d", s/60, s%60)
}

func parseVTT(raw string) string {
	lines := strings.Split(strings.ReplaceAll(raw, "\r\n", "\n"), "\n")
	var out []string
	lastText := ""
	curTS := ""
	lastEmitTS := -999.0
	curSec := 0.0
	for _, line := range lines {
		line = strings.TrimSpace(line)
		if line == "" || line == "WEBVTT" || strings.HasPrefix(line, "Kind:") || strings.HasPrefix(line, "Language:") || strings.HasPrefix(line, "NOTE") {
			continue
		}
		if m := vttTimeRe.FindStringSubmatch(line); m != nil {
			h := 0
			if m[1] != "" {
				h, _ = strconv.Atoi(strings.TrimSuffix(m[1], ":"))
			}
			min, _ := strconv.Atoi(m[2])
			sec, _ := strconv.Atoi(m[3])
			curSec = float64(h*3600 + min*60 + sec)
			curTS = formatTS(curSec)
			continue
		}
		clean := strings.TrimSpace(htmlTagRe.ReplaceAllString(line, ""))
		if clean == "" || clean == lastText || strings.HasPrefix(lastText, clean) {
			continue
		}
		if curTS != "" && curSec-lastEmitTS >= 30 {
			out = append(out, fmt.Sprintf("[%s] %s", curTS, clean))
			lastEmitTS = curSec
		} else {
			out = append(out, clean)
		}
		lastText = clean
	}
	return strings.Join(out, " ")
}

func isURL(s string) bool {
	return strings.HasPrefix(s, "http://") || strings.HasPrefix(s, "https://")
}

func probeDuration(ctx context.Context, path string) float64 {
	cmd := exec.CommandContext(ctx, "ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", path)
	out, err := cmd.Output()
	if err != nil {
		return 0
	}
	d, err := strconv.ParseFloat(strings.TrimSpace(string(out)), 64)
	if err != nil {
		return 0
	}
	return d
}

func fetchYouTube(ctx context.Context, url, dir string) (string, videoMeta, string, error) {
	var meta videoMeta
	args := []string{
		"--no-playlist",
		"--ignore-errors",
		"--write-info-json",
		"--write-subs",
		"--write-auto-subs",
		"--sub-langs", "en,-live_chat",
		"--sub-format", "vtt",
		"-f", "bv*[height<=480][ext=mp4]+ba[ext=m4a]/b[height<=480][ext=mp4]/b[height<=480]/b",
		"--merge-output-format", "mp4",
		"-o", filepath.Join(dir, "video.%(ext)s"),
		url,
	}
	cmd := exec.CommandContext(ctx, "yt-dlp", args...)
	cmd.Stdout = os.Stderr
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		return "", meta, "", fmt.Errorf("yt-dlp failed: %w", err)
	}
	videoPath := filepath.Join(dir, "video.mp4")
	if _, err := os.Stat(videoPath); err != nil {
		matches, _ := filepath.Glob(filepath.Join(dir, "video.*"))
		for _, m := range matches {
			ext := filepath.Ext(m)
			if ext != ".json" && ext != ".vtt" && ext != ".srt" {
				videoPath = m
				break
			}
		}
	}
	if _, err := os.Stat(videoPath); err != nil {
		return "", meta, "", fmt.Errorf("yt-dlp did not produce a video file: %w", err)
	}
	if b, err := os.ReadFile(filepath.Join(dir, "video.info.json")); err == nil {
		_ = json.Unmarshal(b, &meta)
	}
	var transcript string
	vtts, _ := filepath.Glob(filepath.Join(dir, "*.vtt"))
	sort.Strings(vtts)
	if len(vtts) > 0 {
		if b, err := os.ReadFile(vtts[0]); err == nil {
			transcript = parseVTT(string(b))
		}
	}
	return videoPath, meta, transcript, nil
}

func whisperTranscribe(ctx context.Context, videoPath, dir, modelPath string) (string, error) {
	if _, err := os.Stat(modelPath); err != nil {
		return "", nil
	}
	wav := filepath.Join(dir, "audio.wav")
	cmd := exec.CommandContext(ctx, "ffmpeg", "-y", "-i", videoPath, "-vn", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", wav)
	if err := cmd.Run(); err != nil {
		return "", fmt.Errorf("ffmpeg audio extract: %w", err)
	}
	wcmd := exec.CommandContext(ctx, "whisper-cli", "-m", modelPath, "-f", wav, "-nt", "--no-prints")
	out, err := wcmd.Output()
	if err != nil {
		return "", fmt.Errorf("whisper-cli failed: %w", err)
	}
	return strings.TrimSpace(string(out)), nil
}

func transcodeCompactVideo(ctx context.Context, videoPath, dir string) ([]byte, error) {
	out := filepath.Join(dir, "compact.mp4")
	cmd := exec.CommandContext(ctx, "ffmpeg", "-y", "-i", videoPath,
		"-vf", "fps=1,scale='min(480,iw)':-2",
		"-an", "-c:v", "libx264", "-preset", "veryfast", "-crf", "30",
		"-movflags", "+faststart", out)
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("ffmpeg compact video: %w", err)
	}
	return os.ReadFile(out)
}

func extractKeyframes(ctx context.Context, videoPath, dir string, duration float64, maxFrames int) ([][]byte, error) {
	if maxFrames < 1 {
		maxFrames = 1
	}
	fpsExpr := fmt.Sprintf("fps=%f", float64(maxFrames)/max(duration, 1))
	pattern := filepath.Join(dir, "frame_%02d.jpg")
	cmd := exec.CommandContext(ctx, "ffmpeg", "-y", "-i", videoPath,
		"-vf", fpsExpr+",scale='min(640,iw)':-2",
		"-frames:v", strconv.Itoa(maxFrames), "-q:v", "4", pattern)
	if err := cmd.Run(); err != nil {
		return nil, fmt.Errorf("ffmpeg keyframes: %w", err)
	}
	files, _ := filepath.Glob(filepath.Join(dir, "frame_*.jpg"))
	sort.Strings(files)
	var frames [][]byte
	for _, f := range files {
		b, err := os.ReadFile(f)
		if err == nil && len(b) > 0 {
			frames = append(frames, b)
		}
	}
	return frames, nil
}

func buildContent(text string, video []byte, frames [][]byte) []map[string]any {
	var parts []map[string]any
	if len(video) > 0 {
		parts = append(parts, map[string]any{
			"type": "video_url",
			"video_url": map[string]string{
				"url": "data:video/mp4;base64," + base64.StdEncoding.EncodeToString(video),
			},
		})
	}
	for _, img := range frames {
		parts = append(parts, map[string]any{
			"type": "image_url",
			"image_url": map[string]string{
				"url": "data:image/jpeg;base64," + base64.StdEncoding.EncodeToString(img),
			},
		})
	}
	parts = append(parts, map[string]any{
		"type": "text",
		"text": text,
	})
	return parts
}

func supportsVideo(ctx context.Context, chatEndpoint string) bool {
	modelsURL := strings.Replace(chatEndpoint, "/chat/completions", "/models", 1)
	if modelsURL == chatEndpoint {
		return false
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, modelsURL, nil)
	if err != nil {
		return false
	}
	client := &http.Client{Timeout: 5 * time.Second}
	res, err := client.Do(req)
	if err != nil {
		return false
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return false
	}
	var parsed struct {
		Data []struct {
			Architecture struct {
				InputModalities []string `json:"input_modalities"`
			} `json:"architecture"`
		} `json:"data"`
	}
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&parsed); err != nil {
		return false
	}
	for _, m := range parsed.Data {
		for _, mod := range m.Architecture.InputModalities {
			if mod == "video" {
				return true
			}
		}
	}
	return false
}

func callLLM(ctx context.Context, cfg config, content []map[string]any) (string, int, int, error) {
	body := map[string]any{
		"model":       cfg.model,
		"max_tokens":  cfg.maxTokens,
		"temperature": 0.2,
		"stream":      false,
		"messages": []map[string]any{
			{"role": "user", "content": content},
		},
	}
	if cfg.reasoningEffort != "" {
		body["reasoning_effort"] = cfg.reasoningEffort
	}
	data, err := json.Marshal(body)
	if err != nil {
		return "", 0, 0, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.endpoint, bytes.NewReader(data))
	if err != nil {
		return "", 0, 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	client := &http.Client{Timeout: 5 * time.Minute}
	res, err := client.Do(req)
	if err != nil {
		return "", 0, 0, err
	}
	defer res.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(res.Body, 8<<20))
	if err != nil {
		return "", 0, 0, err
	}
	if res.StatusCode != 200 {
		return "", 0, 0, fmt.Errorf("LLM HTTP %d: %s", res.StatusCode, strings.TrimSpace(string(raw)))
	}
	var parsed struct {
		Choices []struct {
			Message struct {
				Content string `json:"content"`
			} `json:"message"`
		} `json:"choices"`
		Usage struct {
			PromptTokens     int `json:"prompt_tokens"`
			CompletionTokens int `json:"completion_tokens"`
		} `json:"usage"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil {
		return "", 0, 0, err
	}
	if len(parsed.Choices) == 0 {
		return "", 0, 0, errors.New("empty choices from LLM")
	}
	return strings.TrimSpace(parsed.Choices[0].Message.Content), parsed.Usage.PromptTokens, parsed.Usage.CompletionTokens, nil
}

func run(args []string) error {
	home, _ := os.UserHomeDir()
	defaultEndpoint := os.Getenv("YT_SUMMARIZE_ENDPOINT")
	if defaultEndpoint == "" {
		defaultEndpoint = "http://127.0.0.1:8080/v1/chat/completions"
	}
	var cfg config
	fs := flag.NewFlagSet("yt-summarize", flag.ContinueOnError)
	fs.StringVar(&cfg.endpoint, "endpoint", defaultEndpoint, "OpenAI-compatible chat completions endpoint")
	fs.StringVar(&cfg.model, "model", "qwen4-35b-a3b-local", "model alias")
	fs.StringVar(&cfg.reasoningEffort, "reasoning-effort", "low", "reasoning_effort override")
	fs.IntVar(&cfg.maxTokens, "max-tokens", 4096, "max completion tokens")
	fs.StringVar(&cfg.prompt, "prompt", "Summarize the main contents of this video concisely: overview, key takeaways (with timestamps if available), and notable visuals shown on screen.", "instruction prompt")
	fs.Float64Var(&cfg.videoMaxSec, "video-max-sec", 240, "send native video_url when duration <= this many seconds; otherwise sample keyframes")
	fs.IntVar(&cfg.frames, "frames", 12, "max keyframes to sample for long videos")
	fs.StringVar(&cfg.whisperModel, "whisper-model", filepath.Join(home, ".cache/whisper-cpp/ggml-large-v3-turbo.bin"), "local whisper.cpp GGML model for captionless videos")
	fs.BoolVar(&cfg.noVideo, "no-video", false, "skip visual input and summarize from transcript only")
	fs.BoolVar(&cfg.keepTemp, "keep-temp", false, "keep temporary working directory")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 1 {
		return errors.New("usage: yt-summarize [flags] <youtube-url-or-local-video>")
	}
	target := fs.Arg(0)

	dir, err := os.MkdirTemp("", "yt-summarize-*")
	if err != nil {
		return err
	}
	if cfg.keepTemp {
		fmt.Fprintf(os.Stderr, "temp dir: %s\n", dir)
	} else {
		defer os.RemoveAll(dir)
	}

	ctx := context.Background()
	var videoPath string
	var meta videoMeta
	var transcript string
	if isURL(target) {
		fmt.Fprintf(os.Stderr, "Fetching %s...\n", target)
		videoPath, meta, transcript, err = fetchYouTube(ctx, target, dir)
		if err != nil {
			return err
		}
	} else {
		videoPath = target
		meta.Title = filepath.Base(target)
		meta.Duration = probeDuration(ctx, target)
	}

	if meta.Duration <= 0 {
		meta.Duration = probeDuration(ctx, videoPath)
	}
	if transcript == "" {
		if t, werr := whisperTranscribe(ctx, videoPath, dir, cfg.whisperModel); werr == nil && t != "" {
			transcript = t
		} else if werr != nil {
			fmt.Fprintf(os.Stderr, "whisper fallback skipped: %v\n", werr)
		}
	}

	var videoBytes []byte
	var frames [][]byte
	if !cfg.noVideo {
		useNativeVideo := meta.Duration > 0 && meta.Duration <= cfg.videoMaxSec && supportsVideo(ctx, cfg.endpoint)
		if useNativeVideo {
			fmt.Fprintf(os.Stderr, "Transcoding %.1fs video for native video_url...\n", meta.Duration)
			videoBytes, err = transcodeCompactVideo(ctx, videoPath, dir)
			if err != nil {
				return err
			}
		} else {
			fmt.Fprintf(os.Stderr, "Sampling %d keyframes from %.1fs video...\n", cfg.frames, meta.Duration)
			frames, err = extractKeyframes(ctx, videoPath, dir, meta.Duration, cfg.frames)
			if err != nil {
				return err
			}
		}
	}

	var text strings.Builder
	text.WriteString(cfg.prompt + "\n")
	if meta.Title != "" {
		fmt.Fprintf(&text, "\nTitle: %s\n", meta.Title)
	}
	if meta.Channel != "" {
		fmt.Fprintf(&text, "Channel: %s\n", meta.Channel)
	}
	if meta.Duration > 0 {
		fmt.Fprintf(&text, "Duration: %s\n", formatTS(meta.Duration))
	}
	if len(meta.Chapters) > 0 {
		text.WriteString("\nChapters:\n")
		for _, ch := range meta.Chapters {
			fmt.Fprintf(&text, "- [%s] %s\n", formatTS(ch.StartTime), ch.Title)
		}
	}
	if transcript != "" {
		text.WriteString("\nTranscript:\n")
		text.WriteString(transcript)
		text.WriteString("\n")
	}

	start := time.Now()
	reply, inTok, outTok, err := callLLM(ctx, cfg, buildContent(text.String(), videoBytes, frames))
	if err != nil {
		return err
	}
	fmt.Println(reply)
	fmt.Fprintf(os.Stderr, "\n[done in %.2fs | in=%d out=%d | video=%d bytes frames=%d transcript=%d chars]\n",
		time.Since(start).Seconds(), inTok, outTok, len(videoBytes), len(frames), len(transcript))
	return nil
}

func main() {
	if err := run(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
