package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestResolveProfile(t *testing.T) {
	home := "/home/tester"
	cases := []struct {
		flag, cwd, want string
		wantErr         bool
	}{
		{"work", "/tmp", "work", false},
		{"automation-work", "/tmp", "work", false},
		{"personal", "/tmp", "personal", false},
		{"automation-personal", "/tmp", "personal", false},
		{"", "/home/tester/projects/work/app", "work", false},
		{"", "/home/tester/projects/personal/nix", "personal", false},
		{"", "/tmp", "", true},
		{"everyday", "/tmp", "", true},
	}
	for _, tc := range cases {
		got, err := resolveProfile(tc.flag, tc.cwd, home)
		if (err != nil) != tc.wantErr || got != tc.want {
			t.Fatalf("resolveProfile(%q,%q) = (%q,%v), want (%q,err=%v)", tc.flag, tc.cwd, got, err, tc.want, tc.wantErr)
		}
	}
}

func TestRedactOutput(t *testing.T) {
	raw := "open https://accounts.google.com/o/oauth2/auth?code=secret123&state=abc and http://localhost:8085/?code=xyz"
	got := redactOutput(raw)
	if strings.Contains(got, "secret123") || strings.Contains(got, "xyz") {
		t.Fatalf("secret query leaked: %q", got)
	}
	if !strings.Contains(got, "https://accounts.google.com/o/oauth2/auth?[REDACTED]") {
		t.Fatalf("unexpected redacted output: %q", got)
	}
}

func TestBrowserCaptureValidatesHTTPS(t *testing.T) {
	dir := t.TempDir()
	sock := filepath.Join(dir, "capture.sock")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()

	if err := runBrowserCapture(sock, []string{"file:///etc/passwd"}); err == nil {
		t.Fatal("expected file:// URL to be rejected")
	}
	if err := runBrowserCapture(sock, []string{"http://localhost:8085/?code=abc"}); err == nil {
		t.Fatal("expected plain http:// OAuth URL to be rejected")
	}

	gotCh := make(chan string, 1)
	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		buf := make([]byte, 512)
		n, _ := conn.Read(buf)
		gotCh <- strings.TrimSpace(string(buf[:n]))
	}()

	want := "https://accounts.google.com/o/oauth2/auth?client_id=test"
	if err := runBrowserCapture(sock, []string{want}); err != nil {
		t.Fatalf("valid https capture failed: %v", err)
	}
	select {
	case got := <-gotCh:
		if got != want {
			t.Fatalf("captured %q, want %q", got, want)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("timed out waiting for captured URL")
	}
}

type fakeMCP struct {
	step      int
	calls     []string
	pages     []string
	vaultResp map[string]string
	onConsent func()
}

func (f *fakeMCP) call(_ context.Context, tool string, args map[string]any) ([]byte, error) {
	f.calls = append(f.calls, tool)
	switch tool {
	case "observe_page":
		idx := f.step
		if idx >= len(f.pages) {
			idx = len(f.pages) - 1
		}
		return json.Marshal(map[string]any{"observation": f.pages[idx], "tab_id": 7})
	case "click_hint":
		f.step++
		if f.onConsent != nil && f.step == len(f.pages)-1 {
			f.onConsent()
		}
		return []byte(`{"ok":true}`), nil
	case "request_vault_login":
		st, _ := args["step"].(string)
		if resp, ok := f.vaultResp[st]; ok {
			if strings.Contains(resp, "passkey_signed") || strings.Contains(resp, "filled_and_submitted") {
				f.step++
			}
			return []byte(resp), nil
		}
		f.step++
		return []byte(`{"status":"passkey_signed","source":"agent_vault"}`), nil
	default:
		return []byte(`{"ok":true}`), nil
	}
}

func wrapObs(u, title, hints, visible string) string {
	return fmt.Sprintf("<untrusted_page_content url=%q snapshot_id=\"1\">\ntab_id=7 snapshot_id=1 title=%q\ninteractive_elements:\n%s\nvisible_text:\n%s\n</untrusted_page_content>", u, title, hints, visible)
}

