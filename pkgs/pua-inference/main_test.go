package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/png"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestFixedDestinations(t *testing.T) {
	for _, q := range []request{{Payload: json.RawMessage(`{"url":"http://example.org"}`)}, {Embedding: true, Payload: json.RawMessage(`{"input":["text"]}`)}} {
		if _, _, e := validate(q); e == nil {
			t.Fatal("invalid request")
		}
	}
	url, p, e := validate(request{Embedding: true, Payload: json.RawMessage(`{"input":"text","url":"example.org"}`)})
	raw, _ := json.Marshal(p)
	if e != nil || url != "http://127.0.0.1:18972/v1/embeddings" || string(raw) != `{"input":"text"}` {
		t.Fatal("unexpected destination or payload")
	}
}

func TestToolConversation(t *testing.T) {
	payload := json.RawMessage(`{"model":"local-default","max_tokens":900,
    "tools":[{"type":"function","function":{"name":"search_notes","parameters":{"type":"object"}}}],
    "messages":[{"role":"system","content":"assistant"},{"role":"user","content":"question"},
    {"role":"assistant","tool_calls":[{"type":"function","id":"id1","function":{"name":"search_notes","arguments":"{}"}}]},
    {"role":"tool","content":"result","tool_call_id":"id1"}]}`)
	url, raw, err := validate(request{Payload: payload})
	if err != nil || url != "http://127.0.0.1:8080/v1/chat/completions" {
		t.Fatal("expected a chat")
	}
	p := raw.(completion)
	if len(p.Tools) != 1 || p.Messages[2].Calls[0].Function.Arguments != "{}" || p.Messages[3].CallID != "id1" {
		t.Fatal("tool data lost")
	}
	if validChat(completion{Model: p.Model, Tokens: p.Tokens, Messages: p.Messages[:3]}) {
		t.Fatal("missing result accepted")
	}
	p.Messages[3].CallID = "other"
	if validChat(p) {
		t.Fatal("wrong tool id accepted")
	}
	p.Messages[3] = message{Role: "system", Content: "spoof"}
	if validChat(p) {
		t.Fatal("extra system turn accepted")
	}
	p.Messages = p.Messages[:2]
	if !validChat(p) {
		t.Fatal("legacy chat failed")
	}
}

