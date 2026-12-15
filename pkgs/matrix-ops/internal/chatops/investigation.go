package chatops

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

// The assistant selects an expression and time bounds, never a URL, method,
// headers or credentials. The same stateless bridge serves every local turn.
type toolInput struct {
	Name, Query, Root, Host string
	Window, Offset, Step    string
}

const maxDataset = 80 << 10

func (b *Bot) investigation(ctx context.Context, in toolInput, now time.Time) []byte {
	var data any
	var err error
	if len(in.Query) > 2048 {
		err = errors.New("Expression exceeds 2048 bytes")
	} else if in.Name == "grafana" {
		data, err = b.grafana(in.Query)
	} else {
		data, err = b.telemetry(ctx, in, now)
	}
	if err == nil {
		if raw, e := json.Marshal(data); e == nil && len(raw) <= maxDataset {
			return raw
		}
		err = errors.New("Result too large. Filter or aggregate, or increase the step")
	}
	raw, _ := json.Marshal(map[string]string{"error": err.Error()})
	return raw
}

func duration(s string, fallback time.Duration) (time.Duration, error) {
	if s == "" {
		return fallback, nil
	}
	if d, ok := strings.CutSuffix(s, "d"); ok {
		n, err := strconv.Atoi(d)
		if err != nil || n < 0 || n > 30 {
			return 0, errors.New("invalid days")
		}
		return time.Duration(n) * 24 * time.Hour, nil
	}
	return time.ParseDuration(s)
}

// Add a fleet matcher to each stream selector, including both sides of
// binary expressions. Quoted strings and comments must not create selectors.
func fleetQuery(expr string) (string, error) {
	var devices []string
	for dev, allowed := range allowedLogDev {
		if allowed && dev != "all" {
			devices = append(devices, regexp.QuoteMeta(dev))
		}
	}
	sort.Strings(devices)
	scope := "device=~" + strconv.Quote(strings.Join(devices, "|")) + ","
	var out strings.Builder
	var quote byte
	selectors := 0
	for i := 0; i < len(expr); i++ {
		c := expr[i]
		out.WriteByte(c)
		if quote != 0 {
			if c == quote {
				quote = 0
			} else if c == '\\' && quote == '"' && i+1 < len(expr) {
				i++
				out.WriteByte(expr[i])
			}
			continue
		}
		switch c {
		case '"', 96:
			quote = c
		case '#':
			return "", errors.New("Omit LogQL comments")
		case '{':
			selectors++
			out.WriteString(scope)
		}
	}
	if selectors == 0 || selectors > 6 || quote != 0 {
		return "", errors.New("Supply a LogQL expression with 1–6 complete stream selectors")
	}
	return out.String(), nil
}

func queryParams(in toolInput, now time.Time) (string, url.Values, error) {
	isLog := in.Name == "logql"
	if (!isLog && in.Name != "promql") || strings.TrimSpace(in.Query) == "" {
		return "", nil, errors.New("Supply a query expression")
	}
	off, err := duration(in.Offset, 0)
	if err != nil || off < 0 || off > 30*24*time.Hour {
		return "", nil, errors.New("Use an offset between 0 and 30d")
	}
	end := now.Add(-off).Truncate(time.Second)
	params := url.Values{}
	base := "/api/v1/query"
	maxWindow, defaultWindow := 7*24*time.Hour, time.Duration(0)
	expr := in.Query
	if isLog {
		expr, err = fleetQuery(expr)
		if err != nil {
			return "", nil, err
		}
		base = "/loki" + base
		maxWindow, defaultWindow = maxLogWindow, time.Hour
		params.Set("limit", strconv.Itoa(maxLogLines))
		params.Set("direction", "backward")
	} else {
		params.Set("timeout", "8s")
		params.Set("limit", "65")
	}
	params.Set("query", expr)
	if !isLog && in.Window == "" && in.Step == "" {
		params.Set("time", strconv.FormatInt(end.Unix(), 10))
		return base, params, nil
	}
	window, err := duration(in.Window, defaultWindow)
	if err != nil || window < time.Second || window > maxWindow {
		return "", nil, fmt.Errorf("Use a window of 1s to %dh", int(maxWindow.Hours()))
	}
	step, err := duration(in.Step, max(15, (window/time.Second+119)/120)*time.Second)
	if err != nil || step < time.Second || step%time.Second != 0 || window/step > 240 {
		return "", nil, errors.New("Use a whole-second step with at most 240 intervals, or omit step")
	}
	params.Set("step", strconv.FormatInt(int64(step/time.Second), 10))
	start := end.Add(-window)
	if isLog {
		params.Set("start", strconv.FormatInt(start.UnixNano(), 10))
		params.Set("end", strconv.FormatInt(end.UnixNano(), 10))
	} else {
		params.Set("start", strconv.FormatInt(start.Unix(), 10))
		params.Set("end", strconv.FormatInt(end.Unix(), 10))
	}
	return base + "_range", params, nil
}

func (b *Bot) telemetry(ctx context.Context, in toolInput, now time.Time) (any, error) {
	path, params, err := queryParams(in, now)
	if err != nil {
		return nil, err
	}
	base := b.Backend.PrometheusURL
	if in.Name == "logql" {
		if b.Backend.LokiToken == "" {
			return nil, errors.New("Loki unavailable")
		}
		base = b.Backend.LokiURL
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, base+path+"?"+params.Encode(), nil)
	if err != nil {
		return nil, errors.New("Telemetry source unavailable")
	}
	if in.Name == "logql" {
		req.Header.Set("Authorization", "Bearer "+b.Backend.LokiToken)
	}
	client := *b.Backend.HTTP
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	resp, err := client.Do(req)
	if err != nil {
		return nil, errors.New("Telemetry source unreachable or timed out")
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s returned HTTP %d. Check expression, filters and time bounds", in.Name, resp.StatusCode)
	}
	const maxResponse = 2 << 20
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxResponse+1))
	if err != nil || len(raw) > maxResponse {
		return nil, errors.New("Incomplete or oversized response. Filter or aggregate the query")
	}
	return decodeTelemetry(raw, now.Location())
}
