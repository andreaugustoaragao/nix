package webhooks

import (
	"context"
	"net/http"
	"strings"
	"time"

	"faragao.net/matrix-ops/internal/cards"
	"faragao.net/matrix-ops/internal/matrix"
	"faragao.net/matrix-ops/internal/visual"
)

// Check the running renderer and the homeserver separately. Never upload,
// send events or expose room content, identifiers or credentials.
func (s *Server) verifyUI(w http.ResponseWriter, r *http.Request) {
	if !isLoopbackRemote(r.RemoteAddr) {
		http.Error(w, "loopback only", http.StatusForbidden)
		return
	}
	if r.Method != http.MethodGet {
		http.Error(w, "GET required", http.StatusMethodNotAllowed)
		return
	}
	if !s.checking.CompareAndSwap(false, true) {
		http.Error(w, "check in progress", http.StatusTooManyRequests)
		return
	}
	defer s.checking.Store(false)
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	mx, ok := s.Sender.(*matrix.Client)
	if !ok {
		http.Error(w, "client unavailable", 503)
		return
	}
	bot, err := mx.WhoAmI(ctx)
	if err != nil {
		http.Error(w, "identity unavailable", 503)
		return
	}
	checks := map[string]bool{}
	if s.ConsoleRoomID == s.AlertsRoomID && s.ConsoleRoomID == s.ChangesRoomID && s.ConsoleRoomID == s.BriefingsRoomID {
		checks["network-room"] = mx.VerifyNetwork(ctx, s.ConsoleRoomID, bot, s.AllowedUser)
	} else {
		for k, room := range map[string]string{"alerts": s.AlertsRoomID, "briefings": s.BriefingsRoomID, "console": s.ConsoleRoomID, "changes": s.ChangesRoomID} {
			checks[k] = mx.VerifyPreview(ctx, k, room, bot)
		}
	}
	sample := cards.Table(cards.Row{Name: "<test>", Value: "OK", State: cards.Good})
	checks["cards"] = strings.Contains(sample, "<table>") && strings.Contains(sample, "&lt;test&gt;") && strings.Contains(sample, "data-mx-color") && strings.Contains(cards.Upgrade("maui", "test", "<diff>"), "<details><summary>Package changes</summary><pre>&lt;diff&gt;")
	now := time.Now()
	_, err = visual.Topology(nil, now).PNG(ctx)
	checks["map-render"] = err == nil
	_, err = visual.Chart(visual.Traffic{End: now}).PNG(ctx)
	checks["chart-render"] = err == nil
	status := http.StatusOK
	for _, pass := range checks {
		if !pass {
			status = http.StatusServiceUnavailable
		}
	}
	writeJSON(w, status, checks)
}