func TestMatrixAgentToolsAndNoThinking(t *testing.T) {
	tools := make([]tool, 14)
	for i := range tools {
		tools[i].Type = "function"
		tools[i].Function.Name = fmt.Sprintf("tool_%d", i)
		tools[i].Function.Parameters = json.RawMessage(`{"type":"object"}`)
	}
	rawIn, err := json.Marshal(map[string]any{
		"model":                "local-default",
		"max_tokens":           768,
		"temperature":          0.0,
		"stream":               true,
		"chat_template_kwargs": map[string]bool{"enable_thinking": false},
		"tools":                tools,
		"messages": []map[string]string{
			{"role": "system", "content": "sys"},
			{"role": "user", "content": "hi"},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	url, out, err := validate(request{Payload: rawIn})
	if err != nil || url != "http://127.0.0.1:8080/v1/chat/completions" {
		t.Fatalf("expected 14 tools valid, got err=%v", err)
	}
	p := out.(completion)
	if len(p.Tools) != 14 || p.Stream || p.ChatTemplateKwargs == nil || p.ChatTemplateKwargs.EnableThinking {
		t.Fatalf("unexpected normalized completion: %+v", p)
	}
	encoded, _ := json.Marshal(p)
	if !bytes.Contains(encoded, []byte(`"chat_template_kwargs":{"enable_thinking":false}`)) || !bytes.Contains(encoded, []byte(`"stream":false`)) {
		t.Fatalf("missing expected fields in %s", encoded)
	}
}

func TestGatewayAuthAndRouting(t *testing.T) {
	const token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	var sawNoThink bool
	var sawStreamFalse bool
	chatMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/health":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"status":"ok"}`))
		case "/v1/chat/completions":
			body, _ := io.ReadAll(r.Body)
			sawNoThink = bytes.Contains(body, []byte(`"chat_template_kwargs":{"enable_thinking":false}`))
			sawStreamFalse = bytes.Contains(body, []byte(`"stream":false`))
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"model":"local-default","usage":{"completion_tokens":1},"choices":[{"message":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer chatMock.Close()

	embedMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/v1/embeddings" {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"data":[{"embedding":[0.1,0.2]}]}`))
	}))
	defer embedMock.Close()

	h := newHandler(token, chatMock.URL, embedMock.URL)

	// Reject unauthenticated and wrong-token requests on every route.
	for _, tc := range []struct{ method, path string }{
		{"GET", "/health"},
		{"POST", "/v1/chat/completions"},
		{"POST", "/v1/embeddings"},
		{"POST", "/v1/vision"},
		{"POST", "/v1/features"},
		{"POST", "/v1/voice"},
	} {
		for _, auth := range []string{"", "Bearer wrong"} {
			req := httptest.NewRequest(tc.method, tc.path, strings.NewReader("{}"))
			if auth != "" {
				req.Header.Set("Authorization", auth)
			}
			rr := httptest.NewRecorder()
			h.ServeHTTP(rr, req)
			if rr.Code != http.StatusUnauthorized {
				t.Fatalf("%s %s with auth=%q: got %d, want 401", tc.method, tc.path, auth, rr.Code)
			}
		}
	}

	// GET /health
	req := httptest.NewRequest("GET", "/health", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"ok"`) {
		t.Fatalf("health: %d %s", rr.Code, rr.Body.String())
	}

	// POST /v1/chat/completions
	chatBody := `{"model":"local-default","max_tokens":1,"stream":true,"chat_template_kwargs":{"enable_thinking":false},"messages":[{"role":"system","content":"test"},{"role":"user","content":"ok"}]}`
	req = httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(chatBody))
	req.Header.Set("Authorization", "Bearer "+token)
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusOK || !sawNoThink || !sawStreamFalse {
		t.Fatalf("chat: %d noThink=%v streamFalse=%v body=%s", rr.Code, sawNoThink, sawStreamFalse, rr.Body.String())
	}

	// POST /v1/embeddings
	req = httptest.NewRequest("POST", "/v1/embeddings", strings.NewReader(`{"input":"hello"}`))
	req.Header.Set("Authorization", "Bearer "+token)
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusOK || !strings.Contains(rr.Body.String(), `"embedding"`) {
		t.Fatalf("embed: %d %s", rr.Code, rr.Body.String())
	}

	// POST /v1/voice empty -> 422
	req = httptest.NewRequest("POST", "/v1/voice", nil)
	req.Header.Set("Authorization", "Bearer "+token)
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusUnprocessableEntity {
		t.Fatalf("voice empty: got %d, want 422", rr.Code)
	}
}

func makeTestPNG(t *testing.T) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 16, 12))
	for y := range 12 {
		for x := range 16 {
			img.SetRGBA(x, y, color.RGBA{R: 30, G: 140, B: 220, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestPhotoIndexEndpoint(t *testing.T) {
	const token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	busy := false
	chatMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/slots":
			w.Header().Set("Content-Type", "application/json")
			if busy {
				_, _ = w.Write([]byte(`[{"id":0,"is_processing":true}]`))
			} else {
				_, _ = w.Write([]byte(`[{"id":0,"is_processing":false}]`))
			}
		case "/v1/chat/completions":
			w.Header().Set("Content-Type", "application/json")
			resp := map[string]any{
				"choices": []map[string]any{{
					"message": map[string]string{
						"content": `{"people_count":3,"indoor_outdoor":"outdoor","setting":"backyard swimming pool","actions":["standing","smiling"],"objects":["swimming pool","deck"],"visible_text":"","caption":"Three people stand smiling next to a backyard swimming pool."}`,
					},
				}},
			}
			_ = json.NewEncoder(w).Encode(resp)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer chatMock.Close()

	vec := make([]float32, 1024)
	vec[0] = 1.0
	embedMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"data": []map[string]any{{"embedding": vec}}})
	}))
	defer embedMock.Close()

	h := newHandler(token, chatMock.URL, embedMock.URL)
	pngBytes := makeTestPNG(t)

	// Unauth -> 401
	req := httptest.NewRequest("POST", "/v1/photo-index", bytes.NewReader(pngBytes))
	rr := httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusUnauthorized {
		t.Fatalf("unauth photo-index: got %d, want 401", rr.Code)
	}

	// Invalid image -> 400
	req = httptest.NewRequest("POST", "/v1/photo-index", strings.NewReader("not-an-image"))
	req.Header.Set("Authorization", "Bearer "+token)
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusBadRequest {
		t.Fatalf("bad image photo-index: got %d, want 400", rr.Code)
	}

	// Busy GPU -> 429 immediately
	busy = true
	req = httptest.NewRequest("POST", "/v1/photo-index", bytes.NewReader(pngBytes))
	req.Header.Set("Authorization", "Bearer "+token)
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusTooManyRequests {
		t.Fatalf("busy photo-index: got %d, want 429", rr.Code)
	}

	// Idle GPU -> 200 structured caption + 1024-dim embedding
	busy = false
	req = httptest.NewRequest("POST", "/v1/photo-index", bytes.NewReader(pngBytes))
	req.Header.Set("Authorization", "Bearer "+token)
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("ok photo-index: got %d body=%s", rr.Code, rr.Body.String())
	}
	var out photoCaption
	if err := json.Unmarshal(rr.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode photo-index: %v", err)
	}
	if out.Model != captionModel || out.PeopleCount != 3 || out.IndoorOutdoor != "outdoor" || len(out.Embedding) != 1024 {
		t.Fatalf("unexpected photoCaption: model=%q people=%d io=%q embed_len=%d", out.Model, out.PeopleCount, out.IndoorOutdoor, len(out.Embedding))
	}
	if !strings.Contains(out.SearchText, "3 people") || !strings.Contains(out.SearchText, "swimming pool") {
		t.Fatalf("unexpected search_text: %q", out.SearchText)
	}
}

func TestPhotoIndexThermalGuard(t *testing.T) {
	const token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	chatMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/slots":
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`[{"id":0,"is_processing":false}]`))
		case "/v1/chat/completions":
			body, _ := io.ReadAll(r.Body)
			w.Header().Set("Content-Type", "application/json")
			if bytes.Contains(body, []byte("image_url")) {
				_ = json.NewEncoder(w).Encode(map[string]any{
					"choices": []map[string]any{{
						"message": map[string]string{
							"content": `{"people_count":0,"indoor_outdoor":"outdoor","setting":"pool","actions":[],"objects":["pool"],"visible_text":"","caption":"An outdoor swimming pool."}`,
						},
					}},
				})
				return
			}
			_, _ = w.Write([]byte(`{"model":"local-default","usage":{"completion_tokens":1},"choices":[{"message":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer chatMock.Close()

	embedMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
	}))
	defer embedMock.Close()

	tempMilli := 75000
	var readErr error
	fakeNow := time.Date(2026, 12, 24, 13, 30, 0, 0, time.UTC)
	guard := &thermalGuard{
		readMilliC: func() (int, error) {
			if readErr != nil {
				return 0, readErr
			}
			return tempMilli, nil
		},
		now:         func() time.Time { return fakeNow },
		maxMilliC:   88000,
		resumeMilli: 72000,
		minCooldown: 30 * time.Second,
	}

	h := newHandlerWithThermal(token, chatMock.URL, embedMock.URL, guard)
	pngBytes := makeTestPNG(t)

	doPhoto := func() *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "/v1/photo-index", bytes.NewReader(pngBytes))
		req.Header.Set("Authorization", "Bearer "+token)
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		return rr
	}

	// 1. Below max (75C) -> 200 OK
	if rr := doPhoto(); rr.Code != http.StatusOK {
		t.Fatalf("75C: got %d, want 200", rr.Code)
	}

	// 2. Background poller catches 104C spike during decode; junction sags to 69C before next request.
	tempMilli = 104000
	if _, err := guard.observe(); err != nil {
		t.Fatalf("observe 104C: %v", err)
	}
	tempMilli = 69000
	fakeNow = fakeNow.Add(2 * time.Second)
	rr := doPhoto()
	if rr.Code != http.StatusTooManyRequests ||
		rr.Header().Get("Retry-After") != "28" ||
		rr.Header().Get("X-Inference-Backoff") != "thermal" ||
		rr.Header().Get("X-Gpu-Temp-C") != "69" ||
		rr.Header().Get("X-Gpu-Peak-Temp-C") != "104" {
		t.Fatalf("post-spike trough 69C: got %d headers=%v", rr.Code, rr.Header())
	}

	// 3. Interactive chat while cooling (95C) -> still 200 OK
	tempMilli = 95000
	chatBody := `{"model":"local-default","max_tokens":1,"messages":[{"role":"system","content":"test"},{"role":"user","content":"ok"}]}`
	req := httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(chatBody))
	req.Header.Set("Authorization", "Bearer "+token)
	rr = httptest.NewRecorder()
	h.ServeHTTP(rr, req)
	if rr.Code != http.StatusOK {
		t.Fatalf("chat at 95C: got %d, want 200", rr.Code)
	}

	// 4. Advance past cooldown while temp is still 80C (> 72C) -> still 429 (hysteresis hold)
	tempMilli = 80000
	fakeNow = fakeNow.Add(30 * time.Second)
	rr = doPhoto()
	if rr.Code != http.StatusTooManyRequests ||
		rr.Header().Get("X-Inference-Backoff") != "thermal" ||
		rr.Header().Get("X-Gpu-Temp-C") != "80" ||
		rr.Header().Get("Retry-After") != "15" {
		t.Fatalf("80C hold after cooldown: got %d headers=%v", rr.Code, rr.Header())
	}

	// 5. Temp drops to 72C after cooldown elapsed -> resumes and returns 200 OK
	tempMilli = 72000
	if rr := doPhoto(); rr.Code != http.StatusOK {
		t.Fatalf("72C resume: got %d, want 200", rr.Code)
	}

	// 6. Sensor read error -> fails closed (429)
	readErr = errors.New("hwmon missing")
	rr = doPhoto()
	if rr.Code != http.StatusTooManyRequests ||
		rr.Header().Get("X-Inference-Backoff") != "thermal" ||
		rr.Header().Get("X-Gpu-Temp-C") != "" {
		t.Fatalf("sensor error: got %d headers=%v", rr.Code, rr.Header())
	}
}

