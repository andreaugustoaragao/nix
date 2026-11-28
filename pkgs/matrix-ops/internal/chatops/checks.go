package chatops

import (
	"context"
	"crypto/tls"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"strings"
	"time"

	"faragao.net/matrix-ops/internal/clients"
)

// CheckResult holds a single PASS/FAIL probe outcome.
type CheckResult struct {
	Category string
	Name     string
	OK       bool
	Detail   string
}

var validCheckSubsets = map[string]bool{
	"all":        true,
	"tls":        true,
	"dns":        true,
	"obs":        true,
	"loki":       true,
	"fleet":      true,
	"cloudflare": true,
	"immich":     true,
}

// RunChecks executes lightweight read-only probes from maui against local/internal/edge targets.
func RunChecks(ctx context.Context, subset string, be *clients.Backend) ([]CheckResult, error) {
	sub := strings.ToLower(strings.TrimSpace(subset))
	if sub == "" {
		sub = "all"
	}
	if !validCheckSubsets[sub] {
		return nil, fmt.Errorf("unknown check subset %q (want all|tls|dns|obs|loki|fleet|cloudflare|immich)", sub)
	}

	var results []CheckResult
	want := func(name string) bool { return sub == "all" || sub == name }

	if want("tls") {
		results = append(results, checkTLS(ctx, be)...)
	}
	if want("dns") {
		results = append(results, checkDNS(ctx, be)...)
	}
	if want("obs") {
		results = append(results, checkObs(ctx, be)...)
	}
	if want("loki") {
		results = append(results, checkLoki(ctx, be)...)
	}
	if want("fleet") {
		results = append(results, checkFleet(ctx, be)...)
	}
	if want("cloudflare") {
		results = append(results, checkCloudflare(ctx, be)...)
	}
	if want("immich") {
		results = append(results, checkImmich(ctx, be)...)
	}
	return results, nil
}

func checkTLS(ctx context.Context, be *clients.Backend) []CheckResult {
	targets := []struct {
		host       string
		path       string
		wantStatus int
	}{
		{"monitoring.faragao.net", "/api/health", 200},
		{"vw.faragao.net", "/alive", 200},
		{"matrix.faragao.net", "/_matrix/client/versions", 200},
		{"auth.faragao.net", "/-/health/live/", 200},
		{"photos.faragao.net", "/api/server/ping", 200},
		{"wifi.faragao.net", "/admin/login.jsp", 200},
		{"printer.faragao.net", "/", 200},
		{"teka-web.faragao.net", "/", 200},
		{"chief-tui-mgmt.faragao.net", "/", 200},
	}

	var out []CheckResult
	for _, t := range targets {
		status, daysLeft, err := probeLocalTLS(ctx, t.host, t.path)
		if err != nil {
			out = append(out, CheckResult{Category: "tls", Name: t.host, OK: false, Detail: err.Error()})
			continue
		}
		ok := status == t.wantStatus && daysLeft >= 14
		out = append(out, CheckResult{
			Category: "tls",
			Name:     t.host,
			OK:       ok,
			Detail:   fmt.Sprintf("HTTP %d · %.1fd", status, daysLeft),
		})
	}

	if v, ok, err := be.ScalarValue(ctx, `(netwatch_opnsense_webgui_cert_expiry_seconds - time()) / 86400`); err == nil && ok {
		out = append(out, CheckResult{
			Category: "tls",
			Name:     "chief-tui-opn WebGUI",
			OK:       v >= 14,
			Detail:   fmt.Sprintf("%.1fd (netwatch telemetry)", v),
		})
	}
	return out
}

