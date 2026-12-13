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
	"sync"
	"time"
)

const limit = 256 << 10

type request struct {
	Embedding bool
	Payload   json.RawMessage
}
type message struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}
type completion struct {
	Model       string    `json:"model"`
	Messages    []message `json:"messages"`
	Temperature float64   `json:"temperature"`
	Tokens      int       `json:"max_tokens"`
}

func validate(q request) (string, any, error) {
	if q.Embedding {
		var payload struct {
			Input string `json:"input"`
		}
		if json.Unmarshal(q.Payload, &payload) == nil && len(payload.Input) > 0 && len(payload.Input) <= 4096 {
			return "http://127.0.0.1:18972/v1/embeddings", payload, nil
		}
	} else {
		var p completion
		if json.Unmarshal(q.Payload, &p) == nil && p.Model == "qwen4-35b-a3b-local" && len(p.Messages) == 2 && p.Messages[0].Role == "system" && p.Messages[1].Role == "user" && p.Tokens > 0 && p.Tokens <= 1024 {
			return "http://127.0.0.1:8080/v1/chat/completions", p, nil
		}
	}
	return "", nil, errors.New("invalid request")
}
func infer(c *http.Client, q request) json.RawMessage {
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
	scan.Buffer(make([]byte, 8192), 2*limit)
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
	var mu sync.Mutex
	server := http.Server{ReadTimeout: 5 * time.Second, WriteTimeout: 70 * time.Second, MaxHeaderBytes: 4096}
	server.Handler = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		path := r.URL.Path
		if r.Method != "POST" || (path != "/v1/chat/completions" && path != "/v1/embeddings") {
			w.WriteHeader(404)
			return
		}
		b, e := io.ReadAll(http.MaxBytesReader(w, r.Body, limit))
		if e != nil || !json.Valid(b) {
			w.WriteHeader(400)
			return
		}
		if !mu.TryLock() {
			w.WriteHeader(429)
			return
		}
		defer mu.Unlock()
		if json.NewEncoder(os.Stdout).Encode(request{path == "/v1/embeddings", b}) != nil {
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
	case "receive":
		_ = receive()
	case "work":
		_ = worker()
	}
	os.Exit(1)
}
