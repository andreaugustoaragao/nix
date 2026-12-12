package upgrade

import (
	"strings"
	"testing"
)

func TestSummary(t *testing.T) {
	raw := ">>> /nix/var/nix/profiles/system-190-link\nRemoved packages:\n[R.]  #05  matrix-agent  1.0.0\n[R.]  #08  nodejs  24\n[R.]  #12  unit-matrix-agent.service  <none>"
	n := Render("maui", raw)
	if Generation(raw) != "system-190-link" || n.Diff != raw || strings.Contains(n.Body, "nodejs") || strings.Count(n.Body, "removed the Matrix assistant") != 1 || !strings.Contains(n.Body, "!packages") {
		t.Fatal(n)
	}
	for _, tc := range []struct{ diff, want string }{{"[U.]  #01  grafana  1 -> 2", "monitoring dashboards"}, {"[A.] #02 samba 4", "Time Machine"}, {"(diff failed)", "unavailable"}, {"[U.] #01 xyz 1 -> 2", "package list alone"}} {
		if !strings.Contains(Summary(tc.diff), tc.want) {
			t.Error(tc)
		}
	}
}