func probeLocalTLS(ctx context.Context, vhost, path string) (int, float64, error) {
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	tr := &http.Transport{
		DialContext: func(c context.Context, network, _ string) (net.Conn, error) {
			return dialer.DialContext(c, "tcp4", "127.0.0.1:443")
		},
		TLSClientConfig: &tls.Config{
			ServerName: vhost,
			MinVersion: tls.VersionTLS12,
		},
	}
	defer tr.CloseIdleConnections()

	client := &http.Client{
		Transport: tr,
		Timeout:   7 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://"+vhost+path, nil)
	if err != nil {
		return 0, 0, err
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, 0, err
	}
	_ = resp.Body.Close()

	var days float64
	if resp.TLS != nil && len(resp.TLS.PeerCertificates) > 0 {
		days = time.Until(resp.TLS.PeerCertificates[0].NotAfter).Hours() / 24.0
	}
	return resp.StatusCode, days, nil
}

func checkDNS(ctx context.Context, be *clients.Backend) []CheckResult {
	var out []CheckResult
	samples, err := be.QueryProm(ctx, `probe_success{job="blackbox_dns"}`)
	if err != nil {
		out = append(out, CheckResult{Category: "dns", Name: "blackbox_dns", OK: false, Detail: err.Error()})
	} else {
		for _, s := range samples {
			name := s.Metric["instance"]
			if name == "" {
				name = s.Metric["check"]
			}
			out = append(out, CheckResult{
				Category: "dns",
				Name:     name,
				OK:       s.Value == 1,
				Detail:   fmt.Sprintf("probe_success=%.0f", s.Value),
			})
		}
	}

	res := &net.Resolver{
		PreferGo: true,
		Dial: func(c context.Context, network, _ string) (net.Conn, error) {
			return (&net.Dialer{Timeout: 3 * time.Second}).DialContext(c, "udp4", "192.168.100.2:53")
		},
	}
	for _, want := range []struct {
		host string
		ip   string
	}{
		{"maui.faragao.net", "192.168.40.3"},
		{"tala.faragao.net", "192.168.40.10"},
		{"photos.faragao.net", "192.168.40.3"},
	} {
		ips, err := res.LookupHost(ctx, want.host)
		ok := err == nil && len(ips) > 0 && ips[0] == want.ip
		detail := ""
		if err != nil {
			detail = err.Error()
		} else {
			detail = strings.Join(ips, ",")
		}
		out = append(out, CheckResult{
			Category: "dns",
			Name:     "split:" + want.host,
			OK:       ok,
			Detail:   detail,
		})
	}
	return out
}

func checkObs(ctx context.Context, be *clients.Backend) []CheckResult {
	var out []CheckResult

	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, be.PrometheusURL+"/api/v1/targets", nil)
	resp, err := be.HTTP.Do(req)
	if err != nil {
		out = append(out, CheckResult{Category: "obs", Name: "prometheus_targets", OK: false, Detail: err.Error()})
	} else {
		var body struct {
			Data struct {
				ActiveTargets []struct {
					Health string            `json:"health"`
					Labels map[string]string `json:"labels"`
				} `json:"activeTargets"`
			} `json:"data"`
		}
		_ = json.NewDecoder(resp.Body).Decode(&body)
		_ = resp.Body.Close()
		up := 0
		var down []string
		for _, t := range body.Data.ActiveTargets {
			if t.Health == "up" {
				up++
			} else {
				down = append(down, t.Labels["job"]+"/"+t.Labels["instance"])
			}
		}
		detail := fmt.Sprintf("%d/%d targets up", up, len(body.Data.ActiveTargets))
		if len(down) > 0 {
			detail += " (down: " + strings.Join(down, ", ") + ")"
		}
		out = append(out, CheckResult{
			Category: "obs",
			Name:     "prometheus_targets",
			OK:       len(body.Data.ActiveTargets) > 0 && len(down) == 0,
			Detail:   detail,
		})
	}

	alerts, err := be.ActiveAlerts(ctx)
	if err != nil {
		out = append(out, CheckResult{Category: "obs", Name: "alertmanager", OK: false, Detail: err.Error()})
	} else {
		out = append(out, CheckResult{
			Category: "obs",
			Name:     "alertmanager",
			OK:       len(alerts) == 0,
			Detail:   fmt.Sprintf("%d firing alert(s)", len(alerts)),
		})
	}

	gReq, _ := http.NewRequestWithContext(ctx, http.MethodGet, "http://127.0.0.1:2342/api/health", nil)
	gResp, err := be.HTTP.Do(gReq)
	if err != nil {
		out = append(out, CheckResult{Category: "obs", Name: "grafana", OK: false, Detail: err.Error()})
	} else {
		var gh struct {
			Database string `json:"database"`
			Version  string `json:"version"`
		}
		_ = json.NewDecoder(gResp.Body).Decode(&gh)
		_ = gResp.Body.Close()
		out = append(out, CheckResult{
			Category: "obs",
			Name:     "grafana",
			OK:       gResp.StatusCode == 200 && gh.Database == "ok",
			Detail:   fmt.Sprintf("HTTP %d db=%s v%s", gResp.StatusCode, gh.Database, gh.Version),
		})
	}
	return out
}

