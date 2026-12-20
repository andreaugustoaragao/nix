package main

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"slices"
	"strings"
	"testing"
)

var ids = []string{strings.Repeat("A", 43), strings.Repeat("B", 43), strings.Repeat("0-_", 14) + "Z"}

func fixture(t *testing.T) (string, string) {
	t.Helper()
	home := t.TempDir()
	t.Setenv("HOME", home)
	t.Setenv("TMPDIR", home)
	t.Setenv("XDG_DATA_HOME", filepath.Join(home, "data"))
	t.Setenv("XDG_STATE_HOME", filepath.Join(home, "state"))
	dir := filepath.Join(home, "data/tyler/agent-vault/registrations")
	if err := os.MkdirAll(dir, 0700); err != nil {
		t.Fatal(err)
	}
	for _, id := range ids {
		// Invalid as a proof. Only metadata and the public filename matter.
		if err := os.WriteFile(filepath.Join(dir, id), make([]byte, 43), 0600); err != nil {
			t.Fatal(err)
		}
	}
	return home, dir
}

func TestPair(t *testing.T) {
	home, _ := fixture(t)
	choices := "--combo-values=Choose a public ID|" + ids[2] + "|" + ids[0] + "|" + ids[1]
	var phases []string
	var path string
	err := pair(func(name string, args ...string) ([]byte, error) {
		if name == "zenity" {
			if !slices.Contains(args, "--forms") || !slices.Equal(args[len(args)-6:], []string{
				"--add-combo=Codex", choices, "--add-combo=Pi", choices, "--add-combo=OMP", choices,
			}) {
				t.Fatal("missing blank-initialized, per-client choices")
			}
			return []byte(strings.Join(ids, "|") + "\n"), nil
		}
		if name != "tyler-vault-configure" || len(args) != 5 || args[0] != "--manifest" || args[2] != "--state-directory" || args[3] != filepath.Join(home, "state/tyler-browser/vault-registrations") {
			t.Fatal("unexpected command")
		}
		phases = append(phases, args[4])
		if path != "" && path != args[1] {
			t.Fatal("changed manifest path")
		}
		path = args[1]
		if info, err := os.Lstat(path); err != nil || info.Mode() != 0600 {
			t.Fatal("manifest is not private")
		}
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var manifest struct {
			Version int
			Name    string
			Clients []struct {
				Kind, Target string
				Desired      map[string]any
			}
		}
		if err := json.Unmarshal(data, &manifest); err != nil || manifest.Name != "tyler_vault" || manifest.Version != 1 || len(manifest.Clients) != 3 {
			t.Fatal("bad manifest")
		}
		for i, kind := range []string{"codex", "pi", "omp"} {
			client := manifest.Clients[i]
			target := []string{".codex/config.toml", ".pi/agent/mcp.json", ".omp/agent/mcp.json"}[i]
			want := []map[string]any{
				{"startup_timeout_sec": float64(20), "tool_timeout_sec": float64(120)},
				{"timeout": float64(120)},
				{"type": "stdio", "timeout": float64(120000)},
			}[i]
			want["command"] = filepath.Join(home, ".local/bin/tyler-vault-mcp")
			want["args"] = []any{ids[i]}
			if client.Kind != kind || client.Target != filepath.Join(home, target) || !reflect.DeepEqual(client.Desired, want) {
				t.Errorf("incorrect %s mapping", kind)
			}
		}
		return nil, nil
	})
	if err != nil || !slices.Equal(phases, []string{"--prepare", "--apply", "--check"}) {
		t.Fatal("pairing failed", err, phases)
	}
	if _, err := os.Lstat(path); !os.IsNotExist(err) {
		t.Fatal("manifest retained")
	}
}

func TestRejectUnsafeRegistration(t *testing.T) {
	for _, test := range []string{"symlink", "hard link", "directory", "public", "short", "bad ID", "public root", "symlink directory"} {
		t.Run(test, func(t *testing.T) {
			home, dir := fixture(t)
			path := filepath.Join(dir, ids[0])
			other := filepath.Join(home, "other")
			check := func(err error) {
				t.Helper()
				if err != nil {
					t.Fatal(err)
				}
			}
			switch test {
			case "symlink":
				check(os.Rename(path, other))
				check(os.Symlink(other, path))
			case "hard link":
				check(os.Link(path, other))
			case "directory":
				check(os.Remove(path))
				check(os.Mkdir(path, 0700))
			case "public":
				check(os.Chmod(path, 0640))
			case "short":
				check(os.Truncate(path, 42))
			case "bad ID":
				check(os.Rename(path, filepath.Join(dir, ids[0][:42]+".")))
			case "public root":
				check(os.Chmod(filepath.Dir(dir), 0755))
			case "symlink directory":
				check(os.Rename(dir, other))
				check(os.Symlink(other, dir))
			}
			if len(available(dir)) >= 3 {
				t.Fatal("unsafe registration was offered")
			}
		})
	}
}

