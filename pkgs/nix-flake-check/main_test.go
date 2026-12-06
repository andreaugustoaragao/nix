package main

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestBuildFlakeCheckArgsDefaultUsesNoBuild(t *testing.T) {
	got := buildFlakeCheckArgs([]string{"--all-systems"})
	want := []string{"flake", "check", "--no-build", "--no-write-lock-file", "--all-systems"}
	if !slices.Equal(got, want) {
		t.Fatalf("expected %v, got %v", want, got)
	}
}

func TestBuildFlakeCheckArgsBuildFlagOmitsNoBuildAndStripsSelf(t *testing.T) {
	got := buildFlakeCheckArgs([]string{"--build", "--keep-going"})
	want := []string{"flake", "check", "--no-write-lock-file", "--keep-going"}
	if !slices.Equal(got, want) {
		t.Fatalf("expected %v, got %v", want, got)
	}
}

func TestFetchFulcrumArchiveWithFallbacksPrimarySucceeds(t *testing.T) {
	archivePath := filepath.Join(t.TempDir(), "archive.tar.gz")
	secondCalled := false
	var log bytes.Buffer

	err := fetchFulcrumArchiveWithFallbacks("abc123", archivePath, []archiveFetcher{
		{
			name: "gh CLI",
			fetch: func(_, path string) error {
				return os.WriteFile(path, []byte("tarball"), 0o600)
			},
		},
		{
			name: "github-work SSH",
			fetch: func(_, _ string) error {
				secondCalled = true
				return nil
			},
		},
	}, &log)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if secondCalled {
		t.Fatalf("expected fallback not to run when primary fetcher succeeds")
	}
	if log.Len() != 0 {
		t.Fatalf("expected no fallback log output, got %q", log.String())
	}
}

func TestFetchFulcrumArchiveWithFallbacksCleansPartialAndFallsBack(t *testing.T) {
	archivePath := filepath.Join(t.TempDir(), "archive.tar.gz")
	var log bytes.Buffer

	err := fetchFulcrumArchiveWithFallbacks("abc123", archivePath, []archiveFetcher{
		{
			name: "gh CLI",
			fetch: func(_, path string) error {
				if err := os.WriteFile(path, []byte(`{"message":"Not Found"}`), 0o600); err != nil {
					return err
				}
				return errors.New("HTTP 404")
			},
		},
		{
			name: "github-work SSH",
			fetch: func(_, path string) error {
				if _, statErr := os.Stat(path); !errors.Is(statErr, os.ErrNotExist) {
					t.Fatalf("expected partial archive %q to be removed before fallback, stat err=%v", path, statErr)
				}
				return os.WriteFile(path, []byte("clean-archive"), 0o600)
			},
		},
	}, &log)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	got, readErr := os.ReadFile(archivePath)
	if readErr != nil {
		t.Fatalf("read fallback archive: %v", readErr)
	}
	if string(got) != "clean-archive" {
		t.Fatalf("expected fallback archive contents, got %q", string(got))
	}
	if !strings.Contains(log.String(), "gh CLI failed") || !strings.Contains(log.String(), "github-work SSH") {
		t.Fatalf("expected fallback log notice, got %q", log.String())
	}
}

func TestFetchFulcrumArchiveWithFallbacksAllFailReportsEveryCause(t *testing.T) {
	archivePath := filepath.Join(t.TempDir(), "archive.tar.gz")
	var log bytes.Buffer

	err := fetchFulcrumArchiveWithFallbacks("abc123", archivePath, []archiveFetcher{
		{name: "gh CLI", fetch: func(_, _ string) error { return errors.New("HTTP 404") }},
		{name: "github-work SSH", fetch: func(_, _ string) error { return errors.New("permission denied") }},
	}, &log)
	if err == nil {
		t.Fatalf("expected error when all fetchers fail")
	}
	msg := err.Error()
	for _, want := range []string{"gh CLI", "HTTP 404", "github-work SSH", "permission denied"} {
		if !strings.Contains(msg, want) {
			t.Fatalf("expected combined error %q to contain %q", msg, want)
		}
	}
}
