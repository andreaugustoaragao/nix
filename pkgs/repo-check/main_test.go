package main

import (
	"bytes"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
)

type mockCall struct {
	name     string
	args     []string
	extraEnv []string
}

type mockRunner struct {
	outputs map[string]string
	err     error
	calls   []mockCall
}

func (m *mockRunner) RunStreaming(name string, args []string, extraEnv []string) error {
	m.calls = append(m.calls, mockCall{name: name, args: args, extraEnv: extraEnv})
	return m.err
}

func (m *mockRunner) Output(name string, args []string) (string, error) {
	key := name + " " + strings.Join(args, " ")
	if out, ok := m.outputs[key]; ok {
		return out, nil
	}
	return "", m.err
}

func TestDetectNixSystem(t *testing.T) {
	cases := []struct {
		goos, goarch string
		want         string
		wantErr      bool
	}{
		{"linux", "arm64", "aarch64-linux", false},
		{"linux", "amd64", "x86_64-linux", false},
		{"darwin", "arm64", "aarch64-darwin", false},
		{"darwin", "amd64", "x86_64-darwin", false},
		{"windows", "amd64", "", true},
	}
	for _, tc := range cases {
		got, err := detectNixSystem(tc.goos, tc.goarch)
		if (err != nil) != tc.wantErr {
			t.Fatalf("detectNixSystem(%q, %q) err=%v wantErr=%v", tc.goos, tc.goarch, err, tc.wantErr)
		}
		if got != tc.want {
			t.Fatalf("detectNixSystem(%q, %q) = %q, want %q", tc.goos, tc.goarch, got, tc.want)
		}
	}
}

func TestBuildNixBuildArgs(t *testing.T) {
	got := buildNixBuildArgs("checks.<system>.fast", "aarch64-linux", false)
	want := []string{"build", "--builders", "", "--no-link", ".#checks.aarch64-linux.fast"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}

	gotRemote := buildNixBuildArgs(".#packages.<system>.repo-check", "x86_64-linux", true)
	wantRemote := []string{"build", "--no-link", ".#packages.x86_64-linux.repo-check"}
	if !reflect.DeepEqual(gotRemote, wantRemote) {
		t.Fatalf("got %v, want %v", gotRemote, wantRemote)
	}
}

