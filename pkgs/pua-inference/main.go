// Authenticated LAN HTTP gateway on workstation in front of local llama-server,
// Qwen3 CPU embeddings, and whisper-cpp voice transcription.
package main

import (
	"bytes"
	"context"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

const (
	limit            = 256 << 10
	localModel       = "local-default"
	defaultListen    = "192.168.10.75:8088"
	defaultChatBase  = "http://127.0.0.1:8080"
	defaultEmbedBase = "http://127.0.0.1:18972"
)

type request struct {
	Audio     []byte `json:",omitempty"`
	Embedding bool
	Payload   json.RawMessage
	Image     []byte `json:",omitempty"`
	Focus     string `json:",omitempty"`
}

// Preserve function calls separately from prose. Only the Rust brokers on maui
// and tala execute tools. The workstation only posts typed messages to the fixed model.
type functionCall struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}
type call struct {
	ID       string       `json:"id"`
	Type     string       `json:"type"`
	Function functionCall `json:"function"`
}
type tool struct {
	Type     string `json:"type"`
	Function struct {
		Name        string          `json:"name"`
		Description string          `json:"description"`
		Parameters  json.RawMessage `json:"parameters"`
	} `json:"function"`
}
type message struct {
	Role    string `json:"role"`
	Content string `json:"content"`
	Calls   []call `json:"tool_calls,omitempty"`
	CallID  string `json:"tool_call_id,omitempty"`
}
type chatTemplateKwargs struct {
	EnableThinking bool `json:"enable_thinking"`
}
type completion struct {
	Model              string              `json:"model"`
	Messages           []message           `json:"messages"`
	Tools              []tool              `json:"tools,omitempty"`
	Temperature        float64             `json:"temperature"`
	Tokens             int                 `json:"max_tokens"`
	Stream             bool                `json:"stream"`
	ChatTemplateKwargs *chatTemplateKwargs `json:"chat_template_kwargs,omitempty"`
}

func validChat(p completion) bool {
	if p.Model != localModel || p.Tokens < 1 || p.Tokens > 1024 ||
		len(p.Messages) < 2 || len(p.Messages) > 48 || len(p.Tools) > 24 ||
		p.Messages[0].Role != "system" || p.Messages[1].Role != "user" {
		return false
	}
	for _, t := range p.Tools {
		if t.Type != "function" || t.Function.Name == "" || !bytes.HasPrefix(t.Function.Parameters, []byte("{")) {
			return false
		}
	}
	pending := map[string]bool{}
	previous := ""
	for i, m := range p.Messages {
		if len(pending) > 0 && m.Role != "tool" || len(m.Calls) > 0 && m.Role != "assistant" || m.CallID != "" && m.Role != "tool" {
			return false
		}
		switch m.Role {
		case "system":
			if i != 0 {
				return false
			}
		case "user":
			if previous != "system" && previous != "assistant" {
				return false
			}
		case "assistant":
			if previous != "user" && previous != "tool" || len(m.Calls) > 6 {
				return false
			}
			for _, c := range m.Calls {
				if c.Type != "function" || c.ID == "" || pending[c.ID] || c.Function.Name == "" {
					return false
				}
				pending[c.ID] = true
			}
		case "tool":
			if !pending[m.CallID] {
				return false
			}
			delete(pending, m.CallID)
		default:
			return false
		}
		previous = m.Role
	}
	return len(pending) == 0 && (previous == "user" || previous == "tool")
}

func validate(q request) (string, any, error) {
	if len(q.Image) > 0 || q.Focus != "" {
		return vision(q)
	}
	if len(q.Payload) > limit {
		return "", nil, errors.New("oversized request")
	}
	if q.Embedding {
		var payload struct {
			Input string `json:"input"`
		}
		if json.Unmarshal(q.Payload, &payload) == nil && len(payload.Input) > 0 && len(payload.Input) <= 4096 {
			return "http://127.0.0.1:18972/v1/embeddings", payload, nil
		}
	} else {
		var p completion
		if json.Unmarshal(q.Payload, &p) == nil && validChat(p) {
			p.Stream = false
			return "http://127.0.0.1:8080/v1/chat/completions", p, nil
		}
	}
	return "", nil, errors.New("invalid request")
}

