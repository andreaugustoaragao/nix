package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"maps"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/signal"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const (
	maxRequestBytes           = 64 << 20 // 64 MiB
	maxResponseBody           = 16 << 20 // 16 MiB
	defaultExtraRetryInterval = 10 * time.Second
)

var syntheticImagesKeyRe = regexp.MustCompile(`^__omp_judgment_images(_[0-9]+)?$`)

type server struct {
	backendURL string
	client     *http.Client
	healthC    *http.Client
}

type apiError struct {
	status  int
	errType string
	msg     string
}

func (e *apiError) Error() string {
	return e.msg
}

type listenHooks struct {
	onPrimary func(net.Addr)
	onExtra   func(net.Addr)
}

func writeJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	if err := json.NewEncoder(w).Encode(payload); err != nil {
		log.Printf("writeJSON: %v", err)
	}
}

func writeError(w http.ResponseWriter, status int, errType, msg string) {
	writeJSON(w, status, map[string]any{
		"error": map[string]any{
			"message": msg,
			"type":    errType,
		},
	})
}

func validateListenAddr(addr string) error {
	if strings.TrimSpace(addr) == "" {
		return errors.New("listen address must not be empty")
	}
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return fmt.Errorf("invalid listen address %q: %w", addr, err)
	}
	if host == "" {
		return fmt.Errorf("listen address %q must specify an explicit host", addr)
	}
	if strings.ContainsAny(host, " \t\r\n") {
		return fmt.Errorf("listen address %q host must not contain whitespace", addr)
	}
	if host == "*" || host == "0" {
		return fmt.Errorf("refusing wildcard listen address %q", addr)
	}
	p, err := strconv.Atoi(port)
	if err != nil || p < 0 || p > 65535 {
		return fmt.Errorf("invalid port %q in listen address %q", port, addr)
	}

	hostNoZone := host
	if zoneIdx := strings.IndexByte(hostNoZone, '%'); zoneIdx >= 0 {
		hostNoZone = hostNoZone[:zoneIdx]
	}
	if strings.EqualFold(host, "localhost") {
		return nil
	}
	ipAddr, err := netip.ParseAddr(hostNoZone)
	if err != nil {
		return fmt.Errorf("listen address %q host must be localhost or a literal IP address: %w", addr, err)
	}
	if ipAddr.IsUnspecified() || ipAddr.Unmap().IsUnspecified() {
		return fmt.Errorf("refusing wildcard listen address %q", addr)
	}
	return nil
}

func ensureBoundAddrNonUnspecified(ln net.Listener, addr string) error {
	tcpAddr, ok := ln.Addr().(*net.TCPAddr)
	if !ok || tcpAddr.IP == nil {
		_ = ln.Close()
		return fmt.Errorf("listener for %q returned non-TCP or nil address %v", addr, ln.Addr())
	}
	ip, ok := netip.AddrFromSlice(tcpAddr.IP)
	if !ok || ip.IsUnspecified() || ip.Unmap().IsUnspecified() {
		_ = ln.Close()
		return fmt.Errorf("refusing wildcard bound listen address %s (from %q)", ln.Addr(), addr)
	}
	return nil
}

func newHTTPServer(addr string, handler http.Handler) *http.Server {
	return &http.Server{
		Addr:              addr,
		Handler:           handler,
		ReadHeaderTimeout: 10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}
}