func TestFilterUntrackedFlakeFiles(t *testing.T) {
	in := []string{
		"pkgs/repo-check/main.go",
		"pkgs/repo-check/default.nix",
		"home/cli/pi-extensions/foo.test.ts",
		"home/cli/pi-extensions/bar.js",
		"docs/notes.md",
		"tmp.txt",
		"image.png",
		"",
	}
	got := filterUntrackedFlakeFiles(in)
	want := []string{
		"docs/notes.md",
		"home/cli/pi-extensions/bar.js",
		"home/cli/pi-extensions/foo.test.ts",
		"pkgs/repo-check/default.nix",
		"pkgs/repo-check/main.go",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestRunFastPreflightFailsOnUntracked(t *testing.T) {
	r := &mockRunner{
		outputs: map[string]string{
			"git ls-files --others --exclude-standard": "pkgs/new-mod.nix\nnotes.txt\n",
		},
	}
	var stdout, stderr bytes.Buffer
	err := run([]string{"--system", "aarch64-linux", "fast"}, &stdout, &stderr, r)
	if err == nil {
		t.Fatal("expected error for untracked .nix file, got nil")
	}
	if !strings.Contains(err.Error(), "pkgs/new-mod.nix") {
		t.Fatalf("expected error to mention pkgs/new-mod.nix, got: %v", err)
	}
	if len(r.calls) != 0 {
		t.Fatalf("expected no nix build call when untracked files exist, got %v", r.calls)
	}
}

func TestRunFastCleanIndex(t *testing.T) {
	r := &mockRunner{
		outputs: map[string]string{
			"git ls-files --others --exclude-standard": "scratch.log\n",
		},
	}
	var stdout, stderr bytes.Buffer
	err := run([]string{"fast", "--system", "x86_64-linux"}, &stdout, &stderr, r)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(r.calls) != 1 {
		t.Fatalf("expected 1 call, got %d", len(r.calls))
	}
	want := []string{"build", "--builders", "", "--no-link", ".#checks.x86_64-linux.fast"}
	if r.calls[0].name != "nix" || !reflect.DeepEqual(r.calls[0].args, want) {
		t.Fatalf("unexpected call: %+v", r.calls[0])
	}
}

func TestRunBuildRemote(t *testing.T) {
	r := &mockRunner{}
	var stdout, stderr bytes.Buffer
	err := run([]string{"build", "--system", "aarch64-darwin", "--remote", "packages.<system>.repo-check"}, &stdout, &stderr, r)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if len(r.calls) != 1 {
		t.Fatalf("expected 1 call, got %d", len(r.calls))
	}
	want := []string{"build", "--no-link", ".#packages.aarch64-darwin.repo-check"}
	if r.calls[0].name != "nix" || !reflect.DeepEqual(r.calls[0].args, want) {
		t.Fatalf("unexpected call: %+v", r.calls[0])
	}
}

func TestRunPiExtNoArgs(t *testing.T) {
	r := &mockRunner{}
	var stdout, stderr bytes.Buffer
	err := run([]string{"--system", "aarch64-linux", "pi-ext"}, &stdout, &stderr, r)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := []string{"build", "--builders", "", "--no-link", ".#checks.aarch64-linux.pi-extensions"}
	if len(r.calls) != 1 || r.calls[0].name != "nix" || !reflect.DeepEqual(r.calls[0].args, want) {
		t.Fatalf("unexpected calls: %+v", r.calls)
	}
}

func TestRunPiExtWithFilesAndEnvResolution(t *testing.T) {
	home := t.TempDir()
	targetNM := filepath.Join(t.TempDir(), "store-node-modules")
	if err := os.MkdirAll(targetNM, 0o755); err != nil {
		t.Fatal(err)
	}
	agentDir := filepath.Join(home, ".pi", "agent")
	fontDir := filepath.Join(agentDir, "extensions", "usage-footer", "fonts")
	if err := os.MkdirAll(fontDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(targetNM, filepath.Join(agentDir, "node_modules")); err != nil {
		t.Fatal(err)
	}

	r := &mockRunner{}
	env := resolvePiExtEnv("aarch64-linux", home, func(k string) string { return "" }, r)
	want := []string{
		"PI_EXTENSION_NODE_MODULES=" + targetNM,
		"PI_HUD_FONT_DIR=" + fontDir,
		"PI_MANAGED_EXTENSIONS=" + filepath.Join(agentDir, "extensions"),
	}
	if !reflect.DeepEqual(env, want) {
		t.Fatalf("got env %v, want %v", env, want)
	}

	// Fallback to nix eval when home paths are missing.
	r2 := &mockRunner{
		outputs: map[string]string{
			"nix eval --raw .#devShells.aarch64-linux.pi-extensions.PI_EXTENSION_NODE_MODULES": "/nix/store/fake-pi/lib/node_modules\n",
			"nix eval --raw .#devShells.aarch64-linux.pi-extensions.PI_HUD_FONT_DIR":           "/nix/store/fake-inter/share/fonts/truetype\n",
		},
		err: errors.New("not found"),
	}
	env2 := resolvePiExtEnv("aarch64-linux", t.TempDir(), func(k string) string { return "" }, r2)
	want2 := []string{
		"PI_EXTENSION_NODE_MODULES=/nix/store/fake-pi/lib/node_modules",
		"PI_HUD_FONT_DIR=/nix/store/fake-inter/share/fonts/truetype",
	}
	if !reflect.DeepEqual(env2, want2) {
		t.Fatalf("got fallback env %v, want %v", env2, want2)
	}
}

func TestBlocksForeignSystemLocalBuildWithoutSpawningNix(t *testing.T) {
	r := &mockRunner{}
	var stdout, stderr bytes.Buffer
	err := run([]string{"--system", "aarch64-linux", "build", "checks.x86_64-linux.fast"}, &stdout, &stderr, r)
	if err == nil || !strings.Contains(err.Error(), "blocked cross-system local build") {
		t.Fatalf("expected cross-system error, got %v", err)
	}
	if len(r.calls) != 0 {
		t.Fatalf("expected 0 nix invocations, got %d", len(r.calls))
	}
}

func TestRunPiExtStreamingNodeArgs(t *testing.T) {
	r := &mockRunner{}
	var stdout, stderr bytes.Buffer
	err := run([]string{"--system", "aarch64-linux", "pi-ext", "a.test.ts", "b.test.ts"}, &stdout, &stderr, r)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	want := []string{"--experimental-strip-types", "--test", "a.test.ts", "b.test.ts"}
	if len(r.calls) != 1 || r.calls[0].name != "node" || !reflect.DeepEqual(r.calls[0].args, want) {
		t.Fatalf("unexpected calls: %+v", r.calls)
	}
}

func TestResolvePiExtTestArg(t *testing.T) {
	root := t.TempDir()
	target := filepath.Join(root, "home", "cli", "pi-extensions", "next-step", "next-step.test.ts")
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(target, []byte("// test"), 0o644); err != nil {
		t.Fatal(err)
	}

	if got := resolvePiExtTestArg("next-step/next-step.test.ts", root); got != target {
		t.Fatalf("subdir path: got %q, want %q", got, target)
	}
	if got := resolvePiExtTestArg("next-step.test.ts", root); got != target {
		t.Fatalf("basename: got %q, want %q", got, target)
	}
	if got := resolvePiExtTestArg("--test-name-pattern=foo", root); got != "--test-name-pattern=foo" {
		t.Fatalf("flag: got %q", got)
	}
}

func TestCheckSearxEndpoint(t *testing.T) {
	tests := []struct {
		name       string
		status     int
		body       string
		wantErr    string
		wantStdout string
	}{
		{
			name:       "healthy",
			status:     http.StatusOK,
			body:       `{"results":[{"engine":"google cse","url":"https://nixos.org/"},{"engine":"bing","url":"https://wiki.nixos.org/"}],"unresponsive_engines":[]}`,
			wantStdout: "searx ok: 2 results from [bing, google cse]",
		},
		{
			name:    "empty results",
			status:  http.StatusOK,
			body:    `{"results":[],"unresponsive_engines":[]}`,
			wantErr: "returned 0 results",
		},
		{
			name:    "malformed url",
			status:  http.StatusOK,
			body:    `{"results":[{"engine":"brave","url":"http:///go/v1/abc"}],"unresponsive_engines":[]}`,
			wantErr: "malformed result URL",
		},
		{
			name:    "unresponsive engine",
			status:  http.StatusOK,
			body:    `{"results":[{"engine":"google cse","url":"https://nixos.org/"}],"unresponsive_engines":[["duckduckgo","CAPTCHA"]]}`,
			wantErr: "unresponsive engine(s): duckduckgo: CAPTCHA",
		},
		{
			name:    "http 500",
			status:  http.StatusInternalServerError,
			body:    "internal error",
			wantErr: "HTTP 500",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/search" || r.URL.Query().Get("format") != "json" {
					t.Errorf("unexpected request: %s", r.URL.String())
				}
				w.WriteHeader(tc.status)
				_, _ = w.Write([]byte(tc.body))
			}))
			defer srv.Close()

			var stdout bytes.Buffer
			err := checkSearxEndpoint(srv.Client(), srv.URL, &stdout)
			if tc.wantErr != "" {
				if err == nil || !strings.Contains(err.Error(), tc.wantErr) {
					t.Fatalf("got err=%v, want substring %q", err, tc.wantErr)
				}
				return
			}
			if err != nil {
				t.Fatalf("unexpected error: %v", err)
			}
			if !strings.Contains(stdout.String(), tc.wantStdout) {
				t.Fatalf("got stdout=%q, want substring %q", stdout.String(), tc.wantStdout)
			}
		})
	}
}

