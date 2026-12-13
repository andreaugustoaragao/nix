package visual

import (
	"faragao.net/matrix-ops/internal/clients"
	"io"
	"math"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestRender(t *testing.T) {
	now := time.Date(2026, 12, 11, 22, 30, 0, 0, time.FixedZone("MST", -7*3600))
	traffic := Traffic{End: now}
	for i := range samples {
		x := float64(i)
		traffic.Down[i] = 2 + math.Pow(1+math.Sin(x/16), 3)*9 + math.Pow(math.Cos(x/3), 14)*22
		traffic.Up[i] = 0.3 + math.Pow(1+math.Sin(x/55), 4)*3 + math.Pow(math.Sin(x/1.3), 4)*9
		if i >= 130 && i < 151 {
			traffic.Down[i] = math.NaN()
		}
	}
	for _, f := range []Figure{Topology(map[string]State{"chief-tui-opn": Pass, "tamatoa": Pass, "maui": Pass, "ruckus-basement": Fail, "ruckus-secondfloor": Pass, "teka": Pass, "tala": Pass}, now), Chart(traffic)} {
		if strings.Contains(f.SVG, "NaN") {
			t.Fatal("invalid line")
		}
		if os.Getenv("MATRIX_RESVG") == "" {
			continue
		}
		data, err := f.PNG(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		if out := os.Getenv("FIGURE_PREVIEWS"); out != "" {
			if err := os.WriteFile(filepath.Join(out, f.Name), data, 0600); err != nil {
				t.Fatal(err)
			}
		}
	}
}
func TestReadTraffic(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/query_range" || r.URL.Query().Get("step") != "300" {
			t.Error("unbounded range")
		}
		io.WriteString(w, `{"status":"success","data":{"result":[{"values":[[0,"12.1"],[300,"NaN"],[900,"0"],[999999,"3"]]}]}}`)
	}))
	defer srv.Close()
	data, err := ReadTraffic(t.Context(), clients.NewBackend(srv.URL, "", "", "", "", ""), time.Unix(86400, 0))
	if err != nil || data.Up[0] != 12.1 || !math.IsNaN(data.Down[1]) || !math.IsNaN(data.Down[2]) || data.Up[3] != 0 {
		t.Fatalf("wrong samples: %v", err)
	}
}