func runProxy(ctx context.Context, listenAddr, extraListenAddr string, handler http.Handler, retryInterval time.Duration, hooks listenHooks) error {
	if err := validateListenAddr(listenAddr); err != nil {
		return fmt.Errorf("invalid --listen: %w", err)
	}
	if extraListenAddr != "" {
		if err := validateListenAddr(extraListenAddr); err != nil {
			return fmt.Errorf("invalid --extra-listen: %w", err)
		}
	}
	if retryInterval <= 0 {
		retryInterval = defaultExtraRetryInterval
	}

	primaryLn, err := net.Listen("tcp", listenAddr)
	if err != nil {
		return fmt.Errorf("listen on %s: %w", listenAddr, err)
	}
	if err := ensureBoundAddrNonUnspecified(primaryLn, listenAddr); err != nil {
		return err
	}
	if hooks.onPrimary != nil {
		hooks.onPrimary(primaryLn.Addr())
	}

	runCtx, runCancel := context.WithCancel(ctx)
	defer runCancel()

	primarySrv := newHTTPServer(listenAddr, handler)
	var extraSrv *http.Server
	var wg sync.WaitGroup
	if extraListenAddr != "" {
		extraSrv = newHTTPServer(extraListenAddr, handler)
		wg.Add(1)
		go func() {
			defer wg.Done()
			serveExtraWithRetry(runCtx, extraListenAddr, extraSrv, retryInterval, hooks.onExtra)
		}()
	}

	shutdownDone := make(chan struct{})
	go func() {
		defer close(shutdownDone)
		<-runCtx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := primarySrv.Shutdown(shutdownCtx); err != nil {
			log.Printf("primary shutdown error (%s): %v", listenAddr, err)
		}
		if extraSrv != nil {
			if err := extraSrv.Shutdown(shutdownCtx); err != nil {
				log.Printf("extra shutdown error (%s): %v", extraListenAddr, err)
			}
		}
	}()

	log.Printf("local-decision-proxy listening on %s", primaryLn.Addr())
	serveErr := primarySrv.Serve(primaryLn)
	runCancel()
	<-shutdownDone
	wg.Wait()

	if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
		return serveErr
	}
	return nil
}

func serveExtraWithRetry(ctx context.Context, addr string, srv *http.Server, retryInterval time.Duration, onListen func(net.Addr)) {
	var lastErr string
	for {
		if ctx.Err() != nil {
			return
		}
		var lc net.ListenConfig
		ln, err := lc.Listen(ctx, "tcp", addr)
		if err != nil {
			if ctx.Err() != nil {
				return
			}
			msg := err.Error()
			if msg != lastErr {
				log.Printf("extra listener %s unavailable, retrying every %s: %v", addr, retryInterval, err)
				lastErr = msg
			}
			if !waitRetry(ctx, retryInterval) {
				return
			}
			continue
		}
		if err := ensureBoundAddrNonUnspecified(ln, addr); err != nil {
			log.Printf("extra listener rejected: %v", err)
			return
		}

		lastErr = ""
		log.Printf("local-decision-proxy extra listener active on %s", ln.Addr())
		if onListen != nil {
			onListen(ln.Addr())
		}
		err = srv.Serve(ln)
		if err == nil || errors.Is(err, http.ErrServerClosed) || ctx.Err() != nil {
			return
		}
		log.Printf("extra listener %s serve error, retrying in %s: %v", addr, retryInterval, err)
		if !waitRetry(ctx, retryInterval) {
			return
		}
	}
}

func waitRetry(ctx context.Context, d time.Duration) bool {
	timer := time.NewTimer(d)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-timer.C:
		return true
	}
}

func newHandler(backendURL string, client *http.Client) http.Handler {
	if client == nil {
		client = &http.Client{Timeout: 60 * time.Second}
	}
	healthC := &http.Client{
		Timeout:   2 * time.Second,
		Transport: client.Transport,
	}
	s := &server{
		backendURL: strings.TrimRight(backendURL, "/"),
		client:     client,
		healthC:    healthC,
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/systemone", s.handleSystemOne)
	mux.HandleFunc("GET /health", s.handleHealth)
	mux.HandleFunc("GET /v1/models", s.handleModels)
	return mux
}

func (s *server) checkBackendHealth(ctx context.Context, url string) bool {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url+"/health", nil)
	if err != nil {
		return false
	}
	resp, err := s.healthC.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	return resp.StatusCode >= 200 && resp.StatusCode < 300
}

func (s *server) handleHealth(w http.ResponseWriter, r *http.Request) {
	ok := s.checkBackendHealth(r.Context(), s.backendURL)

	backendStatus := "down"
	overall := "error"
	httpStatus := http.StatusServiceUnavailable
	if ok {
		backendStatus = "ok"
		overall = "ok"
		httpStatus = http.StatusOK
	}

	writeJSON(w, httpStatus, map[string]any{
		"status": overall,
		"backends": map[string]any{
			"d1-2b": map[string]any{
				"status": backendStatus,
				"url":    s.backendURL,
			},
		},
	})
}

