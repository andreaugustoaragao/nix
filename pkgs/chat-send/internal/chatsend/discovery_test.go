package chatsend

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
)

type discoveryFake struct {
	t         *testing.T
	dom       map[string]any
	sidebar   map[string]any
	taskID    string
	label     string
	pages     map[string]any
	state     string
	actions   []map[string]any
	finished  bool
	starts    int
}

func newDiscoveryFake(t *testing.T) *discoveryFake {
	t.Helper()
	return &discoveryFake{
		t:      t,
		taskID: "disc-task-1",
		pages:  map[string]any{"main": "PAGE-1"},
		state:  "active",
		dom: map[string]any{
			"version":              1,
			"url":                  "https://chat.google.com/app/home",
			"title":                "Chat",
			"accounts":             []any{"Google Account: Andre Aragao (aragao@avaya.com)"},
			"editors":              []any{map[string]any{"name": "History is on", "text": "", "blocks": []any{}}},
			"file_input_count":     1,
			"composer_boundary":    "supported",
			"composer_attachments": []any{},
			"send_count":           1,
			"send_enabled":         false,
			"dialogs":              0,
			"messages":             []any{},
			"message_ids":          []any{},
			"identities":           []any{},
			"truncated":            false,
			"publication_supported": true,
		},
		sidebar: map[string]any{
			"version": 1,
			"marker":  sidebarScanMarker,
			"dms": []any{
				map[string]any{
					"url":   "https://chat.google.com/app/chat/EXAMPLE",
					"title": "Example Person",
					"kind":  "dm",
					"email": "peer@example.com",
				},
				map[string]any{
					"url":   "https://chat.google.com/app/chat/OTHER",
					"title": "Other Person",
					"kind":  "dm",
					"email": "other@example.com",
				},
			},
			"spaces": []any{
				map[string]any{
					"url":   "https://chat.google.com/app/space/SPACE1",
					"title": "Team Space",
					"kind":  "space",
				},
				map[string]any{
					"url":   "https://chat.google.com/app/space/FINEXT",
					"title": "Finance External",
					"kind":  "space",
				},
			},
		},
	}
}

func (f *discoveryFake) Run(args []string, input []byte, _ time.Duration) ([]byte, error) {
	if len(args) == 0 {
		return nil, Stop("browser_command_failed")
	}
	switch args[0] {
	case "start":
		f.starts++
		f.state = "active"
		for i := range args {
			if args[i] == "--label" && i+1 < len(args) {
				f.label = args[i+1]
			}
			if args[i] == "--url" && i+1 < len(args) {
				f.dom["url"] = args[i+1]
			}
		}
		return Encode(map[string]any{"task": f.taskID, "pages": f.pages})
	case "resume", "keep":
		return Encode(map[string]any{"ok": true})
	case "finish":
		f.finished = true
		f.state = "finished"
		return Encode(map[string]any{"ok": true})
	case "action":
		var act map[string]any
		dec := json.NewDecoder(bytes.NewReader(input))
		dec.UseNumber()
		if err := dec.Decode(&act); err != nil {
			return nil, err
		}
		f.actions = append(f.actions, act)
		kind, _ := act["type"].(string)
		switch kind {
		case "evaluate":
			expr, _ := act["expression"].(string)
			if strings.Contains(expr, sidebarScanMarker) {
				return Encode(map[string]any{"value": f.sidebar})
			}
			return Encode(map[string]any{"value": f.dom})
		case "navigate":
			url, _ := act["url"].(string)
			f.dom["url"] = url
			if strings.Contains(url, "EXAMPLE") {
				f.dom["title"] = "Example Person - Chat"
			}
			if strings.Contains(url, "SPACE1") {
				f.dom["title"] = "Team Space"
			}
			return Encode(map[string]any{"ok": true})
		case "fill", "upload", "click", "key":
			f.t.Fatalf("forbidden discovery action: %s", kind)
		}
		return Encode(map[string]any{"ok": true})
	default:
		return nil, Stop("browser_command_failed")
	}
}

func discoveryOpts(t *testing.T, dir string, runner BrowserRunner) Options {
	t.Helper()
	return Options{
		RoutesFile: filepath.Join(dir, "routes.json"),
		StateDir:   filepath.Join(dir, "state"),
		Account:    "aragao@avaya.com",
		VaultRoot:  dir,
		Runner:     runner,
		FastTests:  true,
	}
}

func writeRoutes(t *testing.T, path string) {
	t.Helper()
	if err := AtomicWriteJSON(path, map[string]any{
		"version": 1,
		"routes": map[string]any{
			"example": map[string]any{
				"url":           "https://chat.google.com/app/chat/EXAMPLE",
				"title":         "Example Person - Chat",
				"account":       "aragao@avaya.com",
				"account_label": "Google Account: Andre Aragao (aragao@avaya.com)",
			},
		},
	}); err != nil {
		t.Fatal(err)
	}
}

func writePerson(t *testing.T, dir, file, body string) {
	t.Helper()
	p := filepath.Join(dir, "people", file)
	if err := os.WriteFile(p, []byte(body), 0o644); err != nil {
		t.Fatal(err)
	}
}

func forbiddenComposerActions(actions []map[string]any) bool {
	for _, act := range actions {
		kind, _ := act["type"].(string)
		switch kind {
		case "fill", "upload":
			return true
		case "click":
			target, _ := act["target"].(map[string]any)
			if target != nil && target["role"] == "textbox" {
				return true
			}
		}
	}
	return false
}

func TestCanonicalChatURL(t *testing.T) {
	cases := map[string]string{
		"https://chat.google.com/u/0/app/dm/ABC":      "https://chat.google.com/app/chat/ABC",
		"https://chat.google.com/u/0/app/chat/ID":     "https://chat.google.com/app/chat/ID",
		"https://chat.google.com/app/room/XYZ":        "https://chat.google.com/app/space/XYZ",
		"/app/chat/EXAMPLE":                           "https://chat.google.com/app/chat/EXAMPLE",
		"https://chat.google.com/app/space/SPACE1":    "https://chat.google.com/app/space/SPACE1",
	}
	for in, want := range cases {
		got, ok := CanonicalChatURL(in)
		if !ok || got != want {
			t.Fatalf("CanonicalChatURL(%q) = %q, %v want %q", in, got, ok, want)
		}
	}
	if _, ok := CanonicalChatURL("https://example.com/x"); ok {
		t.Fatal("expected reject non-chat url")
	}
}

func TestResolvePersonStrict(t *testing.T) {
	dir := t.TempDir()
	people := filepath.Join(dir, "people")
	if err := os.MkdirAll(people, 0o755); err != nil {
		t.Fatal(err)
	}
	writePerson(t, dir, "ada.md", "---\nname: Ada Lovelace\nemail: ada@example.com\naliases:\n  - Ada\n---\n**Email:** not-an-email\n")
	got, err := ResolvePerson("Ada Lovelace", dir)
	if err != nil || got != "ada@example.com" {
		t.Fatalf("name: %q %v", got, err)
	}
	writePerson(t, dir, "no_front.md", "name: Ghost\nemail: g@example.com\n")
	if _, err := ResolvePerson("Ghost", dir); err == nil || !stopReason(err, "person_not_found") {
		t.Fatalf("expected person_not_found for missing frontmatter, got %v", err)
	}
	dupA := "---\nname: Bob One\nemail: b1@example.com\naliases: [Bob]\n---\n"
	dupB := "---\nname: Bob Two\nemail: b2@example.com\naliases: Bob\n---\n"
	_ = os.WriteFile(filepath.Join(people, "b1.md"), []byte(dupA), 0o644)
	_ = os.WriteFile(filepath.Join(people, "b2.md"), []byte(dupB), 0o644)
	if _, err := ResolvePerson("Bob", dir); err == nil || !stopReason(err, "person_ambiguous") {
		t.Fatalf("expected person_ambiguous, got %v", err)
	}
	if ExitCode("ok") != 0 {
		t.Fatal("ExitCode(ok) must be 0")
	}
}

func stopReason(err error, want string) bool {
	var se *StopError
	if errors.As(err, &se) {
		return se.Reason == want
	}
	return false
}

type dualFake struct {
	*fakeBrowser
	sidebar map[string]any
}

