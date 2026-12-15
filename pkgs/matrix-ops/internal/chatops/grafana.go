package chatops

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"strings"
)

type panel struct {
	ID         int
	Title      string
	Datasource struct{ Type string }
	Targets    []struct {
		Expr string
		Hide bool
	}
	Panels []panel
}

// Grafana and this process use the same immutable provider directory. Only
// expose dashboard metadata and queries, never arbitrary files or plugin data.
func (b *Bot) grafana(q string) (dataset, error) {
	dir := os.Getenv("MATRIX_GRAFANA_DASHBOARDS")
	out := dataset{Type: "dashboards", Rows: []any{}}
	unavailable := errors.New("Grafana dashboard definitions unavailable")
	if dir == "" {
		return out, unavailable
	}
	paths, err := filepath.Glob(filepath.Join(dir, "*.json"))
	if err != nil || len(paths) == 0 {
		return out, unavailable
	}
	q = strings.ToLower(strings.TrimSpace(q))
	if q != "" {
		out.Type = "panels"
	}
	for _, path := range paths {
		var d struct {
			UID, Title string
			Panels     []panel
			Templating struct {
				List []struct{ Name, AllValue string }
			}
		}
		raw, err := os.ReadFile(path)
		if err != nil || json.Unmarshal(raw, &d) != nil || d.UID == "" {
			return out, unavailable
		}
		link := strings.TrimRight(b.GrafanaBaseURL, "/") + "/d/" + url.PathEscape(d.UID)
		if q == "" {
			out.Rows = append(out.Rows, map[string]any{"uid": d.UID, "title": d.Title, "url": link})
			continue
		}
		// Supply ready-to-run expressions with fleet defaults. Numeric capture
		// references such as $1 in label_replace are left intact.
		sub := []string{"$__rate_interval", "5m", "$__auto", "5m", "$__interval", "5m"}
		for _, v := range d.Templating.List {
			sub = append(sub, "$"+v.Name, v.AllValue)
		}
		defaults := strings.NewReplacer(sub...)
		for panels := d.Panels; len(panels) > 0; {
			p := panels[0]
			panels = append(panels[1:], p.Panels...)
			if len(p.Targets) == 0 {
				continue
			}
			id := fmt.Sprintf("%s/%d", d.UID, p.ID)
			var targets []string
			for _, target := range p.Targets {
				if !target.Hide && target.Expr != "" {
					targets = append(targets, defaults.Replace(target.Expr))
				}
			}
			if len(targets) == 0 || !(q == d.UID || q == id || strings.Contains(strings.ToLower(p.Title+" "+strings.Join(targets, " ")), q)) {
				continue
			}
			out.Rows = append(out.Rows, map[string]any{"panel": id, "title": p.Title, "source": p.Datasource.Type, "queries": targets, "url": fmt.Sprintf("%s?viewPanel=%d", link, p.ID)})
		}
	}
	return out, nil
}