func (s *server) handleModels(w http.ResponseWriter, _ *http.Request) {
	writeJSON(w, http.StatusOK, map[string]any{
		"object": "list",
		"data": []map[string]any{
			{
				"id":       "d1-2b",
				"object":   "model",
				"owned_by": "local",
				"modalities": map[string]any{
					"input":  []string{"text", "image"},
					"output": []string{"decisions"},
				},
			},
		},
	})
}

func (s *server) handleSystemOne(w http.ResponseWriter, r *http.Request) {
	r.Body = http.MaxBytesReader(w, r.Body, maxRequestBytes)
	rawBody, err := io.ReadAll(r.Body)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeError(w, http.StatusRequestEntityTooLarge, "invalid_request_error", "request body exceeds 64 MiB limit")
			return
		}
		writeError(w, http.StatusBadRequest, "invalid_request_error", fmt.Sprintf("failed to read request body: %v", err))
		return
	}

	var body map[string]any
	if err := json.Unmarshal(rawBody, &body); err != nil || body == nil {
		writeError(w, http.StatusBadRequest, "invalid_request_error", "request body must be a valid JSON object")
		return
	}

	questionsRaw, ok := body["questions"]
	if !ok {
		writeError(w, http.StatusBadRequest, "invalid_request_error", "\"questions\" must be a non-empty object")
		return
	}
	questions, ok := questionsRaw.(map[string]any)
	if !ok || len(questions) == 0 {
		writeError(w, http.StatusBadRequest, "invalid_request_error", "\"questions\" must be a non-empty object")
		return
	}
	for id, qRaw := range questions {
		if _, ok := qRaw.(map[string]any); !ok {
			writeError(w, http.StatusBadRequest, "invalid_request_error", fmt.Sprintf("question %q must be an object", id))
			return
		}
	}

	if err := translateAssets(body, questions); err != nil {
		var ae *apiError
		if errors.As(err, &ae) {
			writeError(w, ae.status, ae.errType, ae.msg)
			return
		}
		writeError(w, http.StatusBadRequest, "invalid_request_error", err.Error())
		return
	}

	if body["state"] == nil {
		body["state"] = ""
	}

	reqModel, _ := body["model"].(string)
	respBytes, status, contentType, err := s.forward(r.Context(), s.backendURL, body)
	if err != nil {
		errStatus := http.StatusServiceUnavailable
		errType := "backend_unavailable"
		if errors.Is(err, context.DeadlineExceeded) {
			errStatus = http.StatusGatewayTimeout
			errType = "backend_timeout"
		}
		writeError(w, errStatus, errType, fmt.Sprintf("backend d1-2b (%s) error: %v", s.backendURL, err))
		return
	}
	if status < 200 || status >= 300 {
		if contentType == "" {
			contentType = "application/json"
		}
		w.Header().Set("Content-Type", contentType)
		w.WriteHeader(status)
		_, _ = w.Write(respBytes)
		return
	}

	var parsed map[string]any
	if err := json.Unmarshal(respBytes, &parsed); err != nil || parsed == nil {
		writeError(w, http.StatusBadGateway, "invalid_backend_response", "backend d1-2b returned invalid JSON")
		return
	}

	answersRaw, ok := parsed["answers"].(map[string]any)
	if !ok {
		writeError(w, http.StatusBadGateway, "invalid_backend_response", "backend d1-2b response missing \"answers\" object")
		return
	}
	normalizedAnswers := make(map[string]any, len(answersRaw))
	for k, v := range answersRaw {
		normalizedAnswers[k] = normalizeAnswer(v)
	}

	outModel := reqModel
	if outModel == "" {
		if m, ok := parsed["model"].(string); ok && m != "" {
			outModel = m
		}
	}
	out := map[string]any{
		"answers": normalizedAnswers,
	}
	if outModel != "" {
		out["model"] = outModel
	}
	if usage, ok := parsed["usage"].(map[string]any); ok {
		outUsage := maps.Clone(usage)
		if n, ok := asFloat(usage["input_tokens"]); ok {
			outUsage["input_tokens"] = n
		}
		if n, ok := asFloat(usage["output_tokens"]); ok {
			outUsage["output_tokens"] = n
		}
		if n, ok := asFloat(usage["cost"]); ok {
			outUsage["cost"] = n
		}
		out["usage"] = outUsage
	}

	writeJSON(w, http.StatusOK, out)
}

