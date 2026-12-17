package cards

import (
	"strings"
	"testing"
)

func TestLocalTimes(t *testing.T) {
	loc := Location("America/Denver")
	in := "Started: 2026-07-01T05:45:01.234Z\n2026-11-01T07:30:00Z (2026-11-01T08:30:00+00:00)"
	want := "Started: 2026-06-30 23:45:01 MDT\n2026-11-01 01:30:00 MDT (2026-11-01 01:30:00 MST)"
	if got := LocalTimes(in, loc); got != want {
		t.Fatalf("got %q, want %q", got, want)
	}
	other := "2026-12-01 2026-13-01T02:00:00Z https://example.org/2026-11-01T07:30:00Z"
	if LocalTimes(other, loc) != other || LocalTimes(want, loc) != want {
		t.Fatal("unexpected change to dates, links or previously formatted times")
	}
}

func TestCards(t *testing.T) {
	s := Upgrade("<host>", "A & B", "</pre><script>") + Table(Row{"<a>", "n/a", Good})
	for _, required := range []string{"&lt;host&gt;", "A &amp; B", "<details>", "<table>", "⚪ No data", "data-mx-color"} {
		if !strings.Contains(s, required) {
			t.Errorf("missing %s", required)
		}
	}
	if strings.Contains(s, "<script>") || strings.Contains(s, "<a>") || Alert("URGENT") != Critical || Alert("RESOLVED") != Good {
		t.Fatal(s)
	}
}

func TestLocalTimesHTML(t *testing.T) {
	input := `<p>2026-12-15T16:00:00Z <strong>2026-07-01T06:00:00Z</strong> https://example.test/2026-12-15T16:00:00Z</p>`
	got := LocalTimesHTML(input, Location("America/Denver"))
	if got != `<p>2026-12-15 09:00:00 MST <strong>2026-07-01 00:00:00 MDT</strong> https://example.test/2026-12-15T16:00:00Z</p>` {
		t.Fatal(got)
	}
}
