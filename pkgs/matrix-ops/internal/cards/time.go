package cards

import (
	"regexp"
	"strings"
	"time"
)

// Location uses the room's zone, including the offset at the time of the event.
func Location(name string) *time.Location {
	if name == "" || name == time.Local.String() {
		return time.Local
	}
	loc, err := time.LoadLocation(name)
	if err != nil {
		return time.Local
	}
	return loc
}

func Timestamp(t time.Time, loc *time.Location) string {
	if t.IsZero() {
		return "unknown"
	}
	return t.In(loc).Format("2006-01-02 15:04:05 MST")
}

// Netwatch also embeds timestamps in its human-readable notification bodies.
// Match complete timestamps in prose, leaving date-only labels and URLs alone.
var stamp = regexp.MustCompile(`(^|[[:space:](])\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)\b`)

func LocalTimes(text string, loc *time.Location) string {
	return stamp.ReplaceAllStringFunc(text, func(match string) string {
		raw := strings.TrimLeft(match, " \t\r\n\f(")
		t, err := time.Parse(time.RFC3339, raw)
		if err != nil {
			return match
		}
		return match[:len(match)-len(raw)] + Timestamp(t, loc)
	})
}

// LocalTimesHTML also recognizes an ISO timestamp immediately after a tag.
// Only exact timestamps change. Attribute values and URLs are left intact.
func LocalTimesHTML(text string, loc *time.Location) string {
	if !strings.Contains(text, "T") {
		return text
	}
	var out strings.Builder
	for {
		body, tail, more := strings.Cut(text, "<")
		out.WriteString(LocalTimes(body, loc))
		if !more {
			return out.String()
		}
		tag, rest, ok := strings.Cut(tail, ">")
		if !ok {
			return text
		}
		out.WriteString("<" + tag + ">")
		text = rest
	}
}