func TestFailClosed(t *testing.T) {
	for _, test := range []string{"invalid", "duplicate", "unselected", "extra", "removed", "--prepare", "--apply", "--check"} {
		t.Run(test, func(t *testing.T) {
			_, dir := fixture(t)
			calls := 0
			var path string
			err := pair(func(name string, args ...string) ([]byte, error) {
				if name == "zenity" {
					values := slices.Clone(ids)
					switch test {
					case "invalid":
						values[0] = strings.Repeat("x", 43)
					case "duplicate":
						values[0] = values[2]
					case "unselected":
						values[0] = "Choose a public ID"
					case "extra":
						values = append(values, "extra")
					case "removed":
						if err := os.Remove(filepath.Join(dir, ids[0])); err != nil {
							t.Fatal(err)
						}
					}
					return []byte(strings.Join(values, "|")), nil
				}
				calls++
				path = args[1]
				if args[4] == test {
					return nil, errors.New("private output")
				}
				return nil, nil
			})
			if err == nil || strings.Contains(err.Error(), "private output") || strings.Contains(err.Error(), ids[0]) {
				t.Fatal("failure missing or exposed input")
			}
			if calls != map[string]int{"--prepare": 1, "--apply": 2, "--check": 3}[test] {
				t.Fatal("continued after failure")
			}
			if path != "" {
				if _, err := os.Lstat(path); !os.IsNotExist(err) {
					t.Fatal("manifest retained")
				}
			}
		})
	}
}

func TestPairSingle(t *testing.T) {
	home, _ := fixture(t)
	cases := []struct {
		name, client, profile, wantName, wantKind, wantRel, wantState string
		wantArgs                                                      []any
	}{
		{"agy-personal", "agy", "automation-personal", "tyler_vault", "antigravity", ".gemini/config/mcp_config.json", "tyler-browser/vault-registrations", []any{ids[0]}},
		{"cursor-work", "cursor", "work", "tyler_vault_work", "cursor", ".cursor/mcp.json", "tyler-browser/vault-registrations-work", []any{"--profile", "automation-work", ids[1]}},
		{"pi-work", "pi", "automation-work", "tyler_vault_work", "pi", ".pi/agent/mcp.json", "tyler-browser/vault-registrations-work", []any{"--profile", "automation-work", ids[2]}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var phases []string
			regID := tc.wantArgs[len(tc.wantArgs)-1].(string)
			msg, err := pairSingle(func(name string, args ...string) ([]byte, error) {
				if name != "tyler-vault-configure" {
					t.Fatalf("unexpected binary %s", name)
				}
				if args[3] != filepath.Join(home, "state", tc.wantState) {
					t.Fatalf("unexpected state dir: %s", args[3])
				}
				phases = append(phases, args[4])
				data, err := os.ReadFile(args[1])
				if err != nil {
					t.Fatal(err)
				}
				var m struct {
					Name    string
					Clients []struct {
						Kind, Target string
						Desired      map[string]any
					}
				}
				if err := json.Unmarshal(data, &m); err != nil {
					t.Fatal(err)
				}
				if m.Name != tc.wantName || len(m.Clients) != 1 {
					t.Fatalf("bad manifest: %+v", m)
				}
				c := m.Clients[0]
				if c.Kind != tc.wantKind || c.Target != filepath.Join(home, tc.wantRel) {
					t.Fatalf("bad client mapping: %+v", c)
				}
				if c.Desired["command"] != filepath.Join(home, ".local/bin/tyler-vault-mcp") || !reflect.DeepEqual(c.Desired["args"], tc.wantArgs) {
					t.Fatalf("bad desired args: %+v", c.Desired)
				}
				return nil, nil
			}, tc.client, tc.profile, regID)
			if err != nil || !slices.Equal(phases, []string{"--prepare", "--apply", "--check"}) {
				t.Fatalf("pairSingle failed: err=%v phases=%v", err, phases)
			}
			if !strings.Contains(msg, tc.wantName) || strings.Contains(msg, regID) {
				t.Fatalf("unexpected summary message: %q", msg)
			}
		})
	}
}

func TestPairSingleRejectsInvalid(t *testing.T) {
	fixture(t)
	noop := func(string, ...string) ([]byte, error) {
		t.Fatal("must not call configure")
		return nil, nil
	}
	for _, tc := range []struct{ client, profile, reg string }{
		{"vscode", "personal", ids[0]},
		{"agy", "private", ids[0]},
		{"agy", "personal", "short"},
		{"agy", "personal", strings.Repeat("Z", 43)},
	} {
		if _, err := pairSingle(noop, tc.client, tc.profile, tc.reg); err == nil {
			t.Fatalf("expected error for %+v", tc)
		}
	}
}