func infer(c *http.Client, q request) json.RawMessage {
	if len(q.Audio) > 0 {
		if q.Embedding || len(q.Image) > 0 || q.Focus != "" || (len(q.Payload) > 0 && !bytes.Equal(q.Payload, []byte("null"))) {
			return nil
		}
		return voice(context.Background(), q.Audio)
	}
	url, p, e := validate(q)
	if e != nil {
		return nil
	}
	b, e := json.Marshal(p)
	if e != nil {
		return nil
	}
	res, e := c.Post(url, "application/json", bytes.NewReader(b))
	if e != nil {
		return nil
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil
	}
	data, e := io.ReadAll(io.LimitReader(res.Body, limit))
	if e != nil || !json.Valid(data) {
		return nil
	}
	return data
}

func postJSON(ctx context.Context, c *http.Client, endpoint string, payload any) (int, []byte, error) {
	b, err := json.Marshal(payload)
	if err != nil {
		return 0, nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(b))
	if err != nil {
		return 0, nil, err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := c.Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer res.Body.Close()
	data, err := io.ReadAll(io.LimitReader(res.Body, limit))
	if err != nil {
		return 0, nil, err
	}
	if !json.Valid(data) {
		return res.StatusCode, nil, errors.New("invalid upstream json")
	}
	return res.StatusCode, data, nil
}

func newHandler(token, chatBase, embedBase string) http.Handler {
	return newHandlerWithThermal(token, chatBase, embedBase, nil)
}

func newHandlerWithThermal(token, chatBase, embedBase string, thermal *thermalGuard) http.Handler {
	chatBase = strings.TrimRight(chatBase, "/")
	embedBase = strings.TrimRight(embedBase, "/")
	expected := []byte("Bearer " + token)

	noRedirect := func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	chatClient := &http.Client{Transport: &http.Transport{}, Timeout: 60 * time.Second, CheckRedirect: noRedirect}
	embedClient := &http.Client{Transport: &http.Transport{}, Timeout: 10 * time.Second, CheckRedirect: noRedirect}
	healthClient := &http.Client{Transport: &http.Transport{}, Timeout: 2 * time.Second, CheckRedirect: noRedirect}

	slots := make(chan struct{}, 2)
	active := make(chan struct{}, 1)

	acquireGPU := func(ctx context.Context, w http.ResponseWriter) (func(), bool) {
		select {
		case slots <- struct{}{}:
		default:
			w.WriteHeader(http.StatusTooManyRequests)
			return nil, false
		}
		deadline := time.NewTimer(8 * time.Second)
		defer deadline.Stop()
		select {
		case active <- struct{}{}:
			return func() { <-active; <-slots }, true
		case <-deadline.C:
			<-slots
			w.WriteHeader(http.StatusTooManyRequests)
			return nil, false
		case <-ctx.Done():
			<-slots
			return nil, false
		}
	}

	tryAcquireGPU := func() (func(), bool) {
		select {
		case slots <- struct{}{}:
		default:
			return nil, false
		}
		select {
		case active <- struct{}{}:
			return func() { <-active; <-slots }, true
		default:
			<-slots
			return nil, false
		}
	}

	chatIdle := func(ctx context.Context) bool {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, chatBase+"/slots", nil)
		if err != nil {
			return false
		}
		res, err := healthClient.Do(req)
		if err != nil {
			return false
		}
		defer res.Body.Close()
		if res.StatusCode == http.StatusNotFound {
			return true
		}
		if res.StatusCode != http.StatusOK {
			return false
		}
		data, err := io.ReadAll(io.LimitReader(res.Body, 64<<10))
		if err != nil {
			return false
		}
		var state []struct {
			IsProcessing bool `json:"is_processing"`
		}
		if json.Unmarshal(data, &state) != nil {
			return true
		}
		for _, s := range state {
			if s.IsProcessing {
				return false
			}
		}
		return true
	}

	mux := http.NewServeMux()
	mux.HandleFunc("GET /health", func(w http.ResponseWriter, r *http.Request) {
		req, err := http.NewRequestWithContext(r.Context(), http.MethodGet, chatBase+"/health", nil)
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		res, err := healthClient.Do(req)
		if err != nil {
			w.WriteHeader(http.StatusServiceUnavailable)
			return
		}
		defer res.Body.Close()
		data, err := io.ReadAll(io.LimitReader(res.Body, 4096))
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		if ct := res.Header.Get("Content-Type"); ct != "" {
			w.Header().Set("Content-Type", ct)
		}
		w.WriteHeader(res.StatusCode)
		_, _ = w.Write(data)
	})

	mux.HandleFunc("POST /v1/chat/completions", func(w http.ResponseWriter, r *http.Request) {
		b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
		if err != nil || !json.Valid(b) {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var p completion
		if json.Unmarshal(b, &p) != nil || !validChat(p) {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		p.Stream = false
		release, ok := acquireGPU(r.Context(), w)
		if !ok {
			return
		}
		defer release()
		status, data, err := postJSON(r.Context(), chatClient, chatBase+"/v1/chat/completions", p)
		if err == nil && status == http.StatusInternalServerError && bytes.Contains(data, []byte("peg-native")) {
			_, _ = os.Stderr.WriteString("inference-gateway: retrying chat completion after peg-native parse error\n")
			retry := p
			if retry.Temperature < 0.35 {
				retry.Temperature = 0.35
			} else {
				retry.Temperature = 0.5
			}
			status, data, err = postJSON(r.Context(), chatClient, chatBase+"/v1/chat/completions", retry)
			if err == nil && status == http.StatusInternalServerError && bytes.Contains(data, []byte("peg-native")) &&
				len(p.Tools) > 0 && p.Messages[len(p.Messages)-1].Role == "tool" {
				_, _ = os.Stderr.WriteString("inference-gateway: falling back to tool-free chat synthesis after repeated peg-native error\n")
				synth := p
				synth.Tools = nil
				synth.Temperature = 0.2
				status, data, err = postJSON(r.Context(), chatClient, chatBase+"/v1/chat/completions", synth)
			}
		}
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		if status != http.StatusOK {
			w.WriteHeader(status)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(data)
	})

	mux.HandleFunc("POST /v1/embeddings", func(w http.ResponseWriter, r *http.Request) {
		b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
		if err != nil || !json.Valid(b) {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		var payload struct {
			Input string `json:"input"`
		}
		if json.Unmarshal(b, &payload) != nil || len(payload.Input) == 0 || len(payload.Input) > 4096 {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		status, data, err := postJSON(r.Context(), embedClient, embedBase+"/v1/embeddings", payload)
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		if status != http.StatusOK {
			w.WriteHeader(status)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(data)
	})

	mux.HandleFunc("POST /v1/features", func(w http.ResponseWriter, r *http.Request) {
		q, err := readRequest(w, r)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"signature": signature(q.Image)})
	})

	mux.HandleFunc("POST /v1/vision", func(w http.ResponseWriter, r *http.Request) {
		q, err := readRequest(w, r)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		_, payload, err := vision(q)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		release, ok := acquireGPU(r.Context(), w)
		if !ok {
			return
		}
		defer release()
		status, data, err := postJSON(r.Context(), chatClient, chatBase+"/v1/chat/completions", payload)
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		if status != http.StatusOK {
			w.WriteHeader(status)
			return
		}
		var out map[string]any
		if json.Unmarshal(data, &out) == nil && out != nil {
			out["signature"] = signature(q.Image)
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(out)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(data)
	})

	mux.HandleFunc("POST /v1/photo-index", func(w http.ResponseWriter, r *http.Request) {
		raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 18<<20))
		if err != nil || len(raw) == 0 {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if thermal != nil {
			if ok, tempC, peakC, retryAfter := thermal.allow(); !ok {
				w.Header().Set("Retry-After", strconv.Itoa(retryAfter))
				w.Header().Set("X-Inference-Backoff", "thermal")
				if tempC > 0 {
					w.Header().Set("X-Gpu-Temp-C", strconv.Itoa(tempC))
				}
				if peakC > 0 {
					w.Header().Set("X-Gpu-Peak-Temp-C", strconv.Itoa(peakC))
				}
				w.WriteHeader(http.StatusTooManyRequests)
				return
			}
		}
		img, err := previewEdgeSize(raw, indexEdge)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		release, ok := tryAcquireGPU()
		if !ok {
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		if !chatIdle(r.Context()) {
			release()
			w.WriteHeader(http.StatusTooManyRequests)
			return
		}
		status, data, err := postJSON(r.Context(), chatClient, chatBase+"/v1/chat/completions", photoIndexPayload(img))
		release()
		if err != nil {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		if status != http.StatusOK {
			w.WriteHeader(status)
			return
		}
		var reply struct {
			Choices []struct {
				Message struct {
					Content string `json:"content"`
				} `json:"message"`
			} `json:"choices"`
		}
		if json.Unmarshal(data, &reply) != nil || len(reply.Choices) == 0 {
			w.WriteHeader(http.StatusUnprocessableEntity)
			return
		}
		cap, err := parsePhotoCaption(reply.Choices[0].Message.Content)
		if err != nil {
			w.WriteHeader(http.StatusUnprocessableEntity)
			return
		}
		if eStatus, eData, eErr := postJSON(r.Context(), embedClient, embedBase+"/v1/embeddings", map[string]string{"input": cap.SearchText}); eErr == nil && eStatus == http.StatusOK {
			var eReply struct {
				Data []struct {
					Embedding []float32 `json:"embedding"`
				} `json:"data"`
			}
			if json.Unmarshal(eData, &eReply) == nil && len(eReply.Data) > 0 && len(eReply.Data[0].Embedding) == 1024 {
				cap.Embedding = eReply.Data[0].Embedding
			}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(cap)
	})

	mux.HandleFunc("POST /v1/voice", func(w http.ResponseWriter, r *http.Request) {
		raw, err := io.ReadAll(http.MaxBytesReader(w, r.Body, audioLimit))
		if err != nil {
			w.WriteHeader(http.StatusRequestEntityTooLarge)
			return
		}
		if len(raw) == 0 {
			w.WriteHeader(http.StatusUnprocessableEntity)
			return
		}
		text := voice(r.Context(), raw)
		if len(text) == 0 {
			w.WriteHeader(http.StatusUnprocessableEntity)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(text)
	})

	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auth := []byte(r.Header.Get("Authorization"))
		if subtle.ConstantTimeCompare(auth, expected) != 1 {
			w.Header().Set("WWW-Authenticate", `Bearer realm="inference-gateway"`)
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		mux.ServeHTTP(w, r)
	})
}

func serve() error {
	tokenPath := os.Getenv("INFERENCE_TOKEN_FILE")
	if tokenPath == "" {
		return errors.New("INFERENCE_TOKEN_FILE is required")
	}
	rawToken, err := os.ReadFile(tokenPath)
	if err != nil {
		return err
	}
	token := strings.TrimSpace(string(rawToken))
	if len(token) < 32 {
		return errors.New("inference token too short")
	}
	addr := os.Getenv("INFERENCE_LISTEN")
	if addr == "" {
		addr = defaultListen
	}
	chatBase := os.Getenv("INFERENCE_CHAT_URL")
	if chatBase == "" {
		chatBase = defaultChatBase
	}
	embedBase := os.Getenv("INFERENCE_EMBED_URL")
	if embedBase == "" {
		embedBase = defaultEmbedBase
	}
	thermal := newThermalGuardFromEnv()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	thermal.startPoller(ctx, 250*time.Millisecond)
	srv := http.Server{
		Addr:              addr,
		Handler:           newHandlerWithThermal(token, chatBase, embedBase, thermal),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       15 * time.Second,
		WriteTimeout:      90 * time.Second,
		MaxHeaderBytes:    4096,
	}
	return srv.ListenAndServe()
}

func main() {
	if len(os.Args) != 2 || os.Args[1] != "serve" {
		os.Exit(2)
	}
	if err := serve(); err != nil {
		_, _ = os.Stderr.WriteString("inference-gateway: " + err.Error() + "\n")
		os.Exit(1)
	}
}
