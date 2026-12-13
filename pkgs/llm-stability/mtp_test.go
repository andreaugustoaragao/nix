package main

import (
	"slices"
	"strings"
	"testing"
)

func TestDraftSettings(t *testing.T) {
	original := strings.Fields("--spec-type draft-mtp --spec-draft-n-max 2 --ctx-size 262144")
	for _, tc := range []struct {
		d           int
		kind, limit string
	}{{0, "none", "2"}, {1, "draft-mtp", "1"}, {2, "draft-mtp", "2"}, {6, "draft-mtp", "6"}, {8, "draft-mtp", "8"}} {
		args := slices.Clone(original)
		if err := setDraft(args, tc.d); err != nil {
			t.Fatal(err)
		}
		want := slices.Clone(original)
		want[1], want[3] = tc.kind, tc.limit
		if !slices.Equal(args, want) {
			t.Fatal(args)
		}
	}
	for _, d := range []int{-2, -1, 9} {
		if setDraft(original, d) == nil {
			t.Error("invalid draft depth", d)
		}
	}
	for _, args := range [][]string{nil, original[:3], original[2:], strings.Fields("--spec-type none --spec-draft-n-max 2")} {
		if setDraft(args, 4) == nil {
			t.Error("unexpected installed settings", args)
		}
	}
}

func TestDraftStats(t *testing.T) {
	if verifyDraftStats(0, 0, 0, 10) != nil || verifyDraftStats(1, 12, 5, 10) != nil {
		t.Fatal("valid counters rejected")
	}
	if verifyDraftStats(0, 1, 0, 10) == nil || verifyDraftStats(2, 0, 0, 10) == nil || verifyDraftStats(3, 1, 2, 10) == nil || verifyDraftStats(0, 0, 0, 0) == nil {
		t.Fatal("bad counters accepted")
	}
}

func TestTuningProfiles(t *testing.T) {
	args := strings.Fields("--tensor-split 92,8 --spec-type draft-mtp --spec-draft-n-max 2 --ctx-size 262144")
	for name, want := range map[string]string{
		"control": "92,8 2048 512", "primary": "95,5 2048 512", "balanced": "84,16 2048 512",
		"small": "92,8 1024 512", "large": "92,8 4096 512", "micro": "92,8 2048 256", "wide": "92,8 2048 1024",
		"combined": "95,5 2048 1024",
	} {
		o := options{mtpTrial: true, draft: 2, profile: name}
		got, err := o.tune(slices.Clone(args))
		if err != nil {
			t.Fatal(err)
		}
		if !slices.Equal(got[2:8], args[2:8]) || strings.Join([]string{got[1], got[9], got[11]}, " ") != want {
			t.Fatal(name, got)
		}
	}
	for _, o := range []options{{mtpTrial: true, draft: 2, profile: "feedback"}, {profile: "control"}, {mtpTrial: true, draft: 2, profile: "unknown"}, {mtpTrial: true, draft: 1, profile: "large"}} {
		if _, err := o.tune(slices.Clone(args)); err == nil {
			t.Error(o)
		}
	}
}
