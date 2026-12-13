package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestArguments(t *testing.T) {
	for _, tc := range []struct {
		pair, wantSingle string
	}{
		{"Vulkan0,Vulkan1", "Vulkan0"},
		{"Vulkan1,Vulkan2", "Vulkan1"},
	} {
		a := strings.Fields("/bin/llama-server --host 127.0.0.1 --port 8080 --device " + tc.pair + " --tensor-split 92,8 --ctx-size 262144 --spec-type draft-mtp --spec-draft-n-max 2 -ctk q8_0 -ctv q8_0")
		saved := slices.Clone(a)
		for _, single := range []bool{false, true} {
			b, err := arguments(a, "/tmp/trial.sock", single)
			if err != nil {
				t.Fatal(err)
			}
			wantDev := tc.pair
			if single {
				wantDev = tc.wantSingle
			}
			if !slices.Equal(a, saved) || !slices.Contains(b, "/tmp/trial.sock") || slices.Contains(b, "127.0.0.1") || slices.Contains(b, "--tensor-split") == single || b[slices.Index(b, "--device")+1] != wantDev {
				t.Fatal(b)
			}
			for _, want := range []string{"--ctx-size 262144", "-ctk q8_0 -ctv q8_0", "--spec-type draft-mtp --spec-draft-n-max 2"} {
				if !strings.Contains(strings.Join(b, " "), want) {
					t.Fatal(b)
				}
			}
		}
		if _, err := arguments(append(slices.Clone(a), "--host", "0.0.0.0"), "test.sock", false); err == nil {
			t.Fatal("accepted duplicate host")
		}
	}
	for _, bad := range []string{"Vulkan0", "Vulkan0,Vulkan0", "ROCm0,Vulkan1", "Vulkan0,foo", "Vulkan,Vulkan1"} {
		a := strings.Fields("/bin/llama-server --host 127.0.0.1 --port 8080 --device " + bad + " --tensor-split 92,8 --ctx-size 262144 --spec-type draft-mtp --spec-draft-n-max 2")
		if _, err := arguments(a, "test.sock", false); err == nil {
			t.Fatalf("accepted bad --device %q", bad)
		}
	}
}

func TestParseVulkanDeviceList(t *testing.T) {
	r9700, gre, err := parseVulkanDeviceList("Available devices:\n  Vulkan0: AMD Radeon AI PRO R9700 (RADV GFX1201) (32624 MiB, 30859 MiB free)\n  Vulkan1: AMD Radeon RX 7900 GRE (RADV NAVI31) (16368 MiB, 1109 MiB free)\n  Vulkan2: AMD Ryzen 9 9950X 16-Core Processor (RADV RAPHAEL_MENDOCINO)\n")
	if err != nil || r9700 != "Vulkan0" || gre != "Vulkan1" {
		t.Fatalf("got (%q, %q, %v)", r9700, gre, err)
	}
	r9700, gre, err = parseVulkanDeviceList("Available devices:\n  Vulkan0: AMD Ryzen 9 9950X 16-Core Processor (RADV RAPHAEL_MENDOCINO)\n  Vulkan1: AMD Radeon AI PRO R9700 (RADV GFX1201)\n  Vulkan2: AMD Radeon RX 7900 GRE (RADV NAVI31)\n")
	if err != nil || r9700 != "Vulkan1" || gre != "Vulkan2" {
		t.Fatalf("got (%q, %q, %v)", r9700, gre, err)
	}
	if _, _, err := parseVulkanDeviceList("Available devices:\n  Vulkan0: AMD Radeon AI PRO R9700 (RADV GFX1201)\n"); err == nil {
		t.Fatal("accepted missing 7900 GRE")
	}
}

func TestLaunchArgs(t *testing.T) {
	resolve := func(server, driver string) (string, string, error) {
		if server != "/nix/store/example/bin/llama-server" || driver != "" {
			t.Fatalf("unexpected resolve(%q, %q)", server, driver)
		}
		return "Vulkan0", "Vulkan1", nil
	}
	orig := []string{"/bin/local-llm-launch", "/nix/store/example/bin/llama-server", "--host", "127.0.0.1", "--port", "8080"}
	saved := slices.Clone(orig)
	server, execArgv, err := launchArgs(orig, resolve)
	if err != nil {
		t.Fatal(err)
	}
	if !slices.Equal(orig, saved) || server != "/nix/store/example/bin/llama-server" {
		t.Fatal(server, orig)
	}
	want := []string{"/nix/store/example/bin/llama-server", "--device", "Vulkan0,Vulkan1", "--host", "127.0.0.1", "--port", "8080"}
	if !slices.Equal(execArgv, want) {
		t.Fatalf("got %v, want %v", execArgv, want)
	}
	for _, bad := range [][]string{
		{"/bin/local-llm-launch"},
		{"/bin/local-llm-launch", "llama-server"},
		{"/bin/local-llm-launch", "/bin/other"},
		{"/bin/local-llm-launch", "/nix/store/example/bin/llama-server", "--device", "Vulkan0,Vulkan1"},
		{"/bin/local-llm-launch", "/nix/store/example/bin/llama-server", "-dev", "Vulkan0,Vulkan1"},
	} {
		if _, _, err := launchArgs(bad, resolve); err == nil {
			t.Fatalf("accepted bad argv %v", bad)
		}
	}
	if _, _, err := launchArgs(orig, func(string, string) (string, string, error) {
		return "", "", fmt.Errorf("missing gpu")
	}); err == nil {
		t.Fatal("accepted resolver error")
	}
}

