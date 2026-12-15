package chatops

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"sync"
	"time"

	"faragao.net/matrix-ops/internal/cards"
	"faragao.net/matrix-ops/internal/clients"
	"faragao.net/matrix-ops/internal/matrix"
)

// Only a canonical public identifier goes on the wire. Neither an alert nor
// an operator can choose the remote host, add parameters or follow a URL.
var cveID = regexp.MustCompile(`\bCVE-[0-9]{4}-[0-9]{4,19}\b`)
var deviceWord = regexp.MustCompile(`[a-z0-9_-]+`)

const maxAdvisories = 8

type advisories struct {
	Hits  []searchHit `json:"hits,omitempty"`
	Note  string      `json:"note,omitempty"`
	Error string      `json:"error,omitempty"`
}

func advisoryIDs(input string, findings []clients.NetwatchFinding) ([]string, string) {
	// An explicit ID selects that record only, even if a device was mentioned.
	input = strings.ToLower(input)
	var ids []string
	seen := map[string]bool{}
	add := func(s string) {
		for _, id := range cveID.FindAllString(strings.ToUpper(s), -1) {
			if !seen[id] {
				ids = append(ids, id)
				seen[id] = true
			}
		}
	}
	add(input)
	if len(ids) > 0 {
		return ids, ""
	}
	var host string
	for _, word := range deviceWord.FindAllString(input, -1) {
		if word == "opnsense" {
			word = "chief-tui-opn"
		}
		if allowedLogDev[word] && word != "all" {
			if host != "" && host != word {
				return nil, ""
			}
			host = word
		}
	}
	if host != "" {
		for _, f := range findings {
			// Netwatch reports both short names and local DNS names. Never
			// collapse a different domain to its first label.
			device := strings.TrimSuffix(strings.ToLower(f.Device), ".")
			if (device == host || device == host+".faragao.net") && !strings.EqualFold(f.Status, "resolved") {
				// Netwatch's status API places all package audit IDs in the full
				// title. The ordinary alert summary truncates that field for chat.
				add(f.ID + " " + f.Title)
			}
		}
	}
	return ids, host
}

func fetchAdvisory(ctx context.Context, client *http.Client, id string) (searchHit, bool) {
	if cveID.FindString(id) != id || id == "" {
		return searchHit{}, false
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, "https://cveawg.mitre.org/api/cve/"+id, nil)
	if err != nil {
		return searchHit{}, false
	}
	req.Header.Set("Accept", "application/json")
	res, err := client.Do(req)
	if err != nil {
		return searchHit{}, false
	}
	defer res.Body.Close()
	var record struct {
		CVEMetadata struct{ CVEID, State string }
		Containers  struct {
			CNA struct {
				Descriptions []struct{ Lang, Value string }
			}
		}
	}
	if res.StatusCode != http.StatusOK || json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&record) != nil ||
		record.CVEMetadata.CVEID != id || record.CVEMetadata.State != "PUBLISHED" {
		return searchHit{}, false
	}
	for _, desc := range record.Containers.CNA.Descriptions {
		if strings.EqualFold(strings.SplitN(desc.Lang, "-", 2)[0], "en") && strings.TrimSpace(desc.Value) != "" {
			return searchHit{Source: matrix.Source{Title: id, URL: "https://www.cve.org/CVERecord?id=" + id}, Excerpt: shorten(strings.Join(strings.Fields(desc.Value), " "), 1100)}, true
		}
	}
	return searchHit{}, false
}

func (b *Bot) publicAdvisories(ctx context.Context, q string, transport http.RoundTripper) advisories {
	ids, host := advisoryIDs(q, nil)
	var result advisories
	if host != "" {
		status, err := b.Backend.GetNetwatchStatus(ctx)
		if err != nil {
			return advisories{Error: "I couldn't read Netwatch's current findings. Give me a CVE ID to look up directly."}
		}
		ids, _ = advisoryIDs(q, status.OpenFindings)
		if len(ids) == 0 {
			return advisories{Error: "I found no CVE IDs in the open Netwatch findings for " + host + "."}
		}
		when := ""
		if snapshot, err := time.Parse(time.RFC3339, status.LastSnapshot); err == nil {
			when = " at " + cards.Timestamp(snapshot, cards.Location(b.Timezone))
		}
		result.Note = fmt.Sprintf("Netwatch reported %d CVE IDs for %s%s. Changes since then may affect which still apply.", len(ids), host, when)
	}
	if len(ids) == 0 {
		return advisories{Error: "Which device or CVE ID should I look up?"}
	}
	ctx, cancel := context.WithTimeout(ctx, 9*time.Second)
	defer cancel()
	client := &http.Client{Transport: transport, Timeout: 4 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	hits := make([]searchHit, min(len(ids), maxAdvisories))
	var wg sync.WaitGroup
	slots := make(chan struct{}, 4)
	for i := range hits {
		wg.Go(func() {
			slots <- struct{}{}
			defer func() { <-slots }()
			hits[i], _ = fetchAdvisory(ctx, client, ids[i])
		})
	}
	wg.Wait()
	var missing []string
	for i, h := range hits {
		if h.Title != "" {
			result.Hits = append(result.Hits, h)
		} else {
			missing = append(missing, ids[i])
		}
	}
	if len(ids) > len(hits) {
		result.Note += fmt.Sprintf(" Checked the first %d.", len(hits))
	}
	if len(missing) > 0 {
		result.Note += " No verified public description returned for " + strings.Join(missing, ", ") + "."
	}
	result.Note = strings.TrimSpace(result.Note)
	if len(result.Hits) == 0 {
		result.Error = result.Note
	}
	return result
}