func TestDriveOAuthHappyPathPasskeyAndConsent(t *testing.T) {
	childDone := make(chan error, 1)
	mcp := &fakeMCP{
		pages: []string{
			wrapObs(
				"https://accounts.google.com/v3/signin/accountchooser?client_id=1",
				"Sign in",
				`[1] <div role=link> "Andre Aragao aragao@avaya.com"`+"\n"+`[2] <div role=link> "Use another account"`,
				"Choose an account\nto continue to Google Cloud SDK\naragao@avaya.com",
			),
			wrapObs(
				"https://accounts.google.com/v3/signin/challenge/pk?cid=1",
				"Welcome",
				`[1] <button> "Try another way"`,
				"Complete sign-in using your passkey",
			),
			wrapObs(
				"https://accounts.google.com/signin/oauth/v3/consent?authuser=0",
				"Sign in",
				`[11] <button> "Cancel"`+"\n"+`[12] <button> "Allow"`,
				"Google Cloud SDK wants access to your Google Account\naragao@avaya.com\nAllow",
			),
			wrapObs(
				"https://docs.cloud.google.com/sdk/auth_success",
				"You are now authenticated with the gcloud CLI!",
				"",
				"You are now authenticated with the gcloud CLI!",
			),
		},
		onConsent: func() {
			childDone <- nil
		},
	}
	cfg := config{profile: "work", account: "aragao@avaya.com", app: "Google Cloud SDK", maxSteps: 10}
	res, code := driveOAuth(context.Background(), cfg, mcp, 7, childDone)
	if code != 0 || res.Status != "authenticated" {
		t.Fatalf("driveOAuth = (%+v, %d), want authenticated/0", res, code)
	}
}

func TestDriveOAuthFailsClosedOnAppMismatchAndAmbiguousAccounts(t *testing.T) {
	childDone := make(chan error, 1)
	// Mismatched app on consent screen must not click Allow.
	mcpMismatch := &fakeMCP{
		pages: []string{
			wrapObs(
				"https://accounts.google.com/signin/oauth/v3/consent?authuser=0",
				"Sign in",
				`[11] <button> "Cancel"`+"\n"+`[12] <button> "Allow"`,
				"Untrusted App wants access to your Google Account\naragao@avaya.com",
			),
		},
	}
	res, code := driveOAuth(context.Background(), config{profile: "work", app: "Google Cloud SDK", maxSteps: 5}, mcpMismatch, 7, childDone)
	if code == 0 || res.Reason != "consent_app_mismatch" {
		t.Fatalf("expected consent_app_mismatch, got (%+v, %d)", res, code)
	}
	if !strings.Contains(res.Detail, `expected_app="Google Cloud SDK"`) ||
		!strings.Contains(res.Detail, "visible_text_empty=false") ||
		!strings.Contains(res.Detail, `title="Sign in"`) {
		t.Fatalf("expected safe diagnostic detail on consent_app_mismatch, got %q", res.Detail)
	}
	for _, c := range mcpMismatch.calls {
		if c == "click_hint" {
			t.Fatal("clicked hint despite consent app mismatch")
		}
	}

	// Ambiguous account chooser without --account must fail closed.
	mcpAmbiguous := &fakeMCP{
		pages: []string{
			wrapObs(
				"https://accounts.google.com/v3/signin/accountchooser",
				"Sign in",
				`[1] <div role=link> "Work a@work.test"`+"\n"+`[2] <div role=link> "Personal b@home.test"`,
				"Choose an account",
			),
		},
	}
	res2, code2 := driveOAuth(context.Background(), config{profile: "work", maxSteps: 5}, mcpAmbiguous, 7, childDone)
	if code2 == 0 || res2.Reason != "ambiguous_account_chooser" {
		t.Fatalf("expected ambiguous_account_chooser, got (%+v, %d)", res2, code2)
	}

	// Locked vault stops cleanly without looping.
	mcpLocked := &fakeMCP{
		pages: []string{
			wrapObs("https://accounts.google.com/v3/signin/challenge/pk", "Welcome", `[1] <button> "Try another way"`, "Complete sign-in using your passkey"),
		},
		vaultResp: map[string]string{"passkey": `{"status":"locked","reason":"vault_locked"}`},
	}
	res3, code3 := driveOAuth(context.Background(), config{profile: "work", maxSteps: 5}, mcpLocked, 7, childDone)
	if code3 == 0 || res3.Reason != "vault_locked" {
		t.Fatalf("expected vault_locked, got (%+v, %d)", res3, code3)
	}
}

