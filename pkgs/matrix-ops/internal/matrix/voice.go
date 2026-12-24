package matrix

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net"
	"net/http"
	"os"
	"regexp"
	"strings"
	"time"
)

var localVoice = regexp.MustCompile("^mxc://faragao[.]net/([A-Za-z0-9_-]{1,255})$")

func (c *Client) Voice(ctx context.Context, mxc string) ([]byte, error) {
	parts := localVoice.FindStringSubmatch(mxc)
	if parts == nil {
		return nil, errors.New("invalid Matrix audio")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, c.baseURL+"/_matrix/client/v1/media/download/faragao.net/"+parts[1]+"?allow_redirect=false", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+c.token)
	client := *c.http
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil, errors.New("audio unavailable")
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, (2<<20)+1))
	if err != nil || len(raw) > 2<<20 {
		return nil, errors.New("audio too large")
	}
	var voice http.Client
	endpoint := "http://localhost/v1/voice"
	var bearer string
	if base := strings.TrimSpace(os.Getenv("MATRIX_VOICE_URL")); base != "" {
		endpoint = strings.TrimRight(base, "/") + "/v1/voice"
		if tokenFile := strings.TrimSpace(os.Getenv("MATRIX_VOICE_TOKEN_FILE")); tokenFile != "" {
			tok, err := os.ReadFile(tokenFile)
			if err != nil {
				return nil, errors.New("voice auth unavailable")
			}
			bearer = strings.TrimSpace(string(tok))
		}
		voice = http.Client{Timeout: 55 * time.Second, Transport: &http.Transport{DisableKeepAlives: true}, CheckRedirect: client.CheckRedirect}
	} else {
		transport := &http.Transport{DisableKeepAlives: true, DialContext: func(ctx context.Context, _, _ string) (net.Conn, error) {
			return (&net.Dialer{}).DialContext(ctx, "unix", "/run/matrix-model/voice.sock")
		}}
		voice = http.Client{Timeout: 55 * time.Second, Transport: transport, CheckRedirect: client.CheckRedirect}
	}
	req, err = http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return nil, err
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	res, err = voice.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil, errors.New("speech unavailable")
	}
	return io.ReadAll(io.LimitReader(res.Body, 8192))
}