func checkLoki(ctx context.Context, be *clients.Backend) []CheckResult {
	var out []CheckResult

	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, be.LokiURL+"/ready", nil)
	if be.LokiToken != "" {
		req.Header.Set("Authorization", "Bearer "+be.LokiToken)
	}
	resp, err := be.HTTP.Do(req)
	if err != nil {
		out = append(out, CheckResult{Category: "loki", Name: "gateway_ready", OK: false, Detail: err.Error()})
	} else {
		_ = resp.Body.Close()
		out = append(out, CheckResult{
			Category: "loki",
			Name:     "gateway_ready",
			OK:       resp.StatusCode == 200,
			Detail:   fmt.Sprintf("HTTP %d", resp.StatusCode),
		})
	}

	devs, dOK, _ := be.ScalarValue(ctx, `count(loki_device_logs_24h > 0)`)
	tot, tOK, _ := be.ScalarValue(ctx, `count(loki_device_logs_24h)`)
	out = append(out, CheckResult{
		Category: "loki",
		Name:     "device_coverage_24h",
		OK:       dOK && tOK && tot > 0 && devs == tot,
		Detail:   fmt.Sprintf("%.0f/%.0f devices active", devs, tot),
	})

	age, aOK, _ := be.ScalarValue(ctx, `max(loki_canary_age_seconds)`)
	out = append(out, CheckResult{
		Category: "loki",
		Name:     "canary_freshness",
		OK:       aOK && age <= 900,
		Detail:   fmt.Sprintf("max age %.0fs", age),
	})

	drops, _, _ := be.ScalarValue(ctx, `sum(increase(loki_write_dropped_entries_total[15m])) or vector(0)`)
	out = append(out, CheckResult{
		Category: "loki",
		Name:     "alloy_drops_15m",
		OK:       drops == 0,
		Detail:   fmt.Sprintf("%.0f dropped", drops),
	})
	return out
}

func checkFleet(ctx context.Context, be *clients.Backend) []CheckResult {
	var out []CheckResult
	if nw, err := be.GetNetwatchStatus(ctx); err != nil {
		out = append(out, CheckResult{Category: "fleet", Name: "netwatch_api", OK: false, Detail: err.Error()})
	} else {
		urgent := 0
		for _, f := range nw.OpenFindings {
			if f.Severity == "urgent" {
				urgent++
			}
		}
		out = append(out, CheckResult{
			Category: "fleet",
			Name:     "netwatch_urgent",
			OK:       urgent == 0 && nw.LastHeartbeatErr == "",
			Detail:   fmt.Sprintf("%d urgent / %d open · %d devices · maint=%v", urgent, nw.OpenCount, nw.FleetDevices, nw.MaintenanceActive),
		})
	}

	samples, err := be.QueryProm(ctx, `probe_success{job="blackbox_icmp"}`)
	if err == nil {
		up := 0
		for _, s := range samples {
			if s.Value == 1 {
				up++
			}
		}
		out = append(out, CheckResult{
			Category: "fleet",
			Name:     "icmp_fleet",
			OK:       len(samples) > 0 && up == len(samples),
			Detail:   fmt.Sprintf("%d/%d ICMP reachable", up, len(samples)),
		})
	}
	return out
}

func checkCloudflare(ctx context.Context, be *clients.Backend) []CheckResult {
	var out []CheckResult
	samples, err := be.QueryProm(ctx, `external_probe_success`)
	if err != nil {
		return []CheckResult{{Category: "cloudflare", Name: "external_probe_success", OK: false, Detail: err.Error()}}
	}
	for _, s := range samples {
		host := s.Metric["host"]
		if host == "" {
			host = s.Metric["service"]
		}
		out = append(out, CheckResult{
			Category: "cloudflare",
			Name:     host,
			OK:       s.Value == 1,
			Detail:   fmt.Sprintf("edge_probe=%.0f", s.Value),
		})
	}
	return out
}

func checkImmich(ctx context.Context, be *clients.Backend) []CheckResult {
	var out []CheckResult
	status, daysLeft, err := probeLocalTLS(ctx, "photos.faragao.net", "/api/server/ping")
	if err != nil {
		out = append(out, CheckResult{Category: "immich", Name: "photos.faragao.net", OK: false, Detail: err.Error()})
	} else {
		out = append(out, CheckResult{
			Category: "immich",
			Name:     "photos.faragao.net",
			OK:       status == 200 && daysLeft >= 14,
			Detail:   fmt.Sprintf("HTTP %d · %.1fd", status, daysLeft),
		})
	}
	v, ok, _ := be.ScalarValue(ctx, `node_systemd_unit_state{device="tala",name="immich-server.service",state="active"}`)
	out = append(out, CheckResult{
		Category: "immich",
		Name:     "immich-server@tala",
		OK:       ok && v == 1,
		Detail:   fmt.Sprintf("systemd active=%.0f", v),
	})
	return out
}
