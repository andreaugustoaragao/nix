package main

import (
	"encoding/json"
	"fmt"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type webAppIconSpec struct {
	Key  string  `json:"key"`
	Icon *string `json:"icon"`
}

var allowedThemeIcons = map[string]bool{
	"applications-office": true,
}

func validateIconFile(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()

	cfg, err := png.DecodeConfig(f)
	if err != nil {
		return fmt.Errorf("invalid PNG %s: %w", path, err)
	}
	if cfg.Width < 16 || cfg.Height < 16 {
		return fmt.Errorf("PNG %s too small (%dx%d)", path, cfg.Width, cfg.Height)
	}
	return nil
}

func validateWebAppIcons(specs []webAppIconSpec, iconsDir string, allowedThemes map[string]bool) []string {
	var failures []string
	for _, spec := range specs {
		if spec.Icon == nil {
			continue
		}
		icon := strings.TrimSpace(*spec.Icon)
		if icon == "" {
			failures = append(failures, fmt.Sprintf("%s: icon must not be empty", spec.Key))
			continue
		}
		if strings.HasPrefix(icon, "/") {
			if err := validateIconFile(icon); err != nil {
				failures = append(failures, fmt.Sprintf("%s: %v", spec.Key, err))
			}
			continue
		}
		pngPath := filepath.Join(iconsDir, icon+".png")
		if _, err := os.Stat(pngPath); err == nil {
			if err := validateIconFile(pngPath); err != nil {
				failures = append(failures, fmt.Sprintf("%s: %v", spec.Key, err))
			}
		} else if os.IsNotExist(err) {
			if !allowedThemes[icon] {
				failures = append(failures, fmt.Sprintf("%s: missing %s and %q is not an allowlisted freedesktop theme icon", spec.Key, pngPath, icon))
			}
		} else {
			failures = append(failures, fmt.Sprintf("%s: stat %s: %v", spec.Key, pngPath, err))
		}
	}
	return failures
}

func TestConfiguredWebAppIconsAreValidPNGs(t *testing.T) {
	raw := os.Getenv("WEB_APP_ICONS_JSON")
	if raw == "" {
		t.Fatal("WEB_APP_ICONS_JSON must be set")
	}
	iconsDir := os.Getenv("ICONS_DIR")
	if iconsDir == "" {
		t.Fatal("ICONS_DIR must be set")
	}
	var specs []webAppIconSpec
	if err := json.Unmarshal([]byte(raw), &specs); err != nil {
		t.Fatalf("parse WEB_APP_ICONS_JSON: %v", err)
	}
	if len(specs) == 0 {
		t.Fatal("WEB_APP_ICONS_JSON contained no specs")
	}
	if failures := validateWebAppIcons(specs, iconsDir, allowedThemeIcons); len(failures) > 0 {
		t.Fatalf("web app icon validation failures:\n%s", strings.Join(failures, "\n"))
	}
}

func TestValidateWebAppIconsRejectsFakePNGAndUnknownThemeIcon(t *testing.T) {
	dir := t.TempDir()
	fakePNG := filepath.Join(dir, "fake.png")
	if err := os.WriteFile(fakePNG, []byte("<html>not a png</html>\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	fakeIcon := "fake"
	missingIcon := "not-in-theme-allowlist"
	allowedIcon := "applications-office"

	failures := validateWebAppIcons(
		[]webAppIconSpec{
			{Key: "bad-png", Icon: &fakeIcon},
			{Key: "bad-theme", Icon: &missingIcon},
			{Key: "ok-theme", Icon: &allowedIcon},
		},
		dir,
		allowedThemeIcons,
	)
	joined := strings.Join(failures, "\n")
	if len(failures) != 2 || !strings.Contains(joined, "bad-png") || !strings.Contains(joined, "bad-theme") {
		t.Fatalf("expected failures for bad-png and bad-theme only, got:\n%s", joined)
	}
}