func newDualFake(t *testing.T, dir string) *dualFake {
	t.Helper()
	fb := newFakeBrowser(t, dir)
	fb.dom["url"] = "https://chat.google.com/app/home"
	fb.dom["title"] = "Chat"
	return &dualFake{
		fakeBrowser: fb,
		sidebar: map[string]any{
			"version": 1,
			"marker":  sidebarScanMarker,
			"dms": []any{
				map[string]any{
					"url":   "https://chat.google.com/app/chat/EXAMPLE",
					"title": "Example Person",
					"kind":  "dm",
					"email": "peer@example.com",
				},
			},
			"spaces": []any{},
		},
	}
}

func (d *dualFake) Run(args []string, input []byte, timeout time.Duration) ([]byte, error) {
	if len(args) > 0 && args[0] == "action" && input != nil {
		var act map[string]any
		dec := json.NewDecoder(bytes.NewReader(input))
		dec.UseNumber()
		if err := dec.Decode(&act); err == nil {
			if kind, _ := act["type"].(string); kind == "evaluate" {
				expr, _ := act["expression"].(string)
				if strings.Contains(expr, sidebarScanMarker) {
					return Encode(map[string]any{"value": d.sidebar})
				}
			}
			if kind, _ := act["type"].(string); kind == "navigate" {
				if url, ok := act["url"].(string); ok {
					d.dom["url"] = url
					if strings.Contains(url, "EXAMPLE") {
						d.dom["title"] = "Example Person - Chat"
					}
				}
			}
		}
	}
	return d.fakeBrowser.Run(args, input, timeout)
}

func TestListTargetsReadOnly(t *testing.T) {
	dir := t.TempDir()
	writeRoutes(t, filepath.Join(dir, "routes.json"))
	fb := newDiscoveryFake(t)
	opts := discoveryOpts(t, dir, fb)
	opts.Mode = "list-targets"
	res := Run(opts)
	if res["outcome"] != "ok" || res["reason"] != "targets_listed" {
		t.Fatalf("unexpected: %+v", res)
	}
	targets, ok := res["targets"].([]any)
	if !ok || len(targets) < 2 {
		t.Fatalf("expected targets, got %+v", res["targets"])
	}
	if !fb.finished {
		t.Fatal("finish not called")
	}
	if forbiddenComposerActions(fb.actions) {
		t.Fatal("composer mutation during list-targets")
	}
}

func TestResolveTargetVariants(t *testing.T) {
	dir := t.TempDir()
	writeRoutes(t, filepath.Join(dir, "routes.json"))
	_ = os.MkdirAll(filepath.Join(dir, "people"), 0o755)

	t.Run("route", func(t *testing.T) {
		fb := newDiscoveryFake(t)
		opts := discoveryOpts(t, dir, fb)
		opts.Mode = "resolve-target"
		opts.Route = "example"
		res := Run(opts)
		if res["outcome"] != "ok" {
			t.Fatalf("route resolve: %+v", res)
		}
		if !fb.finished {
			t.Fatal("finish not called")
		}
	})

	t.Run("dm_email", func(t *testing.T) {
		fb := newDiscoveryFake(t)
		opts := discoveryOpts(t, dir, fb)
		opts.Mode = "resolve-target"
		opts.DM = "peer@example.com"
		res := Run(opts)
		if res["outcome"] != "ok" {
			t.Fatalf("dm email: %+v", res)
		}
	})

	t.Run("dm_person", func(t *testing.T) {
		writePerson(t, dir, "example_person.md", "---\nname: Example Person\nemail: peer@example.com\n---\n")
		fb := newDiscoveryFake(t)
		opts := discoveryOpts(t, dir, fb)
		opts.Mode = "resolve-target"
		opts.DM = "Example Person"
		res := Run(opts)
		if res["outcome"] != "ok" {
			t.Fatalf("dm person: %+v", res)
		}
	})

	t.Run("space_name", func(t *testing.T) {
		fb := newDiscoveryFake(t)
		opts := discoveryOpts(t, dir, fb)
		opts.Mode = "resolve-target"
		opts.Space = "team space"
		res := Run(opts)
		if res["outcome"] != "ok" {
			t.Fatalf("space: %+v", res)
		}
	})

	t.Run("ambiguity", func(t *testing.T) {
		fb := newDiscoveryFake(t)
		opts := discoveryOpts(t, dir, fb)
		opts.Mode = "resolve-target"
		opts.Route = "example"
		opts.DM = "x@example.com"
		res := Run(opts)
		if res["reason"] != "route_dm_space_mutually_exclusive" {
			t.Fatalf("expected mutual exclusion, got %+v", res)
		}
	})
}

func TestReadRecentLimit(t *testing.T) {
	dir := t.TempDir()
	writeRoutes(t, filepath.Join(dir, "routes.json"))
	fb := newDiscoveryFake(t)
	msgs := make([]any, 0, 30)
	for i := 0; i < 30; i++ {
		msgs = append(msgs, map[string]any{"id": "m" + strconv.Itoa(i), "body": map[string]any{"text": "x"}})
	}
	fb.dom["messages"] = msgs
	fb.dom["url"] = "https://chat.google.com/app/chat/EXAMPLE"
	fb.dom["title"] = "Example Person - Chat"

	opts := discoveryOpts(t, dir, fb)
	opts.Mode = "read-recent"
	opts.Route = "example"
	opts.Limit = 50
	res := Run(opts)
	if res["outcome"] != "ok" {
		t.Fatalf("read-recent: %+v", res)
	}
	got, _ := res["messages"].([]any)
	if len(got) != 30 {
		t.Fatalf("expected 30 messages, got %d", len(got))
	}
	opts.Limit = 5
	fb2 := newDiscoveryFake(t)
	fb2.dom["messages"] = msgs
	fb2.dom["url"] = "https://chat.google.com/app/chat/EXAMPLE"
	fb2.dom["title"] = "Example Person - Chat"
	opts.Runner = fb2
	res = Run(opts)
	got, _ = res["messages"].([]any)
	if len(got) != 5 {
		t.Fatalf("expected clamped 5 messages, got %d", len(got))
	}
	if !fb2.finished {
		t.Fatal("finish not called for read-recent")
	}
}

func TestSendFlowWithDM(t *testing.T) {
	dir := t.TempDir()
	writeRoutes(t, filepath.Join(dir, "routes.json"))
	msgPath := filepath.Join(dir, "msg.json")
	if err := AtomicWriteJSON(msgPath, map[string]any{
		"version":      1,
		"operation_id": "op-dm-send",
		"blocks":       []any{map[string]any{"type": "text", "text": "Hello via dm"}},
	}); err != nil {
		t.Fatal(err)
	}
	fb := newDualFake(t, dir)
	opts := discoveryOpts(t, dir, fb)
	opts.DM = "peer@example.com"
	opts.Message = msgPath
	opts.Send = true
	opts.Operation = "op-dm-send"
	opts.LockDir = t.TempDir()
	res := Run(opts)
	if res["outcome"] != "sent" {
		t.Fatalf("dm send: %+v", res)
	}
	if lbl, _ := res["account_label"].(string); lbl == "" {
		recPath := filepath.Join(opts.StateDir, "op-dm-send", "receipt.json")
		raw, _ := os.ReadFile(recPath)
		if !strings.Contains(string(raw), "Google Account: Andre Aragao (aragao@avaya.com)") {
			t.Fatalf("expected verified account_label on send route, record: %s", string(raw))
		}
	}
}

func TestRunAccountsLockNoSelfDeadlock(t *testing.T) {
	dir := t.TempDir()
	writeRoutes(t, filepath.Join(dir, "routes.json"))
	fb := newDiscoveryFake(t)
	opts := discoveryOpts(t, dir, fb)
	opts.Mode = "list-targets"
	opts.LockDir = dir
	done := make(chan struct{})
	go func() {
		res := Run(opts)
		if res["outcome"] != "ok" {
			t.Errorf("list-targets with LockDir: %+v", res)
		}
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("Run() deadlocked on accounts-browser.lock")
	}
}

func TestDMRouteIgnoresSenderAccountField(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "routes.json")
	if err := AtomicWriteJSON(path, map[string]any{
		"version": 1,
		"routes": map[string]any{
			"trap": map[string]any{
				"url":     "https://chat.google.com/app/chat/TRAP",
				"title":   "Trap",
				"account": "aragao@avaya.com",
				"kind":    "dm",
			},
		},
	}); err != nil {
		t.Fatal(err)
	}
	fb := newDiscoveryFake(t)
	opts := discoveryOpts(t, dir, fb)
	opts.Mode = "resolve-target"
	opts.DM = "aragao@avaya.com"
	res := Run(opts)
	if res["outcome"] == "ok" {
		t.Fatalf("must not resolve DM via sender route account: %+v", res)
	}
}

