// Package clients provides lightweight HTTP clients for Prometheus, Alertmanager, Loki, and netwatch.
package clients

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
)

// Sample is one instant-vector metric/value pair returned by Prometheus.
type Sample struct {
	Metric map[string]string
	Value  float64
}

// LogEntry is a parsed log line returned by Loki query_range.
type LogEntry struct {
	Timestamp time.Time
	UnixNS    int64
	Stream    map[string]string
	Line      string
}

// AlertmanagerAlert represents an alert returned by GET /api/v2/alerts.
type AlertmanagerAlert struct {
	Labels      map[string]string `json:"labels"`
	Annotations map[string]string `json:"annotations"`
	StartsAt    time.Time         `json:"startsAt"`
	EndsAt      time.Time         `json:"endsAt"`
	Status      struct {
		State       string   `json:"state"`
		SilencedBy  []string `json:"silencedBy"`
		InhibitedBy []string `json:"inhibitedBy"`
	} `json:"status"`
}

// SilenceMatcher is an Alertmanager v2 label matcher.
type SilenceMatcher struct {
	Name    string `json:"name"`
	Value   string `json:"value"`
	IsRegex bool   `json:"isRegex"`
	IsEqual bool   `json:"isEqual"`
}

// Silence represents an Alertmanager v2 silence.
type Silence struct {
	ID        string           `json:"id"`
	Matchers  []SilenceMatcher `json:"matchers"`
	StartsAt  time.Time        `json:"startsAt"`
	EndsAt    time.Time        `json:"endsAt"`
	CreatedBy string           `json:"createdBy"`
	Comment   string           `json:"comment"`
	Status    struct {
		State string `json:"state"`
	} `json:"status"`
}

// NetwatchFinding summarizes an open netwatch finding for Matrix reporting.
type NetwatchFinding struct {
	ID       string `json:"id"`
	Category string `json:"category"`
	Severity string `json:"severity"`
	Device   string `json:"device"`
	Status   string `json:"status"`
	Title    string `json:"title"`
	Summary  string `json:"summary"`
}

// NetwatchStatus mirrors netwatch GET /api/status.
type NetwatchStatus struct {
	Service           string            `json:"service"`
	OpenCount         int               `json:"open_count"`
	OpenFindings      []NetwatchFinding `json:"open_findings"`
	FleetDevices      int               `json:"fleet_devices"`
	MaintenanceActive bool              `json:"maintenance_active"`
	MaintenanceUntil  string            `json:"maintenance_until,omitempty"`
	MaintenanceNote   string            `json:"maintenance_note,omitempty"`
	LastSnapshot      string            `json:"last_snapshot,omitempty"`
	OPNsenseVersion   string            `json:"opnsense_version,omitempty"`
	LastHeartbeatOK   string            `json:"last_heartbeat_ok,omitempty"`
	LastHeartbeatErr  string            `json:"last_heartbeat_err,omitempty"`
}

// MaintenanceResponse mirrors netwatch POST /api/maintenance.
type MaintenanceResponse struct {
	OK                bool   `json:"ok"`
	MaintenanceActive bool   `json:"maintenance_active"`
	MaintenanceUntil  string `json:"maintenance_until,omitempty"`
	Note              string `json:"note,omitempty"`
}

// Backend groups all upstream HTTP clients used by briefings, watchers, and ChatOps.
type Backend struct {
	PrometheusURL      string
	AlertmanagerURL    string
	LokiURL            string
	LokiToken          string
	NetwatchURL        string
	NetwatchFleetToken string
	HTTP               *http.Client
}

// NewBackend creates an initialized Backend client wrapper.
func NewBackend(promURL, amURL, lokiURL, lokiToken, nwURL, nwToken string) *Backend {
	return &Backend{
		PrometheusURL:      strings.TrimRight(promURL, "/"),
		AlertmanagerURL:    strings.TrimRight(amURL, "/"),
		LokiURL:            strings.TrimRight(lokiURL, "/"),
		LokiToken:          strings.TrimSpace(lokiToken),
		NetwatchURL:        strings.TrimRight(nwURL, "/"),
		NetwatchFleetToken: strings.TrimSpace(nwToken),
		HTTP:               &http.Client{Timeout: 10 * time.Second},
	}
}

