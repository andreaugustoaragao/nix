package main

import (
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"
)

const (
	sourceName        = "fulcrum-desktop-source"
	fulcrumGitHubRepo = "andrearagao/fulcrum"
	fulcrumSSHURL     = "ssh://git@github-work/andrearagao/fulcrum.git"
)

type sourcePin struct {
	Revision string `json:"revision"`
	Hash     string `json:"hash"`
}

type archiveFetcher struct {
	name  string
	fetch func(revision, archivePath string) error
}

func fetchFulcrumArchiveWithFallbacks(revision, archivePath string, fetchers []archiveFetcher, log io.Writer) error {
	if len(fetchers) == 0 {
		return fmt.Errorf("no archive fetchers configured")
	}
	var errs []string
	for i, fetcher := range fetchers {
		if err := fetcher.fetch(revision, archivePath); err == nil {
			return nil
		} else {
			_ = os.Remove(archivePath)
			errs = append(errs, fmt.Sprintf("%s: %v", fetcher.name, err))
			if i+1 < len(fetchers) && log != nil {
				fmt.Fprintf(log, "%s failed (%v); falling back to %s.\n", fetcher.name, err, fetchers[i+1].name)
			}
		}
	}
	return fmt.Errorf("fetch Fulcrum Desktop archive (%s)", strings.Join(errs, "; "))
}

func fetchFulcrumArchiveViaGH(revision, archivePath string) error {
	archive, err := os.Create(archivePath)
	if err != nil {
		return err
	}
	cmd := exec.Command("gh", "api", "--hostname", "github.com", "repos/"+fulcrumGitHubRepo+"/tarball/"+revision)
	cmd.Stdout, cmd.Stderr = archive, os.Stderr
	fetchErr := cmd.Run()
	closeErr := archive.Close()
	if fetchErr != nil {
		return fmt.Errorf("fetch via signed-in GitHub CLI: %w", fetchErr)
	}
	return closeErr
}

func fetchFulcrumArchiveViaSSH(revision, archivePath string) error {
	repoDir, err := os.MkdirTemp("", "fulcrum-desktop-git-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(repoDir)

	initCmd := exec.Command("git", "init", "-q", repoDir)
	initCmd.Stderr = os.Stderr
	if err := initCmd.Run(); err != nil {
		return fmt.Errorf("init temp git repo: %w", err)
	}

	fetchCmd := exec.Command("git", "-C", repoDir, "fetch", "--depth", "1", fulcrumSSHURL, revision)
	fetchCmd.Stderr = os.Stderr
	if err := fetchCmd.Run(); err != nil {
		return fmt.Errorf("git fetch %s: %w", fulcrumSSHURL, err)
	}

	archiveCmd := exec.Command(
		"git", "-C", repoDir,
		"archive", "--format=tar.gz", "--prefix="+sourceName+"/", "-o", archivePath, "FETCH_HEAD",
	)
	archiveCmd.Stderr = os.Stderr
	if err := archiveCmd.Run(); err != nil {
		return fmt.Errorf("git archive FETCH_HEAD: %w", err)
	}
	return nil
}

func defaultFulcrumFetchers() []archiveFetcher {
	return []archiveFetcher{
		{name: "gh CLI", fetch: fetchFulcrumArchiveViaGH},
		{name: "github-work SSH", fetch: fetchFulcrumArchiveViaSSH},
	}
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

	tmpDir, err := os.MkdirTemp("", "fulcrum-desktop-archive-*")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmpDir)
	archivePath := filepath.Join(tmpDir, sourceName+".tar.gz")

	fmt.Fprintln(os.Stderr, "Fetching the pinned Fulcrum Desktop archive.")
	if err := fetchFulcrumArchiveWithFallbacks(pin.Revision, archivePath, defaultFulcrumFetchers(), os.Stderr); err != nil {
		return err
	}

	archiveURL := (&url.URL{Scheme: "file", Path: archivePath}).String()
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
