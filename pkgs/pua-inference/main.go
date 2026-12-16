// The workstation starts one SSH command on Tala. Each line is one bounded
// inference request or reply. Neither end handles arbitrary URLs or commands.
package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"time"
)

const limit = 256 << 10

type request struct {
	Audio     []byte `json:",omitempty"`
	Embedding bool
	Payload   json.RawMessage
	Image     []byte `json:",omitempty"`
	Focus     string `json:",omitempty"`
}

// Preserve function calls separately from prose. Only the Rust broker on Tala
// runs tools. The workstation only posts typed messages to the fixed model.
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
type completion struct {
	Model       string    `json:"model"`
	Messages    []message `json:"messages"`
	Tools       []tool    `json:"tools,omitempty"`
	Temperature float64   `json:"temperature"`
	Tokens      int       `json:"max_tokens"`
}

func validChat(p completion) bool {
	if p.Model != "qwen4-35b-a3b-local" || p.Tokens < 1 || p.Tokens > 1024 ||
		len(p.Messages) < 2 || len(p.Messages) > 32 || len(p.Tools) > 8 ||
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
func worker() error {
	cmd := exec.Command("ssh", "-T", "-o", "BatchMode=yes", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3", "tala", "/run/current-system/sw/bin/pua-inference receive")
	in, e := cmd.StdoutPipe()
	if e != nil {
		return e
	}
	out, e := cmd.StdinPipe()
	if e != nil {
		return e
	}
	if e = cmd.Start(); e != nil {
		return e
	}
	defer func() { out.Close(); cmd.Process.Kill(); cmd.Wait() }()
	scan := bufio.NewScanner(in)
	scan.Buffer(make([]byte, 8192), 3<<20)
	c := &http.Client{Transport: &http.Transport{}, Timeout: 60 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	for scan.Scan() {
		var q request
		if json.Unmarshal(scan.Bytes(), &q) != nil {
			return errors.New("protocol")
		}
		if e = json.NewEncoder(out).Encode(infer(c, q)); e != nil {
			return e
		}
	}
	return scan.Err()
}
func receive() error {
	const socket = "/run/pua-transport/model.sock"
	if s, e := os.Lstat(socket); e == nil {
		if s.Mode()&os.ModeSocket == 0 {
			return errors.New("unexpected entry")
		}
		if c, e := net.DialTimeout("unix", socket, time.Second); e == nil {
			c.Close()
			return errors.New("active")
		}
		if e = os.Remove(socket); e != nil {
			return e
		}
	}
	listener, e := net.Listen("unix", socket)
	if e != nil {
		return e
	}
	defer listener.Close()
	if e = os.Chmod(socket, 0660); e != nil {
		return e
	}
	scan := bufio.NewScanner(os.Stdin)
	scan.Buffer(make([]byte, 8192), 2*limit)
	answers := make(chan []byte)
	go func() {
		defer close(answers)
		for scan.Scan() {
			answers <- bytes.Clone(scan.Bytes())
		}
		listener.Close()
	}()
	slots := make(chan struct{}, 2)
	active := make(chan struct{}, 1)
	server := http.Server{ReadTimeout: 5 * time.Second, WriteTimeout: 78 * time.Second, MaxHeaderBytes: 4096}
	server.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		if r.Method != "POST" || (path != "/v1/chat/completions" && path != "/v1/embeddings" && path != "/v1/vision" && path != "/v1/features" && path != "/v1/voice") {
			w.WriteHeader(404)
			return
		}
		select {
		case slots <- struct{}{}:
			defer func() { <-slots }()
		default:
			w.WriteHeader(429)
			return
		}
		q, err := readRequest(w, r)
		if err != nil {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		if path == "/v1/features" {
			w.Header().Set("Content-Type", "application/json")
			json.NewEncoder(w).Encode(map[string]any{"signature": signature(q.Image)})
			return
		}
		deadline := time.NewTimer(8 * time.Second)
		defer deadline.Stop()
		select {
		case active <- struct{}{}:
			defer func() { <-active }()
		case <-deadline.C:
			w.WriteHeader(429)
			return
		case <-r.Context().Done():
			return
		}
		if json.NewEncoder(os.Stdout).Encode(q) != nil {
			w.WriteHeader(503)
			listener.Close()
			return
		}
		select {
		case answer, ok := <-answers:
			if !ok || bytes.Equal(answer, []byte("null")) {
				w.WriteHeader(503)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			if path == "/v1/vision" {
				var data map[string]any
				if json.Unmarshal(answer, &data) == nil && data != nil {
					data["signature"] = signature(q.Image)
					json.NewEncoder(w).Encode(data)
					return
				}
			}
			w.Write(answer)
		case <-time.After(65 * time.Second):
			listener.Close()
			w.WriteHeader(504)
		}
	})
	e = server.Serve(listener)
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	server.Shutdown(ctx)
	return e
}
func main() {
	if len(os.Args) != 2 {
		os.Exit(2)
	}
	switch os.Args[1] {
	case "voice":
		_ = voiceServer()
	case "receive":
		_ = receive()
	case "work":
		_ = worker()
	}
	os.Exit(1)
}