func TestRejectPartialDMEmailAndSpaceName(t *testing.T) {
	dir := t.TempDir()
	fb := newDiscoveryFake(t)
	opts := discoveryOpts(t, dir, fb)
	opts.Mode = "resolve-target"
	opts.DM = "ann@example.com"
	res := Run(opts)
	if res["outcome"] == "ok" {
		t.Fatalf("partial email must not match: %+v", res)
	}
	opts.DM = ""
	opts.Space = "Finance"
	res = Run(opts)
	if res["outcome"] == "ok" {
		t.Fatalf("partial space name must not match Finance External: %+v", res)
	}
}

func TestSpaceRejectsChatURL(t *testing.T) {
	dir := t.TempDir()
	fb := newDiscoveryFake(t)
	opts := discoveryOpts(t, dir, fb)
	opts.Mode = "resolve-target"
	opts.Space = "https://chat.google.com/app/chat/EXAMPLE"
	res := Run(opts)
	if res["outcome"] == "ok" {
		t.Fatalf("chat URL must not resolve as space: %+v", res)
	}
}

func TestCanonicalChatURLRejectsEvilSuffix(t *testing.T) {
	if _, ok := CanonicalChatURL("https://chat.google.com/app/space/TEAM.evil"); ok {
		t.Fatal("expected reject dotted space id")
	}
	if _, ok := CanonicalChatURL("https://chat.google.com/app/space/TEAM@evil.com"); ok {
		t.Fatal("expected reject @ in space id")
	}
}

func TestExtractVerifiedAccountStrict(t *testing.T) {
	dom := map[string]any{
		"accounts": []any{
			"Google Account: Andre Aragao (aragao@avaya.com)",
			"bogus",
		},
	}
	if _, _, err := extractVerifiedAccount(dom); err == nil {
		t.Fatal("expected reject multiple accounts")
	}
	dom = map[string]any{"accounts": []any{"Not Google Account (x@y.com)"}}
	if _, _, err := extractVerifiedAccount(dom); err == nil {
		t.Fatal("expected reject missing Google Account prefix")
	}
	dom = map[string]any{"accounts": []any{"Google Account: Andre Aragao (aragao@avaya.com) trailing"}}
	if _, _, err := extractVerifiedAccount(dom); err == nil {
		t.Fatal("expected reject text after closing paren")
	}
}

func TestPeopleQuotedYAMLAndAmbiguity(t *testing.T) {
	dir := t.TempDir()
	people := filepath.Join(dir, "people")
	if err := os.MkdirAll(people, 0o755); err != nil {
		t.Fatal(err)
	}
	writePerson(t, dir, "quoted.md", "---\nname: \"Quoted Name\"\nemail: \"quoted@example.com\"\n---\n")
	got, err := ResolvePerson("Quoted Name", dir)
	if err != nil || got != "quoted@example.com" {
		t.Fatalf("quoted yaml: %q %v", got, err)
	}
	writePerson(t, dir, "open.md", "---\nname: Open\nemail: open@example.com\n")
	if _, err := ResolvePerson("Open", dir); err == nil || !stopReason(err, "person_not_found") {
		t.Fatalf("unclosed frontmatter: %v", err)
	}
	writePerson(t, dir, "a.md", "---\nname: Shared\nemail: a@example.com\n---\n")
	writePerson(t, dir, "b.md", "---\nname: Shared\n---\n")
	if _, err := ResolvePerson("Shared", dir); err == nil || !stopReason(err, "person_ambiguous") {
		t.Fatalf("name ambiguity with no email: %v", err)
	}
}

func TestVerifyDOMURLRejectsNonChat(t *testing.T) {
	if err := verifyDOMURL(map[string]any{"url": "https://accounts.google.com/signin"}); err == nil {
		t.Fatal("expected auth_expired")
	}
	if err := verifyDOMURL(map[string]any{"url": "http://chat.google.com/app/home"}); err == nil {
		t.Fatal("expected reject non-https")
	}
	if err := verifyDOMURL(map[string]any{"url": "https://evil.example/app/home"}); err == nil {
		t.Fatal("expected reject foreign host")
	}
}

func TestResolveRouteAccountMismatch(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "routes.json")
	if err := AtomicWriteJSON(path, map[string]any{
		"version": 1,
		"routes": map[string]any{
			"example": map[string]any{
				"url":           "https://chat.google.com/app/chat/EXAMPLE",
				"title":         "Example",
				"account":       "other@example.com",
				"account_label": "Google Account: Other (other@example.com)",
			},
		},
	}); err != nil {
		t.Fatal(err)
	}
	fb := newDiscoveryFake(t)
	opts := discoveryOpts(t, dir, fb)
	opts.Mode = "resolve-target"
	opts.Route = "example"
	res := Run(opts)
	if res["reason"] != "account_changed_or_ambiguous" {
		t.Fatalf("expected account mismatch, got %+v", res)
	}
}

func TestDMTitleTokenEmailMatch(t *testing.T) {
	if dmTitleMatchesEmail("joann@example.com", "ann@example.com") {
		t.Fatal("substring must not match")
	}
	if !dmTitleMatchesEmail("Ann (ann@example.com)", "ann@example.com") {
		t.Fatal("paren token must match")
	}
}

func TestDmMatchesPeerAuthoritativeEmailOnly(t *testing.T) {
	peer := "peer@example.com"
	if !dmMatchesPeer(chatTarget{Kind: "dm", Email: peer, PeerCount: 1}, peer) {
		t.Fatal("expected authoritative email match")
	}
	if dmMatchesPeer(chatTarget{Kind: "dm", Email: "other@example.com", PeerCount: 1}, peer) {
		t.Fatal("must reject mismatched email")
	}
	if dmMatchesPeer(chatTarget{Kind: "dm", Title: "peer@example.com", PeerCount: 0}, peer) {
		t.Fatal("must reject title-only match without email")
	}
	if dmMatchesPeer(chatTarget{Kind: "dm", Email: peer, PeerCount: 2}, peer) {
		t.Fatal("must reject group DM peer_count > 1")
	}
}

func TestCanonicalChatURLRejectsTraversal(t *testing.T) {
	if _, ok := CanonicalChatURL("https://chat.google.com/app/space/OLD/../NEW"); ok {
		t.Fatal("expected reject .. traversal")
	}
}

func TestPeopleIgnoreIndentedNestedEmail(t *testing.T) {
	dir := t.TempDir()
	people := filepath.Join(dir, "people")
	if err := os.MkdirAll(people, 0o755); err != nil {
		t.Fatal(err)
	}
	body := "---\nname: Pat Example\nemail: pat@example.com\nmanager:\n  email: boss@example.com\n---\n"
	writePerson(t, dir, "pat.md", body)
	got, err := ResolvePerson("Pat Example", dir)
	if err != nil || got != "pat@example.com" {
		t.Fatalf("indented manager email ignored: %q %v", got, err)
	}
	huge := strings.Repeat("x", 2*1024*1024)
	_ = os.WriteFile(filepath.Join(people, "huge-line.md"), []byte("---\nname: Noise\n---\n"+huge+"\n"), 0o644)
	got, err = ResolvePerson("Pat Example", dir)
	if err != nil || got != "pat@example.com" {
		t.Fatalf("huge sibling must not break lookup: %q %v", got, err)
	}
}

func TestRouteWithoutAccountAllowsRouteMailbox(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "routes.json")
	if err := AtomicWriteJSON(path, map[string]any{
		"version": 1,
		"routes": map[string]any{
			"peer": map[string]any{
				"url":           "https://chat.google.com/u/0/app/chat/EXAMPLE",
				"title":         "Example Person - Chat",
				"account":       "aragao@avaya.com",
				"account_label": "Google Account: Andre Aragao (aragao@avaya.com)",
				"peer_email":    "peer@example.com",
			},
		},
	}); err != nil {
		t.Fatal(err)
	}
	fb := newDiscoveryFake(t)
	opts := discoveryOpts(t, dir, fb)
	opts.Account = ""
	opts.Mode = "resolve-target"
	opts.Route = "peer"
	res := Run(opts)
	if res["outcome"] != "ok" {
		t.Fatalf("route without --account: %+v", res)
	}
	_, err := RouteConfig(path, "peer")
	if err != nil {
		t.Fatalf("peer_email route config: %v", err)
	}
}

