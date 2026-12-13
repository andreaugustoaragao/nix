package chatops

import (
	"context"
	"crypto/sha256"
	"fmt"
	"log"
	"regexp"
	"strings"
	"time"

	"faragao.net/matrix-ops/internal/matrix"
	"faragao.net/matrix-ops/internal/visual"
)

var (
	topologyRequest = regexp.MustCompile(`\b(network (map|diagram|topology)|topology diagram|map (my |our |the )?network|how (my |our |the )?network is connected)\b`)
	trafficRequest  = regexp.MustCompile(`\b(wan|bandwidth|internet traffic)\b`)
	chartRequest    = regexp.MustCompile(`\b(chart|graph|plot|visualize)\b`)
	otherRequest    = regexp.MustCompile(`\b(search|look up|web|explain|why|yesterday|week|month|compare|tutorial|how to)\b`)
)

func figureIntent(q string) string {
	q = strings.ToLower(q)
	if otherRequest.MatchString(q) {
		return ""
	}
	if topologyRequest.MatchString(q) {
		return "topology"
	}
	if trafficRequest.MatchString(q) && chartRequest.MatchString(q) {
		return "traffic"
	}
	return ""
}

// Runs only after normal chat authorization and rate limits. Neither the model
// nor the room message supplies renderer arguments or monitoring queries.
func (b *Bot) dispatchFigure(ev matrix.RoomEvent, q string) bool {
	kind := figureIntent(q)
	c, ok := b.Sender.(*matrix.Client)
	if kind == "" || !ok || b.Backend == nil {
		return false
	}
	go func() {
		b.Ask.typing.figure(ev.RoomID, 1)
		defer b.Ask.typing.figure(ev.RoomID, -1)
		ctx, cancel := context.WithTimeout(b.Ask.ctx, 25*time.Second)
		defer cancel()
		txn := fmt.Sprintf("figure-%x", sha256.Sum256([]byte(ev.EventID)))
		var f visual.Figure
		var err error
		if kind == "topology" {
			f = visual.Topology(visual.ReadProbes(ctx, b.Backend), time.Now())
		} else {
			var t visual.Traffic
			t, err = visual.ReadTraffic(ctx, b.Backend, time.Now())
			if err == nil {
				f = visual.Chart(t)
			}
		}
		var m matrix.Media
		if err == nil {
			m, err = c.UploadFigure(ctx, f)
		}
		if err == nil {
			_, err = c.SendFigure(ctx, ev.RoomID, ev.EventID, ev.ThreadRoot, txn, "", f, m)
		} else {
			answer := "I couldn't retrieve enough WAN measurements for the 24-hour chart."
			if f.Caption != "" {
				answer = f.Caption + "\nImage unavailable."
			}
			err = c.Present(b.Ask.ctx, matrix.Presentation{Room: ev.RoomID, Root: ev.EventID, Role: b.Ask.role(b, ev.RoomID), Answer: answer}, txn, b.BotMXID)
		}
		if err != nil {
			log.Print("Matrix figure delivery failed")
		}
	}()
	return true
}
