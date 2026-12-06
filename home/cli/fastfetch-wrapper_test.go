//go:build linux

package fastfetch_test
import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"testing"
	"unicode/utf8"
	"unsafe"
)
var csiRe = regexp.MustCompile(`\x1b\[[0-9;?]*[A-Za-z]`)

type ptyResult struct {
	raw             []byte
	maxWidth        int
	hasChafa        bool
	hasDisableWrap  bool
	hasReenableWrap bool
}

func runFastfetchInPTY(t *testing.T, ffBin, ffCfg string, cols, rows uint16, stdinDevNull bool, extraArgs ...string) ptyResult {
	t.Helper()

	master, err := os.OpenFile("/dev/ptmx", os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		t.Fatalf("open /dev/ptmx: %v", err)
	}
	defer master.Close()

	var unlock int32
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), syscall.TIOCSPTLCK, uintptr(unsafe.Pointer(&unlock))); errno != 0 {
		t.Fatalf("TIOCSPTLCK: %v", errno)
	}

	var ptn uint32
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, master.Fd(), syscall.TIOCGPTN, uintptr(unsafe.Pointer(&ptn))); errno != 0 {
		t.Fatalf("TIOCGPTN: %v", errno)
	}

	slave, err := os.OpenFile(fmt.Sprintf("/dev/pts/%d", ptn), os.O_RDWR|syscall.O_NOCTTY, 0)
	if err != nil {
		t.Fatalf("open /dev/pts/%d: %v", ptn, err)
	}

	ws := [4]uint16{rows, cols, cols * 10, rows * 20}
	if _, _, errno := syscall.Syscall(syscall.SYS_IOCTL, slave.Fd(), syscall.TIOCSWINSZ, uintptr(unsafe.Pointer(&ws))); errno != 0 {
		slave.Close()
		t.Fatalf("TIOCSWINSZ: %v", errno)
	}

	args := append([]string{"-c", ffCfg}, extraArgs...)
	cmd := exec.Command(ffBin, args...)
	cmd.Env = []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + t.TempDir(),
		"USER=aragao",
		"TERM=xterm-256color",
		"TERM_PROGRAM=ghostty",
		"COLORTERM=truecolor",
	}
	if stdinDevNull {
		devNull, err := os.Open(os.DevNull)
		if err != nil {
			slave.Close()
			t.Fatalf("open /dev/null: %v", err)
		}
		defer devNull.Close()
		cmd.Stdin = devNull
	} else {
		cmd.Stdin = slave
	}
	cmd.Stdout = slave
	cmd.Stderr = slave
	cmd.SysProcAttr = &syscall.SysProcAttr{Setsid: true}

	if err := cmd.Start(); err != nil {
		slave.Close()
		t.Fatalf("start %s: %v", ffBin, err)
	}
	// Close slave in parent so master hits EOF/EIO when child exits.
	slave.Close()

	var buf bytes.Buffer
	tmp := make([]byte, 4096)
	for {
		n, rerr := master.Read(tmp)
		if n > 0 {
			buf.Write(tmp[:n])
		}
		if rerr != nil {
			if errors.Is(rerr, io.EOF) || errors.Is(rerr, syscall.EIO) {
				break
			}
			t.Fatalf("read pty master: %v", rerr)
		}
	}

	if err := cmd.Wait(); err != nil {
		t.Fatalf("%s %v failed: %v\noutput:\n%s", ffBin, args, err, buf.String())
	}

	raw := buf.Bytes()
	maxW := 0
	for _, line := range bytes.Split(raw, []byte("\n")) {
		line = bytes.TrimSuffix(line, []byte("\r"))
		clean := csiRe.ReplaceAll(line, nil)
		if w := utf8.RuneCount(clean); w > maxW {
			maxW = w
		}
	}

	return ptyResult{
		raw:             raw,
		maxWidth:        maxW,
		hasChafa:        bytes.Contains(raw, []byte("\x1b[38;2;")),
		hasDisableWrap:  bytes.Contains(raw, []byte("\x1b[?7l")),
		hasReenableWrap: bytes.Contains(raw, []byte("\x1b[?7h")),
	}
}

func requireEnv(t *testing.T, key string) string {
	t.Helper()
	v := os.Getenv(key)
	if v == "" {
		t.Fatalf("missing required env var %s", key)
	}
	return v
}

// buildDeterministicConfig clones the real generated fastfetch config (keeping
// its logo padding/type and display.disableLinewrap intact) and swaps modules
// for a fixed 46-column custom line so PTY width assertions don't depend on
// the build host's CPU/GPU/disk strings.
func buildDeterministicConfig(t *testing.T, realCfgPath string) string {
	t.Helper()
	raw, err := os.ReadFile(realCfgPath)
	if err != nil {
		t.Fatalf("read %s: %v", realCfgPath, err)
	}
	var cfg map[string]any
	if err := json.Unmarshal(raw, &cfg); err != nil {
		t.Fatalf("parse %s: %v", realCfgPath, err)
	}
	cfg["modules"] = []map[string]any{
		{
			"type":   "custom",
			"format": strings.Repeat("X", 46),
		},
	}
	out, err := json.Marshal(cfg)
	if err != nil {
		t.Fatalf("marshal deterministic config: %v", err)
	}
	dst := filepath.Join(t.TempDir(), "config.jsonc")
	if err := os.WriteFile(dst, out, 0o600); err != nil {
		t.Fatalf("write %s: %v", dst, err)
	}
	return dst
}