func TestExpectedURLMismatchFailsClosed(t *testing.T) {
	dir := t.TempDir()
	writeRoutes(t, filepath.Join(dir, "routes.json"))
	msg := filepath.Join(dir, "msg.json")
	if err := AtomicWriteJSON(msg, map[string]any{
		"version": 1,
		"blocks":  []any{map[string]any{"type": "text", "text": "hi"}},
	}); err != nil {
		t.Fatal(err)
	}
	opts := discoveryOpts(t, dir, newDiscoveryFake(t))
	opts.Message = msg
	opts.Route = "example"
	opts.ExpectedURL = "https://chat.google.com/app/chat/WRONG"
	res := Run(opts)
	if res["reason"] != "target_url_mismatch" {
		t.Fatalf("expected target_url_mismatch, got %+v", res)
	}
}

func TestExternalDigestPersistsAndRejectsMismatch(t *testing.T) {
	dir := t.TempDir()
	routes, msg, state := setupRoutesAndMsg(t, dir, map[string]any{
		"version":      1,
		"operation_id": "op-digest-1",
		"blocks":       []any{map[string]any{"type": "text", "text": "hi"}},
	})
	digest := strings.Repeat("a", 64)
	fb := newFakeBrowser(t, dir)
	res := Run(Options{
		Route:          "example",
		Message:        msg,
		RoutesFile:     routes,
		StateDir:       state,
		Operation:      "op-digest-1",
		ExternalDigest: digest,
		Runner:         fb,
		FastTests:      true,
	})
	if res["outcome"] != "preview" {
		t.Fatalf("preview: %+v", res)
	}
	if res["external_digest"] != digest {
		t.Fatalf("summary digest: %+v", res)
	}
	raw, err := ReadReceiptJSON(filepath.Join(state, "op-digest-1", "receipt.json"))
	if err != nil || raw["external_digest"] != digest {
		t.Fatalf("receipt digest: %v %+v", err, raw)
	}
	res = Run(Options{
		Route:          "example",
		Message:        msg,
		RoutesFile:     routes,
		StateDir:       state,
		Operation:      "op-digest-1",
		ExternalDigest: strings.Repeat("b", 64),
		Runner:         fb,
		FastTests:      true,
	})
	if res["reason"] != "operation_id_payload_or_route_changed" {
		t.Fatalf("digest mismatch: %+v", res)
	}
}

func TestAccountsBrowserLockExclusion(t *testing.T) {
	dir := t.TempDir()
	lockPath := filepath.Join(dir, "accounts-browser.lock")
	fd, err := syscall.Open(lockPath, syscall.O_RDWR|syscall.O_CREAT, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Flock(fd, syscall.LOCK_EX); err != nil {
		t.Fatal(err)
	}
	defer func() {
		_ = syscall.Flock(fd, syscall.LOCK_UN)
		_ = syscall.Close(fd)
	}()

	var wg sync.WaitGroup
	var got atomic.Int32
	wg.Add(1)
	go func() {
		defer wg.Done()
		err := WithAccountsLock(dir, func() error {
			got.Add(1)
			return nil
		})
		if err != nil {
			t.Errorf("unexpected lock error: %v", err)
		}
	}()
	time.Sleep(100 * time.Millisecond)
	_ = syscall.Flock(fd, syscall.LOCK_UN)
	wg.Wait()
	if got.Load() != 1 {
		t.Fatalf("expected lock acquisition, got %d", got.Load())
	}
}

func TestCanonicalChatURLRejectsNonStandardOrigin(t *testing.T) {
	for _, u := range []string{
		"https://chat.google.com:8443/app/chat/ID",
		"https://user@chat.google.com/app/chat/ID",
	} {
		if _, ok := CanonicalChatURL(u); ok {
			t.Fatalf("expected reject %q", u)
		}
	}
}

func TestOperationCheckedCanonicalURLMatch(t *testing.T) {
	dir := t.TempDir()
	fb := newFakeBrowser(t, dir)
	fb.dom["url"] = "https://chat.google.com/u/0/app/chat/EXAMPLE"
	fb.dom["title"] = "Example Person - Chat"
	root := filepath.Join(dir, "state")
	opID := "op-canon-checked"
	if err := os.MkdirAll(filepath.Join(root, opID), 0o700); err != nil {
		t.Fatal(err)
	}
	rec := map[string]any{
		"operation_id": opID,
		"request": map[string]any{
			"route": map[string]any{
				"url":           "https://chat.google.com/app/chat/EXAMPLE",
				"title":         "Example Person - Chat",
				"account_label": "Google Account: Andre Aragao (aragao@avaya.com)",
			},
		},
	}
	if err := AtomicWriteJSON(filepath.Join(root, opID, "receipt.json"), rec); err != nil {
		t.Fatal(err)
	}
	op, err := NewOperation(root, opID, fb, "", true)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := op.Checked(); err != nil {
		t.Fatalf("expected canonical url match: %v", err)
	}
}

func TestListTargetsSpaceKindFromConfiguredURL(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "routes.json")
	if err := AtomicWriteJSON(path, map[string]any{
		"version": 1,
		"routes": map[string]any{
			"team": map[string]any{
				"url":     "https://chat.google.com/app/space/TEAMONLY",
				"title":   "Team Only",
				"account": "aragao@avaya.com",
			},
		},
	}); err != nil {
		t.Fatal(err)
	}
	fb := newDiscoveryFake(t)
	fb.sidebar = map[string]any{"version": 1, "marker": sidebarScanMarker, "dms": []any{}, "spaces": []any{}}
	opts := discoveryOpts(t, dir, fb)
	opts.Mode = "list-targets"
	res := Run(opts)
	targets, _ := res["targets"].([]any)
	var found bool
	for _, raw := range targets {
		m, _ := raw.(map[string]any)
		if m["alias"] == "team" {
			found = true
			if m["kind"] != "space" {
				t.Fatalf("expected space kind, got %+v", m)
			}
		}
	}
	if !found {
		t.Fatalf("team alias missing: %+v", targets)
	}
}

func TestPeopleIndentedDelimiterInsideBlockScalar(t *testing.T) {
	dir := t.TempDir()
	if err := os.MkdirAll(filepath.Join(dir, "people"), 0o755); err != nil {
		t.Fatal(err)
	}
	body := "---\nname: Block Test\nemail: block@example.com\nbio: |\n  line one\n  ---\n  line two\n---\n"
	writePerson(t, dir, "block.md", body)
	got, err := ResolvePerson("Block Test", dir)
	if err != nil || got != "block@example.com" {
		t.Fatalf("indented --- inside block must not close frontmatter: %q %v", got, err)
	}
}

func TestExternalDigestRejectsNewOnCompletedUnbound(t *testing.T) {
	dir := t.TempDir()
	routes, msg, state := setupRoutesAndMsg(t, dir, map[string]any{
		"version":      1,
		"operation_id": "op-sent-nodigest",
		"blocks":       []any{map[string]any{"type": "text", "text": "hi"}},
	})
	fb := newFakeBrowser(t, dir)
	sent := Run(Options{
		Route: "example", Message: msg, RoutesFile: routes, StateDir: state,
		Operation: "op-sent-nodigest", Send: true, Runner: fb, FastTests: true,
	})
	if sent["outcome"] != "sent" {
		t.Fatalf("send: %+v", sent)
	}
	res := Run(Options{
		Route: "example", Message: msg, RoutesFile: routes, StateDir: state,
		Operation: "op-sent-nodigest", ExternalDigest: strings.Repeat("c", 64),
		Runner: fb, FastTests: true,
	})
	if res["reason"] != "operation_id_payload_or_route_changed" {
		t.Fatalf("new digest on sent: %+v", res)
	}
}

func TestDMConfigTitleMismatchRejects(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "routes.json")
	if err := AtomicWriteJSON(path, map[string]any{
		"version": 1,
		"routes": map[string]any{
			"peer": map[string]any{
				"url":        "https://chat.google.com/app/chat/EXAMPLE",
				"title":      "Wrong Config Title",
				"account":    "aragao@avaya.com",
				"peer_email": "peer@example.com",
			},
		},
	}); err != nil {
		t.Fatal(err)
	}
	fb := newDiscoveryFake(t)
	opts := discoveryOpts(t, dir, fb)
	opts.Mode = "resolve-target"
	opts.DM = "peer@example.com"
	res := Run(opts)
	if res["reason"] != "route_or_title_changed" {
		t.Fatalf("config title via dm: %+v", res)
	}
}

