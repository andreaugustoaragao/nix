// Package upgrade renders Nix generation differences without needing inference
// or a running Matrix bot during a switch.
package upgrade

import (
	"fmt"
	"regexp"
	"strings"

	"faragao.net/matrix-ops/internal/cards"
)

const Prefix = "nixos-upgrade complete on "

type Notice struct {
	MsgType string `json:"msgtype"`
	Body    string `json:"body"`
	Diff    string `json:"net.faragao.nvd"`
	Format  string `json:"format,omitempty"`
	HTML    string `json:"formatted_body,omitempty"`
}

var row = regexp.MustCompile(`^\[([A-Z])[A-Za-z.]*\]\s+#[0-9]+\s+(\S+)`)
var generation = regexp.MustCompile(`(?m)^>>> .*/(system-[0-9]+-link)\s*$`)

func Generation(diff string) string {
	if m := generation.FindStringSubmatch(diff); m != nil {
		return m[1]
	}
	return ""
}

// Describe capabilities rather than guessing release notes from version numbers.
var functions = map[string]string{
	"matrix-agent": "AI questions, follow-ups and scheduled checks in Matrix",
	"matrix-ops":   "Matrix alerts and operator commands",
	"continuwuity": "Matrix messaging",
	"prometheus":   "network and service monitoring",
	"alertmanager": "alert delivery",
	"grafana":      "monitoring dashboards",
	"loki":         "central log search",
	"alloy":        "log collection",
	"vaultwarden":  "password vault access",
	"samba":        "file sharing and Time Machine backups",
	"nginx":        "web access to hosted services",
	"openssh":      "remote administration over SSH",
	"restic":       "backups and restores",
	"linux":        "the operating system kernel",
	"systemd":      "service startup and supervision",
	"openssl":      "encrypted connections",
	"postgresql":   "database services",
	"immich":       "photo backup and browsing",
	"nodejs":       "the runtime for JavaScript applications",
}

func Summary(diff string) string {
	type change struct{ op, name string }
	var rows []change
	var other []string
	seen := map[string]bool{}
	for _, line := range strings.Split(diff, "\n") {
		m := row.FindStringSubmatch(strings.TrimSpace(line))
		if m == nil {
			continue
		}
		name := strings.TrimSuffix(strings.TrimPrefix(m[2], "unit-"), ".service")
		if name == "nodejs-slim" {
			name = "nodejs"
		}
		if _, known := functions[name]; !known && len(other) < 3 {
			other = append(other, name)
		}
		if _, ok := functions[name]; ok && !seen[m[1]+name] {
			rows = append(rows, change{m[1], name})
			seen[m[1]+name] = true
		}
	}
	var lines []string
	for _, r := range rows {
		if r.name == "nodejs" && seen[r.op+"matrix-agent"] {
			continue
		}
		if r.name == "matrix-agent" && r.op == "R" {
			lines = append(lines, "This update removed the Matrix assistant. Questions and scheduled checks depend on it. Regular alerts run separately.")
			continue
		}
		verb := map[string]string{"R": "Removed", "A": "Added", "U": "Updated", "D": "Downgraded"}[r.op]
		if verb == "" {
			verb = "Changed"
		}
		lines = append(lines, fmt.Sprintf("%s %s, which supports %s.", verb, r.name, functions[r.name]))
	}
	if len(lines) > 5 {
		lines = append(lines[:5], "Other components changed too.")
	}
	if len(lines) == 0 {
		switch {
		case strings.Contains(diff, "(diff failed)") || strings.TrimSpace(diff) == "":
			lines = append(lines, "The system switched versions, but the package comparison was unavailable.")
		case len(other) > 0:
			lines = append(lines, "The update changed "+strings.Join(other, ", ")+". The package list alone does not establish a user-visible feature change.")
		default:
			lines = append(lines, "A new system configuration was activated. The report shows no identifiable package changes.")
		}
	}
	if strings.Contains(diff, "(truncated)") {
		lines = append(lines, "Only part of the package comparison was available.")
	}
	return strings.Join(lines, "\n")
}

func Render(host, diff string) Notice {
	summary := Summary(diff)
	return Notice{MsgType: "m.notice", Body: Prefix + host + ":\n" + summary + "\n\nReply with a question, or use !packages for the package list.", Diff: diff, Format: "org.matrix.custom.html", HTML: cards.Upgrade(host, summary, diff)}
}