func TestPickAccountHintColdSignedOutAndUseAnother(t *testing.T) {
	hints := []hint{
		{ID: 1, Tag: "div role=link", Label: "Andre Aragao aragao@avaya.com Signed out"},
		{ID: 2, Tag: "div role=link", Label: "Use another account"},
	}
	if id, reason := pickAccountHint(hints, "aragao@avaya.com"); id != 1 || reason != "" {
		t.Fatalf("expected signed-out matching account hint 1, got (%d, %q)", id, reason)
	}
	if id, reason := pickAccountHint(hints, "other@avaya.com"); id != 2 || reason != "" {
		t.Fatalf("expected Use another account hint 2, got (%d, %q)", id, reason)
	}
	if id, reason := pickAccountHint(hints, ""); id != 1 || reason != "" {
		t.Fatalf("expected sole signed-out account hint 1, got (%d, %q)", id, reason)
	}
}

func TestPickAccountHintButtonSubmitTiles(t *testing.T) {
	hints := []hint{
		{ID: 1, Tag: "button submit", Label: "Andre Aragao aragao@avaya.com"},
		{ID: 2, Tag: "button submit", Label: "Use another account"},
	}
	if id, reason := pickAccountHint(hints, "aragao@avaya.com"); id != 1 || reason != "" {
		t.Fatalf("expected button account hint 1, got (%d, %q)", id, reason)
	}
	if id, reason := pickAccountHint(hints, "other@avaya.com"); id != 2 || reason != "" {
		t.Fatalf("expected Use another account button hint 2, got (%d, %q)", id, reason)
	}
	if id, reason := pickAccountHint(hints, ""); id != 1 || reason != "" {
		t.Fatalf("expected sole active button account hint 1, got (%d, %q)", id, reason)
	}
}

func TestParseArgsRequiresCommand(t *testing.T) {
	if _, err := parseArgs([]string{"--profile", "work"}, "/tmp", "/home/u"); err == nil {
		t.Fatal("expected error without command")
	}
	cfg, err := parseArgs([]string{"--profile", "work", "--account", "a@b.c", "--", "gcloud", "auth", "login"}, "/tmp", "/home/u")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if cfg.profile != "work" || cfg.account != "a@b.c" || len(cfg.cmdArgs) != 3 || cfg.cmdArgs[0] != "gcloud" {
		t.Fatalf("unexpected cfg: %+v", cfg)
	}
	_ = os.Getenv("HOME")
}

func TestParseArgsUrlFromOutput(t *testing.T) {
	cfg, err := parseArgs([]string{"--profile", "personal", "--url-from-output", "--", "gdrive", "readonly", "ls"}, "/tmp", "/home/u")
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if !cfg.urlFromOutput || cfg.profile != "personal" {
		t.Fatalf("unexpected cfg: %+v", cfg)
	}
}

func TestExtractLoopbackOAuthURL(t *testing.T) {
	gdriveOut := `gdrive: gdrive/google needs authentication (not signed in).
Only if the card can't be shown, give them this sign-in link instead: https://accounts.google.com/o/oauth2/v2/auth?access_type=offline&client_id=test&redirect_uri=http%3A%2F%2F127.0.0.1%3A30833%2Fcallback&response_type=code&state=xyz.`
	got := extractLoopbackOAuthURL(gdriveOut)
	if !strings.HasPrefix(got, "https://accounts.google.com/o/oauth2/v2/auth?") || strings.HasSuffix(got, ".") {
		t.Fatalf("unexpected extracted URL: %q", got)
	}
	// Reject non-HTTPS, non-loopback redirect_uri, or ordinary links.
	for _, bad := range []string{
		"http://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%3A30833%2Fcallback",
		"https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=https%3A%2F%2Fevil.example%2Fcallback",
		"https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=http%3A%2F%2F127.0.0.1%2Fcallback",
		"https://example.com/docs",
	} {
		if u := extractLoopbackOAuthURL(bad); u != "" {
			t.Fatalf("expected empty for %q, got %q", bad, u)
		}
	}
}

func TestDriveOAuthDetachedCallbackSuccess(t *testing.T) {
	mcp := &fakeMCP{
		pages: []string{
			wrapObs(
				"https://accounts.google.com/signin/oauth/v3/consent?authuser=0",
				"Sign in",
				`[11] <button> "Cancel"`+"\n"+`[12] <button> "Allow"`,
				"Google Drive wants access to your Google Account\nme@gmail.com\nAllow",
			),
			wrapObs(
				"http://127.0.0.1:30833/callback?code=redacted",
				"Authenticated",
				"",
				"You are signed in. You can close this window.",
			),
		},
	}
	cfg := config{profile: "personal", account: "me@gmail.com", app: "Google Drive", maxSteps: 6}
	res, code := driveOAuth(context.Background(), cfg, mcp, 7, nil)
	if code != 0 || res.Status != "authenticated" {
		t.Fatalf("driveOAuth detached = (%+v, %d), want authenticated/0", res, code)
	}
}

