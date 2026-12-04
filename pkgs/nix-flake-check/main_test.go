package main

import (
	"slices"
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
