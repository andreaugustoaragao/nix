package notify

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSendWebhook(t *testing.T) {
	// Blank URL is an immediate no-op
	if err := SendWebhook(context.Background(), "", "", WebhookPayload{Title: "noop"}); err != nil {
		t.Fatalf("empty URL failed: %v", err)
	}

	var gotAuth string
	var gotPayload WebhookPayload
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		if err := json.NewDecoder(r.Body).Decode(&gotPayload); err != nil {
			t.Fatal(err)
		}
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	err := SendWebhook(context.Background(), srv.URL, "secret-wh", WebhookPayload{
		Kind:      "urgent",
		Severity:  "urgent",
		Title:     "Test Alert",
		FindingID: "f-1",
		Device:    "chief-tui-opn",
	})
	if err != nil {
		t.Fatalf("SendWebhook failed: %v", err)
	}
	if gotAuth != "Bearer secret-wh" {
		t.Fatalf("auth=%q want Bearer secret-wh", gotAuth)
	}
	if gotPayload.Kind != "urgent" || gotPayload.FindingID != "f-1" || gotPayload.Timestamp == "" {
		t.Fatalf("unexpected payload: %+v", gotPayload)
	}
}
