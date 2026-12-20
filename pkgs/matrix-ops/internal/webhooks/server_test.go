package webhooks

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"sync"
	"testing"

	"faragao.net/matrix-ops/internal/clients"
	"faragao.net/matrix-ops/internal/matrix"
	"faragao.net/matrix-ops/internal/metrics"
	"faragao.net/matrix-ops/internal/state"
)

type recordedMsg struct {
	RoomID            string
	MsgType           string
	Plain             string
	HTML              string
	ThreadRootEventID string
	EventID           string
}

type testMatrixServer struct {
	*httptest.Server
	client *matrix.Client
	mu     sync.Mutex
	msgs   []recordedMsg
}

func newTestMatrixServer(t *testing.T) *testMatrixServer {
	t.Helper()
	tms := &testMatrixServer{}
	tms.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer test-token" {
			http.Error(w, "unauthorized", http.StatusUnauthorized)
			return
		}
		if r.Method != http.MethodPut || !strings.HasPrefix(r.URL.Path, "/_matrix/client/v3/rooms/") {
			http.NotFound(w, r)
			return
		}
		rest := strings.TrimPrefix(r.URL.Path, "/_matrix/client/v3/rooms/")
		parts := strings.Split(rest, "/")
		if len(parts) != 4 || parts[1] != "send" || parts[2] != "m.room.message" {
			http.NotFound(w, r)
			return
		}
		roomID, err := url.PathUnescape(parts[0])
		if err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		var body struct {
			MsgType       string `json:"msgtype"`
			Body          string `json:"body"`
			FormattedBody string `json:"formatted_body"`
			RelatesTo     *struct {
				EventID string `json:"event_id"`
			} `json:"m.relates_to"`
		}
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			http.Error(w, err.Error(), http.StatusBadRequest)
			return
		}
		threadRoot := ""
		if body.RelatesTo != nil {
			threadRoot = body.RelatesTo.EventID
		}
		tms.mu.Lock()
		id := fmt.Sprintf("$ev-%d", len(tms.msgs)+1)
		tms.msgs = append(tms.msgs, recordedMsg{
			RoomID:            roomID,
			MsgType:           body.MsgType,
			Plain:             body.Body,
			HTML:              body.FormattedBody,
			ThreadRootEventID: threadRoot,
			EventID:           id,
		})
		tms.mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]string{"event_id": id})
	}))
	t.Cleanup(tms.Server.Close)
	tms.client = matrix.NewClient(tms.Server.URL, "test-token")
	return tms
}

func TestDashboardForAlertMapping(t *testing.T) {
	cases := []struct {
		alert string
		want  string
	}{
		{"TekaVolumeSpaceWarning", "faragao-storage"},
		{"BtrfsDeviceErrors", "faragao-storage"},
		{"TamatoaUplinkDown", "faragao-network-switch"},
		{"TLSCertExpiringSoon", "faragao-dns-web-tls"},
		{"LogCanaryMissing", "faragao-logs-explorer"},
		{"NetwatchUrgentFinding", "faragao-security"},
		{"HostUnreachable", "faragao-servers"},
		{"SomethingCustom", "faragao-fleet"},
	}
	for _, tc := range cases {
		uid, _ := DashboardForAlert(tc.alert)
		if uid != tc.want {
			t.Errorf("DashboardForAlert(%q) = %q, want %q", tc.alert, uid, tc.want)
		}
	}
}