func TestDMConfiguredVsLiveURLConflict(t *testing.T) {
	dir := t.TempDir()
	path := filepath.Join(dir, "routes.json")
	if err := AtomicWriteJSON(path, map[string]any{
		"version": 1,
		"routes": map[string]any{
			"peer": map[string]any{
				"url":        "https://chat.google.com/app/chat/STALE",
				"title":      "Example Person - Chat",
				"account":    "aragao@avaya.com",
				"peer_email": "peer@example.com",
			},
		},
	}); err != nil {
		t.Fatal(err)
	}
	fb := newDiscoveryFake(t)
	opts := discoveryOpts(t, dir, fb)
	opts.Mode = "resolve-target"
	opts.DM = "peer@example.com"
	res := Run(opts)
	if res["reason"] != "target_ambiguous" {
		t.Fatalf("configured vs live url: %+v", res)
	}
}

func TestResolvePersonMarkdownProfileAndTitle(t *testing.T) {
	dir := t.TempDir()
	people := filepath.Join(dir, "people")
	if err := os.MkdirAll(people, 0o755); err != nil {
		t.Fatal(err)
	}
	// Shared Vault v2 person note without YAML frontmatter (H1 heading + bulleted **Email:**)
	writePerson(t, dir, "example_person.md", "# Example Person\n\n## Profile\n- **Role:** Engineer\n- **Email:** person@example.org\n")
	// Companion .meta.md sidecar must be skipped so it never causes duplicate ambiguity.
	writePerson(t, dir, "example_person.meta.md", "---\ntitle: Example Person\nemail: person@example.org\n---\n")
	// YAML frontmatter using title: must take precedence over body H1 (# Profile).
	writePerson(t, dir, "title_only.md", "---\ntitle: Jordan Taylor\n---\n# Profile\n- **Email:** jordan.taylor@example.org\n\n## Assistant\n- **Email:** assistant@example.org\n")
	// Nested/different fence delimiters and non-Profile sections must NOT pollute person resolution.
	writePerson(t, dir, "fenced_person.md", "# Sam Rivera\n\n## Profile\n- **Email:** sam.rivera@example.org\n\n````markdown\n~~~\n- **Email:** nested-decoy@example.org\n```\n- **Email:** still-fenced@example.org\n````\n\n## Notes\n- **Email:** other@example.org\n")
	writePerson(t, dir, "raw_noise.md", "name: Noise\nemail: noise@example.org\n")

	got, err := ResolvePerson("Example Person", dir)
	if err != nil || got != "person@example.org" {
		t.Fatalf("markdown profile resolve: got %q err %v", got, err)
	}
	got2, err := ResolvePerson("Jordan Taylor", dir)
	if err != nil || got2 != "jordan.taylor@example.org" {
		t.Fatalf("yaml title resolve: got %q err %v", got2, err)
	}
	if _, err := ResolvePerson("Profile", dir); err == nil || !stopReason(err, "person_not_found") {
		t.Fatalf("body H1 # Profile must not override YAML title, got %v", err)
	}
	got3, err := ResolvePerson("Sam Rivera", dir)
	if err != nil || got3 != "sam.rivera@example.org" {
		t.Fatalf("fenced/non-profile emails must be ignored: got %q err %v", got3, err)
	}
	if _, err := ResolvePerson("Noise", dir); err == nil || !stopReason(err, "person_not_found") {
		t.Fatalf("raw unheaded note must fail person_not_found, got %v", err)
	}

	// PayloadParts must also reject mid-body dash/whitespace/case Fulcrum signature variants.
	msgFile := filepath.Join(dir, "msg.json")
	if err := AtomicWriteJSON(msgFile, map[string]any{
		"version": 1,
		"blocks":  []any{map[string]any{"type": "text", "text": "Part 1\n\u2014 sent by Fulcrum\nPart 2"}},
	}); err != nil {
		t.Fatal(err)
	}
	if _, _, _, _, err := PayloadParts(msgFile, nil); err == nil || !stopReason(err, "signature_or_code_must_be_a_separate_block") {
		t.Fatalf("expected signature_or_code_must_be_a_separate_block for em-dash variant, got %v", err)
	}
}

func TestURLSelectorResolveReadAndSend(t *testing.T) {
	dir := t.TempDir()
	fb := newDiscoveryFake(t)
	// Give the sidebar entry an unread-badged label that differs from document.title;
	// direct --url resolution and read-recent must rely on verified page title instead.
	fb.sidebar["dms"] = []any{
		map[string]any{
			"url":        "https://chat.google.com/app/chat/EXAMPLE",
			"title":      "Example Person 2 unread",
			"kind":       "dm",
			"email":      "peer@example.com",
			"peer_count": 1,
		},
	}

	opts := discoveryOpts(t, dir, fb)
	opts.Mode = "resolve-target"
	opts.URL = "https://chat.google.com/app/chat/EXAMPLE"
	res := Run(opts)
	if res["outcome"] != "ok" {
		t.Fatalf("resolve-target --url failed: %+v", res)
	}
	target, _ := asMap(res["target"])
	if target["kind"] != "dm" || target["url"] != "https://chat.google.com/app/chat/EXAMPLE" || target["title"] != "Example Person - Chat" {
		t.Fatalf("unexpected url target: %+v", target)
	}

	// read-recent via --url succeeds even with unread-badged sidebar text
	readOpts := discoveryOpts(t, dir, fb)
	readOpts.Mode = "read-recent"
	readOpts.URL = "https://chat.google.com/app/chat/EXAMPLE"
	readRes := Run(readOpts)
	if readRes["outcome"] != "ok" {
		t.Fatalf("read-recent --url failed: %+v", readRes)
	}

	// Full send via --url + --expected-url using dual fake browser
	msgFile := filepath.Join(dir, "send.json")
	if err := AtomicWriteJSON(msgFile, map[string]any{
		"version":      1,
		"operation_id": "url-send-test-01",
		"blocks":       []any{map[string]any{"type": "text", "text": "Synthetic URL send check"}},
	}); err != nil {
		t.Fatal(err)
	}
	dual := newDualFake(t, dir)
	sendOpts := discoveryOpts(t, dir, dual)
	sendOpts.Mode = ""
	sendOpts.URL = "https://chat.google.com/app/chat/EXAMPLE"
	sendOpts.ExpectedURL = "https://chat.google.com/app/chat/EXAMPLE"
	sendOpts.Message = msgFile
	sendOpts.Send = true
	sendOpts.Operation = "url-send-test-01"
	sendOpts.LockDir = t.TempDir()
	sendRes := Run(sendOpts)
	if sendRes["outcome"] != "sent" {
		t.Fatalf("send --url failed: %+v", sendRes)
	}
	// Reject non-chat URL
	badOpts := discoveryOpts(t, dir, fb)
	badOpts.Mode = "resolve-target"
	badOpts.URL = "https://evil.example/app/chat/EXAMPLE"
	badRes := Run(badOpts)
	if badRes["outcome"] == "ok" {
		t.Fatalf("non-chat url must be rejected: %+v", badRes)
	}

	// Reject combining --url and --dm
	comboOpts := discoveryOpts(t, dir, fb)
	comboOpts.Mode = "resolve-target"
	comboOpts.URL = "https://chat.google.com/app/chat/EXAMPLE"
	comboOpts.DM = "peer@example.com"
	comboRes := Run(comboOpts)
	if comboRes["reason"] != "route_dm_space_mutually_exclusive" {
		t.Fatalf("expected mutually exclusive error, got %+v", comboRes)
	}
}