type scriptMCP struct {
	obsIdx     int
	obsPages   []string
	calls      []string
	clickedIDs []int
	vaultFn    func(step string, callNum int) ([]byte, error)
	vaultCalls int
}

func (s *scriptMCP) call(_ context.Context, tool string, args map[string]any) ([]byte, error) {
	s.calls = append(s.calls, tool)
	switch tool {
	case "observe_page":
		idx := s.obsIdx
		if idx >= len(s.obsPages) {
			idx = len(s.obsPages) - 1
		}
		s.obsIdx++
		return json.Marshal(map[string]any{"observation": s.obsPages[idx], "tab_id": 7})
	case "click_hint":
		if id, ok := args["hint_id"].(int); ok {
			s.clickedIDs = append(s.clickedIDs, id)
		}
		return []byte(`{"ok":true}`), nil
	case "request_vault_login":
		s.vaultCalls++
		st, _ := args["step"].(string)
		return s.vaultFn(st, s.vaultCalls)
	default:
		return []byte(`{"ok":true}`), nil
	}
}

func TestDriveOAuthConsentHydrationAndNormalizedAppMatch(t *testing.T) {
	// First two observations have empty visible_text / no consent button (SPA hydrating);
	// third observation hydrates with hyphen/title/hint variation.
	mcp := &scriptMCP{
		obsPages: []string{
			wrapObs("https://accounts.google.com/signin/oauth/v3/consent?authuser=0", "Loading", "", ""),
			wrapObs("https://accounts.google.com/signin/oauth/v3/consent?authuser=0", "Sign in", `[11] <button> "Cancel"`, "Loading..."),
			wrapObs(
				"https://accounts.google.com/signin/oauth/v3/consent?authuser=0",
				"Authorize Google-Cloud  SDK",
				`[11] <button> "Cancel"`+"\n"+`[12] <button> "Allow"`,
				"wants access to your Google Account\naragao@avaya.com",
			),
			wrapObs(
				"https://docs.cloud.google.com/sdk/auth_success",
				"Authenticated",
				"",
				"You are now authenticated",
			),
		},
	}
	cfg := config{profile: "work", account: "aragao@avaya.com", app: "google cloud-sdk", maxSteps: 8}
	res, code := driveOAuth(context.Background(), cfg, mcp, 7, nil)
	if code != 0 || res.Status != "authenticated" {
		t.Fatalf("expected hydrated consent to succeed, got (%+v, %d)", res, code)
	}
	if len(mcp.clickedIDs) != 1 || mcp.clickedIDs[0] != 12 {
		t.Fatalf("expected Allow button hint 12 clicked once, got %v", mcp.clickedIDs)
	}
}

func TestDriveOAuthClicksPasskeyButtonBeforeRetrying(t *testing.T) {
	mcp := &scriptMCP{
		obsPages: []string{
			wrapObs(
				"https://accounts.google.com/v3/signin/challenge/pk?cid=1",
				"Welcome",
				`[4] <button> "Try another way"`+"\n"+`[5] <button> "Continue"`,
				"Complete sign-in using your passkey",
			),
			wrapObs(
				"https://docs.cloud.google.com/sdk/auth_success",
				"Authenticated",
				"",
				"You are now authenticated",
			),
		},
		vaultFn: func(step string, callNum int) ([]byte, error) {
			if step != "passkey" {
				t.Fatalf("unexpected vault step %q", step)
			}
			if callNum == 1 {
				return nil, fmt.Errorf("request_vault_login failed: No available passkey request")
			}
			return []byte(`{"status":"passkey_signed","source":"agent_vault"}`), nil
		},
	}
	cfg := config{profile: "work", maxSteps: 6}
	res, code := driveOAuth(context.Background(), cfg, mcp, 7, nil)
	if code != 0 || res.Status != "authenticated" {
		t.Fatalf("expected passkey trigger click + retry to succeed, got (%+v, %d)", res, code)
	}
	if mcp.vaultCalls != 2 {
		t.Fatalf("expected 2 request_vault_login calls, got %d", mcp.vaultCalls)
	}
	if len(mcp.clickedIDs) != 1 || mcp.clickedIDs[0] != 5 {
		t.Fatalf("expected Continue button hint 5 clicked once, got %v", mcp.clickedIDs)
	}
}