func TestAlertmanagerFiringResolvedThreading(t *testing.T) {
	sender := newTestMatrixServer(t)
	st, err := state.Load("")
	if err != nil {
		t.Fatal(err)
	}
	srv := &Server{
		Sender:          sender.client,
		Store:           st,
		Metrics:         metrics.New(),
		WebhookToken:    "secret-token-12345",
		AlertsRoomID:    "!alerts:matrix.faragao.net",
		BriefingsRoomID: "!briefings:matrix.faragao.net",
		ChangesRoomID:   "!changes:matrix.faragao.net",
		GrafanaBaseURL:  "https://monitoring.faragao.net",
	}
	h := srv.Handler()

	// 1. Firing alert -> root event in #ops-alerts
	firingBody, _ := json.Marshal(map[string]any{
		"status":   "firing",
		"groupKey": "{}:{alertname=\"TamatoaUplinkDown\",device=\"tamatoa\"}",
		"commonLabels": map[string]string{
			"alertname": "TamatoaUplinkDown",
			"device":    "tamatoa",
			"severity":  "critical",
		},
		"commonAnnotations": map[string]string{
			"summary": "Core switch uplink down on tamatoa",
		},
		"alerts": []map[string]any{{"status": "firing"}},
	})
	req1 := httptest.NewRequest(http.MethodPost, "/webhook/alertmanager", bytes.NewReader(firingBody))
	req1.RemoteAddr = "127.0.0.1:45678"
	rec1 := httptest.NewRecorder()
	h.ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusOK {
		t.Fatalf("firing status=%d body=%s", rec1.Code, rec1.Body.String())
	}

	// 2. Resolved alert -> replies in-thread to $ev-1
	resBody, _ := json.Marshal(map[string]any{
		"status":   "resolved",
		"groupKey": "{}:{alertname=\"TamatoaUplinkDown\",device=\"tamatoa\"}",
		"commonLabels": map[string]string{
			"alertname": "TamatoaUplinkDown",
			"device":    "tamatoa",
			"severity":  "critical",
		},
		"commonAnnotations": map[string]string{
			"summary": "Core switch uplink down on tamatoa",
		},
		"alerts": []map[string]any{{"status": "resolved"}},
	})
	req2 := httptest.NewRequest(http.MethodPost, "/webhook/alertmanager", bytes.NewReader(resBody))
	req2.RemoteAddr = "127.0.0.1:45679"
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("resolved status=%d body=%s", rec2.Code, rec2.Body.String())
	}

	if len(sender.msgs) != 2 {
		t.Fatalf("sent=%d want 2", len(sender.msgs))
	}
	if sender.msgs[0].RoomID != "!alerts:matrix.faragao.net" || sender.msgs[0].MsgType != "m.text" || sender.msgs[0].ThreadRootEventID != "" {
		t.Fatalf("unexpected firing msg: %+v", sender.msgs[0])
	}
	if !strings.Contains(sender.msgs[0].HTML, "faragao-network-switch") {
		t.Fatalf("expected dashboard link in HTML: %s", sender.msgs[0].HTML)
	}
	if sender.msgs[1].MsgType != "m.notice" || sender.msgs[1].ThreadRootEventID != "$ev-1" {
		t.Fatalf("resolved reply type/thread=%q/%q want m.notice/$ev-1", sender.msgs[1].MsgType, sender.msgs[1].ThreadRootEventID)
	}

	// Non-loopback Alertmanager caller rejected
	reqRemote := httptest.NewRequest(http.MethodPost, "/webhook/alertmanager", bytes.NewReader(firingBody))
	reqRemote.RemoteAddr = "192.168.10.75:40000"
	recRemote := httptest.NewRecorder()
	h.ServeHTTP(recRemote, reqRemote)
	if recRemote.Code != http.StatusForbidden {
		t.Fatalf("non-loopback alertmanager status=%d want 403", recRemote.Code)
	}
}