func TestAcquireRepoNixLockSerializes(t *testing.T) {
	lockDir := t.TempDir()
	r := &mockRunner{
		outputs: map[string]string{
			"git rev-parse --git-common-dir": lockDir + "\n",
		},
	}
	unlock1, err := acquireRepoNixLock(r)
	if err != nil {
		t.Fatalf("first lock failed: %v", err)
	}
	acquired := make(chan struct{})
	go func() {
		unlock2, err := acquireRepoNixLock(r)
		if err != nil {
			t.Errorf("second lock failed: %v", err)
			return
		}
		close(acquired)
		unlock2()
	}()
	unlock1()
	<-acquired
}

func TestRunCrossEval(t *testing.T) {
	t.Run("evaluates all active systems", func(t *testing.T) {
		r := &mockRunner{}
		var stdout, stderr bytes.Buffer
		if err := run([]string{"cross-eval"}, &stdout, &stderr, r); err != nil {
			t.Fatalf("unexpected error: %v", err)
		}
		if len(r.calls) != 1 || r.calls[0].name != "nix" {
			t.Fatalf("got calls %+v, want single nix eval call", r.calls)
		}
		args := r.calls[0].args
		if len(args) != 5 || args[0] != "eval" || args[2] != ".#checks" || args[3] != "--apply" || !strings.Contains(args[4], `removeAttrs c ["x86_64-darwin"]`) {
			t.Fatalf("unexpected cross-eval args: %v", args)
		}
	})

	t.Run("untracked preflight failure", func(t *testing.T) {
		r := &mockRunner{
			outputs: map[string]string{
				"git ls-files --others --exclude-standard": "pkgs/new.nix\n",
			},
		}
		var stdout, stderr bytes.Buffer
		err := run([]string{"cross-eval"}, &stdout, &stderr, r)
		if err == nil || !strings.Contains(err.Error(), "pkgs/new.nix") {
			t.Fatalf("expected untracked error, got: %v", err)
		}
		if len(r.calls) != 0 {
			t.Fatalf("expected no nix call on untracked error, got %+v", r.calls)
		}
	})

	t.Run("rejects positional args", func(t *testing.T) {
		r := &mockRunner{}
		var stdout, stderr bytes.Buffer
		if err := run([]string{"cross-eval", "extra"}, &stdout, &stderr, r); err == nil {
			t.Fatal("expected error for unexpected positional argument")
		}
	})
}
