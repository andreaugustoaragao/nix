package main

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"time"
)

type ttsConfig struct {
	Provider     string   `json:"provider"`
	URL          string   `json:"url"`
	VoicesDir    string   `json:"voices_dir"`
	Voice        string   `json:"voice"`
	Style        string   `json:"style"`
	PromptWAV    string   `json:"prompt_wav"`
	PromptText   string   `json:"prompt_text"`
	ReferenceWAV string   `json:"reference_wav"`
	Language     string   `json:"language"`
	Seed         *int     `json:"seed"`
	Steps        *int     `json:"steps"`
	CFG          *float64 `json:"cfg"`
	Timesteps    *int     `json:"timesteps"`
	AlignMissing *bool    `json:"align_missing"`
}

func resolveTTSURL(tts *ttsConfig) string {
	if tts != nil && strings.TrimSpace(tts.URL) != "" {
		return strings.TrimRight(strings.TrimSpace(tts.URL), "/")
	}
	if v := strings.TrimSpace(os.Getenv("LOCAL_TTS_URL")); v != "" {
		return strings.TrimRight(v, "/")
	}
	return "http://127.0.0.1:8089"
}

func resolveTTSVoicesDir(tts *ttsConfig) string {
	if tts != nil && strings.TrimSpace(tts.VoicesDir) != "" {
		return strings.TrimSpace(tts.VoicesDir)
	}
	if v := strings.TrimSpace(os.Getenv("LOCAL_TTS_VOICES_DIR")); v != "" {
		return v
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return ""
	}
	return filepath.Join(home, ".local", "share", "tts", "voxcpm2", "voices")
}

func localTTSBin() string {
	if v := strings.TrimSpace(os.Getenv("LOCAL_TTS_BIN")); v != "" {
		return v
	}
	return "local-tts"
}

func intField(m map[string]any, key string) (int, bool) {
	v, ok := m[key]
	if !ok || v == nil {
		return 0, false
	}
	switch x := v.(type) {
	case float64:
		return int(x), true
	case int:
		return x, true
	case string:
		n, err := strconv.Atoi(strings.TrimSpace(x))
		if err == nil {
			return n, true
		}
	}
	return 0, false
}

func floatField(m map[string]any, key string) (float64, bool) {
	v, ok := m[key]
	if !ok || v == nil {
		return 0, false
	}
	switch x := v.(type) {
	case float64:
		return x, true
	case int:
		return float64(x), true
	case string:
		f, err := strconv.ParseFloat(strings.TrimSpace(x), 64)
		if err == nil {
			return f, true
		}
	}
	return 0, false
}

func pickString(ch map[string]any, key, fallback string) string {
	if s := strings.TrimSpace(stringField(ch, key)); s != "" {
		return s
	}
	return strings.TrimSpace(fallback)
}

func resolveChapterTTSParams(tts *ttsConfig, ch map[string]any) (
	narration, voice, style, promptWAV, promptText, refWAV string,
	seed, steps, timesteps int,
	cfg float64,
	err error,
) {
	narration = strings.TrimSpace(stringField(ch, "narration"))
	if narration == "" {
		return "", "", "", "", "", "", 0, 0, 0, 0, errors.New("chapter missing non-empty \"narration\" text for local-tts synthesis")
	}

	voice = pickString(ch, "voice", tts.Voice)
	style = pickString(ch, "style", tts.Style)
	promptWAV = pickString(ch, "prompt_wav", tts.PromptWAV)
	promptText = pickString(ch, "prompt_text", tts.PromptText)
	refWAV = pickString(ch, "reference_wav", tts.ReferenceWAV)

	seed = 42
	if tts.Seed != nil {
		seed = *tts.Seed
	}
	if v, ok := intField(ch, "seed"); ok {
		seed = v
	}

	steps = 300
	if tts.Steps != nil {
		steps = *tts.Steps
	}
	if v, ok := intField(ch, "steps"); ok {
		steps = v
	}

	timesteps = 10
	if tts.Timesteps != nil {
		timesteps = *tts.Timesteps
	}
	if v, ok := intField(ch, "timesteps"); ok {
		timesteps = v
	}

	cfg = 2.0
	if tts.CFG != nil {
		cfg = *tts.CFG
	}
	if v, ok := floatField(ch, "cfg"); ok {
		cfg = v
	}

	if voice != "" {
		if promptWAV != "" || promptText != "" || refWAV != "" {
			return "", "", "", "", "", "", 0, 0, 0, 0, errors.New("tts voice cannot be combined with prompt_wav, prompt_text, or reference_wav")
		}
		voicesDir := resolveTTSVoicesDir(tts)
		vWAV := filepath.Join(voicesDir, voice+".wav")
		if info, statErr := os.Stat(vWAV); statErr != nil || info.Size() == 0 {
			return "", "", "", "", "", "", 0, 0, 0, 0, fmt.Errorf("tts voice %q not found at %s", voice, vWAV)
		}
		vTXT := filepath.Join(voicesDir, voice+".txt")
		if raw, readErr := os.ReadFile(vTXT); readErr == nil && strings.TrimSpace(string(raw)) != "" {
			promptWAV = vWAV
			promptText = strings.TrimSpace(string(raw))
		} else {
			refWAV = vWAV
		}
	}

	if promptWAV != "" && refWAV != "" {
		return "", "", "", "", "", "", 0, 0, 0, 0, errors.New("tts prompt_wav and reference_wav are mutually exclusive")
	}
	if promptWAV != "" && promptText == "" {
		return "", "", "", "", "", "", 0, 0, 0, 0, errors.New("tts prompt_wav requires prompt_text")
	}
	if promptWAV == "" && promptText != "" {
		return "", "", "", "", "", "", 0, 0, 0, 0, errors.New("tts prompt_text requires prompt_wav")
	}
	if style != "" && promptWAV != "" {
		return "", "", "", "", "", "", 0, 0, 0, 0, errors.New("tts style cannot be combined with continuation cloning (prompt_wav or voice with .txt)")
	}
	if promptWAV != "" {
		if info, statErr := os.Stat(promptWAV); statErr != nil || info.Size() == 0 {
			return "", "", "", "", "", "", 0, 0, 0, 0, fmt.Errorf("tts prompt_wav not found: %s", promptWAV)
		}
	}
	if refWAV != "" {
		if info, statErr := os.Stat(refWAV); statErr != nil || info.Size() == 0 {
			return "", "", "", "", "", "", 0, 0, 0, 0, fmt.Errorf("tts reference_wav not found: %s", refWAV)
		}
	}

	return narration, voice, style, promptWAV, promptText, refWAV, seed, steps, timesteps, cfg, nil
}

