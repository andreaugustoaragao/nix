// Command pi-elevate-askpass is a one-shot SUDO_ASKPASS helper invoked by
// `/run/wrappers/bin/sudo -k -A -p pi-elevate:<32-hex-id>`.
//
// It never accepts or persists passwords via argv, environment variables, or
// disk files. It verifies ownership and strict permissions on the ephemeral
// session directory in XDG_RUNTIME_DIR, authenticates to the local AF_UNIX
// socket with a 256-bit nonce, writes the one-shot secret to stdout for sudo,
// and zeroes all sensitive byte slices before exiting.
package main

import (
	"bytes"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"time"
)

const (
	promptPrefix   = "pi-elevate:"
	sessionIDHex   = 16
	nonceHexLen    = 64
	maxPasswordLen = 4096
	socketTimeout  = 3 * time.Second
)

func isLowerHex(s string, exactLen int) bool {
	if len(s) != exactLen {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

func zeroBytes(b []byte) {
	for i := range b {
		b[i] = 0
	}
}

func parseSessionID(prompt string) (string, error) {
	// sudo may append whitespace or keep the exact prompt passed to -p.
	trimmed := strings.TrimSpace(prompt)
	if !strings.HasPrefix(trimmed, promptPrefix) {
		return "", errors.New("invalid prompt prefix")
	}
	id := trimmed[len(promptPrefix):]
	if !isLowerHex(id, sessionIDHex) {
		return "", errors.New("invalid session id")
	}
	return id, nil
}

func runtimeBaseDir() string {
	if dir := os.Getenv("XDG_RUNTIME_DIR"); dir != "" {
		return dir
	}
	candidate := filepath.Join("/run/user", strconv.Itoa(os.Getuid()))
	if info, err := os.Lstat(candidate); err == nil && info.IsDir() {
		if st, ok := info.Sys().(*syscall.Stat_t); ok && st.Uid == uint32(os.Getuid()) {
			return candidate
		}
	}
	return os.TempDir()
}

func verifyOwned(path string, wantType os.FileMode, wantPerm os.FileMode) error {
	info, err := os.Lstat(path)
	if err != nil {
		return err
	}
	if info.Mode()&os.ModeSymlink != 0 {
		return errors.New("symlink not allowed")
	}
	if info.Mode()&os.ModeType != wantType {
		return errors.New("unexpected file type")
	}
	if info.Mode().Perm() != wantPerm {
		return fmt.Errorf("unexpected permissions %04o", info.Mode().Perm())
	}
	st, ok := info.Sys().(*syscall.Stat_t)
	if !ok || st.Uid != uint32(os.Getuid()) {
		return errors.New("owner mismatch")
	}
	return nil
}

func run(args []string, stdout io.Writer) error {
	if len(args) < 2 {
		return errors.New("missing prompt argument")
	}
	id, err := parseSessionID(args[1])
	if err != nil {
		return err
	}

	sessionDir := filepath.Join(runtimeBaseDir(), "pi-e-"+id)
	if err := verifyOwned(sessionDir, os.ModeDir, 0o700); err != nil {
		return fmt.Errorf("session dir: %w", err)
	}

	noncePath := filepath.Join(sessionDir, "n")
	if err := verifyOwned(noncePath, 0, 0o600); err != nil {
		return fmt.Errorf("nonce file: %w", err)
	}
	rawNonce, err := os.ReadFile(noncePath)
	if err != nil {
		return err
	}
	defer zeroBytes(rawNonce)

	nonce := string(bytes.TrimSpace(rawNonce))
	if !isLowerHex(nonce, nonceHexLen) {
		return errors.New("invalid nonce")
	}

	sockPath := filepath.Join(sessionDir, "s")
	if err := verifyOwned(sockPath, os.ModeSocket, 0o600); err != nil {
		return fmt.Errorf("socket: %w", err)
	}

	conn, err := net.DialTimeout("unix", sockPath, socketTimeout)
	if err != nil {
		return err
	}
	defer conn.Close()

	_ = conn.SetDeadline(time.Now().Add(socketTimeout))
	if _, err := conn.Write([]byte(nonce + "\n")); err != nil {
		return err
	}

	pw, err := io.ReadAll(io.LimitReader(conn, maxPasswordLen+1))
	if err != nil {
		return err
	}
	defer zeroBytes(pw)

	if len(pw) == 0 || len(pw) > maxPasswordLen {
		return errors.New("no secret returned")
	}
	if bytes.ContainsAny(pw, "\r\n\x00") {
		return errors.New("invalid secret bytes")
	}

	if _, err := stdout.Write(pw); err != nil {
		return err
	}
	_, err = stdout.Write([]byte{'\n'})
	return err
}

func main() {
	if err := run(os.Args, os.Stdout); err != nil {
		os.Exit(1)
	}
}
