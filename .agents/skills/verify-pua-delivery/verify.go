package main

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

const skill = ".agents/skills/verify-pua-delivery"

func main() {
	if err := verify(); err != nil {
		fmt.Fprintln(os.Stderr, "Pua verification:", err)
		os.Exit(1)
	}
}

func reviewChanges() error {
	doc, err := os.ReadFile(filepath.Join(skill, "SKILL.md"))
	if err != nil {
		return err
	}
	_, tail, found := strings.Cut(string(doc), "Sync commit `")
	ref, _, closed := strings.Cut(tail, "`")
	if !found || !closed || len(ref) != 40 || strings.Trim(ref, "0123456789abcdef") != "" {
		return fmt.Errorf("record the reviewed full sync commit in %s/SKILL.md", skill)
	}
	out, err := exec.Command("git", "diff", "--name-only", ref, "--", "pkgs/pua", "pkgs/agent-runtime").Output()
	if err != nil {
		fmt.Fprintln(os.Stderr, "Sync commit unavailable. Review Pua delivery coverage before relying on this run.")
	} else if len(out) > 0 {
		fmt.Fprintf(os.Stderr, "Review coverage changes since %.8s:\n%s", ref, out)
	}
	return nil
}

func verify() error {
	if err := reviewChanges(); err != nil {
		return err
	}
	if out, err := exec.Command("rustc", "--version").Output(); err != nil || !strings.HasPrefix(string(out), "rustc 1.100.1 ") {
		return fmt.Errorf("use rustc 1.100.1 from workstation (got %q)", strings.TrimSpace(string(out)))
	}
	tmp, err := os.MkdirTemp("", "verify-pua-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	for _, pkg := range []string{"pua", "agent-runtime"} {
		src, dst := filepath.Join("pkgs", pkg), filepath.Join(tmp, pkg)
		if err := os.CopyFS(filepath.Join(dst, "src"), os.DirFS(filepath.Join(src, "src"))); err != nil {
			return err
		}
		for _, name := range []string{"Cargo.toml", "Cargo.lock"} {
			if pkg == "agent-runtime" && name == "Cargo.lock" {
				continue
			}
			data, err := os.ReadFile(filepath.Join(src, name))
			if err != nil {
				return err
			}
			if err := os.WriteFile(filepath.Join(dst, name), data, 0600); err != nil {
				return err
			}
		}
	}
	src := filepath.Join(tmp, "pua", "src")
	raw, err := os.ReadFile(filepath.Join(src, "matrix.rs"))
	if err != nil {
		return err
	}
	harness, err := os.ReadFile(filepath.Join(skill, "model.rs"))
	if err != nil {
		return err
	}
	code := string(raw)
	for _, span := range [][2]string{
		{"fn identities(", "struct Policy {"},
		{"async fn authorize(", "async fn receive("},
		{"async fn deliver(", "async fn adopt_roots("},
	} {
		begin, end := strings.Index(code, span[0]), strings.Index(code, span[1])
		if begin < 0 || end <= begin || strings.Count(code, span[0]) != 1 || strings.Count(code, span[1]) != 1 {
			return fmt.Errorf("review pkgs/pua/src/matrix.rs boundaries %q .. %q", span[0], span[1])
		}
		harness = append(harness, '\n')
		if span[0] == "async fn authorize(" {
			harness = append(harness, "impl Policy {\n"...)
		}
		harness = append(harness, code[begin:end]...)
	}
	for _, name := range []string{"delivery_model", "deleted_device_control"} {
		control := name == "deleted_device_control"
		body := string(harness)
		if control {
			body = strings.Replace(body, " && !d.is_deleted()", "", 1)
		}
		module := fmt.Sprintf("const DELETED_DEVICE_CONTROL: bool = %t;\n%s", control, body)
		if err := os.WriteFile(filepath.Join(src, name+".rs"), []byte(module), 0600); err != nil {
			return err
		}
	}
	main := filepath.Join(src, "main.rs")
	root, err := os.ReadFile(main)
	if err != nil {
		return err
	}
	if err := os.WriteFile(main, append(root, "\n#[cfg(test)] mod delivery_model;\n#[cfg(test)] mod deleted_device_control;\n"...), 0600); err != nil {
		return err
	}

	target := os.Getenv("CARGO_TARGET_DIR")
	if target == "" {
		cache, err := os.UserCacheDir()
		if err != nil {
			return err
		}
		target = filepath.Join(cache, "verify-pua-delivery", "target")
	}
	cmd := exec.Command("cargo", "test", "--locked", "--manifest-path", filepath.Join(tmp, "pua", "Cargo.toml"),
		"--target-dir", target, "--bin", "pua", "--", "--exact", "delivery_model::verify", "deleted_device_control::verify", "--nocapture", "--test-threads=1")
	out, err := cmd.CombinedOutput()
	if err != nil || !strings.Contains(string(out), "test result: ok. 2 passed;") || !strings.Contains(string(out), "Verified Pua") || !strings.Contains(string(out), "Control detected") {
		fmt.Fprint(os.Stderr, string(out))
		return fmt.Errorf("verification did not pass; inspect the trace or build error above")
	}
	for _, line := range strings.Split(string(out), "\n") {
		if strings.Contains(line, "Verified Pua") || strings.Contains(line, "Control detected") || strings.HasPrefix(line, "test result:") {
			fmt.Println(line)
		}
	}
	return nil
}
