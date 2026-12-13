// Package cards renders the subset of HTML supported by Matrix clients.
// Text, model output and monitoring labels always enter as plain text.
package cards

import (
	"fmt"
	"html"
	"strings"
)

type Tone int

const (
	Neutral Tone = iota
	Good
	Review
	Critical
	Unknown
)

var accents = [...]struct{ ink, bg, icon string }{
	{"#17467a", "#dfedff", "🔵"},
	{"#085941", "#d5f7e6", "🟢"},
	{"#754000", "#fff0bd", "🟠"},
	{"#8d1631", "#ffe0e6", "🔴"},
	{"#38435a", "#e9edf4", "⚪"},
}

func Badge(t Tone, label string) string {
	a := accents[t]
	return fmt.Sprintf(`<span data-mx-color="%s" data-mx-bg-color="%s"> <strong>%s %s</strong> </span>`, a.ink, a.bg, a.icon, html.EscapeString(label))
}
func Details(label, text string) string {
	if strings.TrimSpace(text) == "" {
		return ""
	}
	return "<details><summary>" + html.EscapeString(label) + "</summary><pre>" + html.EscapeString(text) + "</pre></details>"
}
func Status(t Tone, label string) string {
	if label == "n/a" || label == "" {
		return Badge(Unknown, "No data")
	}
	return Badge(t, label)
}

type Row struct {
	Name, Value string
	State       Tone
}

func Table(rows ...Row) string {
	var b strings.Builder
	b.WriteString("<table><thead><tr><th>Check</th><th>Observation</th></tr></thead><tbody>")
	for _, r := range rows {
		fmt.Fprintf(&b, "<tr><td>%s</td><td>%s</td></tr>", html.EscapeString(r.Name), Status(r.State, r.Value))
	}
	b.WriteString("</tbody></table>")
	return b.String()
}
func Check(ok bool) Tone {
	if ok {
		return Good
	}
	return Review
}
func Alert(label string) Tone {
	switch strings.ToUpper(label) {
	case "RESOLVED", "HEALTHY":
		return Good
	case "INCOMPLETE":
		return Unknown
	case "WARNING", "ATTENTION", "NETWATCH":
		return Review
	case "URGENT", "FIRING", "UNIT FAILED", "CRITICAL":
		return Critical
	default:
		return Neutral
	}
}
func Upgrade(host, summary, diff string) string {
	return Badge(Neutral, "System update") + " <strong>" + html.EscapeString(host) + "</strong><p>" + strings.ReplaceAll(html.EscapeString(summary), "\n", "<br>") + "</p>" + Details("Package changes", diff)
}