func TestURLSpaceRedirectPreservesKindAndNavigatesOnce(t *testing.T) {
	dir := t.TempDir()
	fb := newDiscoveryFake(t)
	fb.sidebar["spaces"] = []any{
		map[string]any{
			"url":   "https://chat.google.com/app/space/SYNTH_SPACE_01",
			"title": "Synth Team",
			"kind":  "space",
		},
	}
	// Wrap runner so navigating to /app/space/SYNTH_SPACE_01 redirects to /app/chat/SYNTH_SPACE_01 (modern Google Chat behavior).
	redirectRunner := &redirectFake{inner: fb, from: "https://chat.google.com/app/space/SYNTH_SPACE_01", to: "https://chat.google.com/app/chat/SYNTH_SPACE_01", title: "Synth Team - Chat"}

	opts := discoveryOpts(t, dir, redirectRunner)
	opts.Mode = "resolve-target"
	opts.URL = "https://chat.google.com/app/space/SYNTH_SPACE_01"
	res := Run(opts)
	if res["outcome"] != "ok" {
		t.Fatalf("resolve-target --url space redirect failed: %+v", res)
	}
	target, _ := asMap(res["target"])
	if target["kind"] != "space" {
		t.Fatalf("expected space kind preserved from sidebar, got %+v", target)
	}
	if target["url"] != "https://chat.google.com/app/chat/SYNTH_SPACE_01" {
		t.Fatalf("expected canonicalized live URL, got %+v", target)
	}
	if redirectRunner.navCount != 1 {
		t.Fatalf("expected single navigate for --url resolve-target, got %d", redirectRunner.navCount)
	}
}

type redirectFake struct {
	inner    *discoveryFake
	from     string
	to       string
	title    string
	navCount int
}

func (r *redirectFake) Run(args []string, input []byte, timeout time.Duration) ([]byte, error) {
	if len(args) > 0 && args[0] == "action" {
		var act map[string]any
		if err := json.Unmarshal(input, &act); err == nil && act["type"] == "navigate" {
			r.navCount++
			if u, _ := act["url"].(string); u == r.from {
				r.inner.dom["url"] = r.to
				r.inner.dom["title"] = r.title
				return Encode(map[string]any{"ok": true})
			}
		}
	}
	return r.inner.Run(args, input, timeout)
}

func TestSummaryIncludesDraftAndUploadMutationFlagsAndDiagnostics(t *testing.T) {
	dir := t.TempDir()
	routes := filepath.Join(dir, "routes.json")
	state := filepath.Join(dir, "state")
	writeRoutes(t, routes)
	msg := filepath.Join(dir, "msg.json")
	if err := AtomicWriteJSON(msg, map[string]any{
		"version":      1,
		"operation_id": "op-boundary-diag",
		"blocks":       []any{map[string]any{"type": "text", "text": "Hello with PNG"}},
	}); err != nil {
		t.Fatal(err)
	}
	att := filepath.Join(dir, "card.png")
	if err := os.WriteFile(att, []byte("PNG"), 0o600); err != nil {
		t.Fatal(err)
	}
	fb := newFakeBrowser(t, dir)
	fb.onAction = func(act map[string]any, b *fakeBrowser) {
		if act["type"] == "upload" {
			b.dom["composer_boundary"] = "unsupported"
			b.dom["composer_attachments"] = nil
			b.dom["attachment_diagnostics"] = map[string]any{
				"preconditions_ok": true,
				"status":           "withheld",
				"anomalies":        []any{"label_ungrounded"},
			}
		}
	}
	res := Run(Options{
		Route:      "example",
		Message:    msg,
		Attach:     []string{att},
		Send:       true,
		RoutesFile: routes,
		StateDir:   state,
		Operation:  "op-boundary-diag",
		Runner:     fb,
		FastTests:  true,
	})
	if res["outcome"] != "needs_attention" || res["reason"] != "composer_boundary_unsupported" {
		t.Fatalf("unexpected outcome: %+v", res)
	}
	if res["draft_written"] != true || res["upload_attempted"] != true || res["send_attempted"] != false {
		t.Fatalf("expected mutation flags in Summary, got: %+v", res)
	}
	diag, ok := asMap(res["boundary_diagnostics"])
	if !ok || diag["status"] != "withheld" {
		t.Fatalf("expected sanitized boundary_diagnostics, got: %+v", res["boundary_diagnostics"])
	}
}

func TestRouteKeyUnifiedAcrossSpaceAndChatURLsAndReconcilesSameIDEvidence(t *testing.T) {
	kChat, err := RouteKey("https://chat.google.com/app/chat/SYNTH_SPACE_01")
	if err != nil {
		t.Fatal(err)
	}
	kSpace, err := RouteKey("https://chat.google.com/app/space/SYNTH_SPACE_01")
	if err != nil {
		t.Fatal(err)
	}
	if kChat != kSpace {
		t.Fatalf("RouteKey must match across /app/chat/ and /app/space/ for same ID: %s != %s", kChat, kSpace)
	}

	// Even when sidebar lists a DM entry BEFORE a Space entry for the same conversation ID,
	// resolveURLTarget must reconcile all matches and preserve kind="space".
	dir := t.TempDir()
	fb := newDiscoveryFake(t)
	fb.sidebar["dms"] = []any{
		map[string]any{
			"url":   "https://chat.google.com/app/chat/SYNTH_SPACE_01",
			"title": "Synth Team",
			"kind":  "dm",
		},
	}
	fb.sidebar["spaces"] = []any{
		map[string]any{
			"url":   "https://chat.google.com/app/space/SYNTH_SPACE_01",
			"title": "Synth Team",
			"kind":  "space",
		},
	}
	redirectRunner := &redirectFake{inner: fb, from: "https://chat.google.com/app/chat/SYNTH_SPACE_01", to: "https://chat.google.com/app/chat/SYNTH_SPACE_01", title: "Synth Team - Chat"}
	opts := discoveryOpts(t, dir, redirectRunner)
	opts.Mode = "resolve-target"
	opts.URL = "https://chat.google.com/app/chat/SYNTH_SPACE_01"
	res := Run(opts)
	if res["outcome"] != "ok" {
		t.Fatalf("resolve-target failed: %+v", res)
	}
	target, _ := asMap(res["target"])
	if target["kind"] != "space" {
		t.Fatalf("expected space kind after reconciling all same-ID sidebar rows, got %+v", target)
	}
}