type transport func(*http.Request) (*http.Response, error)

func (f transport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestPreflight(t *testing.T) {
	idle := `{"n_ctx":262144,"is_processing":false}`
	for _, last := range []string{idle, `{"n_ctx":262144,"is_processing":true}`, `{"n_ctx":262144}`, `{"n_ctx":8192,"is_processing":false}`} {
		c := &http.Client{Transport: transport(func(r *http.Request) (*http.Response, error) {
			w := httptest.NewRecorder()
			fmt.Fprintf(w, "[%s,%s,%s,%s]", idle, idle, idle, last)
			return w.Result(), nil
		})}
		if err := check(context.Background(), c, true); (err == nil) != (last == idle) {
			t.Fatalf("%s: %v", last, err)
		}
	}
}

func TestDriver(t *testing.T) {
	path := "/nix/store/abcd-mesa/lib/libvulkan_radeon.so"
	got, err := loadedDriver("1234 r--p 0 00:00 0 /lib/libc.so\n5678 r-xp 0 00:00 1 " + path + "\n")
	if err != nil || got != path {
		t.Fatal(got, err)
	}
	if _, err := loadedDriver(""); err == nil {
		t.Fatal("missing driver accepted")
	}
}

func TestProbeRejectsErrors(t *testing.T) {
	for _, body := range []string{`{"content":"wrong","timings":{"predicted_n":1,"predicted_per_second":2}}`, `{"content":"391","truncated":true,"timings":{"predicted_n":1,"predicted_per_second":2}}`, `{}`} {
		calls := 0
		c := &http.Client{Transport: transport(func(r *http.Request) (*http.Response, error) {
			calls++
			w := httptest.NewRecorder()
			fmt.Fprint(w, body)
			return w.Result(), nil
		})}
		if err := probe(context.Background(), c); err == nil || calls != 1 {
			t.Fatalf("failed to stop on %s", body)
		}
	}
}

func TestHIPDriver(t *testing.T) {
	const bin = "/nix/store/sample/bin"
	const runtime = "/nix/store/runtime/lib/libamdhip64.so.7"
	maps := "1234 r--p 0 00:00 0 " + bin + "/libggml-hip.so\n5678 r-xp 0 00:00 1 " + runtime + "\n"
	if got, err := hipDriver(maps, bin); err != nil || got != runtime {
		t.Fatal(got, err)
	}
	if _, err := hipDriver(maps, "/other/bin"); err == nil {
		t.Fatal("accepted different HIP backend")
	}
	if _, err := hipDriver(strings.Split(maps, "5678")[0], bin); err == nil {
		t.Fatal("accepted missing runtime")
	}
}

func TestExtendedChecks(t *testing.T) {
	c := &http.Client{Transport: transport(func(r *http.Request) (*http.Response, error) {
		w := httptest.NewRecorder()
		if r.URL.Path == "/v1/chat/completions" {
			fmt.Fprint(w, `{"choices":[{"message":{"content":"Red."}}]}`)
			return w.Result(), nil
		}
		var body struct{ Prompt string }
		if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
			return nil, err
		}
		answer := ""
		n := 20
		switch {
		case strings.Contains(body.Prompt, "17*23"):
			answer = "**391**"
		case strings.Contains(body.Prompt, "9.11"):
			answer = "9.9"
		case strings.Contains(body.Prompt, "Peru"):
			answer = "Lima"
		case strings.Contains(body.Prompt, "FAWN-7924") && len(body.Prompt) > 1000000:
			answer = "FAWN-7924"
			n = 249995
		default:
			return nil, fmt.Errorf("unknown probe")
		}
		fmt.Fprintf(w, `{"content":%q,"timings":{"predicted_n":4,"predicted_per_second":70,"prompt_n":%d,"prompt_ms":1000}}`, answer, n)
		return w.Result(), nil
	})}
	if err := extendedChecks(context.Background(), c); err != nil {
		t.Fatal(err)
	}
}