func translateAssets(body map[string]any, questions map[string]any) error {
	assetsRaw, hasAssets := body["assets"]
	if !hasAssets || assetsRaw == nil {
		delete(body, "assets")
		return nil
	}

	assetsMap, ok := assetsRaw.(map[string]any)
	if !ok {
		return &apiError{
			status:  http.StatusBadRequest,
			errType: "invalid_request_error",
			msg:     "\"assets\" must be an object",
		}
	}
	delete(body, "assets")
	if len(assetsMap) == 0 {
		return nil
	}

	dataURLs := make(map[string]string, len(assetsMap))
	assetSet := make(map[string]bool, len(assetsMap))
	sortedKeys := make([]string, 0, len(assetsMap))
	for k := range assetsMap {
		sortedKeys = append(sortedKeys, k)
		assetSet[k] = true
	}
	sort.Strings(sortedKeys)

	for _, k := range sortedKeys {
		entry, ok := assetsMap[k].(map[string]any)
		if !ok {
			return &apiError{
				status:  http.StatusBadRequest,
				errType: "invalid_request_error",
				msg:     fmt.Sprintf("asset %q must be an object", k),
			}
		}
		typ, _ := entry["type"].(string)
		if typ != "image" {
			return &apiError{
				status:  http.StatusBadRequest,
				errType: "invalid_request_error",
				msg:     fmt.Sprintf("asset %q has unsupported type %q (only \"image\" is supported)", k, typ),
			}
		}
		format, _ := entry["format"].(string)
		format = strings.ToLower(strings.TrimSpace(format))
		if format == "jpg" {
			format = "jpeg"
		}
		switch format {
		case "png", "jpeg", "webp", "gif":
		default:
			return &apiError{
				status:  http.StatusBadRequest,
				errType: "invalid_request_error",
				msg:     fmt.Sprintf("asset %q has unsupported image format %q", k, format),
			}
		}
		dataB64, _ := entry["data_base64"].(string)
		if dataB64 == "" {
			return &apiError{
				status:  http.StatusBadRequest,
				errType: "invalid_request_error",
				msg:     fmt.Sprintf("asset %q is missing \"data_base64\"", k),
			}
		}
		dataURLs[k] = "data:image/" + format + ";base64," + dataB64
	}

	// Collect asset keys by first appearance in state and questions before stripping placeholders.
	var ordered []string
	seen := make(map[string]bool, len(assetsMap))
	collectRefs(body["state"], sortedKeys, seen, &ordered)
	collectRefs(questions, sortedKeys, seen, &ordered)
	for _, k := range sortedKeys {
		if !seen[k] {
			seen[k] = true
			ordered = append(ordered, k)
		}
	}

	var files []any
	if existingRaw, exists := body["files"]; exists && existingRaw != nil {
		existing, ok := existingRaw.([]any)
		if !ok {
			return &apiError{
				status:  http.StatusBadRequest,
				errType: "invalid_request_error",
				msg:     "\"files\" must be an array",
			}
		}
		files = append(files, existing...)
	}
	for _, k := range ordered {
		files = append(files, dataURLs[k])
	}
	body["files"] = files

	if state, hasState := body["state"]; hasState {
		body["state"] = stripSyntheticStateImages(state, assetSet)
	}
	return nil
}

func collectRefs(v any, sortedKeys []string, seen map[string]bool, ordered *[]string) {
	if len(seen) == len(sortedKeys) {
		return
	}
	switch x := v.(type) {
	case string:
		type hit struct {
			pos int
			key string
		}
		var hits []hit
		for _, k := range sortedKeys {
			if seen[k] {
				continue
			}
			if idx := strings.Index(x, k); idx >= 0 {
				hits = append(hits, hit{pos: idx, key: k})
			}
		}
		if len(hits) > 1 {
			sort.Slice(hits, func(i, j int) bool {
				if hits[i].pos != hits[j].pos {
					return hits[i].pos < hits[j].pos
				}
				return hits[i].key < hits[j].key
			})
		}
		for _, h := range hits {
			if !seen[h.key] {
				seen[h.key] = true
				*ordered = append(*ordered, h.key)
			}
		}
	case []any:
		for _, item := range x {
			collectRefs(item, sortedKeys, seen, ordered)
		}
	case map[string]any:
		keys := make([]string, 0, len(x))
		for k := range x {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			collectRefs(x[k], sortedKeys, seen, ordered)
		}
	}
}