func TestLegacySpaceReservationBlocksChatURLAndDMRejectsSpaceEvidence(t *testing.T) {
	dir := t.TempDir()
	stateDir := filepath.Join(dir, "state")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	// Seed a legacy pre-upgrade owner record using the old algorithm on a mixed-case host + trailing slash URL.
	legacyRawURL := "https://CHAT.google.com/app/space/EXAMPLE/"
	legacyOldKey, err := Digest(ChatURLStripRe.ReplaceAllString(legacyRawURL, ""))
	if err != nil {
		t.Fatal(err)
	}
	if err := AtomicWriteJSON(filepath.Join(stateDir, "route-"+legacyOldKey+".json"), map[string]any{
		"operation_id": "legacy-space-op",
	}); err != nil {
		t.Fatal(err)
	}
	legacyOpDir := filepath.Join(stateDir, "legacy-space-op")
	if err := os.MkdirAll(legacyOpDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := AtomicWriteJSON(filepath.Join(legacyOpDir, "receipt.json"), map[string]any{
		"operation_id": "legacy-space-op",
		"request": map[string]any{
			"route": map[string]any{"url": legacyRawURL},
		},
	}); err != nil {
		t.Fatal(err)
	}
	routes := filepath.Join(dir, "routes.json")
	writeRoutes(t, routes)
	msg := filepath.Join(dir, "msg.json")
	if err := AtomicWriteJSON(msg, map[string]any{
		"version":      1,
		"operation_id": "new-chat-op",
		"blocks":       []any{map[string]any{"type": "text", "text": "Should be blocked by legacy space owner"}},
	}); err != nil {
		t.Fatal(err)
	}
	fb := newFakeBrowser(t, dir)
	res := Run(Options{
		Route:      "example",
		Message:    msg,
		RoutesFile: routes,
		StateDir:   stateDir,
		Operation:  "new-chat-op",
		Runner:     fb,
		FastTests:  true,
	})
	if res["reason"] != "route_owned_by_another_operation" {
		t.Fatalf("expected legacy space reservation to block new op, got %+v", res)
	}

	// --dm must reject when sidebar also contains space evidence for the same conversation ID.
	dfb := newDiscoveryFake(t)
	dfb.sidebar["spaces"] = append(dfb.sidebar["spaces"].([]any), map[string]any{
		"url":   "https://chat.google.com/app/space/EXAMPLE",
		"title": "Example Space",
		"kind":  "space",
	})
	dopts := discoveryOpts(t, dir, dfb)
	dopts.Mode = "resolve-target"
	dopts.DM = "peer@example.com"
	dres := Run(dopts)
	if dres["reason"] != "target_ambiguous" {
		t.Fatalf("expected --dm to reject when same-ID space evidence exists, got %+v", dres)
	}
}

func TestSavedDMRouteRejectsSpaceLandingURLInChecked(t *testing.T) {
	dir := t.TempDir()
	routes := filepath.Join(dir, "routes.json")
	state := filepath.Join(dir, "state")
	writeRoutes(t, routes)
	msg := filepath.Join(dir, "msg.json")
	if err := AtomicWriteJSON(msg, map[string]any{
		"version":      1,
		"operation_id": "dm-space-landing-reject",
		"blocks":       []any{map[string]any{"type": "text", "text": "Must reject space landing"}},
	}); err != nil {
		t.Fatal(err)
	}
	fb := newFakeBrowser(t, dir)
	fb.dom["url"] = "https://chat.google.com/app/space/EXAMPLE"
	res := Run(Options{
		Route:      "example",
		Message:    msg,
		RoutesFile: routes,
		StateDir:   state,
		Operation:  "dm-space-landing-reject",
		Runner:     fb,
		FastTests:  true,
	})
	if res["reason"] != "route_or_title_changed" {
		t.Fatalf("saved DM route landing on /app/space/ must fail route_or_title_changed, got %+v", res)
	}
}

func TestSavedSpaceRouteWithoutKindAcceptedInChecked(t *testing.T) {
	dir := t.TempDir()
	routes := filepath.Join(dir, "routes.json")
	state := filepath.Join(dir, "state")
	if err := AtomicWriteJSON(routes, map[string]any{
		"version": 1,
		"routes": map[string]any{
			"teamspace": map[string]any{
				"url":           "https://chat.google.com/u/0/app/space/SPACE1",
				"title":         "Team Space - Chat",
				"account":       "aragao@avaya.com",
				"account_label": "Google Account: Andre Aragao (aragao@avaya.com)",
			},
			"groupchat": map[string]any{
				"url":           "https://chat.google.com/app/chat/SYNTH_SPACE_01",
				"title":         "Synth Team - Chat",
				"kind":          "group",
				"account":       "aragao@avaya.com",
				"account_label": "Google Account: Andre Aragao (aragao@avaya.com)",
			},
		},
	}); err != nil {
		t.Fatal(err)
	}
	msg := filepath.Join(dir, "msg.json")
	if err := AtomicWriteJSON(msg, map[string]any{
		"version":      1,
		"operation_id": "space-kindless-ok",
		"blocks":       []any{map[string]any{"type": "text", "text": "Saved space route without kind"}},
	}); err != nil {
		t.Fatal(err)
	}
	fb := newFakeBrowser(t, dir)
	fb.dom["url"] = "https://chat.google.com/app/space/SPACE1"
	fb.dom["title"] = "Team Space - Chat"
	res := Run(Options{
		Route:        "teamspace",
		Message:      msg,
		RoutesFile:   routes,
		StateDir:     state,
		Operation:    "space-kindless-ok",
		ExpectedKind: "space",
		Runner:       fb,
		FastTests:    true,
	})
	if res["outcome"] != "preview" {
		t.Fatalf("saved /u/0/app/space/ route omitting kind must succeed with ExpectedKind=space, got %+v", res)
	}

	// Saved alias with kind="group" on /app/chat/<id> must resolve as kind="space" in resolve-target.
	dfb := newDiscoveryFake(t)
	redirectRunner := &redirectFake{
		inner: dfb,
		from:  "https://chat.google.com/app/chat/SYNTH_SPACE_01",
		to:    "https://chat.google.com/app/chat/SYNTH_SPACE_01",
		title: "Synth Team - Chat",
	}
	ropts := discoveryOpts(t, dir, redirectRunner)
	ropts.Mode = "resolve-target"
	ropts.RoutesFile = routes
	ropts.Route = "groupchat"
	rres := Run(ropts)
	if rres["outcome"] != "ok" {
		t.Fatalf("resolve-target --route groupchat failed: %+v", rres)
	}
	rt, _ := asMap(rres["target"])
	if rt["kind"] != "space" {
		t.Fatalf("saved group alias on /app/chat/ must resolve as kind=space, got %+v", rt)
	}
}

func TestReserveFailsClosedOnInvalidOrUnreadableLegacyOwner(t *testing.T) {
	for _, tc := range []struct {
		name       string
		ownerOpID  string
		writeBadRc bool
	}{
		{name: "traversal_op_id", ownerOpID: "../escape"},
		{name: "unreadable_receipt", ownerOpID: "corrupt-op-1", writeBadRc: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			stateDir := filepath.Join(dir, "state")
			if err := os.MkdirAll(stateDir, 0o700); err != nil {
				t.Fatal(err)
			}
			if err := AtomicWriteJSON(filepath.Join(stateDir, "route-"+strings.Repeat("0", 64)+".json"), map[string]any{
				"operation_id": tc.ownerOpID,
			}); err != nil {
				t.Fatal(err)
			}
			if tc.writeBadRc {
				opDir := filepath.Join(stateDir, tc.ownerOpID)
				if err := os.MkdirAll(opDir, 0o700); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(opDir, "receipt.json"), []byte("{corrupt"), 0o600); err != nil {
					t.Fatal(err)
				}
			}
			routes := filepath.Join(dir, "routes.json")
			writeRoutes(t, routes)
			msg := filepath.Join(dir, "msg.json")
			if err := AtomicWriteJSON(msg, map[string]any{
				"version":      1,
				"operation_id": "clean-op-1",
				"blocks":       []any{map[string]any{"type": "text", "text": "Must fail closed"}},
			}); err != nil {
				t.Fatal(err)
			}
			fb := newFakeBrowser(t, dir)
			res := Run(Options{
				Route:      "example",
				Message:    msg,
				RoutesFile: routes,
				StateDir:   stateDir,
				Operation:  "clean-op-1",
				Runner:     fb,
				FastTests:  true,
			})
			if res["reason"] != "route_owned_by_another_operation" {
				t.Fatalf("%s: expected fail-closed route_owned_by_another_operation, got %+v", tc.name, res)
			}
		})
	}
}

