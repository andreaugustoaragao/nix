package main

import (
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"regexp"
	"strings"
)

const sourceName = "fulcrum-desktop-source"

type sourcePin struct {
	Revision string `json:"revision"`
	Hash     string `json:"hash"`
}

func prepareFulcrumSource() error {
	data, err := os.ReadFile("home/desktop/fulcrum-source.json")
	if err != nil {
		return err
	}
	var pin sourcePin
	if err := json.Unmarshal(data, &pin); err != nil {
		return err
	}
	if !regexp.MustCompile(`^[0-9a-f]{40}$`).MatchString(pin.Revision) || pin.Hash == "" {
		return fmt.Errorf("invalid Fulcrum Desktop source pin")
	}

	cmd := exec.Command("nix-store", "--print-fixed-path", "--recursive", "sha256", pin.Hash, sourceName)
	cmd.Stderr = os.Stderr
	output, err := cmd.Output()
	if err != nil {
		return fmt.Errorf("resolve Fulcrum Desktop store path: %w", err)
	}
	storePath := strings.TrimSpace(string(output))
	if exec.Command("nix-store", "--check-validity", storePath).Run() == nil {
		return nil
	}

	archive, err := os.CreateTemp("", "fulcrum-desktop-*.tar.gz")
	if err != nil {
		return err
	}
	defer os.Remove(archive.Name())

	fmt.Fprintln(os.Stderr, "Fetching the pinned Fulcrum Desktop archive through GitHub.")
	cmd = exec.Command("gh", "api", "--hostname", "github.com", "repos/andrearagao/fulcrum/tarball/"+pin.Revision)
	cmd.Stdout, cmd.Stderr = archive, os.Stderr
	fetchErr := cmd.Run()
	closeErr := archive.Close()
	if fetchErr != nil {
		return fmt.Errorf("fetch Fulcrum Desktop archive with the signed-in GitHub CLI: %w", fetchErr)
	}
	if closeErr != nil {
		return closeErr
	}

	archiveURL := (&url.URL{Scheme: "file", Path: archive.Name()}).String()
	cmd = exec.Command("nix-prefetch-url", "--unpack", "--name", sourceName, archiveURL, pin.Hash)
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("verify Fulcrum Desktop archive against the pinned hash: %w", err)
	}
	return nil
}

func buildFlakeCheckArgs(args []string) []string {
	buildChecks := false
	forwarded := make([]string, 0, len(args))
	for _, arg := range args {
		if arg == "--build" {
			buildChecks = true
			continue
		}
		forwarded = append(forwarded, arg)
	}
	nixArgs := []string{"flake", "check"}
	if !buildChecks {
		nixArgs = append(nixArgs, "--no-build")
	}
	nixArgs = append(nixArgs, "--no-write-lock-file")
	return append(nixArgs, forwarded...)
}

func check(args []string) error {
	if _, err := os.Stat("flake.nix"); err != nil {
		return fmt.Errorf("run from the Nix repository root: %w", err)
	}
	cmd := exec.Command("nix-store", "--add", "secrets/ssh_host_keys")
	cmd.Stderr = os.Stderr
	if err := cmd.Run(); err != nil {
		return fmt.Errorf("add public SSH host keys to the Nix store: %w", err)
	}
	if err := prepareFulcrumSource(); err != nil {
		return err
	}

	cmd = exec.Command("nix", buildFlakeCheckArgs(args)...)
	cmd.Stdin, cmd.Stdout, cmd.Stderr = os.Stdin, os.Stdout, os.Stderr
	return cmd.Run()
}

func main() {
	if err := check(os.Args[1:]); err != nil {
		fmt.Fprintln(os.Stderr, "nix-flake-check:", err)
		os.Exit(1)
	}
}
