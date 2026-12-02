package main

import (
	"testing"

	"faragao.net/netwatch/internal/model"
)

func TestHasActionableDigestItems(t *testing.T) {
	routineState := model.State{
		Findings: map[string]*model.TrackedFinding{
			"pkgaudit:zstd:CVE-2026-1": {
				Finding: model.Finding{
					ID:       "pkgaudit:zstd:CVE-2026-1",
					Severity: model.SeverityDigest,
				},
				Status: model.StatusOpen,
			},
			"fleet:update:maui": {
				Finding: model.Finding{
					ID:                "fleet:update:maui",
					Severity:          model.SeverityDigest,
					RecommendedTiming: "Applied by scheduled nix flake-update / auto-upgrade cycle",
				},
				Status: model.StatusOpen,
			},
		},
	}
	routineDigest := []model.TrackedFinding{
		*routineState.Findings["pkgaudit:zstd:CVE-2026-1"],
		*routineState.Findings["fleet:update:maui"],
	}
	if hasActionableDigestItems(routineState, routineDigest) {
		t.Fatalf("expected routine NixOS + unpatchable pkgaudit digest items NOT to trigger weekly digest")
	}

	// Open review-due triggers weekly digest.
	withReviewDue := append([]model.TrackedFinding(nil), routineDigest...)
	withReviewDue = append(withReviewDue, model.TrackedFinding{
		Finding: model.Finding{
			ID:       "fleet:review-due:tamatoa",
			Severity: model.SeverityDigest,
		},
		Status: model.StatusOpen,
	})
	if !hasActionableDigestItems(routineState, withReviewDue) {
		t.Fatalf("expected fleet:review-due:* to trigger weekly digest")
	}

	// Firmware pending triggers weekly digest.
	withFirmware := append([]model.TrackedFinding(nil), routineDigest...)
	withFirmware = append(withFirmware, model.TrackedFinding{
		Finding: model.Finding{
			ID:       "firmware:pending:26.7.10->26.7.11",
			Severity: model.SeverityDigest,
		},
		Status: model.StatusOpen,
	})
	if !hasActionableDigestItems(routineState, withFirmware) {
		t.Fatalf("expected firmware:pending:* to trigger weekly digest")
	}

	// Open un-acked daily or urgent finding triggers weekly digest.
	openDailyState := model.State{
		Findings: map[string]*model.TrackedFinding{
			"fleet:update:authentik": {
				Finding: model.Finding{
					ID:       "fleet:update:authentik",
					Severity: model.SeverityDaily,
				},
				Status: model.StatusOpen,
			},
		},
	}
	if !hasActionableDigestItems(openDailyState, routineDigest) {
		t.Fatalf("expected open un-acked daily finding to trigger weekly digest")
	}

	// Acked finding does NOT trigger weekly digest on its own.
	openDailyState.Findings["fleet:update:authentik"].Status = model.StatusAcked
	if hasActionableDigestItems(openDailyState, routineDigest) {
		t.Fatalf("expected acked finding NOT to trigger weekly digest")
	}
}