func stripSyntheticStateImages(state any, assetSet map[string]bool) any {
	switch x := state.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, v := range x {
			if syntheticImagesKeyRe.MatchString(k) && isArrayOfAssetKeys(v, assetSet) {
				continue
			}
			out[k] = v
		}
		return out
	case []any:
		filtered := make([]any, 0, len(x))
		for _, item := range x {
			if s, ok := item.(string); ok && assetSet[s] {
				continue
			}
			filtered = append(filtered, item)
		}
		if len(filtered) == 0 {
			return ""
		}
		if len(filtered) == 1 {
			if s, ok := filtered[0].(string); ok {
				return s
			}
		}
		return filtered
	default:
		return state
	}
}

func isArrayOfAssetKeys(v any, assetSet map[string]bool) bool {
	arr, ok := v.([]any)
	if !ok || len(arr) == 0 {
		return false
	}
	for _, item := range arr {
		s, ok := item.(string)
		if !ok || !assetSet[s] {
			return false
		}
	}
	return true
}

func (s *server) forward(ctx context.Context, baseURL string, payload map[string]any) ([]byte, int, string, error) {
	encoded, err := json.Marshal(payload)
	if err != nil {
		return nil, 0, "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, baseURL+"/v1/systemone", bytes.NewReader(encoded))
	if err != nil {
		return nil, 0, "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")

	resp, err := s.client.Do(req)
	if err != nil {
		return nil, 0, "", err
	}
	defer resp.Body.Close()

	respBytes, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBody))
	if err != nil {
		return nil, 0, "", err
	}
	return respBytes, resp.StatusCode, resp.Header.Get("Content-Type"), nil
}

func normalizeAnswer(v any) any {
	m, ok := v.(map[string]any)
	if !ok {
		return v
	}
	if t, _ := m["type"].(string); t != "box" {
		return v
	}
	boxVal, exists := m["box"]
	if !exists || boxVal == nil {
		out := maps.Clone(m)
		out["box"] = map[string]any{
			"top":    0.0,
			"bottom": 0.0,
			"left":   0.0,
			"right":  0.0,
		}
		return out
	}
	return v
}

func asFloat(v any) (float64, bool) {
	switch n := v.(type) {
	case float64:
		return n, true
	case int:
		return float64(n), true
	case json.Number:
		f, err := n.Float64()
		return f, err == nil
	default:
		return 0, false
	}
}

func envOr(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func main() {
	listen := flag.String("listen", envOr("LOCAL_DECISION_PROXY_LISTEN", "127.0.0.1:8090"), "primary listen address (host:port)")
	extraListen := flag.String("extra-listen", envOr("LOCAL_DECISION_PROXY_EXTRA_LISTEN", ""), "optional extra listen address (host:port), retried every 10s when unavailable")
	backendURL := flag.String("backend-url", envOr("LOCAL_DECISION_BACKEND_URL", "http://127.0.0.1:8091"), "d1-2B llama-server base URL")
	flag.Parse()

	if err := validateListenAddr(*listen); err != nil {
		log.Fatalf("invalid --listen: %v", err)
	}
	if *extraListen != "" {
		if err := validateListenAddr(*extraListen); err != nil {
			log.Fatalf("invalid --extra-listen: %v", err)
		}
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	log.Printf("local-decision-proxy starting (listen=%s, extra=%s, backend=%s)", *listen, *extraListen, *backendURL)
	if err := runProxy(ctx, *listen, *extraListen, newHandler(*backendURL, nil), defaultExtraRetryInterval, listenHooks{}); err != nil {
		log.Fatalf("server error: %v", err)
	}
}
