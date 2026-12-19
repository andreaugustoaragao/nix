package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"
)

// The trial server speaks Mistral's chat template. Keep the prompt, tool
// schemas, model ID, generation limit and stream intact. Only supply a missing
// reasoning budget. Do not log client bodies or model output.
const trialBackend = "http://127.0.0.1:8081"
const trialListen = "127.0.0.1:8080"
const chatPath = "/v1/chat/completions"

// Look for both natural-language intent and bare code without a Markdown
// fence. An ISO date or a hostname with digits is not an arithmetic request.
var complexIntent = regexp.MustCompile(
	`(?i)(\x60\x60\x60|:=|[-+*/%]=|\b(print|println|range|len)\s*\(|\.\w+\([^)]*\)\s*;|` +
		`\b(func|def|defer|debug|traceback|refactor|implement|algorithm|complexity|` +
		`prove|proof|derive|solve|calculate|compute|evaluate|probability|expected (value|number)|` +
		`divisible|integer|modulo|remainder|digits|shortest|permutations|intervals|equation|constraints|` +
		`root cause|diagnose|troubleshoot|analyze|analyse|reason through|step[ -]by[ -]step|trade[ -]offs?|` +
		`multi[ -]step|calcule|resolva|probabilidade|demonstre|diagnostique)\b|[0-9](\s*[+*^%]\s*|\s+[-/]\s+)[0-9])`)

func reasoningLimit(fields map[string]json.RawMessage) (int, error) {
	for _, k := range []string{"reasoning_budget_tokens", "thinking_budget_tokens", "reasoning_effort", "reasoning", "reasoning_control"} {
		if _, set := fields[k]; set {
			return -1, nil
		}
	}
	var opts map[string]json.RawMessage
	if v, ok := fields["chat_template_kwargs"]; ok {
		if err := json.Unmarshal(v, &opts); err != nil {
			return -1, err
		}
		if _, ok := opts["reasoning_effort"]; ok {
			return -1, nil
		}
	}
	var messages []struct {
		Role    string
		Content json.RawMessage
	}
	if err := json.Unmarshal(fields["messages"], &messages); err != nil || len(messages) == 0 {
		return -1, errors.New("missing chat messages")
	}
	last := messages[len(messages)-1]
	limit := 96
	if last.Role == "user" && string(opts["enable_thinking"]) != "false" {
		var prompt string
		// Ignore prior turns, tools, images and system prompts. Look at the
		// actual question at the end of a large document.
		if json.Unmarshal(last.Content, &prompt) != nil {
			var parts []struct{ Type, Text string }
			if json.Unmarshal(last.Content, &parts) == nil {
				var b strings.Builder
				for _, p := range parts {
					if p.Type == "text" {
						b.WriteString(p.Text)
						b.WriteByte(' ')
					}
				}
				prompt = b.String()
			}
		}
		if len(prompt) > 2048 {
			prompt = prompt[len(prompt)-2048:]
		}
		if complexIntent.MatchString(prompt) {
			limit = 680
		}
	}
	for _, key := range []string{"max_tokens", "max_completion_tokens", "n_predict"} {
		if raw, ok := fields[key]; ok {
			var cap int
			if err := json.Unmarshal(raw, &cap); err != nil {
				return -1, err
			}
			// Keep space for an actual answer, even with small client limits.
			if cap > 0 {
				limit = min(limit, cap-min(88, cap/2+cap%2))
			}
		}
	}
	return limit, nil
}

func budgetBody(raw []byte) ([]byte, int, error) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil {
		return nil, -1, err
	}
	limit, err := reasoningLimit(fields)
	if err != nil || limit < 0 {
		return raw, limit, err
	}
	fields["reasoning_budget_tokens"] = json.RawMessage(strconv.Itoa(limit))
	b, err := json.Marshal(fields)
	return b, limit, err
}

func trialHandler(target *url.URL) http.Handler {
	proxy := &httputil.ReverseProxy{
		Rewrite:       func(pr *httputil.ProxyRequest) { pr.SetURL(target) },
		Transport:     &http.Transport{Proxy: nil, DisableCompression: true},
		FlushInterval: -1,
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "local model unavailable", http.StatusBadGateway)
		},
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == http.MethodPost && r.URL.Path == chatPath {
			if enc := r.Header.Get("Content-Encoding"); enc != "" && enc != "identity" {
				http.Error(w, "unsupported content encoding", http.StatusUnsupportedMediaType)
				return
			}
			body := http.MaxBytesReader(w, r.Body, 64<<20)
			raw, err := io.ReadAll(body)
			body.Close()
			if err != nil {
				status := http.StatusBadRequest
				var tooLarge *http.MaxBytesError
				if errors.As(err, &tooLarge) {
					status = http.StatusRequestEntityTooLarge
				}
				http.Error(w, "cannot read chat request", status)
				return
			}
			data, n, err := budgetBody(raw)
			if err != nil {
				http.Error(w, "invalid chat request", http.StatusBadRequest)
				return
			}
			if n >= 0 {
				w.Header().Set("X-Reasoning-Budget-Tokens", strconv.Itoa(n))
			}
			r.Body = io.NopCloser(bytes.NewReader(data))
			r.ContentLength = int64(len(data))
			r.Header.Del("Content-Length")
			r.TransferEncoding = nil
		}
		proxy.ServeHTTP(w, r)
	})
}

// A local client can get 8080 as an ephemeral source port while the gate
// is running. Allow a TCP TIME_WAIT interval without evicting its owner.
func listenTrial(ctx context.Context, addr string) (net.Listener, error) {
	ctx, cancel := context.WithTimeout(ctx, 75*time.Second)
	defer cancel()
	var lc net.ListenConfig
	for {
		ln, err := lc.Listen(ctx, "tcp4", addr)
		if !errors.Is(err, syscall.EADDRINUSE) {
			return ln, err
		}
		select {
		case <-ctx.Done():
			return nil, errors.Join(err, ctx.Err())
		case <-time.After(time.Second):
		}
	}
}

// Authorize before binding. The trial never receives traffic from the
// forwarding sockets while a candidate is being checked.
func serveTrial(ctx context.Context, listen string, handler http.Handler, authorize func(context.Context) error) error {
	if err := authorize(ctx); err != nil {
		return fmt.Errorf("trial rejected: %w", err)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	ln, err := listenTrial(ctx, listen)
	if err != nil {
		return err
	}
	srv := &http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second, IdleTimeout: 90 * time.Second}
	stop := context.AfterFunc(ctx, func() { srv.Close() })
	defer stop()
	if err := srv.Serve(ln); !errors.Is(err, http.ErrServerClosed) {
		return err
	}
	return nil
}
