package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

const audioLimit = 2 << 20

var voiceSlot = make(chan struct{}, 1)

func transcribe(ctx context.Context, audio []byte) (string, error) {
	if len(audio) == 0 || len(audio) > audioLimit {
		return "", errors.New("voice message size")
	}
	select {
	case voiceSlot <- struct{}{}:
		defer func() { <-voiceSlot }()
	default:
		return "", errors.New("voice busy")
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	ctx, cancel := context.WithTimeout(ctx, 50*time.Second)
	defer cancel()
	decode := exec.CommandContext(ctx, "ffmpeg", "-nostdin", "-v", "error", "-protocol_whitelist", "pipe", "-format_whitelist", "ogg,mp3,matroska,webm,mov,wav,aac,flac", "-threads", "1", "-i", "pipe:0", "-vn", "-t", "121", "-ar", "16000", "-ac", "1", "-map_metadata", "-1", "-f", "wav", "pipe:1")
	decode.Stdin = bytes.NewReader(audio)
	wav, err := decode.Output()
	if err != nil || len(wav) < 3200 || len(wav) > 120*32000+256 {
		return "", errors.New("invalid voice message or over two minutes")
	}
	model := filepath.Join(home, ".cache", "whisper-cpp", "ggml-large-v3-turbo.bin")
	recognize := exec.CommandContext(ctx, "whisper-cli", "-otxt", "-of", "-", "-np", "-nt", "-ng", "-t", "4", "-l", "auto", "-m", model, "-f", "-")
	recognize.Stdin = bytes.NewReader(wav)
	raw, err := recognize.Output()
	text := strings.Join(strings.Fields(string(raw)), " ")
	if err != nil || text == "" || len(text) > 4096 {
		return "", errors.New("speech unavailable")
	}
	return text, nil
}

func voice(ctx context.Context, audio []byte) json.RawMessage {
	text, err := transcribe(ctx, audio)
	if err != nil {
		return nil
	}
	raw, _ := json.Marshal(map[string]string{"text": text})
	return raw
}

func voiceServer() error {
	dir := os.Getenv("RUNTIME_DIRECTORY")
	if !filepath.IsAbs(dir) {
		return errors.New("runtime directory required")
	}
	path := filepath.Join(dir, "voice.sock")
	if info, err := os.Lstat(path); err == nil && info.Mode()&os.ModeSocket != 0 {
		if err = os.Remove(path); err != nil {
			return err
		}
	}
	socket, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	defer socket.Close()
	if err = os.Chmod(path, 0600); err != nil {
		return err
	}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/voice", func(w http.ResponseWriter, r *http.Request) {
		data, err := io.ReadAll(http.MaxBytesReader(w, r.Body, audioLimit))
		if err != nil {
			w.WriteHeader(413)
			return
		}
		text := voice(r.Context(), data)
		if len(text) == 0 {
			w.WriteHeader(422)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write(text)
	})
	server := http.Server{Handler: mux, ReadTimeout: 5 * time.Second, WriteTimeout: 55 * time.Second, MaxHeaderBytes: 4096}
	return server.Serve(socket)
}