// QueryProm evaluates an instant PromQL query on Prometheus.
func (b *Backend) QueryProm(ctx context.Context, promql string) ([]Sample, error) {
	u := b.PrometheusURL + "/api/v1/query?query=" + url.QueryEscape(promql)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	resp, err := b.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("prom HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var decoded struct {
		Status string `json:"status"`
		Error  string `json:"error"`
		Data   struct {
			Result []struct {
				Metric map[string]string `json:"metric"`
				Value  [2]any            `json:"value"`
			} `json:"result"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return nil, err
	}
	if decoded.Status != "success" {
		return nil, fmt.Errorf("prom %s: %s", decoded.Status, decoded.Error)
	}
	out := make([]Sample, 0, len(decoded.Data.Result))
	for _, r := range decoded.Data.Result {
		valStr, _ := r.Value[1].(string)
		v, err := strconv.ParseFloat(valStr, 64)
		if err != nil {
			continue
		}
		out = append(out, Sample{Metric: r.Metric, Value: v})
	}
	return out, nil
}

// ScalarValue returns the first value of an instant PromQL query and whether any series matched.
func (b *Backend) ScalarValue(ctx context.Context, promql string) (float64, bool, error) {
	samples, err := b.QueryProm(ctx, promql)
	if err != nil {
		return 0, false, err
	}
	if len(samples) == 0 {
		return 0, false, nil
	}
	return samples[0].Value, true, nil
}

// ActiveAlerts lists active, unsilenced Alertmanager alerts.
func (b *Backend) ActiveAlerts(ctx context.Context) ([]AlertmanagerAlert, error) {
	u := b.AlertmanagerURL + "/api/v2/alerts?active=true&silenced=false&inhibited=false"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	resp, err := b.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("alertmanager HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var out []AlertmanagerAlert
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return out, nil
}

// ActiveSilences lists active or pending Alertmanager silences.
func (b *Backend) ActiveSilences(ctx context.Context) ([]Silence, error) {
	u := b.AlertmanagerURL + "/api/v2/silences"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return nil, err
	}
	resp, err := b.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("alertmanager silences HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var all []Silence
	if err := json.Unmarshal(raw, &all); err != nil {
		return nil, err
	}
	active := make([]Silence, 0, len(all))
	for _, s := range all {
		if s.Status.State == "active" || s.Status.State == "pending" {
			active = append(active, s)
		}
	}
	return active, nil
}

// CreateSilence registers a timed Alertmanager silence.
func (b *Backend) CreateSilence(ctx context.Context, matchers []SilenceMatcher, dur time.Duration, createdBy, comment string) (string, time.Time, error) {
	now := time.Now().UTC()
	endsAt := now.Add(dur)
	payload := struct {
		Matchers  []SilenceMatcher `json:"matchers"`
		StartsAt  time.Time        `json:"startsAt"`
		EndsAt    time.Time        `json:"endsAt"`
		CreatedBy string           `json:"createdBy"`
		Comment   string           `json:"comment"`
	}{
		Matchers:  matchers,
		StartsAt:  now,
		EndsAt:    endsAt,
		CreatedBy: createdBy,
		Comment:   comment,
	}
	rawBody, err := json.Marshal(payload)
	if err != nil {
		return "", time.Time{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.AlertmanagerURL+"/api/v2/silences", bytes.NewReader(rawBody))
	if err != nil {
		return "", time.Time{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := b.HTTP.Do(req)
	if err != nil {
		return "", time.Time{}, err
	}
	defer resp.Body.Close()
	rawResp, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return "", time.Time{}, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return "", time.Time{}, fmt.Errorf("alertmanager silence HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(rawResp)))
	}
	var out struct {
		SilenceID string `json:"silenceID"`
	}
	if err := json.Unmarshal(rawResp, &out); err != nil {
		return "", time.Time{}, err
	}
	return out.SilenceID, endsAt, nil
}

// DeleteSilence expires/deletes an Alertmanager silence by ID.
func (b *Backend) DeleteSilence(ctx context.Context, id string) error {
	endpoint := b.AlertmanagerURL + "/api/v2/silence/" + url.PathEscape(id)
	req, err := http.NewRequestWithContext(ctx, http.MethodDelete, endpoint, nil)
	if err != nil {
		return err
	}
	resp, err := b.HTTP.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
		return fmt.Errorf("alertmanager unsilence HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	return nil
}

// QueryLokiRange runs a bounded LogQL query against authenticated Loki gateway.
func (b *Backend) QueryLokiRange(ctx context.Context, logql string, startNS, endNS int64, limit int, direction string) ([]LogEntry, error) {
	if b.LokiToken == "" {
		return nil, fmt.Errorf("missing LOKI_QUERY_TOKEN")
	}
	if direction == "" {
		direction = "backward"
	}
	q := url.Values{}
	q.Set("query", logql)
	q.Set("start", strconv.FormatInt(startNS, 10))
	q.Set("end", strconv.FormatInt(endNS, 10))
	q.Set("limit", strconv.Itoa(limit))
	q.Set("direction", direction)

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, b.LokiURL+"/loki/api/v1/query_range?"+q.Encode(), nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+b.LokiToken)
	resp, err := b.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("loki HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var decoded struct {
		Status string `json:"status"`
		Data   struct {
			Result []struct {
				Stream map[string]string `json:"stream"`
				Values [][2]*string      `json:"values"`
			} `json:"result"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &decoded); err != nil {
		return nil, err
	}
	if decoded.Status != "success" || decoded.Data.Result == nil {
		return nil, fmt.Errorf("incomplete Loki range result")
	}
	var entries []LogEntry
	for _, stream := range decoded.Data.Result {
		for _, pair := range stream.Values {
			if pair[0] == nil || pair[1] == nil {
				return nil, fmt.Errorf("incomplete Loki log entry")
			}
			ns, err := strconv.ParseInt(*pair[0], 10, 64)
			if err != nil {
				return nil, fmt.Errorf("invalid Loki entry timestamp")
			}
			entries = append(entries, LogEntry{
				Timestamp: time.Unix(0, ns),
				UnixNS:    ns,
				Stream:    stream.Stream,
				Line:      *pair[1],
			})
		}
	}
	if direction == "forward" {
		sort.Slice(entries, func(i, j int) bool { return entries[i].UnixNS < entries[j].UnixNS })
	} else {
		sort.Slice(entries, func(i, j int) bool { return entries[i].UnixNS > entries[j].UnixNS })
	}
	return entries, nil
}

// GetNetwatchStatus calls GET /api/status on tala netwatch using FleetToken.
func (b *Backend) GetNetwatchStatus(ctx context.Context) (*NetwatchStatus, error) {
	if b.NetwatchFleetToken == "" {
		return nil, fmt.Errorf("missing NETWATCH_FLEET_TOKEN")
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, b.NetwatchURL+"/api/status", nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+b.NetwatchFleetToken)
	resp, err := b.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, 2<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("netwatch status HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var out NetwatchStatus
	if err := json.Unmarshal(raw, &out); err != nil {
		return nil, err
	}
	return &out, nil
}

// SetNetwatchMaintenance calls POST /api/maintenance on tala netwatch using FleetToken.
func (b *Backend) SetNetwatchMaintenance(ctx context.Context, minutes int, note string) (*MaintenanceResponse, error) {
	if b.NetwatchFleetToken == "" {
		return nil, fmt.Errorf("missing NETWATCH_FLEET_TOKEN")
	}
	rawBody, err := json.Marshal(map[string]any{
		"minutes": minutes,
		"note":    note,
	})
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, b.NetwatchURL+"/api/maintenance", bytes.NewReader(rawBody))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Authorization", "Bearer "+b.NetwatchFleetToken)
	req.Header.Set("Content-Type", "application/json")
	resp, err := b.HTTP.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	rawResp, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, fmt.Errorf("netwatch maintenance HTTP %d: %s", resp.StatusCode, strings.TrimSpace(string(rawResp)))
	}
	var out MaintenanceResponse
	if err := json.Unmarshal(rawResp, &out); err != nil {
		return nil, err
	}
	return &out, nil
}
