package chatops

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"faragao.net/matrix-ops/internal/clients"
)

func TestReadOnlyQueries(t *testing.T) {
	loc, err := time.LoadLocation("America/Denver")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 12, 10, 12, 0, 0, 0, loc)
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		p := r.URL.Query()
		if r.Method != "GET" || p.Has("write") {
			t.Error("unexpected URL or method")
		}
		switch r.URL.Path {
		case "/api/v1/query":
			if r.Header.Get("Authorization") != "" || p.Get("query") != "a&write=1" || p.Has("step") {
				t.Error("bad instant")
			}
			io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":[{"metric":{"device":"maui"},"value":[1796868895,"1"]}]}}`)
		case "/api/v1/query_range":
			if p.Get("step") != "60" || p.Get("limit") != "65" || r.Header.Get("Authorization") != "" {
				t.Error("bad range")
			}
			io.WriteString(w, `{"status":"success","data":{"resultType":"matrix","result":[{"metric":{},"values":[[1,"5"],[2,"6"]]}]}}`)
		case "/loki/api/v1/query_range":
			if r.Header.Get("Authorization") != "Bearer fake" || !strings.Contains(p.Get("query"), "tamatoa") || p.Get("limit") != "25" || len(p.Get("start")) != 19 {
				t.Error("bad Loki request")
			}
			io.WriteString(w, `{"status":"success","data":{"resultType":"streams","result":[{"stream":{"service":"link","other":"hidden"},"values":[["1796868895000000000","port up",{}],["1796868895000000001","password=hidden"]]}]}}`)
		default:
			t.Error("unexpected path")
		}
	}))
	defer s.Close()
	b := Bot{Backend: clients.NewBackend(s.URL, "", s.URL, "fake", "", "")}
	for _, tc := range []struct {
		in   toolInput
		want string
	}{
		{toolInput{Name: "promql", Query: "a&write=1"}, "maui"},
		{toolInput{Name: "promql", Query: "up", Window: "1h", Offset: "1d", Step: "1m"}, `"6"`},
		{toolInput{Name: "logql", Query: `{device="maui"}`}, "port up"},
	} {
		raw := string(b.investigation(t.Context(), tc.in, now))
		if !strings.Contains(raw, tc.want) || !strings.Contains(raw, "-07:00") || strings.Contains(raw, "hidden") {
			t.Fatal(raw)
		}
	}
}

func TestInvestigationBounds(t *testing.T) {
	for _, in := range []toolInput{
		{Name: "other", Query: "a"}, {Name: "promql", Query: "x", Window: "8d"},
		{Name: "promql", Query: "x", Window: "7d", Step: "1s"},
		{Name: "promql", Query: "x", Offset: "-1h"}, {Name: "promql", Query: "x", Offset: "31d"},
		{Name: "logql", Query: "{x}", Window: "25h"}, {Name: "logql", Query: "x"},
	} {
		if _, _, err := queryParams(in, time.Now()); err == nil {
			t.Fatal(in)
		}
	}
	expr, err := fleetQuery(`sum(rate({service="x"} |~ "a{2}" [5m])) + sum(rate({device="maui"}[5m]))`)
	if err != nil || strings.Count(expr, "tamatoa") != 2 || !strings.Contains(expr, "a{2}") {
		t.Fatal(expr, err)
	}
	for _, s := range []string{"Authorization: Bearer abc", "cookie: xyz", "https://foo:bar@local/", "api_key=abc"} {
		if safeText(s) != "[redacted]" {
			t.Error("missing redaction")
		}
	}
}

func TestInvestigationFailures(t *testing.T) {
	s := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Query().Get("query") {
		case "redirect":
			http.Redirect(w, r, "/private", 302)
		case "large":
			io.WriteString(w, strings.Repeat("a", 2<<20+1))
		case "malformed":
			io.WriteString(w, "hidden")
		case "invalid":
			http.Error(w, "hidden", 400)
		default:
			t.Error("followed redirect")
		}
	}))
	defer s.Close()
	b := Bot{Backend: clients.NewBackend(s.URL, "", "", "", "", "")}
	for _, q := range []string{"redirect", "large", "malformed", "invalid"} {
		v := string(b.investigation(t.Context(), toolInput{Name: "promql", Query: q}, time.Now()))
		if !strings.Contains(v, "error") || strings.Contains(v, "hidden") || strings.Contains(v, s.URL) {
			t.Fatal(v)
		}
	}
}

func TestGrafanaProvisioning(t *testing.T) {
	t.Setenv("MATRIX_GRAFANA_DASHBOARDS", "../../../../system/maui/dashboards")
	b := Bot{GrafanaBaseURL: "https://example.test/"}
	catalog, err := b.grafana("")
	if err != nil || len(catalog.Rows) < 7 {
		t.Fatal(err, len(catalog.Rows))
	}
	for _, row := range catalog.Rows {
		uid := row.(map[string]any)["uid"].(string)
		panels, err := b.grafana(uid)
		if err != nil || len(panels.Rows) == 0 {
			t.Fatal(uid, err)
		}
		for _, p := range panels.Rows {
			for _, expr := range p.(map[string]any)["queries"].([]string) {
				if strings.Contains(strings.ReplaceAll(expr, "$1", ""), "$") {
					t.Fatal(uid, expr)
				}
			}
		}
	}
	raw := string(b.investigation(t.Context(), toolInput{Name: "grafana", Query: "faragao-fleet/108"}, time.Now()))
	if !strings.Contains(raw, "[5m]") || !strings.Contains(raw, "viewPanel=108") {
		t.Fatal(raw)
	}
}