func TestSwiftModel(t *testing.T) {
	dir := t.TempDir()
	args := []string{"--model", "original", "--mmproj", "projector"}
	if swiftModel(args, dir) == nil {
		t.Fatal("accepted missing files")
	}
	for _, f := range []string{"Swift-Qwen4-35B-A3B-Q4_K_XL-00001-of-00002.gguf", "Swift-Qwen4-35B-A3B-Q4_K_XL-00002-of-00002.gguf", "mmproj-BF16.gguf"} {
		if err := os.WriteFile(filepath.Join(dir, f), []byte("mock"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := swiftModel(args, dir); err != nil {
		t.Fatal(err)
	}
	if filepath.Dir(args[1]) != dir || filepath.Dir(args[3]) != dir {
		t.Fatal(args)
	}
	if err := os.WriteFile(args[1]+".aria2", nil, 0600); err != nil {
		t.Fatal(err)
	}
	if swiftModel(args, dir) == nil {
		t.Fatal("accepted incomplete download")
	}
}

func TestNumericAnswers(t *testing.T) {
	results := map[string]int{}
	for i := 1; i <= 1000; i++ {
		matches := 0
		for _, k := range []int{3, 5, 7} {
			if i%k == 0 {
				matches++
			}
		}
		if matches == 1 {
			results["count"]++
		}
		if i%7 == 3 && i%9 == 5 && i%11 == 8 && results["remainders"] == 0 {
			results["remainders"] = i
		}
	}
	var grid [7][6]int
	grid[0][0] = 1
	for i := range grid {
		for j := range grid[i] {
			if (i == 2 && j == 2) || (i == 4 && j == 3) {
				continue
			}
			if i > 0 {
				grid[i][j] += grid[i-1][j]
			}
			if j > 0 {
				grid[i][j] += grid[i][j-1]
			}
		}
	}
	results["paths"] = grid[6][5]
	for _, q := range questions {
		if n, ok := results[q.name]; ok && q.answer != fmt.Sprint(n) {
			t.Errorf("%s: want %d", q.name, n)
		}
	}
}

func TestReasoningTrial(t *testing.T) {
	var calls int
	c := &http.Client{Transport: transport(func(r *http.Request) (*http.Response, error) {
		w := httptest.NewRecorder()
		switch r.URL.Path {
		case "/v1/chat/completions":
			var body struct {
				Kwargs map[string]any `json:"chat_template_kwargs"`
			}
			if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
				return nil, err
			}
			if body.Kwargs["reasoning_effort"] != "xhigh" || body.Kwargs["enable_thinking"] != true {
				t.Fatal(body)
			}
			fmt.Fprintf(w, `{"choices":[{"finish_reason":"stop","message":{"reasoning_content":"test","content":%q}}],"usage":{"completion_tokens":5}}`, questions[calls].answer)
		case "/tokenize":
			calls++
			fmt.Fprint(w, `{"tokens":[1]}`)
		default:
			t.Fatal(r.URL.Path)
		}
		return w.Result(), nil
	})}
	if err := reasoningChecks(context.Background(), c, "xhigh", questions); err != nil || calls != len(questions) {
		t.Fatal(err, calls)
	}
}

func TestRouterPreflight(t *testing.T) {
	const server = "/nix/store/example-llama-cpp-vulkan-b13171/bin/llama-server"
	var baseline = options{experts: 8}
	if env, err := baseline.routerEnv(server); err != nil || len(env) != 0 {
		t.Fatal(env, err)
	}
	for _, o := range []options{
		{experts: 16}, {experts: 8, alpha: true}, {router: "/tmp", experts: 12},
		{router: "/tmp", experts: 0}, {router: "/tmp", experts: 6, hip: "other"},
		{router: "/tmp", experts: 8, single: true},
	} {
		if _, err := o.routerEnv(server); err == nil {
			t.Fatalf("accepted %+v", o)
		}
	}
}
func TestExtraTasks(t *testing.T) {
	seen := map[string]bool{}
	for _, q := range slices.Concat(questions, extraTasks) {
		if q.name == "" || seen[q.name] || q.answer == "" || q.prompt == "" {
			t.Fatal(q)
		}
		seen[q.name] = true
		if strings.HasPrefix(q.name, "tool-") && !json.Valid([]byte(q.answer)) {
			t.Fatal(q.answer)
		}
	}
	valid := 0
	for mask := range 1024 {
		if mask&(mask>>1) == 0 && strings.Count(fmt.Sprintf("%b", mask), "1") == 4 {
			valid++
		}
	}
	for _, q := range extraTasks {
		if q.name == "bits" && q.answer != fmt.Sprint(valid) {
			t.Fatal(valid)
		}
	}
}

func TestStockAfterSwiftActivation(t *testing.T) {
	root := t.TempDir()
	dir := filepath.Join(root, stockVariant)
	args := []string{"--model", filepath.Join(root, swiftVariant, "model.gguf"), "--mmproj", "swift-projector"}
	if stockModel(args) == nil {
		t.Fatal("silently reused Swift for stock trial")
	}
	if err := os.Mkdir(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{stockVariant + "-00001-of-00002.gguf", stockVariant + "-00002-of-00002.gguf", "mmproj-BF16.gguf"} {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("mock"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := stockModel(args); err != nil {
		t.Fatal(err)
	}
	if filepath.Dir(args[1]) != dir || filepath.Dir(args[3]) != dir {
		t.Fatal(args)
	}
}
