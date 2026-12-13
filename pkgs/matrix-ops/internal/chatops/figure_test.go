package chatops

import "testing"

func TestIntent(t *testing.T) {
	for q, want := range map[string]string{
		"Show me a network map":                   "topology",
		"Draw a network diagram":                  "topology",
		"Show me how my network is connected":     "topology",
		"plot WAN traffic over the last 24 hours": "traffic",
		"show a bandwidth chart":                  "traffic",
		"why is my WAN slow?":                     "",
		"search the web for network diagrams":     "",
		"explain the WAN chart":                   "",
		"what is the current traffic?":            "",
	} {
		if got := figureIntent(q); got != want {
			t.Errorf("%q gave %s", q, got)
		}
	}
}