func TestNetwatchWebhookAuthAndRouting(t *testing.T) {
	sender := newTestMatrixServer(t)
	st, _ := state.Load("")
	srv := &Server{
		Sender:          sender.client,
		Store:           st,
		Metrics:         metrics.New(),
		WebhookToken:    "valid-bearer-token-999",
		Timezone:        "America/Denver",
		AlertsRoomID:    "!alerts:matrix.faragao.net",
		BriefingsRoomID: "!briefings:matrix.faragao.net",
		ChangesRoomID:   "!changes:matrix.faragao.net",
		GrafanaBaseURL:  "https://monitoring.faragao.net",
	}
	h := srv.Handler()

	// Bad bearer -> 401
	unauthReq := httptest.NewRequest(http.MethodPost, "/webhook/netwatch", strings.NewReader(`{"kind":"urgent"}`))
	unauthReq.Header.Set("Authorization", "Bearer wrong")
	unauthRec := httptest.NewRecorder()
	h.ServeHTTP(unauthRec, unauthReq)
	if unauthRec.Code != http.StatusUnauthorized {
		t.Fatalf("unauthorized status=%d want 401", unauthRec.Code)
	}

	for _, tc := range []struct {
		payload  string
		wantRoom string
		wantType string
		wantSub  string
	}{
		{`{"kind":"urgent","finding_id":"kev-1","title":"KEV CVE","device":"chief-tui-opn","summary":"patch"}`, "!alerts:matrix.faragao.net", "m.text", ""},
		{`{"kind":"unit_alert","host":"tala","unit":"loki.service","title":"loki failed","summary":"exit 1"}`, "!alerts:matrix.faragao.net", "m.text", ""},
		{`{"kind":"resolution","finding_id":"kev-1","title":"KEV CVE","device":"chief-tui-opn","summary":"resolved"}`, "!alerts:matrix.faragao.net", "m.notice", "$ev-1"},
		{`{"kind":"daily","title":"Daily Security Summary","summary":"Last check: 2026-07-01T08:00:00Z"}`, "!briefings:matrix.faragao.net", "m.notice", ""},
		{`{"kind":"weekly","title":"Weekly Digest","summary":"10 devices"}`, "!briefings:matrix.faragao.net", "m.notice", ""},
	} {
		req := httptest.NewRequest(http.MethodPost, "/webhook/netwatch", strings.NewReader(tc.payload))
		req.Header.Set("Authorization", "Bearer valid-bearer-token-999")
		rec := httptest.NewRecorder()
		h.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("payload %s status=%d body=%s", tc.payload, rec.Code, rec.Body.String())
		}
		last := sender.msgs[len(sender.msgs)-1]
		if strings.Contains(tc.payload, "Last check:") {
			for _, body := range []string{last.Plain, last.HTML} {
				if !strings.Contains(body, "Last check: 2026-07-01 02:00:00 MDT") {
					t.Fatalf("unlocalized notification: %s", body)
				}
			}
		}
		if last.RoomID != tc.wantRoom || last.MsgType != tc.wantType || last.ThreadRootEventID != tc.wantSub {
			t.Fatalf("payload %s routed to %+v (want room=%s type=%s thread=%s)",
				tc.payload, last, tc.wantRoom, tc.wantType, tc.wantSub)
		}
	}
}

