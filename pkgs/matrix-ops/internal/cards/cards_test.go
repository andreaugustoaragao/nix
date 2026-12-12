package cards

import (
	"strings"
	"testing"
)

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