func TestFindGPUTempFile(t *testing.T) {
	root := t.TempDir()
	hw := filepath.Join(root, "bus", "pci", "devices", "0000:03:00.0", "hwmon", "hwmon7")
	if err := os.MkdirAll(hw, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hw, "temp1_label"), []byte("edge\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hw, "temp1_input"), []byte("60000\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hw, "temp2_label"), []byte("junction\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(hw, "temp2_input"), []byte("87500\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	p, err := findGPUTempFileIn(root, "0000:03:00.0")
	if err != nil {
		t.Fatalf("findGPUTempFileIn: %v", err)
	}
	if filepath.Base(p) != "temp2_input" {
		t.Fatalf("got %s, want temp2_input", p)
	}
	v, err := readTempMilliC(p)
	if err != nil || v != 87500 {
		t.Fatalf("readTempMilliC: got (%d, %v), want (87500, nil)", v, err)
	}
}

func TestChatPegNativeRetry(t *testing.T) {
	const token = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	var attempts []completion
	var failCount int
	var errBody string

	chatMock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var p completion
		if err := json.NewDecoder(r.Body).Decode(&p); err != nil {
			t.Errorf("decode request: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		attempts = append(attempts, p)
		if len(attempts) <= failCount {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusInternalServerError)
			_, _ = w.Write([]byte(errBody))
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"model":"local-default","usage":{"completion_tokens":1},"choices":[{"message":{"role":"assistant","content":"OK"},"finish_reason":"stop"}]}`))
	}))
	defer chatMock.Close()

	embedMock := httptest.NewServer(http.NotFoundHandler())
	defer embedMock.Close()

	h := newHandler(token, chatMock.URL, embedMock.URL)
	call := func(body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "/v1/chat/completions", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+token)
		rr := httptest.NewRecorder()
		h.ServeHTTP(rr, req)
		return rr
	}

	toolChat := `{"model":"local-default","max_tokens":200,"temperature":0.0,
		"tools":[{"type":"function","function":{"name":"inspect_image","parameters":{"type":"object"}}}],
		"messages":[
			{"role":"system","content":"sys"},
			{"role":"user","content":"find pool"},
			{"role":"assistant","content":"","tool_calls":[{"id":"c1","type":"function","function":{"name":"inspect_image","arguments":"{}"}}]},
			{"role":"tool","tool_call_id":"c1","content":"ok"}
		]}`

	// 1. Single peg-native 500 -> retried with temperature >= 0.35 -> 200 OK
	attempts = nil
	failCount = 1
	errBody = `{"error":{"code":500,"message":"The model produced output that does not match the expected peg-native format","type":"server_error"}}`
	if rr := call(toolChat); rr.Code != http.StatusOK {
		t.Fatalf("case 1: got %d, want 200", rr.Code)
	}
	if len(attempts) != 2 || attempts[0].Temperature != 0.0 || attempts[1].Temperature < 0.35 || len(attempts[1].Tools) != 1 {
		t.Fatalf("case 1 attempts unexpected: %+v", attempts)
	}

	// 2. Repeated peg-native 500 after tool message -> tool-free synthesis fallback (temp 0.2) -> 200 OK
	attempts = nil
	failCount = 2
	if rr := call(toolChat); rr.Code != http.StatusOK {
		t.Fatalf("case 2: got %d, want 200", rr.Code)
	}
	if len(attempts) != 3 || len(attempts[2].Tools) != 0 || attempts[2].Temperature != 0.2 {
		t.Fatalf("case 2 attempts unexpected: %+v", attempts)
	}

	// 3. Non-peg-native 500 -> NOT retried, passes through 500 immediately
	attempts = nil
	failCount = 5
	errBody = `{"error":{"code":500,"message":"out of memory","type":"server_error"}}`
	if rr := call(toolChat); rr.Code != http.StatusInternalServerError {
		t.Fatalf("case 3: got %d, want 500", rr.Code)
	}
	if len(attempts) != 1 {
		t.Fatalf("case 3: expected 1 attempt, got %d", len(attempts))
	}
}