func TestInternalBriefingExceptionOnlyAndForce(t *testing.T) {
	var firingAlerts int
	mockBackend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/query":
			q := r.URL.Query().Get("query")
			var result []map[string]any
			switch {
			case strings.Contains(q, `blackbox_icmp`):
				result = []map[string]any{{"metric": map[string]string{"device": "tala"}, "value": []any{0, "1"}}}
			case strings.Contains(q, `up{job="node",device="maui"}`) ||
				strings.Contains(q, `sum(up == 1)`) ||
				strings.Contains(q, `count(up)`):
				result = []map[string]any{{"metric": map[string]string{}, "value": []any{0, "1"}}}
			case strings.Contains(q, `exported_device=~"chief-tui-opn|maui|ruckus-basement|ruckus-secondfloor|tala"`):
				result = []map[string]any{{"metric": map[string]string{}, "value": []any{0, "5"}}}
			case q == `count(loki_device_logs_24h > 0)`:
				result = []map[string]any{{"metric": map[string]string{}, "value": []any{0, "7"}}}
			case q == `count(loki_device_logs_24h)`:
				result = []map[string]any{{"metric": map[string]string{}, "value": []any{0, "8"}}}
			case strings.Contains(q, `loki_canary_age_seconds`):
				result = []map[string]any{{"metric": map[string]string{}, "value": []any{0, "60"}}}
			case strings.Contains(q, `btrfs_device_errors_total`) || strings.Contains(q, `loki_write_dropped_entries_total`):
				result = []map[string]any{{"metric": map[string]string{}, "value": []any{0, "0"}}}
			case strings.Contains(q, `node_filesystem_avail_bytes`):
				result = []map[string]any{{"metric": map[string]string{}, "value": []any{0, "80"}}}
			default:
				result = []map[string]any{}
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"status": "success",
				"data":   map[string]any{"result": result},
			})
		case "/api/v2/alerts":
			alerts := make([]map[string]any, 0, firingAlerts)
			for i := 0; i < firingAlerts; i++ {
				alerts = append(alerts, map[string]any{"labels": map[string]string{"alertname": "DiskSpaceCritical"}})
			}
			_ = json.NewEncoder(w).Encode(alerts)
		case "/api/v2/silences":
			_ = json.NewEncoder(w).Encode([]any{})
		case "/api/status":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"service":       "netwatch",
				"open_count":    0,
				"fleet_devices": 10,
			})
		default:
			http.NotFound(w, r)
		}
	}))
	defer mockBackend.Close()

	sender := newTestMatrixServer(t)
	srv := &Server{
		Sender:          sender.client,
		Backend:         clients.NewBackend(mockBackend.URL, mockBackend.URL, "", "", mockBackend.URL, "nw-tok"),
		Metrics:         metrics.New(),
		BriefingsRoomID: "!briefings:matrix.faragao.net",
		GrafanaBaseURL:  "https://monitoring.faragao.net",
		Timezone:        "America/Denver",
	}
	h := srv.Handler()

	// 1. Healthy + dry_run=1 -> dry_run=true, healthy=true, would_post=false, skipped=true, empty unhealthy_reasons, 0 msgs sent.
	reqDryOK := httptest.NewRequest(http.MethodPost, "/internal/briefing?dry_run=1", nil)
	reqDryOK.RemoteAddr = "127.0.0.1:40000"
	recDryOK := httptest.NewRecorder()
	h.ServeHTTP(recDryOK, reqDryOK)
	if recDryOK.Code != http.StatusOK {
		t.Fatalf("dry_run healthy status=%d body=%s", recDryOK.Code, recDryOK.Body.String())
	}
	var dryOK struct {
		OK               bool     `json:"ok"`
		DryRun           bool     `json:"dry_run"`
		Healthy          bool     `json:"healthy"`
		WouldPost        bool     `json:"would_post"`
		Skipped          bool     `json:"skipped"`
		Reason           string   `json:"reason"`
		UnhealthyReasons []string `json:"unhealthy_reasons"`
	}
	if err := json.Unmarshal(recDryOK.Body.Bytes(), &dryOK); err != nil {
		t.Fatal(err)
	}
	if !dryOK.OK || !dryOK.DryRun || !dryOK.Healthy || dryOK.WouldPost || !dryOK.Skipped || dryOK.Reason != "healthy" || dryOK.UnhealthyReasons == nil || len(dryOK.UnhealthyReasons) != 0 {
		t.Fatalf("unexpected dry_run healthy payload: %+v raw=%s", dryOK, recDryOK.Body.String())
	}
	if len(sender.msgs) != 0 {
		t.Fatalf("expected 0 messages on dry_run healthy, got %d", len(sender.msgs))
	}

	// 2. Healthy + default -> skipped, 0 Matrix messages sent.
	req1 := httptest.NewRequest(http.MethodPost, "/internal/briefing", nil)
	req1.RemoteAddr = "127.0.0.1:40001"
	rec1 := httptest.NewRecorder()
	h.ServeHTTP(rec1, req1)
	if rec1.Code != http.StatusOK {
		t.Fatalf("healthy briefing status=%d body=%s", rec1.Code, rec1.Body.String())
	}
	var resp1 map[string]any
	if err := json.Unmarshal(rec1.Body.Bytes(), &resp1); err != nil {
		t.Fatal(err)
	}
	if resp1["skipped"] != true || resp1["reason"] != "healthy" || resp1["healthy"] != true {
		t.Fatalf("expected skipped=true healthy=true reason=healthy, got %v", resp1)
	}
	if len(sender.msgs) != 0 {
		t.Fatalf("expected 0 messages when healthy, got %d", len(sender.msgs))
	}

	// 3. Healthy + force=1 -> sends m.notice scorecard to #ops-briefings.
	req2 := httptest.NewRequest(http.MethodPost, "/internal/briefing?force=1", nil)
	req2.RemoteAddr = "127.0.0.1:40002"
	rec2 := httptest.NewRecorder()
	h.ServeHTTP(rec2, req2)
	if rec2.Code != http.StatusOK {
		t.Fatalf("forced briefing status=%d body=%s", rec2.Code, rec2.Body.String())
	}
	if len(sender.msgs) != 1 || sender.msgs[0].RoomID != "!briefings:matrix.faragao.net" || sender.msgs[0].MsgType != "m.notice" {
		t.Fatalf("unexpected forced briefing msgs: %+v", sender.msgs)
	}

	// 4. Degraded + dry_run=1 -> dry_run=true, healthy=false, would_post=true, skipped=false, unhealthy_reasons populated, 0 new msgs sent.
	firingAlerts = 1
	reqDryBad := httptest.NewRequest(http.MethodPost, "/internal/briefing?dry_run=1", nil)
	reqDryBad.RemoteAddr = "127.0.0.1:40003"
	recDryBad := httptest.NewRecorder()
	h.ServeHTTP(recDryBad, reqDryBad)
	if recDryBad.Code != http.StatusOK {
		t.Fatalf("dry_run degraded status=%d body=%s", recDryBad.Code, recDryBad.Body.String())
	}
	var dryBad struct {
		OK               bool     `json:"ok"`
		DryRun           bool     `json:"dry_run"`
		Healthy          bool     `json:"healthy"`
		WouldPost        bool     `json:"would_post"`
		Skipped          bool     `json:"skipped"`
		Reason           string   `json:"reason"`
		UnhealthyReasons []string `json:"unhealthy_reasons"`
	}
	if err := json.Unmarshal(recDryBad.Body.Bytes(), &dryBad); err != nil {
		t.Fatal(err)
	}
	if !dryBad.OK || !dryBad.DryRun || dryBad.Healthy || !dryBad.WouldPost || dryBad.Skipped || dryBad.Reason != "unhealthy" {
		t.Fatalf("unexpected dry_run degraded payload: %+v", dryBad)
	}
	if len(dryBad.UnhealthyReasons) != 1 || dryBad.UnhealthyReasons[0] != "alertmanager firing alerts: 1" {
		t.Fatalf("unexpected unhealthy_reasons: %+v", dryBad.UnhealthyReasons)
	}
	if len(sender.msgs) != 1 {
		t.Fatalf("expected dry_run degraded NOT to send Matrix message, got len=%d", len(sender.msgs))
	}

	// 5. Degraded (1 firing alert) -> posts [ATTENTION] m.notice without force=1 and returns unhealthy_reasons.
	req3 := httptest.NewRequest(http.MethodPost, "/internal/briefing", nil)
	req3.RemoteAddr = "127.0.0.1:40004"
	rec3 := httptest.NewRecorder()
	h.ServeHTTP(rec3, req3)
	if rec3.Code != http.StatusOK {
		t.Fatalf("degraded briefing status=%d body=%s", rec3.Code, rec3.Body.String())
	}
	var resp3 struct {
		Skipped          bool     `json:"skipped"`
		Reason           string   `json:"reason"`
		UnhealthyReasons []string `json:"unhealthy_reasons"`
	}
	if err := json.Unmarshal(rec3.Body.Bytes(), &resp3); err != nil {
		t.Fatal(err)
	}
	if resp3.Skipped || resp3.Reason != "unhealthy" || len(resp3.UnhealthyReasons) != 1 {
		t.Fatalf("unexpected degraded response: %+v", resp3)
	}
	if len(sender.msgs) != 2 || !strings.Contains(sender.msgs[1].Plain, "[ATTENTION]") || sender.msgs[1].MsgType != "m.notice" {
		t.Fatalf("expected [ATTENTION] m.notice when degraded, got %+v", sender.msgs)
	}
}
