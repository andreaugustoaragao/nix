package chatops

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"faragao.net/matrix-ops/internal/clients"
)

func TestAdvisoriesUseOnlyExistingPublicIDs(t *testing.T) {
	nw := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/status" || r.Header.Get("Authorization") != "Bearer fake-local" {
			t.Error("expected local Netwatch status request")
		}
		json.NewEncoder(w).Encode(clients.NetwatchStatus{LastSnapshot: "2026-12-12T14:25:00Z", OpenFindings: []clients.NetwatchFinding{
			{Device: "chief-tui-opn.faragao.net", ID: "pkgaudit:test:CVE-2024-12345", Title: strings.Repeat("x", 140) + " CVE-2024-12345, CVE-2024-12346", Summary: "private details"},
			{Device: "chief-tui-opn.example.org", Title: "CVE-2024-9999"},
			{Device: "chief-tui-opn", Status: "resolved", Title: "CVE-2023-4321"},
			{Device: "chief-tui", Title: "CVE-2023-5678"},
		}})
	}))
	defer nw.Close()
	b := Bot{Backend: clients.NewBackend("", "", "", "", nw.URL, "fake-local"), Timezone: "America/Denver"}
	var requests atomic.Int32
	transport := transportFunc(func(r *http.Request) (*http.Response, error) {
		requests.Add(1)
		if r.Method != "GET" || r.Body != nil || r.Header.Get("Authorization") != "" || r.URL.Scheme != "https" || r.URL.Host != "cveawg.mitre.org" || r.URL.RawQuery != "" {
			t.Error("unexpected public request")
		}
		switch r.URL.Path {
		case "/api/cve/CVE-2024-12345":
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(`{"cveMetadata":{"cveId":"CVE-2024-12345","state":"PUBLISHED"},"containers":{"cna":{"descriptions":[{"lang":"en-US","value":"Public example"}]}}}`))}, nil
		case "/api/cve/CVE-2024-12346":
			return &http.Response{StatusCode: 302, Header: http.Header{"Location": {"https://example.org/redirect"}}, Body: http.NoBody}, nil
		default:
			t.Error("unexpected ID or redirect")
			return nil, io.EOF
		}
	})
	result := b.publicAdvisories(t.Context(), "Find me information about the CVEs in chief-tui-opn", transport)
	if requests.Load() != 2 || len(result.Hits) != 1 || result.Hits[0].Excerpt != "Public example" || !strings.Contains(result.Note, "CVE-2024-12346") || !strings.Contains(result.Note, "2026-12-12 07:25:00 MST") || !strings.HasSuffix(result.Hits[0].URL, "CVE-2024-12345") {
		t.Fatalf("wrong result %+v", result)
	}
	for _, question := range []string{"CVEs on tala", "CVEs on unknown", "CVEs on chief-tui and chief-tui-opn"} {
		if b.publicAdvisories(t.Context(), question, transport).Error == "" {
			t.Error("expected no public matches")
		}
	}
	if requests.Load() != 2 {
		t.Error("unexpected disclosure")
	}
}

func TestAdvisoryDeviceNames(t *testing.T) {
	for _, device := range []string{"chief-tui-opn", "Chief-Tui-Opn.Faragao.Net."} {
		ids, host := advisoryIDs("Explain CVEs on OPNsense", []clients.NetwatchFinding{
			{Device: device, Title: "CVE-2025-1234"},
			{Device: "chief-tui-opn.faragao.net.example.org", Title: "CVE-2025-1235"},
			{Device: "chief-tui.faragao.net", Title: "CVE-2025-1236"},
		})
		if host != "chief-tui-opn" || len(ids) != 1 || ids[0] != "CVE-2025-1234" {
			t.Fatalf("device %s resolved to %s with %v", device, host, ids)
		}
	}
}

func TestAdvisoryRecordChecks(t *testing.T) {
	var b Bot
	for _, input := range []struct{ status, id string }{{"REJECTED", "CVE-2024-12345"}, {"PUBLISHED", "CVE-2024-12346"}} {
		result := b.publicAdvisories(t.Context(), "Explain cve-2024-12345", transportFunc(func(r *http.Request) (*http.Response, error) {
			body := fmt.Sprintf(`{"cveMetadata":{"cveId":%q,"state":%q},"containers":{"cna":{"descriptions":[{"lang":"en","value":"wrong"}]}}}`, input.id, input.status)
			return &http.Response{StatusCode: 200, Body: io.NopCloser(strings.NewReader(body))}, nil
		}))
		if len(result.Hits) > 0 || result.Error == "" {
			t.Error("unverified record accepted")
		}
	}
}
