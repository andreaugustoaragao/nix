package main

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	_ "image/png"
	"io"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	defaultSystemOneURL  = "http://127.0.0.1:8090/v1/systemone"
	defaultCLITimeout    = 15 * time.Second
	defaultHookTimeout   = 2000 * time.Millisecond
	defaultMCPTimeout    = 30 * time.Second
	defaultModel         = "d1-2b"
	maxImageBytes        = 16 << 20 // 16 MiB
	maxInputFileBytes    = 4 << 20  // 4 MiB
	maxDebounceFileBytes = 1 << 20  // 1 MiB
	maxHTTPResponseBytes = 16 << 20 // 16 MiB
)

type EncodedImage struct {
	DataURL string
	Format  string
	Width   int
	Height  int
	HasDims bool
}

type SystemOneRequest struct {
	Model     string         `json:"model"`
	State     any            `json:"state"`
	Questions map[string]any `json:"questions"`
	Files     []string       `json:"files,omitempty"`
}

type SystemOneUsage struct {
	InputTokens  float64  `json:"input_tokens"`
	OutputTokens float64  `json:"output_tokens"`
	Cost         *float64 `json:"cost,omitempty"`
}

type BoxCoords struct {
	Top    float64 `json:"top"`
	Bottom float64 `json:"bottom"`
	Left   float64 `json:"left"`
	Right  float64 `json:"right"`
}

type Answer struct {
	Type          string             `json:"type"`
	Choice        string             `json:"choice,omitempty"`
	Choices       []string           `json:"choices,omitempty"`
	Probabilities map[string]float64 `json:"probabilities,omitempty"`
	Noul          *float64           `json:"noul,omitempty"`
	Score         *float64           `json:"score,omitempty"`
	Number        *float64           `json:"number,omitempty"`
	Box           *BoxCoords         `json:"box,omitempty"`
	Found         *float64           `json:"found,omitempty"`
	Confidence    *float64           `json:"confidence,omitempty"`
}

type SystemOneResponse struct {
	Model   string            `json:"model,omitempty"`
	Answers map[string]Answer `json:"answers"`
	Usage   *SystemOneUsage   `json:"usage,omitempty"`
}

func (r *SystemOneResponse) ChoiceAnswer(key string) (choice string, prob float64, ok bool) {
	if r == nil || r.Answers == nil {
		return "", 0, false
	}
	ans, exists := r.Answers[key]
	if !exists || ans.Choice == "" {
		return "", 0, false
	}
	if ans.Probabilities != nil {
		prob = ans.Probabilities[ans.Choice]
	}
	return ans.Choice, prob, true
}

func (r *SystemOneResponse) MultiChoiceAnswer(key string) (choices []string, probs map[string]float64, ok bool) {
	if r == nil || r.Answers == nil {
		return nil, nil, false
	}
	ans, exists := r.Answers[key]
	if !exists {
		return nil, nil, false
	}
	if ans.Choices == nil && ans.Probabilities == nil {
		return nil, nil, false
	}
	return ans.Choices, ans.Probabilities, true
}

func (r *SystemOneResponse) NoulAnswer(key string) (float64, bool) {
	if r == nil || r.Answers == nil {
		return 0, false
	}
	ans, exists := r.Answers[key]
	if !exists || ans.Noul == nil {
		return 0, false
	}
	return *ans.Noul, true
}

func (r *SystemOneResponse) ScoreAnswer(key string) (float64, bool) {
	if r == nil || r.Answers == nil {
		return 0, false
	}
	ans, exists := r.Answers[key]
	if !exists || ans.Score == nil {
		return 0, false
	}
	return *ans.Score, true
}

func (r *SystemOneResponse) NumberAnswer(key string) (float64, bool) {
	if r == nil || r.Answers == nil {
		return 0, false
	}
	ans, exists := r.Answers[key]
	if !exists || ans.Number == nil {
		return 0, false
	}
	return *ans.Number, true
}

func (r *SystemOneResponse) BoxAnswer(key string) (box BoxCoords, found float64, confidence float64, ok bool) {
	if r == nil || r.Answers == nil {
		return BoxCoords{}, 0, 0, false
	}
	ans, exists := r.Answers[key]
	if !exists {
		return BoxCoords{}, 0, 0, false
	}
	if ans.Box != nil {
		box = *ans.Box
	}
	if ans.Found != nil {
		found = *ans.Found
	}
	if ans.Confidence != nil {
		confidence = *ans.Confidence
	}
	return box, found, confidence, true
}

type Client struct {
	endpoint   string
	healthURL  string
	httpClient *http.Client
}

func resolveEndpoint(flagURL string) string {
	raw := strings.TrimSpace(flagURL)
	if raw == "" {
		raw = strings.TrimSpace(os.Getenv("LOCAL_DECISION_URL"))
	}
	if raw == "" {
		raw = defaultSystemOneURL
	}
	u, err := url.Parse(raw)
	if err != nil || u.Scheme == "" || u.Host == "" {
		return strings.TrimRight(raw, "/")
	}
	if u.Path == "" || u.Path == "/" {
		u.Path = "/v1/systemone"
	} else {
		u.Path = strings.TrimRight(u.Path, "/")
	}
	return u.String()
}

