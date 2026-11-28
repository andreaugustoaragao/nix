package notify

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

const defaultWebhookTimeout = 5 * time.Second

// WebhookPayload describes a structured alert, digest, or unit failure mirrored to faragao-matrix-ops.
type WebhookPayload struct {
	Kind      string `json:"kind"`
	Severity  string `json:"severity,omitempty"`
	Host      string `json:"host,omitempty"`
	Title     string `json:"title"`
	Summary   string `json:"summary"`
	FindingID string `json:"finding_id,omitempty"`
	Device    string `json:"device,omitempty"`
	Unit      string `json:"unit,omitempty"`
	Synthetic bool   `json:"synthetic,omitempty"`
	Timestamp string `json:"timestamp"`
}

// SendWebhook posts payload as JSON with Bearer token authentication within a 5s bounded timeout.
// It is a no-op when targetURL is blank and never modifies SMTP alerting behavior.
func SendWebhook(ctx context.Context, targetURL, bearerToken string, payload WebhookPayload) error {
	targetURL = strings.TrimSpace(targetURL)
	if targetURL == "" {
		return nil
	}
	if payload.Timestamp == "" {
		payload.Timestamp = time.Now().UTC().Format(time.RFC3339)
	}
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}

	reqCtx, cancel := context.WithTimeout(ctx, defaultWebhookTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodPost, targetURL, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	if tok := strings.TrimSpace(bearerToken); tok != "" {
		req.Header.Set("Authorization", "Bearer "+tok)
	}

	client := &http.Client{Timeout: defaultWebhookTimeout}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()

	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		msg, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
		return fmt.Errorf("webhook %s returned HTTP %d: %s", targetURL, resp.StatusCode, strings.TrimSpace(string(msg)))
	}
	return nil
}