func TestFastfetchWrapperWidthTiers(t *testing.T) {
	ffBin := requireEnv(t, "FASTFETCH_BIN")
	ffCfg := buildDeterministicConfig(t, requireEnv(t, "FASTFETCH_CFG"))

	cases := []struct {
		name         string
		cols         uint16
		stdinDevNull bool
		wantChafa    bool
		minWidth     int
		maxWidth     int
	}{
		{name: "narrow_75_tty_stdin", cols: 75, stdinDevNull: false, wantChafa: false, minWidth: 46, maxWidth: 46},
		{name: "narrow_75_devnull_stdin", cols: 75, stdinDevNull: true, wantChafa: false, minWidth: 46, maxWidth: 46},
		{name: "medium_80_devnull_stdin", cols: 80, stdinDevNull: true, wantChafa: false, minWidth: 60, maxWidth: 75},
		{name: "medium_90_devnull_stdin", cols: 90, stdinDevNull: true, wantChafa: false, minWidth: 60, maxWidth: 75},
		{name: "medium_104_devnull_stdin", cols: 104, stdinDevNull: true, wantChafa: false, minWidth: 60, maxWidth: 75},
		{name: "wide_105_devnull_stdin", cols: 105, stdinDevNull: true, wantChafa: true, minWidth: 92, maxWidth: 104},
		{name: "wide_120_devnull_stdin", cols: 120, stdinDevNull: true, wantChafa: true, minWidth: 92, maxWidth: 104},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			res := runFastfetchInPTY(t, ffBin, ffCfg, tc.cols, 40, tc.stdinDevNull)
			if !res.hasDisableWrap || !res.hasReenableWrap {
				t.Errorf("expected DECAWM disable/reenable (?7l/?7h), got disable=%v reenable=%v", res.hasDisableWrap, res.hasReenableWrap)
			}
			if res.hasChafa != tc.wantChafa {
				t.Errorf("cols=%d stdinDevNull=%v: hasChafa=%v, want %v (maxWidth=%d)", tc.cols, tc.stdinDevNull, res.hasChafa, tc.wantChafa, res.maxWidth)
			}
			if res.maxWidth < tc.minWidth || res.maxWidth > tc.maxWidth {
				t.Errorf("cols=%d stdinDevNull=%v: maxWidth=%d outside [%d, %d]", tc.cols, tc.stdinDevNull, res.maxWidth, tc.minWidth, tc.maxWidth)
			}
		})
	}
}

func TestFastfetchWrapperExplicitLogoOverride(t *testing.T) {
	ffBin := requireEnv(t, "FASTFETCH_BIN")
	ffCfg := buildDeterministicConfig(t, requireEnv(t, "FASTFETCH_CFG"))

	res := runFastfetchInPTY(t, ffBin, ffCfg, 75, 40, true, "--logo", "nixos", "--logo-type", "small")
	if res.hasChafa {
		t.Errorf("explicit --logo-type small should not emit chafa RGB output")
	}
	if res.maxWidth <= 46 {
		t.Errorf("explicit --logo nixos --logo-type small at 75 cols was overridden to --logo none (maxWidth=%d)", res.maxWidth)
	}
}

func TestFishGreetingHerdrGate(t *testing.T) {
	greetingFile := requireEnv(t, "FISH_GREETING")

	binDir := t.TempDir()
	for name, body := range map[string]string{
		"fastfetch": "#!/bin/sh\necho FASTFETCH_CALLED\n",
		"fortune":   "#!/bin/sh\necho FORTUNE_LINE\n",
		"lolcat":    "#!/bin/sh\ncat\n",
	} {
		if err := os.WriteFile(binDir+"/"+name, []byte(body), 0o755); err != nil {
			t.Fatalf("write stub %s: %v", name, err)
		}
	}

	cases := []struct {
		name     string
		setEnv   bool
		hcTermID string
		want     string
	}{
		{name: "herdr_skips_fastfetch", setEnv: true, hcTermID: "t5bc", want: "FORTUNE_LINE\n"},
		{name: "unset_runs_fastfetch", setEnv: false, want: "FASTFETCH_CALLED\n\nFORTUNE_LINE\n"},
		{name: "empty_runs_fastfetch", setEnv: true, hcTermID: "", want: "FASTFETCH_CALLED\n\nFORTUNE_LINE\n"},
	}

	script := fmt.Sprintf("source %q; fish_greeting", greetingFile)

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cmd := exec.Command("fish", "--no-config", "-c", script)
			env := []string{
				"PATH=" + binDir + ":" + os.Getenv("PATH"),
				"HOME=" + t.TempDir(),
			}
			if tc.setEnv {
				env = append(env, "HC_TERMINAL_ID="+tc.hcTermID)
			}
			cmd.Env = env
			out, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("fish_greeting failed: %v\n%s", err, string(out))
			}
			if got := string(out); got != tc.want {
				t.Errorf("fish_greeting output = %q, want %q", got, tc.want)
			}
		})
	}
}

func TestMain(m *testing.M) {
	// Ensure clean environment for child checks.
	for _, k := range []string{"COLUMNS", "LINES", "HC_TERMINAL_ID"} {
		_ = os.Unsetenv(k)
	}
	if strings.TrimSpace(os.Getenv("FASTFETCH_BIN")) == "" {
		fmt.Fprintln(os.Stderr, "FASTFETCH_BIN must be set")
		os.Exit(2)
	}
	os.Exit(m.Run())
}