func deriveHealthURL(endpoint string) (string, error) {
	u, err := url.Parse(endpoint)
	if err != nil {
		return "", fmt.Errorf("invalid endpoint URL %q: %w", endpoint, err)
	}
	if u.Scheme == "" || u.Host == "" {
		return "", fmt.Errorf("endpoint URL %q must include scheme and host", endpoint)
	}
	return (&url.URL{
		Scheme: u.Scheme,
		Host:   u.Host,
		Path:   "/health",
	}).String(), nil
}

func hookTimeout() time.Duration {
	raw := strings.TrimSpace(os.Getenv("LOCAL_DECISION_HOOK_TIMEOUT_MS"))
	if raw == "" {
		return defaultHookTimeout
	}
	ms, err := strconv.Atoi(raw)
	if err != nil || ms <= 0 {
		return defaultHookTimeout
	}
	return time.Duration(ms) * time.Millisecond
}

func NewClient(rawURL string, timeout time.Duration) (*Client, error) {
	endpoint := resolveEndpoint(rawURL)
	healthURL, err := deriveHealthURL(endpoint)
	if err != nil {
		return nil, err
	}
	if timeout <= 0 {
		timeout = defaultCLITimeout
	}
	return &Client{
		endpoint:  endpoint,
		healthURL: healthURL,
		httpClient: &http.Client{
			Timeout: timeout,
		},
	}, nil
}

func (c *Client) Health(ctx context.Context) ([]byte, int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.healthURL, nil)
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Accept", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxHTTPResponseBytes))
	if err != nil {
		return nil, resp.StatusCode, err
	}
	return body, resp.StatusCode, nil
}

func (c *Client) QueryRaw(ctx context.Context, payload SystemOneRequest) ([]byte, int, error) {
	if strings.TrimSpace(payload.Model) == "" {
		payload.Model = defaultModel
	}
	encoded, err := json.Marshal(payload)
	if err != nil {
		return nil, 0, fmt.Errorf("encode request: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint, bytes.NewReader(encoded))
	if err != nil {
		return nil, 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()

	body, err := io.ReadAll(io.LimitReader(resp.Body, maxHTTPResponseBytes))
	if err != nil {
		return nil, resp.StatusCode, err
	}
	return body, resp.StatusCode, nil
}

func (c *Client) Query(ctx context.Context, payload SystemOneRequest) (*SystemOneResponse, []byte, error) {
	body, status, err := c.QueryRaw(ctx, payload)
	if err != nil {
		return nil, body, err
	}
	if status < 200 || status >= 300 {
		msg := strings.TrimSpace(string(body))
		if msg == "" {
			msg = http.StatusText(status)
		}
		return nil, body, fmt.Errorf("systemone HTTP %d: %s", status, msg)
	}
	var parsed SystemOneResponse
	if err := json.Unmarshal(body, &parsed); err != nil {
		return nil, body, fmt.Errorf("decode systemone response: %w", err)
	}
	if parsed.Answers == nil {
		return nil, body, fmt.Errorf("systemone response missing \"answers\" object")
	}
	return &parsed, body, nil
}

func detectImageFormat(data []byte) (string, bool) {
	if len(data) >= 12 && string(data[0:4]) == "RIFF" && string(data[8:12]) == "WEBP" {
		return "webp", true
	}
	ct := http.DetectContentType(data)
	switch ct {
	case "image/png":
		return "png", true
	case "image/jpeg":
		return "jpeg", true
	case "image/gif":
		return "gif", true
	case "image/webp":
		return "webp", true
	default:
		return "", false
	}
}

func openRegularFileReadOnly(path string) (*os.File, os.FileInfo, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, nil, err
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	if !info.Mode().IsRegular() {
		_ = f.Close()
		return nil, nil, fmt.Errorf("%q is not a regular file", path)
	}
	return f, info, nil
}

func readRegularFileBounded(path string, maxBytes int64) ([]byte, error) {
	f, info, err := openRegularFileReadOnly(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()

	if info.Size() > maxBytes {
		return nil, fmt.Errorf("%q exceeds %d byte limit", path, maxBytes)
	}
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("%q exceeds %d byte limit", path, maxBytes)
	}
	return data, nil
}

func loadAndEncodeImage(path string) (EncodedImage, error) {
	path = strings.TrimSpace(path)
	if path == "" {
		return EncodedImage{}, fmt.Errorf("image path must not be empty")
	}

	data, err := readRegularFileBounded(path, maxImageBytes)
	if err != nil {
		if strings.Contains(err.Error(), "byte limit") {
			return EncodedImage{}, fmt.Errorf("image %q exceeds 16 MiB limit", path)
		}
		return EncodedImage{}, fmt.Errorf("read image %q: %w", path, err)
	}
	if len(data) == 0 {
		return EncodedImage{}, fmt.Errorf("image %q is empty", path)
	}

	format, ok := detectImageFormat(data)
	if !ok {
		return EncodedImage{}, fmt.Errorf("image %q has unsupported format (allowed: PNG, JPEG, WebP, GIF)", path)
	}

	out := EncodedImage{
		DataURL: "data:image/" + format + ";base64," + base64.StdEncoding.EncodeToString(data),
		Format:  format,
	}
	if cfg, _, err := image.DecodeConfig(bytes.NewReader(data)); err == nil {
		out.Width = cfg.Width
		out.Height = cfg.Height
		out.HasDims = true
	}
	return out, nil
}