func TestResumeCanonicalOwnerStillBlockedByConflictingLegacySpaceOwner(t *testing.T) {
	dir := t.TempDir()
	// Use a bracketed state dir name to also verify os.ReadDir does not treat stateDir as a glob pattern.
	stateDir := filepath.Join(dir, "state[1]")
	if err := os.MkdirAll(stateDir, 0o700); err != nil {
		t.Fatal(err)
	}
	chatKey, err := RouteKey("https://chat.google.com/app/chat/EXAMPLE")
	if err != nil {
		t.Fatal(err)
	}
	if err := AtomicWriteJSON(filepath.Join(stateDir, "route-"+chatKey+".json"), map[string]any{
		"operation_id": "resume-chat-op",
	}); err != nil {
		t.Fatal(err)
	}
	legacyRawURL := "https://chat.google.com/app/space/EXAMPLE"
	legacyOldKey, err := Digest(ChatURLStripRe.ReplaceAllString(legacyRawURL, ""))
	if err != nil {
		t.Fatal(err)
	}
	if err := AtomicWriteJSON(filepath.Join(stateDir, "route-"+legacyOldKey+".json"), map[string]any{
		"operation_id": "conflicting-space-op",
	}); err != nil {
		t.Fatal(err)
	}
	legacyOpDir := filepath.Join(stateDir, "conflicting-space-op")
	if err := os.MkdirAll(legacyOpDir, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := AtomicWriteJSON(filepath.Join(legacyOpDir, "receipt.json"), map[string]any{
		"operation_id": "conflicting-space-op",
		"request": map[string]any{
			"route": map[string]any{"url": legacyRawURL},
		},
	}); err != nil {
		t.Fatal(err)
	}
	routes := filepath.Join(dir, "routes.json")
	writeRoutes(t, routes)
	msg := filepath.Join(dir, "msg.json")
	if err := AtomicWriteJSON(msg, map[string]any{
		"version":      1,
		"operation_id": "resume-chat-op",
		"blocks":       []any{map[string]any{"type": "text", "text": "Must detect conflicting legacy space owner"}},
	}); err != nil {
		t.Fatal(err)
	}
	fb := newFakeBrowser(t, dir)
	res := Run(Options{
		Route:      "example",
		Message:    msg,
		RoutesFile: routes,
		StateDir:   stateDir,
		Operation:  "resume-chat-op",
		Runner:     fb,
		FastTests:  true,
	})
	if res["reason"] != "route_owned_by_another_operation" {
		t.Fatalf("expected conflicting legacy space owner to block resuming canonical owner, got %+v", res)
	}
}

func TestConfiguredDMSelectedBySpaceURLRedirectStaysDM(t *testing.T) {
	dir := t.TempDir()
	routes := filepath.Join(dir, "routes.json")
	writeRoutes(t, routes)
	fb := newDiscoveryFake(t)
	redirectRunner := &redirectFake{
		inner: fb,
		from:  "https://chat.google.com/app/space/EXAMPLE",
		to:    "https://chat.google.com/app/chat/EXAMPLE",
		title: "Example Person - Chat",
	}
	opts := discoveryOpts(t, dir, redirectRunner)
	opts.Mode = "resolve-target"
	opts.RoutesFile = routes
	opts.URL = "https://chat.google.com/app/space/EXAMPLE"
	res := Run(opts)
	if res["outcome"] != "ok" {
		t.Fatalf("resolve-target failed: %+v", res)
	}
	target, _ := asMap(res["target"])
	if target["kind"] != "dm" {
		t.Fatalf("configured DM selected via redirecting /app/space/ URL must stay kind=dm, got %+v", target)
	}
	sendRoute := targetToRoute(mapToTarget(target), "aragao@avaya.com")
	if sendRoute["kind"] != "dm" {
		t.Fatalf("send route for configured DM must stay kind=dm (never group), got %+v", sendRoute)
	}
}

func TestSpaceURLSelectorRejectsConfiguredDMAndMultiPeerRedirect(t *testing.T) {
	dir := t.TempDir()
	routes := filepath.Join(dir, "routes.json")
	writeRoutes(t, routes)

	// 1. --space with a redirecting /app/space/ URL for a configured DM must fail (never escalate to space/group).
	fb := newDiscoveryFake(t)
	redirectRunner := &redirectFake{
		inner: fb,
		from:  "https://chat.google.com/app/space/EXAMPLE",
		to:    "https://chat.google.com/app/chat/EXAMPLE",
		title: "Example Person - Chat",
	}
	spaceOpts := discoveryOpts(t, dir, redirectRunner)
	spaceOpts.Mode = "resolve-target"
	spaceOpts.RoutesFile = routes
	spaceOpts.Space = "https://chat.google.com/app/space/EXAMPLE"
	spaceRes := Run(spaceOpts)
	if spaceRes["outcome"] == "ok" {
		t.Fatalf("--space URL for configured DM must be rejected, got %+v", spaceRes)
	}

	// 2. Unconfigured /app/space/ -> /app/chat/ redirect with multi-peer sidebar evidence must fail target_ambiguous.
	fb2 := newDiscoveryFake(t)
	fb2.sidebar["dms"] = []any{
		map[string]any{
			"url":        "https://chat.google.com/app/chat/GROUPDM1",
			"title":      "Group DM",
			"kind":       "dm",
			"peer_count": 3,
		},
	}
	redirectRunner2 := &redirectFake{
		inner: fb2,
		from:  "https://chat.google.com/app/space/GROUPDM1",
		to:    "https://chat.google.com/app/chat/GROUPDM1",
		title: "Group DM - Chat",
	}
	urlOpts := discoveryOpts(t, dir, redirectRunner2)
	urlOpts.Mode = "resolve-target"
	urlOpts.URL = "https://chat.google.com/app/space/GROUPDM1"
	urlRes := Run(urlOpts)
	if urlRes["reason"] != "target_ambiguous" {
		t.Fatalf("multi-peer /app/space/ -> /app/chat/ redirect must fail target_ambiguous, got %+v", urlRes)
	}
}

func TestUnverifiedSpaceRedirectAndNamedSpaceSavedDMConflict(t *testing.T) {
	dir := t.TempDir()

	// 1. Unconfigured /app/space/<id> absent from sidebar redirecting to /app/chat/<id> must fail target_ambiguous.
	fb := newDiscoveryFake(t)
	redirectRunner := &redirectFake{
		inner: fb,
		from:  "https://chat.google.com/app/space/UNKNOWN99",
		to:    "https://chat.google.com/app/chat/UNKNOWN99",
		title: "Unknown Chat - Chat",
	}
	uopts := discoveryOpts(t, dir, redirectRunner)
	uopts.Mode = "resolve-target"
	uopts.URL = "https://chat.google.com/app/space/UNKNOWN99"
	ures := Run(uopts)
	if ures["reason"] != "target_ambiguous" {
		t.Fatalf("unverified /app/space/ -> /app/chat/ redirect must fail target_ambiguous, got %+v", ures)
	}

	// 2. --space NAME matching a sidebar space whose ID conflicts with a saved DM route must fail target_ambiguous.
	routes := filepath.Join(dir, "routes.json")
	writeRoutes(t, routes)
	fb2 := newDiscoveryFake(t)
	fb2.sidebar["spaces"] = append(fb2.sidebar["spaces"].([]any), map[string]any{
		"url":   "https://chat.google.com/app/space/EXAMPLE",
		"title": "Conflicting Named Space",
		"kind":  "space",
	})
	sopts := discoveryOpts(t, dir, fb2)
	sopts.Mode = "resolve-target"
	sopts.RoutesFile = routes
	sopts.Space = "Conflicting Named Space"
	sres := Run(sopts)
	if sres["reason"] != "target_ambiguous" {
		t.Fatalf("--space NAME conflicting with saved DM route must fail target_ambiguous, got %+v", sres)
	}

	// 3. Unconfigured /app/space/ -> /app/chat/ redirect with matching sidebar row having peer_count=0 and no email
	// must fail target_ambiguous (no verified single peer).
	fb3 := newDiscoveryFake(t)
	fb3.sidebar["dms"] = append(fb3.sidebar["dms"].([]any), map[string]any{
		"url":        "https://chat.google.com/app/chat/ZEROPEER1",
		"title":      "Unlabeled Chat",
		"kind":       "dm",
		"peer_count": 0,
	})
	redirectRunner3 := &redirectFake{
		inner: fb3,
		from:  "https://chat.google.com/app/space/ZEROPEER1",
		to:    "https://chat.google.com/app/chat/ZEROPEER1",
		title: "Unlabeled Chat - Chat",
	}
	zopts := discoveryOpts(t, dir, redirectRunner3)
	zopts.Mode = "resolve-target"
	zopts.URL = "https://chat.google.com/app/space/ZEROPEER1"
	zres := Run(zopts)
	if zres["reason"] != "target_ambiguous" {
		t.Fatalf("peer_count=0 unlabeled /app/space/ -> /app/chat/ redirect must fail target_ambiguous, got %+v", zres)
	}
}

func TestExpectedKindRejectsAudienceDriftAtDispatch(t *testing.T) {
	dir := t.TempDir()
	msgFile := filepath.Join(dir, "send.json")
	if err := AtomicWriteJSON(msgFile, map[string]any{
		"version":      1,
		"operation_id": "expected-kind-drift-01",
		"blocks":       []any{map[string]any{"type": "text", "text": "Must reject DM-to-space drift"}},
	}); err != nil {
		t.Fatal(err)
	}
	// At dispatch time, sidebar shows SYNTH_SPACE_01 as a space while operator approved kind="dm".
	fb := newDiscoveryFake(t)
	fb.sidebar["spaces"] = []any{
		map[string]any{
			"url":   "https://chat.google.com/app/space/SYNTH_SPACE_01",
			"title": "Synth Team",
			"kind":  "space",
		},
	}
	redirectRunner := &redirectFake{
		inner: fb,
		from:  "https://chat.google.com/app/chat/SYNTH_SPACE_01",
		to:    "https://chat.google.com/app/chat/SYNTH_SPACE_01",
		title: "Synth Team - Chat",
	}
	opts := discoveryOpts(t, dir, redirectRunner)
	opts.Mode = ""
	opts.URL = "https://chat.google.com/app/chat/SYNTH_SPACE_01"
	opts.ExpectedURL = "https://chat.google.com/app/chat/SYNTH_SPACE_01"
	opts.ExpectedKind = "dm"
	opts.Message = msgFile
	opts.Send = true
	opts.Operation = "expected-kind-drift-01"
	opts.LockDir = t.TempDir()
	res := Run(opts)
	if res["reason"] != "target_kind_mismatch" {
		t.Fatalf("expected target_kind_mismatch on DM->space audience drift, got %+v", res)
	}
}