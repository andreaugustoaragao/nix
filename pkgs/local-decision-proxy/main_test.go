package main

import (
	"bytes"
	"context"
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type recordedReq struct {
	path string
	body map[string]any
}

type mockBackend struct {
	server    *httptest.Server
	mu        sync.Mutex
	calls     []recordedReq
	respondFn func(req map[string]any) (int, any)
	healthy   atomic.Bool
}

func newMockBackend(t *testing.T, respondFn func(req map[string]any) (int, any)) *mockBackend {
	t.Helper()
	mb := &mockBackend{respondFn: respondFn}
	mb.healthy.Store(true)
	mb.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/health" {
			if mb.healthy.Load() {
				w.Header().Set("Content-Type", "application/json")
				_, _ = w.Write([]byte(`{"status":"ok"}`))
			} else {
				w.WriteHeader(http.StatusServiceUnavailable)
				_, _ = w.Write([]byte(`{"status":"down"}`))
			}
			return
		}
		var body map[string]any
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			t.Errorf("mock backend failed to decode body: %v", err)
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		mb.mu.Lock()
		mb.calls = append(mb.calls, recordedReq{path: r.URL.Path, body: body})
		mb.mu.Unlock()
		status, payload := mb.respondFn(body)
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(payload)
	}))
	t.Cleanup(mb.server.Close)
	return mb
}

func (mb *mockBackend) getCalls() []recordedReq {
	mb.mu.Lock()
	defer mb.mu.Unlock()
	out := make([]recordedReq, len(mb.calls))
	copy(out, mb.calls)
	return out
}

func postSystemOne(t *testing.T, h http.Handler, payload any) *httptest.ResponseRecorder {
	t.Helper()
	raw, err := json.Marshal(payload)
	if err != nil {
		t.Fatalf("marshal request: %v", err)
	}
	req := httptest.NewRequest(http.MethodPost, "/v1/systemone", bytes.NewReader(raw))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("TypeSafe-Danger-Zone-Images", "true")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	return rec
}

func decodeJSON(t *testing.T, rec *httptest.ResponseRecorder) map[string]any {
	t.Helper()
	var out map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode response (%s): %v", rec.Body.String(), err)
	}
	return out
}

