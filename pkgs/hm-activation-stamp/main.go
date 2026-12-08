package main

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
)

const maxHashedFileSize = 4 << 20

type stringSlice []string

func (s *stringSlice) String() string { return strings.Join(*s, ",") }
func (s *stringSlice) Set(v string) error {
	*s = append(*s, v)
	return nil
}

func writeLenPrefixed(h io.Writer, s string) {
	var lenBuf [8]byte
	binary.LittleEndian.PutUint64(lenBuf[:], uint64(len(s)))
	_, _ = h.Write(lenBuf[:])
	_, _ = io.WriteString(h, s)
}

func hashFileState(h io.Writer, path string) error {
	writeLenPrefixed(h, path)
	info, err := os.Lstat(path)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) {
			writeLenPrefixed(h, "missing")
			return nil
		}
		return err
	}
	mode := info.Mode()
	if mode&os.ModeSymlink != 0 {
		target, err := os.Readlink(path)
		if err != nil {
			return err
		}
		writeLenPrefixed(h, "symlink")
		writeLenPrefixed(h, target)
		info, err = os.Stat(path)
		if errors.Is(err, os.ErrNotExist) {
			writeLenPrefixed(h, "missing")
			return nil
		}
		if err != nil {
			return err
		}
		mode = info.Mode()
	}
	if stat, ok := info.Sys().(*syscall.Stat_t); ok {
		writeLenPrefixed(h, fmt.Sprintf("%d:%d", stat.Uid, stat.Nlink))
	}
	if mode.IsDir() {
		writeLenPrefixed(h, fmt.Sprintf("dir:%o", mode))
		return nil
	}
	if !mode.IsRegular() || info.Size() > maxHashedFileSize {
		return fmt.Errorf("not a small regular file: %s", path)
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	writeLenPrefixed(h, fmt.Sprintf("file:%o:%d", mode.Perm(), info.Size()))
	n, err := io.Copy(h, io.LimitReader(f, maxHashedFileSize+1))
	if err == nil && n != info.Size() {
		err = fmt.Errorf("file changed during read: %s", path)
	}
	return err
}

func computeFingerprint(stores, files, requireUnset, cmdArgs []string) (string, error) {
	h := sha256.New()
	writeLenPrefixed(h, "stores")
	for _, s := range stores {
		writeLenPrefixed(h, s)
	}
	writeLenPrefixed(h, "files")
	for _, f := range files {
		if err := hashFileState(h, f); err != nil {
			return "", err
		}
	}
	writeLenPrefixed(h, "require-unset")
	for _, envName := range requireUnset {
		writeLenPrefixed(h, envName)
	}
	writeLenPrefixed(h, "cmd")
	for _, arg := range cmdArgs {
		writeLenPrefixed(h, arg)
	}
	return hex.EncodeToString(h.Sum(nil)) + "\n", nil
}

func writeStampAtomic(stampPath, content string) error {
	dir := filepath.Dir(stampPath)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(stampPath)+".*")
	if err != nil {
		return err
	}
	tmpPath := tmp.Name()
	defer os.Remove(tmpPath)
	if _, err := io.WriteString(tmp, content); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Chmod(0o600); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpPath, stampPath)
}

func run(args []string, getenv func(string) string) int {
	fs := flag.NewFlagSet("hm-activation-stamp", flag.ContinueOnError)
	var stampPath, id string
	var prepareOnly bool
	var stores, files, requireUnset stringSlice
	fs.StringVar(&stampPath, "stamp", "", "path to stamp file")
	fs.StringVar(&id, "id", "", "shared command identity for prepare and apply")
	fs.BoolVar(&prepareOnly, "prepare-only", false, "invalidate on miss and run without publishing a receipt")
	fs.Var(&stores, "store", "immutable store path or config value")
	fs.Var(&files, "file", "mutable file or directory to include in fingerprint")
	fs.Var(&requireUnset, "require-unset", "env var that must be empty/unset to allow skipping")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	cmdArgs := fs.Args()
	if stampPath == "" || len(cmdArgs) == 0 {
		fmt.Fprintln(os.Stderr, "hm-activation-stamp: --stamp and command are required")
		return 2
	}
	if prepareOnly && id == "" {
		fmt.Fprintln(os.Stderr, "hm-activation-stamp: --prepare-only requires --id")
		return 2
	}
	identity := cmdArgs
	if id != "" {
		identity = []string{"shared-id", id}
	}

	canSkip := true
	for _, name := range requireUnset {
		if getenv(name) != "" {
			canSkip = false
			break
		}
	}

	if canSkip {
		fp, err := computeFingerprint(stores, files, requireUnset, identity)
		if err == nil {
			if existing, err := os.ReadFile(stampPath); err == nil && string(existing) == fp {
				return 0
			}
		}
	}
	if err := os.Remove(stampPath); err != nil && !errors.Is(err, os.ErrNotExist) {
		fmt.Fprintf(os.Stderr, "hm-activation-stamp: cannot invalidate receipt: %v\n", err)
		return 1
	}

	cmd := exec.Command(cmdArgs[0], cmdArgs[1:]...)
	cmd.Stdin = os.Stdin
	cmd.Stdout = os.Stdout
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		var exitErr *exec.ExitError
		if errors.As(err, &exitErr) {
			return exitErr.ExitCode()
		}
		fmt.Fprintf(os.Stderr, "hm-activation-stamp: %v\n", err)
		return 1
	}

	if !canSkip || prepareOnly {
		return 0
	}
	if postFP, err := computeFingerprint(stores, files, requireUnset, identity); err == nil {
		if err := writeStampAtomic(stampPath, postFP); err != nil {
			fmt.Fprintf(os.Stderr, "hm-activation-stamp: warning: failed to write %s: %v\n", stampPath, err)
		}
	}
	return 0
}

func main() {
	os.Exit(run(os.Args[1:], os.Getenv))
}
