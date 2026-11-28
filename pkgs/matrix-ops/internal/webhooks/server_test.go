package webhooks

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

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

type mockSender struct {
	mu   sync.Mutex
	msgs []recordedMsg
}

func (m *mockSender) SendMessage(_ context.Context, roomID, msgType, plain, htmlBody, threadRoot string) (string, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	id := fmt.Sprintf("$ev-%d", len(m.msgs)+1)
	m.msgs = append(m.msgs, recordedMsg{
		RoomID:            roomID,
		MsgType:           msgType,
		Plain:             plain,
		HTML:              htmlBody,
		ThreadRootEventID: threadRoot,
		EventID:           id,
	})
	return id, nil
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
	sender := &mockSender{}
	st, err := state.Load("")
	if err != nil {
		t.Fatal(err)
	}
	srv := &Server{
		Sender:          sender,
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
	if sender.msgs[0].RoomID != "!alerts:matrix.faragao.net" || sender.msgs[0].ThreadRootEventID != "" {
		t.Fatalf("unexpected firing msg: %+v", sender.msgs[0])
	}
	if !strings.Contains(sender.msgs[0].HTML, "faragao-network-switch") {
		t.Fatalf("expected dashboard link in HTML: %s", sender.msgs[0].HTML)
	}
	if sender.msgs[1].ThreadRootEventID != "$ev-1" {
		t.Fatalf("resolved reply thread root=%q want $ev-1", sender.msgs[1].ThreadRootEventID)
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
	sender := &mockSender{}
	st, _ := state.Load("")
	srv := &Server{
		Sender:          sender,
		Store:           st,
		Metrics:         metrics.New(),
		WebhookToken:    "valid-bearer-token-999",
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
		{`{"kind":"resolution","finding_id":"kev-1","title":"KEV CVE","device":"chief-tui-opn","summary":"resolved"}`, "!alerts:matrix.faragao.net", "m.text", "$ev-1"},
		{`{"kind":"daily","title":"Daily Security Summary","summary":"1 advisory"}`, "!briefings:matrix.faragao.net", "m.notice", ""},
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
		if last.RoomID != tc.wantRoom || last.MsgType != tc.wantType || last.ThreadRootEventID != tc.wantSub {
			t.Fatalf("payload %s routed to %+v (want room=%s type=%s thread=%s)",
				tc.payload, last, tc.wantRoom, tc.wantType, tc.wantSub)
		}
	}
}
