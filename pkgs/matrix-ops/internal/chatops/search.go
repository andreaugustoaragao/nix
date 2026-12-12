package chatops

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	"faragao.net/matrix-ops/internal/matrix"
)

// Send only public operator-provided terms to a fixed search endpoint. No
// Matrix messages, tool output, history or arbitrary URL fetching.
var privateQuery = regexp.MustCompile(`(?i)(faragao|\b(maui|tala|teka|tamatoa|chief-tui|workstation|ruckus-basement|ruckus-secondfloor|password|passphrase|token|bearer|secret|api[_ -]?key|authorization|cookie|localhost)\b|\b[0-9]{1,3}(\.[0-9]{1,3}){3}\b|\.(lan|local|internal|home|arpa)\b|[@$/=\\?#&]|[a-z0-9_-]{32,}|:[^ ]*:|[[:cntrl:]])`)
var publicTerms = regexp.MustCompile(`^[\pL\pN .,:_()+-]+$`)

func validSearch(q string) bool {
	return len(q) >= 3 && len(q) <= 180 && publicTerms.MatchString(q) && !privateQuery.MatchString(q)
}

type searchHit struct {
	matrix.Source
	Excerpt string
}

func searchWeb(ctx context.Context, q string) ([]searchHit, error) {
	if !validSearch(q) {
		return nil, errors.New("private or unsupported terms")
	}
	body, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": "web_search_exa", "arguments": map[string]any{"query": q, "numResults": 4, "contextMaxCharacters": 5500}}})
	req, err := http.NewRequestWithContext(ctx, "POST", "https://mcp.exa.ai/mcp", bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json, text/event-stream")
	req.Header.Set("Content-Type", "application/json")
	client := http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	if res.StatusCode != 200 {
		return nil, errors.New("provider unavailable")
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, 256<<10))
	if err != nil {
		return nil, err
	}
	return parseSearch(string(raw)), nil
}

func parseSearch(raw string) []searchHit {
	if _, data, ok := strings.Cut(raw, "data: "); strings.HasPrefix(raw, "event:") && ok {
		raw, _, _ = strings.Cut(data, "\n")
	}
	var result struct {
		Result struct {
			IsError bool
			Content []struct{ Text string }
		}
	}
	if json.Unmarshal([]byte(raw), &result) != nil || result.Result.IsError {
		return nil
	}
	var hits []searchHit
	for _, c := range result.Result.Content {
		for _, block := range strings.Split(c.Text, "\n---\n") {
			lines := strings.SplitN(strings.TrimSpace(block), "\n", 3)
			if len(lines) != 3 || !strings.HasPrefix(lines[0], "Title: ") || !strings.HasPrefix(lines[1], "URL: ") {
				continue
			}
			title := strings.TrimSpace(strings.TrimPrefix(lines[0], "Title: "))
			link := strings.TrimSpace(strings.TrimPrefix(lines[1], "URL: "))
			u, err := url.Parse(link)
			if err != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || len(link) > 500 {
				continue
			}
			hits = append(hits, searchHit{matrix.Source{Title: shorten(title, 130), URL: link}, shorten(lines[2], 1100)})
			if len(hits) == 4 {
				return hits
			}
		}
	}
	return hits
}
func shorten(s string, n int) string { r := []rune(s); return string(r[:min(n, len(r))]) }