func synthesizeChapterLocalTTS(tts *ttsConfig, ch map[string]any, destPath string) error {
	narration, voice, style, promptWAV, promptText, refWAV, seed, steps, timesteps, cfg, err := resolveChapterTTSParams(tts, ch)
	if err != nil {
		return err
	}

	if err := os.MkdirAll(filepath.Dir(destPath), 0o755); err != nil {
		return err
	}

	baseURL := resolveTTSURL(tts)
	healthClient := &http.Client{Timeout: 2 * time.Second}
	serverUp := false
	if res, hErr := healthClient.Get(baseURL + "/health"); hErr == nil {
		_, _ = io.Copy(io.Discard, res.Body)
		_ = res.Body.Close()
		serverUp = res.StatusCode == http.StatusOK
	}

	if serverUp {
		fullInput := narration
		if style != "" {
			fullInput = "(" + style + ")" + narration
		}
		payload := map[string]any{
			"model":               "voxcpm",
			"input":               fullInput,
			"voice":               "default",
			"seed":                seed,
			"max_steps":           steps,
			"cfg_value":           cfg,
			"inference_timesteps": timesteps,
		}
		if promptWAV != "" {
			refBytes, rErr := os.ReadFile(promptWAV)
			if rErr != nil {
				return fmt.Errorf("read prompt_wav %s: %w", promptWAV, rErr)
			}
			payload["reference_audio"] = base64.StdEncoding.EncodeToString(refBytes)
			payload["prompt_text"] = promptText
		} else if refWAV != "" {
			refBytes, rErr := os.ReadFile(refWAV)
			if rErr != nil {
				return fmt.Errorf("read reference_wav %s: %w", refWAV, rErr)
			}
			payload["reference_audio"] = base64.StdEncoding.EncodeToString(refBytes)
		}

		body, mErr := json.Marshal(payload)
		if mErr != nil {
			return mErr
		}
		client := &http.Client{Timeout: 180 * time.Second}
		res, pErr := client.Post(baseURL+"/v1/audio/speech", "application/json", bytes.NewReader(body))
		if pErr != nil {
			return fmt.Errorf("local-tts HTTP request failed: %w", pErr)
		}
		defer res.Body.Close()
		wavBytes, rErr := io.ReadAll(res.Body)
		if rErr != nil {
			return fmt.Errorf("read local-tts HTTP response: %w", rErr)
		}
		if res.StatusCode != http.StatusOK {
			return fmt.Errorf("local-tts HTTP %d: %s", res.StatusCode, strings.TrimSpace(string(wavBytes)))
		}
		if len(wavBytes) < 12 || string(wavBytes[0:4]) != "RIFF" || string(wavBytes[8:12]) != "WAVE" {
			return errors.New("local-tts returned non-WAV payload")
		}
		tmpOut := destPath + ".tmp"
		if err := os.WriteFile(tmpOut, wavBytes, 0o644); err != nil {
			return err
		}
		if err := os.Rename(tmpOut, destPath); err != nil {
			_ = os.Remove(tmpOut)
			return err
		}
		return nil
	}

	// Fallback: invoke local-tts CLI in --oneshot mode when server is not running.
	args := []string{
		"say", "--oneshot",
		"-o", destPath,
		"--seed", strconv.Itoa(seed),
		"--steps", strconv.Itoa(steps),
		"--cfg", strconv.FormatFloat(cfg, 'f', -1, 64),
		"--timesteps", strconv.Itoa(timesteps),
	}
	if style != "" {
		args = append(args, "--style", style)
	}
	if voice != "" {
		args = append(args, "--voice", voice)
	} else if promptWAV != "" {
		args = append(args, "--prompt-wav", promptWAV, "--prompt-text", promptText)
	} else if refWAV != "" {
		args = append(args, "--ref", refWAV)
	}
	args = append(args, "--", narration)

	cmd := exec.Command(localTTSBin(), args...)
	var stderr bytes.Buffer
	cmd.Stderr = &stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("local-tts oneshot failed (%v): %s", err, strings.TrimSpace(stderr.String()))
	}
	return nil
}
