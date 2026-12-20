package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

func testPolicy() policyConfig {
	return policyConfig{
		Directory: "chromium",
		Preferences: map[string]any{
			"extensions": map[string]any{"theme": map[string]any{"id": "", "system_theme": float64(1)}},
			"browser":    map[string]any{"theme": map[string]any{"color_scheme2": float64(0)}},
			"brave":      map[string]any{"darker_mode": false, "dark_mode_migrated": true},
		},
	}
}

func writeJSON(t *testing.T, root, rel string, v any) string {
	t.Helper()
	p := filepath.Join(root, rel)
	if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(v)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p, b, 0o644); err != nil {
		t.Fatal(err)
	}
	return p
}

func readJSON(t *testing.T, p string) map[string]any {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(b, &out); err != nil {
		t.Fatal(err)
	}
	return out
}

func TestExistingProfilesKeepUnrelatedSettingsAndFollowGTK(t *testing.T) {
	root := t.TempDir()
	writeJSON(t, root, "Local State", map[string]any{"profile": map[string]any{"last_used": "Personal"}, "brave": map[string]any{"dark_mode": 2, "other": true}})
	personal := writeJSON(t, root, "Personal/Preferences", map[string]any{"extensions": map[string]any{"theme": map[string]any{"id": "old-theme"}}, "session": map[string]any{"restore_on_startup": 1}})
	work := writeJSON(t, root, "Work/Preferences", map[string]any{"profile": map[string]any{"name": "Work"}})

	args := []string{"--user-data-dir=" + root}
	if err := prepare(testPolicy(), args); err != nil {
		t.Fatal(err)
	}
	gotPersonal := readJSON(t, personal)
	if !reflect.DeepEqual(gotPersonal["extensions"].(map[string]any)["theme"], map[string]any{"id": "", "system_theme": float64(1)}) {
		t.Fatalf("unexpected theme: %v", gotPersonal["extensions"])
	}
	if !reflect.DeepEqual(gotPersonal["session"], map[string]any{"restore_on_startup": float64(1)}) {
		t.Fatalf("session lost: %v", gotPersonal["session"])
	}
	gotWork := readJSON(t, work)
	if !reflect.DeepEqual(gotWork["profile"], map[string]any{"name": "Work"}) {
		t.Fatalf("work profile lost: %v", gotWork["profile"])
	}
	if _, err := os.Stat(filepath.Join(root, "Default")); !os.IsNotExist(err) {
		t.Fatalf("Default should not be created")
	}

	st1, _ := os.Stat(personal)
	if err := prepare(testPolicy(), args); err != nil {
		t.Fatal(err)
	}
	st2, _ := os.Stat(personal)
	if !st1.ModTime().Equal(st2.ModTime()) {
		t.Fatalf("expected idempotent no-op")
	}
}

func TestActiveOrStaleSingletonLeavesEveryFileUntouched(t *testing.T) {
	root := t.TempDir()
	p := writeJSON(t, root, "Default/Preferences", map[string]any{"extensions": map[string]any{"theme": map[string]any{"id": "existing"}}})
	orig, _ := os.ReadFile(p)
	if err := os.Symlink("host-12345", filepath.Join(root, "SingletonLock")); err != nil {
		t.Fatal(err)
	}
	if err := prepare(testPolicy(), []string{"--user-data-dir=" + root, "--profile-directory=New"}); err != nil {
		t.Fatal(err)
	}
	after, _ := os.ReadFile(p)
	if string(orig) != string(after) {
		t.Fatalf("SingletonLock should leave Preferences untouched")
	}
	if _, err := os.Stat(filepath.Join(root, "New")); !os.IsNotExist(err) {
		t.Fatalf("New should not exist")
	}
}

func TestNewExplicitProfileAndCustomDataDirectory(t *testing.T) {
	root := t.TempDir()
	if err := prepare(testPolicy(), []string{"--user-data-dir", root, "--profile-directory", "New"}); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(root, "New/Preferences")
	st, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	if st.Mode().Perm() != 0o600 {
		t.Fatalf("expected 0600, got %o", st.Mode().Perm())
	}
}

func TestXDGDefaultDirectory(t *testing.T) {
	root := t.TempDir()
	t.Setenv("XDG_CONFIG_HOME", root)
	t.Setenv("CHROME_CONFIG_HOME", "")
	t.Setenv("CHROME_USER_DATA_DIR", "")
	if err := prepare(testPolicy(), nil); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, "chromium/Default/Preferences")); err != nil {
		t.Fatal(err)
	}
}

func TestProfileCannotEscapeUserDataDirectory(t *testing.T) {
	root := t.TempDir()
	if err := prepare(testPolicy(), []string{"--user-data-dir=" + root, "--profile-directory=../outside"}); err == nil {
		t.Fatalf("expected error for ../outside")
	}
}