func TestSingleBackendTextRouting(t *testing.T) {
	backend := newMockBackend(t, func(req map[string]any) (int, any) {
		return http.StatusOK, map[string]any{
			"model": "d1-2b",
			"answers": map[string]any{
				"q1": map[string]any{"type": "choice", "choice": "yes"},
				"q2": map[string]any{"type": "score", "score": 1.0},
				"q3": map[string]any{"type": "noul", "noul": 0.9},
			},
			"usage": map[string]any{"input_tokens": 42, "output_tokens": 0},
		}
	})

	h := newHandler(backend.server.URL, nil)
	rec := postSystemOne(t, h, map[string]any{
		"model": "d1-2b",
		"state": "The sky is clear.",
		"questions": map[string]any{
			"q1": map[string]any{"type": "choice", "instructions": "Clear?", "criteria": map[string]any{"yes": "y", "no": "n"}},
			"q2": map[string]any{"type": "score", "instructions": "Brightness", "criteria": []string{"dark", "bright"}},
			"q3": map[string]any{"type": "noul", "instructions": "Is it sunny?"},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	calls := backend.getCalls()
	if len(calls) != 1 {
		t.Fatalf("expected 1 backend call, got %d", len(calls))
	}
	if calls[0].body["model"] != "d1-2b" {
		t.Fatalf("expected forwarded model d1-2b, got %v", calls[0].body["model"])
	}
	out := decodeJSON(t, rec)
	if out["model"] != "d1-2b" {
		t.Fatalf("expected model d1-2b, got %v", out["model"])
	}
	answers := out["answers"].(map[string]any)
	if len(answers) != 3 {
		t.Fatalf("expected 3 answers, got %d", len(answers))
	}
}

func TestTypeSafeAnonymousImageStateCleanup(t *testing.T) {
	tests := []struct {
		name      string
		state     any
		wantState any
		wantFiles []string
	}{
		{
			name: "object with __omp_judgment_images",
			state: map[string]any{
				"text":                  "check color",
				"__omp_judgment_images": []any{"uuid-2", "uuid-1"},
			},
			wantState: map[string]any{"text": "check color"},
			wantFiles: []string{
				"data:image/jpeg;base64,BBB",
				"data:image/png;base64,AAA",
			},
		},
		{
			name: "object with suffixed __omp_judgment_images_1",
			state: map[string]any{
				"__omp_judgment_images":   "user value kept",
				"__omp_judgment_images_1": []any{"uuid-1"},
			},
			wantState: map[string]any{"__omp_judgment_images": "user value kept"},
			wantFiles: []string{
				"data:image/png;base64,AAA",
				"data:image/jpeg;base64,BBB",
			},
		},
		{
			name:      "wrapped string [state, uuid]",
			state:     []any{"locate the square", "uuid-1"},
			wantState: "locate the square",
			wantFiles: []string{
				"data:image/png;base64,AAA",
				"data:image/jpeg;base64,BBB",
			},
		},
		{
			name:      "array with multiple remaining entries",
			state:     []any{"first", "uuid-2", "second", "uuid-1"},
			wantState: []any{"first", "second"},
			wantFiles: []string{
				"data:image/jpeg;base64,BBB",
				"data:image/png;base64,AAA",
			},
		},
		{
			name:      "array containing only uuids becomes empty string",
			state:     []any{"uuid-1", "uuid-2"},
			wantState: "",
			wantFiles: []string{
				"data:image/png;base64,AAA",
				"data:image/jpeg;base64,BBB",
			},
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			backend := newMockBackend(t, func(req map[string]any) (int, any) {
				return http.StatusOK, map[string]any{
					"model":   "d1-2b",
					"answers": map[string]any{"q": map[string]any{"type": "noul", "noul": 1.0}},
				}
			})
			h := newHandler(backend.server.URL, nil)
			rec := postSystemOne(t, h, map[string]any{
				"model": "d1-2b",
				"state": tc.state,
				"assets": map[string]any{
					"uuid-1": map[string]any{"type": "image", "format": "png", "data_base64": "AAA"},
					"uuid-2": map[string]any{"type": "image", "format": "jpg", "data_base64": "BBB"},
				},
				"questions": map[string]any{
					"q": map[string]any{"type": "noul", "instructions": "Red?"},
				},
			})
			if rec.Code != http.StatusOK {
				t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
			}
			got := backend.getCalls()[0].body
			if _, exists := got["assets"]; exists {
				t.Fatalf("assets must be stripped before forwarding, got %v", got["assets"])
			}
			if !reflect.DeepEqual(got["state"], tc.wantState) {
				t.Fatalf("state mismatch:\n got: %#v\nwant: %#v", got["state"], tc.wantState)
			}
			gotFilesRaw := got["files"].([]any)
			gotFiles := make([]string, len(gotFilesRaw))
			for i, f := range gotFilesRaw {
				gotFiles[i] = f.(string)
			}
			if !reflect.DeepEqual(gotFiles, tc.wantFiles) {
				t.Fatalf("files mismatch:\n got: %#v\nwant: %#v", gotFiles, tc.wantFiles)
			}
		})
	}
}

func TestNamedImageAssetsPreserveProseAndOrder(t *testing.T) {
	backend := newMockBackend(t, func(req map[string]any) (int, any) {
		return http.StatusOK, map[string]any{
			"model":   "d1-2b",
			"answers": map[string]any{"q": map[string]any{"type": "noul", "noul": 0.8}},
		}
	})
	h := newHandler(backend.server.URL, nil)
	rec := postSystemOne(t, h, map[string]any{
		"model": "d1-2b",
		"state": "Compare img_after with img_before carefully.",
		"assets": map[string]any{
			"img_before": map[string]any{"type": "image", "format": "png", "data_base64": "BEFORE"},
			"img_after":  map[string]any{"type": "image", "format": "jpeg", "data_base64": "AFTER"},
		},
		"questions": map[string]any{
			"q": map[string]any{"type": "noul", "instructions": "Did it change?"},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	got := backend.getCalls()[0].body
	if got["state"] != "Compare img_after with img_before carefully." {
		t.Fatalf("prose state must remain intact, got %#v", got["state"])
	}
	files := got["files"].([]any)
	want := []any{"data:image/jpeg;base64,AFTER", "data:image/png;base64,BEFORE"}
	if !reflect.DeepEqual(files, want) {
		t.Fatalf("expected order %#v, got %#v", want, files)
	}
}

func TestDirectFilesPassthroughWithoutAssets(t *testing.T) {
	backend := newMockBackend(t, func(req map[string]any) (int, any) {
		return http.StatusOK, map[string]any{
			"model":   "d1-2b",
			"answers": map[string]any{"q": map[string]any{"type": "noul", "noul": 0.5}},
		}
	})
	h := newHandler(backend.server.URL, nil)
	rec := postSystemOne(t, h, map[string]any{
		"state":  "look",
		"files":  []string{"data:image/png;base64,FILE1"},
		"images": []string{"data:image/png;base64,IMG1"},
		"questions": map[string]any{
			"q": map[string]any{"type": "noul", "instructions": "ok?"},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	got := backend.getCalls()[0].body
	if !reflect.DeepEqual(got["files"], []any{"data:image/png;base64,FILE1"}) {
		t.Fatalf("unexpected files: %#v", got["files"])
	}
	if !reflect.DeepEqual(got["images"], []any{"data:image/png;base64,IMG1"}) {
		t.Fatalf("unexpected images: %#v", got["images"])
	}
}

func TestSingleBackendTypedQuestions(t *testing.T) {
	backend := newMockBackend(t, func(req map[string]any) (int, any) {
		return http.StatusOK, map[string]any{
			"model": "d1-2b",
			"answers": map[string]any{
				"b":  map[string]any{"type": "box", "box": map[string]any{"top": 0.1, "bottom": 0.4, "left": 0.1, "right": 0.4}, "found": 0.9, "confidence": 0.8},
				"bs": map[string]any{"type": "boxes", "boxes": []any{}, "count": 0},
				"n":  map[string]any{"type": "number", "number": 3.0},
				"m":  map[string]any{"type": "choice", "choices": []string{"a"}},
			},
			"usage": map[string]any{"input_tokens": 100, "output_tokens": 0},
		}
	})
	h := newHandler(backend.server.URL, nil)
	rec := postSystemOne(t, h, map[string]any{
		"model": "d1-2b",
		"state": []any{"find objects", "u1"},
		"assets": map[string]any{
			"u1": map[string]any{"type": "image", "format": "png", "data_base64": "PNGDATA"},
		},
		"questions": map[string]any{
			"b":  map[string]any{"type": "box", "instructions": "red square"},
			"bs": map[string]any{"type": "boxes", "instructions": "all squares"},
			"n":  map[string]any{"type": "number", "instructions": "count", "range": []int{0, 10}},
			"m":  map[string]any{"type": "choice", "multiple": true, "instructions": "tags", "criteria": map[string]any{"a": "a", "b": "b"}},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	calls := backend.getCalls()
	if len(calls) != 1 {
		t.Fatalf("expected 1 backend call, got %d", len(calls))
	}
	if calls[0].body["state"] != "find objects" {
		t.Fatalf("expected stripped state, got %#v", calls[0].body["state"])
	}
	if !reflect.DeepEqual(calls[0].body["files"], []any{"data:image/png;base64,PNGDATA"}) {
		t.Fatalf("unexpected files: %#v", calls[0].body["files"])
	}
}

func TestSingleBackendMixedRequestPreservesOptionsAndCoercesNullState(t *testing.T) {
	backend := newMockBackend(t, func(req map[string]any) (int, any) {
		if req["state"] != "" {
			t.Errorf("expected null state coerced to empty string, got %#v", req["state"])
		}
		if req["score_readout"] != "mean" {
			t.Errorf("expected score_readout=mean preserved, got %#v", req["score_readout"])
		}
		if req["abstain_below"] != 0.2 {
			t.Errorf("expected abstain_below=0.2 preserved, got %#v", req["abstain_below"])
		}
		if req["set_size"] != float64(4) {
			t.Errorf("expected set_size=4 preserved, got %#v", req["set_size"])
		}
		qs := req["questions"].(map[string]any)
		if len(qs) != 2 || qs["target"] == nil || qs["where"] == nil {
			t.Errorf("expected both target and where sent in single request, got %#v", qs)
		}
		return http.StatusOK, map[string]any{
			"model": "d1-2b",
			"answers": map[string]any{
				"target": map[string]any{"type": "choice", "choice": "btn1"},
				"where": map[string]any{
					"type":       "box",
					"box":        map[string]any{"top": 0.1, "bottom": 0.3, "left": 0.2, "right": 0.4},
					"found":      0.95,
					"confidence": 0.88,
				},
			},
			"usage": map[string]any{"input_tokens": 125, "output_tokens": 3, "cost": 0.015},
		}
	})

	h := newHandler(backend.server.URL, nil)
	rec := postSystemOne(t, h, map[string]any{
		"state":         nil,
		"score_readout": "mean",
		"abstain_below": 0.2,
		"set_size":      4,
		"assets": map[string]any{
			"img-1": map[string]any{"type": "image", "format": "png", "data_base64": "AAAA"},
		},
		"questions": map[string]any{
			"target": map[string]any{"type": "choice", "instructions": "Pick button", "criteria": map[string]any{"btn1": "Submit", "btn2": "Cancel"}},
			"where":  map[string]any{"type": "box", "instructions": "Submit button"},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	if len(backend.getCalls()) != 1 {
		t.Fatalf("expected exactly 1 upstream call, got %d", len(backend.getCalls()))
	}
	out := decodeJSON(t, rec)
	if out["model"] != "d1-2b" {
		t.Fatalf("expected fallback to upstream model d1-2b, got %#v", out["model"])
	}
	answers := out["answers"].(map[string]any)
	if answers["target"].(map[string]any)["choice"] != "btn1" {
		t.Fatalf("unexpected target answer: %#v", answers["target"])
	}
	if answers["where"].(map[string]any)["found"] != 0.95 {
		t.Fatalf("unexpected where answer: %#v", answers["where"])
	}
	usage := out["usage"].(map[string]any)
	if usage["input_tokens"] != 125.0 || usage["output_tokens"] != 3.0 || usage["cost"] != 0.015 {
		t.Fatalf("expected usage 125/3/0.015 preserved, got %#v", usage)
	}
}

func TestNullBoxNormalizedToZeroBox(t *testing.T) {
	backend := newMockBackend(t, func(req map[string]any) (int, any) {
		return http.StatusOK, map[string]any{
			"model": "d1-2b",
			"answers": map[string]any{
				"null_box": map[string]any{
					"type":       "box",
					"box":        nil,
					"found":      0.12,
					"confidence": 0.0,
				},
				"missing_box": map[string]any{
					"type":       "box",
					"found":      0.05,
					"confidence": 0.1,
				},
			},
		}
	})
	h := newHandler(backend.server.URL, nil)
	rec := postSystemOne(t, h, map[string]any{
		"state": []any{"find elephant", "u1"},
		"assets": map[string]any{
			"u1": map[string]any{"type": "image", "format": "png", "data_base64": "AAA"},
		},
		"questions": map[string]any{
			"null_box":    map[string]any{"type": "box", "instructions": "purple elephant"},
			"missing_box": map[string]any{"type": "box", "instructions": "green dragon"},
		},
	})
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d: %s", rec.Code, rec.Body.String())
	}
	out := decodeJSON(t, rec)
	answers := out["answers"].(map[string]any)
	wantBox := map[string]any{"top": 0.0, "bottom": 0.0, "left": 0.0, "right": 0.0}

	nullAns := answers["null_box"].(map[string]any)
	if !reflect.DeepEqual(nullAns["box"], wantBox) {
		t.Fatalf("null_box: expected zero box %#v, got %#v", wantBox, nullAns["box"])
	}
	if nullAns["found"] != 0.12 || nullAns["confidence"] != 0.0 {
		t.Fatalf("null_box: expected found=0.12 confidence=0.0, got %#v", nullAns)
	}

	missingAns := answers["missing_box"].(map[string]any)
	if !reflect.DeepEqual(missingAns["box"], wantBox) {
		t.Fatalf("missing_box: expected zero box %#v, got %#v", wantBox, missingAns["box"])
	}
	if missingAns["found"] != 0.05 || missingAns["confidence"] != 0.1 {
		t.Fatalf("missing_box: expected found=0.05 confidence=0.1, got %#v", missingAns)
	}
}

func TestUpstreamErrorPassthroughAndUnavailable503(t *testing.T) {
	backend := newMockBackend(t, func(req map[string]any) (int, any) {
		return http.StatusBadRequest, map[string]any{
			"error": map[string]any{"message": "bad prompt", "type": "invalid_request_error"},
		}
	})
	hErr := newHandler(backend.server.URL, nil)
	recErr := postSystemOne(t, hErr, map[string]any{
		"state":     "x",
		"questions": map[string]any{"q": map[string]any{"type": "noul", "instructions": "y?"}},
	})
	if recErr.Code != http.StatusBadRequest || !strings.Contains(recErr.Body.String(), "bad prompt") {
		t.Fatalf("expected 400 passthrough, got %d: %s", recErr.Code, recErr.Body.String())
	}

	dead := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	deadURL := dead.URL
	dead.Close()

	hDown := newHandler(deadURL, nil)
	recDown := postSystemOne(t, hDown, map[string]any{
		"state":     "x",
		"questions": map[string]any{"b": map[string]any{"type": "box", "instructions": "z"}},
	})
	if recDown.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 for unreachable backend, got %d: %s", recDown.Code, recDown.Body.String())
	}
}

func TestHealthAndModels(t *testing.T) {
	backend := newMockBackend(t, func(req map[string]any) (int, any) { return 200, nil })
	h := newHandler(backend.server.URL, nil)

	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/health", nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200 health, got %d: %s", rec.Code, rec.Body.String())
	}
	hOK := decodeJSON(t, rec)
	if hOK["status"] != "ok" {
		t.Fatalf("expected status ok, got %#v", hOK["status"])
	}
	backendsOK := hOK["backends"].(map[string]any)
	if _, hasClef := backendsOK["clef-flash"]; hasClef {
		t.Fatalf("unexpected clef-flash entry in health backends: %#v", backendsOK)
	}
	if backendsOK["d1-2b"].(map[string]any)["status"] != "ok" {
		t.Fatalf("expected d1-2b status ok, got %#v", backendsOK["d1-2b"])
	}

	backend.healthy.Store(false)
	recDown := httptest.NewRecorder()
	h.ServeHTTP(recDown, httptest.NewRequest(http.MethodGet, "/health", nil))
	if recDown.Code != http.StatusServiceUnavailable {
		t.Fatalf("expected 503 when d1-2b is down, got %d", recDown.Code)
	}
	hDown := decodeJSON(t, recDown)
	if hDown["status"] != "error" {
		t.Fatalf("expected status error, got %#v", hDown["status"])
	}
	backendsDown := hDown["backends"].(map[string]any)
	if backendsDown["d1-2b"].(map[string]any)["status"] != "down" {
		t.Fatalf("expected d1-2b status down, got %#v", backendsDown["d1-2b"])
	}

	recModels := httptest.NewRecorder()
	h.ServeHTTP(recModels, httptest.NewRequest(http.MethodGet, "/v1/models", nil))
	if recModels.Code != http.StatusOK {
		t.Fatalf("expected 200 models, got %d", recModels.Code)
	}
	modelsBody := decodeJSON(t, recModels)
	data := modelsBody["data"].([]any)
	if len(data) != 1 {
		t.Fatalf("expected exactly 1 model, got %d: %#v", len(data), data)
	}
	wantModel := map[string]any{
		"id":       "d1-2b",
		"object":   "model",
		"owned_by": "local",
		"modalities": map[string]any{
			"input":  []any{"text", "image"},
			"output": []any{"decisions"},
		},
	}
	if !reflect.DeepEqual(data[0], wantModel) {
		t.Fatalf("unexpected model entry:\n got: %#v\nwant: %#v", data[0], wantModel)
	}
}

func TestValidateListenAddr(t *testing.T) {
	invalid := []string{
		"",
		"   ",
		":8090",
		"0.0.0.0:8090",
		"0.0:8090",
		"0x0:8090",
		"[::]:8090",
		"[::%lo]:8090",
		"[0:0:0:0:0:0:0:0]:8090",
		"[::ffff:0.0.0.0]:8090",
		"example.com:8090",
		"*:8090",
		"0:8090",
		"127.0.0.1",
		"127.0.0.1:",
		"127.0.0.1:abc",
		"127.0.0.1:70000",
	}
	for _, addr := range invalid {
		if err := validateListenAddr(addr); err == nil {
			t.Errorf("validateListenAddr(%q) succeeded, expected error", addr)
		}
	}

	valid := []string{
		"127.0.0.1:8090",
		"[::1]:8090",
		"10.211.55.2:8090",
		"localhost:8090",
		"127.0.0.1:0",
	}
	for _, addr := range valid {
		if err := validateListenAddr(addr); err != nil {
			t.Errorf("validateListenAddr(%q) failed unexpectedly: %v", addr, err)
		}
	}

	wildcardLn, err := net.Listen("tcp", "0.0.0.0:0")
	if err != nil {
		t.Fatalf("bind wildcard test listener: %v", err)
	}
	if err := ensureBoundAddrNonUnspecified(wildcardLn, "0.0.0.0:0"); err == nil {
		_ = wildcardLn.Close()
		t.Fatalf("expected ensureBoundAddrNonUnspecified to reject 0.0.0.0 listener")
	}

	loopbackLn, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("bind loopback test listener: %v", err)
	}
	defer loopbackLn.Close()
	if err := ensureBoundAddrNonUnspecified(loopbackLn, "127.0.0.1:0"); err != nil {
		t.Fatalf("expected ensureBoundAddrNonUnspecified to accept 127.0.0.1 listener: %v", err)
	}

	h := newHandler("http://127.0.0.1:8091", nil)
	if err := runProxy(context.Background(), "0.0.0.0:8090", "", h, time.Millisecond, listenHooks{}); err == nil {
		t.Fatalf("expected runProxy to reject wildcard primary listen address")
	}
	if err := runProxy(context.Background(), "127.0.0.1:0", "[::]:8090", h, time.Millisecond, listenHooks{}); err == nil {
		t.Fatalf("expected runProxy to reject wildcard extra listen address")
	}
}

func assertEndpointServes(t *testing.T, addr string) {
	t.Helper()
	client := &http.Client{Timeout: 2 * time.Second}

	resp, err := client.Get("http://" + addr + "/v1/models")
	if err != nil {
		t.Fatalf("GET /v1/models on %s failed: %v", addr, err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/models on %s returned %d", addr, resp.StatusCode)
	}

	body := []byte(`{"state":"ok","questions":{"q":{"type":"noul","instructions":"ok?"}}}`)
	resp2, err := client.Post("http://"+addr+"/v1/systemone", "application/json", bytes.NewReader(body))
	if err != nil {
		t.Fatalf("POST /v1/systemone on %s failed: %v", addr, err)
	}
	resp2.Body.Close()
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("POST /v1/systemone on %s returned %d", addr, resp2.StatusCode)
	}
}

func TestDualListenServing(t *testing.T) {
	backend := newMockBackend(t, func(req map[string]any) (int, any) {
		return http.StatusOK, map[string]any{
			"model":   "d1-2b",
			"answers": map[string]any{"q": map[string]any{"type": "noul", "noul": 1.0}},
		}
	})

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	primaryCh := make(chan string, 1)
	extraCh := make(chan string, 1)
	errCh := make(chan error, 1)

	go func() {
		errCh <- runProxy(ctx, "127.0.0.1:0", "127.0.0.1:0", newHandler(backend.server.URL, nil), 20*time.Millisecond, listenHooks{
			onPrimary: func(a net.Addr) { primaryCh <- a.String() },
			onExtra:   func(a net.Addr) { extraCh <- a.String() },
		})
	}()

	var primaryAddr, extraAddr string
	select {
	case primaryAddr = <-primaryCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for primary listener")
	}
	select {
	case extraAddr = <-extraCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for extra listener")
	}

	assertEndpointServes(t, primaryAddr)
	assertEndpointServes(t, extraAddr)

	cancel()
	select {
	case err := <-errCh:
		if err != nil {
			t.Fatalf("expected clean shutdown, got: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for proxy shutdown")
	}
}

func TestExtraListenRetriesUntilAvailable(t *testing.T) {
	backend := newMockBackend(t, func(req map[string]any) (int, any) {
		return http.StatusOK, map[string]any{
			"model":   "d1-2b",
			"answers": map[string]any{"q": map[string]any{"type": "noul", "noul": 1.0}},
		}
	})

	blocker, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("bind blocker: %v", err)
	}
	extraTarget := blocker.Addr().String()
	closedBlocker := false
	defer func() {
		if !closedBlocker {
			_ = blocker.Close()
		}
	}()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	primaryCh := make(chan string, 1)
	extraCh := make(chan string, 1)
	errCh := make(chan error, 1)

	go func() {
		errCh <- runProxy(ctx, "127.0.0.1:0", extraTarget, newHandler(backend.server.URL, nil), 20*time.Millisecond, listenHooks{
			onPrimary: func(a net.Addr) { primaryCh <- a.String() },
			onExtra:   func(a net.Addr) { extraCh <- a.String() },
		})
	}()

	var primaryAddr string
	select {
	case primaryAddr = <-primaryCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for primary listener")
	}

	assertEndpointServes(t, primaryAddr)

	select {
	case got := <-extraCh:
		t.Fatalf("extra listener bound prematurely while address occupied: %s", got)
	case <-time.After(50 * time.Millisecond):
	}

	closedBlocker = true
	if err := blocker.Close(); err != nil {
		t.Fatalf("close blocker: %v", err)
	}

	var extraAddr string
	select {
	case extraAddr = <-extraCh:
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for extra listener retry to bind")
	}

	assertEndpointServes(t, extraAddr)

	cancel()
	select {
	case err := <-errCh:
		if err != nil {
			t.Fatalf("expected clean shutdown, got: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("timed out waiting for proxy shutdown")
	}
}
