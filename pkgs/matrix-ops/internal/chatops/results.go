package chatops

import (
	"encoding/json"
	"errors"
	"regexp"
	"strconv"
	"strings"
	"time"
)

type dataset struct {
	Type    string `json:"type"`
	Rows    []any  `json:"rows"`
	Capped  bool   `json:"possiblyTruncated,omitempty"`
	Warning bool   `json:"sourceWarning,omitempty"`
}

type series struct {
	Labels  map[string]string `json:"labels"`
	Samples [][2]string       `json:"samples"`
}

var sensitive = regexp.MustCompile("(?i)authorization|bearer[[:space:]]|password|passwd|passphrase|cookie|secret|token|api[-_]?key|private[-_ ]key|https?://[^ /]+@|eyJ[a-zA-Z0-9_-]{8,}\\.|[a-zA-Z0-9_+-]{40,}")

func safeText(s string) string {
	if sensitive.MatchString(s) {
		return "[redacted]"
	}
	s = strings.Join(strings.Fields(s), " ")
	if len(s) > 512 {
		return strings.ToValidUTF8(s[:512], "") + "…"
	}
	return s
}

var invalidResult = errors.New("Unrecognized or incomplete telemetry response")

func decodeTelemetry(raw []byte, loc *time.Location) (dataset, error) {
	var reply struct {
		Status   string
		Warnings []string
		Data     struct {
			ResultType string
			Result     json.RawMessage
		}
	}
	var out dataset
	if json.Unmarshal(raw, &reply) != nil || reply.Status != "success" || len(reply.Data.Result) == 0 {
		return out, invalidResult
	}
	out.Type = reply.Data.ResultType
	out.Warning = len(reply.Warnings) > 0
	out.Rows = []any{}
	type pair []json.RawMessage
	type row struct {
		Stream, Metric map[string]string
		Value          pair
		Values         []pair
	}
	var rows []row
	switch out.Type {
	case "scalar", "string":
		var p pair
		if json.Unmarshal(reply.Data.Result, &p) != nil {
			return out, invalidResult
		}
		rows = []row{{Value: p}}
	case "vector", "matrix", "streams":
		if json.Unmarshal(reply.Data.Result, &rows) != nil || rows == nil {
			return out, invalidResult
		}
	default:
		return out, invalidResult
	}
	streams := out.Type == "streams"
	total := 0
	for _, r := range rows {
		if len(out.Rows) >= 64 {
			out.Capped = true
			break
		}
		labels := r.Metric
		if streams {
			labels = r.Stream
		}
		s := series{Labels: map[string]string{}}
		for k, v := range labels {
			if sensitive.MatchString(k) {
				continue
			}
			if streams {
				switch k {
				case "device", "service", "severity", "level", "job", "unit":
				default:
					continue
				}
			}
			s.Labels[k] = safeText(v)
		}
		if r.Value != nil {
			r.Values = []pair{r.Value}
		}
		if len(r.Values) == 0 {
			return out, invalidResult
		}
		for _, p := range r.Values {
			if streams && total >= maxLogLines {
				out.Capped = true
				break
			}
			var value string
			if len(p) < 2 || json.Unmarshal(p[1], &value) != nil {
				return out, invalidResult
			}
			var ts time.Time
			if streams {
				var stamp string
				if json.Unmarshal(p[0], &stamp) != nil {
					return out, invalidResult
				}
				ns, err := strconv.ParseInt(stamp, 10, 64)
				if err != nil {
					return out, invalidResult
				}
				ts = time.Unix(0, ns)
			} else {
				var seconds float64
				if json.Unmarshal(p[0], &seconds) != nil || string(p[0]) == "null" {
					return out, invalidResult
				}
				ts = time.UnixMilli(int64(seconds * 1000))
			}
			s.Samples = append(s.Samples, [2]string{ts.In(loc).Format(time.RFC3339Nano), safeText(value)})
			total++
		}
		if len(s.Samples) > 0 {
			out.Rows = append(out.Rows, s)
		}
		if streams && total >= maxLogLines {
			out.Capped = true
			break
		}
	}
	return out, nil
}
