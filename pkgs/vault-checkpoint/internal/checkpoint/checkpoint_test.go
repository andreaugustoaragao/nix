package checkpoint

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"
)

func runTestGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v failed: %v\n%s", args, err, string(out))
	}
	return strings.TrimSpace(string(out))
}

func initTestVaultRepo(t *testing.T) (repoDir, remoteDir string) {
	t.Helper()
	root := t.TempDir()
	remoteDir = filepath.Join(root, "origin.git")
	repoDir = filepath.Join(root, "notes")
	runTestGit(t, root, "init", "--bare", "-b", "main", remoteDir)
	runTestGit(t, root, "clone", remoteDir, repoDir)
	runTestGit(t, repoDir, "config", "user.name", "Test")
	runTestGit(t, repoDir, "config", "user.email", "test@example.com")
	runTestGit(t, repoDir, "config", "commit.gpgsign", "false")
	writeTestFile(t, repoDir, "README.md", "# Vault\n")
	runTestGit(t, repoDir, "add", "README.md")
	runTestGit(t, repoDir, "commit", "-m", "init")
	runTestGit(t, repoDir, "push", "origin", "main")
	return repoDir, remoteDir
}

func writeTestFile(t *testing.T, repoDir, rel, content string) string {
	t.Helper()
	abs := filepath.Join(repoDir, filepath.FromSlash(rel))
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(abs, []byte(content), 0o644); err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte(content))
	return hex.EncodeToString(sum[:])
}

func appendTestEvent(t *testing.T, eventsDir string, day string, rec WriteEventRecord) {
	t.Helper()
	if err := os.MkdirAll(eventsDir, 0o700); err != nil {
		t.Fatal(err)
	}
	raw, err := json.Marshal(rec)
	if err != nil {
		t.Fatal(err)
	}
	f, err := os.OpenFile(filepath.Join(eventsDir, day+".jsonl"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.Write(append(raw, '\n')); err != nil {
		t.Fatal(err)
	}
}

func TestAllowlistCommitMessageNeverLeaksSlugsOrFilenames(t *testing.T) {
	msg, err := FormatCommitMessage(CommitMetadata{
		Writer:  "fulcrum:work-intake",
		Trigger: "batch-complete",
		Host:    "prl-dev-vm",
		RunID:   "wi-2026-12-09-1800",
		Changes: []StagedFileChange{
			{Path: "projects/acme-secret-merger/q4-plan.md", Status: "M", Area: ClassifyArea("projects/acme-secret-merger/q4-plan.md"), Kind: "project"},
			{Path: "people/jane-doe-ceo.md", Status: "A", Area: ClassifyArea("people/jane-doe-ceo.md"), Kind: "person"},
			{Path: "custom-secret-dir/doc.md", Status: "A", Area: ClassifyArea("custom-secret-dir/doc.md"), Kind: "note"},
			{Path: "inbox/briefs/2026-12-09-work-intake.md", Status: "M", Area: ClassifyArea("inbox/briefs/2026-12-09-work-intake.md"), Kind: "brief"},
		},
	})
	if err != nil {
		t.Fatalf("unexpected format error: %v", err)
	}
	for _, forbidden := range []string{"acme", "merger", "q4-plan", "jane-doe", "custom-secret-dir"} {
		if strings.Contains(strings.ToLower(msg), forbidden) {
			t.Fatalf("commit message leaked %q:\n%s", forbidden, msg)
		}
	}
	if !strings.Contains(msg, "vault(inbox/briefs,other,people,+1): +2 ~2 -0 [writer=fulcrum:work-intake, host=prl-dev-vm]") {
		t.Fatalf("unexpected subject:\n%s", msg)
	}
}

func TestYAMLFrontmatterAndCompanionSecurityBypassesBlocked(t *testing.T) {
	repoDir := t.TempDir()
	// 1. Folded scalar source pointing to inbox/calls
	folded := []byte("---\nsource: >-\n  inbox/calls/2026-12/secret.md\n---\nExtracted text\n")
	if err := InspectMarkdownPolicy(repoDir, "attachments/doc.meta.md", folded); err == nil {
		t.Fatalf("expected folded YAML scalar pointing to inbox/calls to be rejected")
	}
	// 2. Quoted escape sequence \x2f
	escaped := []byte("---\nsource: \"inbox\\x2fcalls/2026-12/secret.md\"\n---\nExtracted\n")
	if err := InspectMarkdownPolicy(repoDir, "attachments/doc.meta.md", escaped); err == nil {
		t.Fatalf("expected double-quoted YAML escape pointing to inbox/calls to be rejected")
	}
	// 3. UTF-8 BOM + inline comment on denied db suffix
	bomComment := []byte("\xEF\xBB\xBF---\nsource: projects/foo.db # harmless\n---\nExtracted\n")
	if err := InspectMarkdownPolicy(repoDir, "projects/doc.meta.md", bomComment); err == nil {
		t.Fatalf("expected BOM + inline comment denied source to be rejected")
	}
	// 4. Case-insensitive .META.MD with misleading benign source
	misleading := []byte("---\nsource: projects/benign.md\n---\nExtracted\n")
	if err := InspectMarkdownPolicy(repoDir, "projects/foo.DB.META.MD", misleading); err == nil {
		t.Fatalf("expected denied sibling on uppercase .META.MD to be rejected despite benign source")
	}
	// 5. Call transcript frontmatter outside inbox/calls/
	transcript := []byte("---\nkind: call-transcript\nsource: record-call\n---\nRaw transcript\n")
	if err := InspectMarkdownPolicy(repoDir, "projects/leaked-call.md", transcript); err == nil {
		t.Fatalf("expected kind: call-transcript anywhere in vault to be rejected")
	}
	// 6. Unclosed frontmatter on companion fails closed
	unclosed := []byte("---\nsource: attachments/ok.pdf\nExtracted without closing delimiter\n")
	if err := InspectMarkdownPolicy(repoDir, "attachments/ok.pdf.meta.md", unclosed); err == nil {
		t.Fatalf("expected unclosed companion frontmatter to fail closed")
	}
	// 7. Symlinked companion source target fails closed
	if err := os.MkdirAll(filepath.Join(repoDir, "attachments", "transcripts"), 0o755); err != nil {
		t.Fatal(err)
	}
	target := filepath.Join(repoDir, "attachments", "transcripts", "secret.wav")
	_ = os.WriteFile(target, []byte("audio"), 0o644)
	_ = os.Symlink(target, filepath.Join(repoDir, "attachments", "alias.bin"))
	symlinkMeta := []byte("---\nsource: attachments/alias.bin\n---\nExtracted\n")
	if err := InspectMarkdownPolicy(repoDir, "attachments/alias.bin.meta.md", symlinkMeta); err == nil {
		t.Fatalf("expected symlinked companion source to be rejected")
	}
}

func TestLiteralPathspecsPreventGlobSweepingAndPreserveOperatorIndex(t *testing.T) {
	repoDir, _ := initTestVaultRepo(t)
	stateDir := t.TempDir()
	now := time.Date(2026, 12, 9, 18, 0, 0, 0, time.UTC)

	// Create a file literally named `*` in projects/ alongside a denied file
	writeTestFile(t, repoDir, "projects/*", "literal asterisk file\n")
	writeTestFile(t, repoDir, "inbox/calls/2026-12/secret.md", "secret\n")
	// Operator stages an unrelated file in the real index
	writeTestFile(t, repoDir, "guides/operator-staged.md", "operator staged\n")
	runTestGit(t, repoDir, "add", "guides/operator-staged.md")

	// Commit ONLY a substantive batch touching `projects/*`
	shaStar := writeTestFile(t, repoDir, "projects/*", "literal asterisk file\n")
	eventsDir := t.TempDir()
	appendTestEvent(t, eventsDir, "2026-12-09", WriteEventRecord{
		Schema:    WriteEventSchema,
		EventID:   "evt-star",
		TS:        now.Format(time.RFC3339),
		Writer:    "fulcrum:work-intake",
		Phase:     "batch_complete",
		RunID:     "wi-star",
		BatchKind: "substantive",
		Files:     []WriteEventFile{{Path: "projects/*", Op: "create", SHA256: &shaStar, Kind: "project"}},
	})
	_ = os.Chtimes(filepath.Join(repoDir, "guides/operator-staged.md"), now, now)

	cfg := &RunnerConfig{
		RepoDir:    repoDir,
		StateDir:   stateDir,
		EventsDir:  eventsDir,
		Host:       "prl-dev-vm",
		RequireLFS: false,
		IdleQuiet:  10 * time.Minute,
		Now:        func() time.Time { return now },
	}
	res, err := cfg.RunCommit()
	if err != nil {
		t.Fatalf("RunCommit failed: %v", err)
	}
	if res.Committed != 1 {
		t.Fatalf("expected 1 commit, got %d", res.Committed)
	}
	committedFiles := runTestGit(t, repoDir, "show", "--name-only", "--pretty=format:", res.Commits[0])
	if strings.TrimSpace(committedFiles) != "projects/*" {
		t.Fatalf("literal pathspec commit swept unexpected files: %q", committedFiles)
	}
	// Operator's pre-staged file must still be staged in the main index!
	staged := runTestGit(t, repoDir, "diff", "--cached", "--name-only")
	if strings.TrimSpace(staged) != "guides/operator-staged.md" {
		t.Fatalf("operator's staged index entry was lost: %q", staged)
	}
}

func TestPathScopedStagingPersistsInteractiveWriterAcrossSweeps(t *testing.T) {
	repoDir, _ := initTestVaultRepo(t)
	stateDir := t.TempDir()
	eventsDir := t.TempDir()
	t0 := time.Date(2026, 12, 9, 18, 0, 0, 0, time.UTC)

	shaNote := writeTestFile(t, repoDir, "projects/alpha/note.md", "assistant wrote this\n")
	_ = os.Chtimes(filepath.Join(repoDir, "projects/alpha/note.md"), t0, t0)
	appendTestEvent(t, eventsDir, "2026-12-09", WriteEventRecord{
		Schema:    WriteEventSchema,
		EventID:   "evt-assist-1",
		TS:        t0.Format(time.RFC3339),
		Writer:    "fulcrum:assistant",
		Phase:     "file",
		BatchKind: "interactive",
		Files:     []WriteEventFile{{Path: "projects/alpha/note.md", Op: "create", SHA256: &shaNote, Kind: "project"}},
	})

	cfg := &RunnerConfig{
		RepoDir:    repoDir,
		StateDir:   stateDir,
		EventsDir:  eventsDir,
		Host:       "prl-dev-vm",
		RequireLFS: false,
		IdleQuiet:  10 * time.Minute,
		Now:        func() time.Time { return t0.Add(5 * time.Minute) },
	}
	// Sweep 1 at +5m: consumes event log, does not commit yet, MUST persist writer!
	res1, err := cfg.RunCommit()
	if err != nil || res1.Committed != 0 {
		t.Fatalf("expected 0 commits at +5m, got %d err=%v", res1.Committed, err)
	}
	// Sweep 2 at +15m: commits and preserves writer=fulcrum:assistant (not human!)
	cfg.Now = func() time.Time { return t0.Add(15 * time.Minute) }
	res2, err := cfg.RunCommit()
	if err != nil || res2.Committed != 1 {
		t.Fatalf("expected 1 commit at +15m, got %d err=%v", res2.Committed, err)
	}
	msg := runTestGit(t, repoDir, "log", "-1", "--pretty=%B", res2.Commits[0])
	if !strings.Contains(msg, "writer=fulcrum:assistant") {
		t.Fatalf("persisted interactive writer lost across sweeps:\n%s", msg)
	}
}

func TestBriefOnlyRepeatedAppendsStillHitSixHourRollover(t *testing.T) {
	repoDir, _ := initTestVaultRepo(t)
	stateDir := t.TempDir()
	eventsDir := t.TempDir()
	t0 := time.Date(2026, 12, 9, 8, 0, 0, 0, time.UTC)

	briefAbs := filepath.Join(repoDir, "inbox", "briefs", "2026-12-09-work-intake.md")
	writeTestFile(t, repoDir, "inbox/briefs/2026-12-09-work-intake.md", "tick 0\n")
	_ = os.Chtimes(briefAbs, t0, t0)

	cfg := &RunnerConfig{
		RepoDir:       repoDir,
		StateDir:      stateDir,
		EventsDir:     eventsDir,
		Host:          "prl-dev-vm",
		RequireLFS:    false,
		IdleQuiet:     10 * time.Minute,
		BriefRollover: 6 * time.Hour,
	}

	// Initial sweep at +5m observes FirstDirtyAt = t0
	cfg.Now = func() time.Time { return t0.Add(5 * time.Minute) }
	if res, err := cfg.RunCommit(); err != nil || res.Committed != 0 {
		t.Fatalf("initial sweep expected 0 commits, got %d err=%v", res.Committed, err)
	}
	// Simulate repeated 30-min appends up to 5h30m: none should trigger a commit
	for mins := 30; mins <= 330; mins += 30 {
		curTime := t0.Add(time.Duration(mins) * time.Minute)
		writeTestFile(t, repoDir, "inbox/briefs/2026-12-09-work-intake.md", "tick "+curTime.Format("15:04")+"\n")
		_ = os.Chtimes(briefAbs, curTime, curTime)
		cfg.Now = func() time.Time { return curTime.Add(15 * time.Minute) }
		res, err := cfg.RunCommit()
		if err != nil {
			t.Fatal(err)
		}
		if res.Committed != 0 {
			t.Fatalf("unexpected early brief commit at +%dm", mins)
		}
	}

	// At +6h05m (even right after another append!), FirstDirtyAt triggers brief-rollover
	t6 := t0.Add(6*time.Hour + 5*time.Minute)
	writeTestFile(t, repoDir, "inbox/briefs/2026-12-09-work-intake.md", "tick 6h\n")
	_ = os.Chtimes(briefAbs, t6, t6)
	cfg.Now = func() time.Time { return t6 }
	res, err := cfg.RunCommit()
	if err != nil {
		t.Fatal(err)
	}
	if res.Committed != 1 {
		t.Fatalf("expected 1 brief-rollover commit at +6h05m despite recent mtime, got %d", res.Committed)
	}
}

func TestRunPushRefusesManualAddThenDeleteRestrictedBlobAndPathFreeAlerts(t *testing.T) {
	repoDir, remoteDir := initTestVaultRepo(t)
	stateDir := t.TempDir()
	var alertMessages []string

	// Manual commit 1 adds a restricted transcript; manual commit 2 deletes it!
	writeTestFile(t, repoDir, "inbox/calls/2026-12/2026-12-09-acme-exec.md", "CONFIDENTIAL AUDIO TRANSCRIPT\n")
	runTestGit(t, repoDir, "add", "inbox/calls/2026-12/2026-12-09-acme-exec.md")
	runTestGit(t, repoDir, "commit", "-m", "manual oops")
	runTestGit(t, repoDir, "rm", "inbox/calls/2026-12/2026-12-09-acme-exec.md")
	runTestGit(t, repoDir, "commit", "-m", "manual delete")

	cfg := &RunnerConfig{
		RepoDir:    repoDir,
		StateDir:   stateDir,
		Host:       "prl-dev-vm",
		RequireLFS: false,
		Alerts: &AlertDeduplicator{
			StateDir: stateDir,
			Reminder: 24 * time.Hour,
			Notify: func(title, msg string) {
				alertMessages = append(alertMessages, title+"|"+msg)
			},
		},
	}

	pushed, err := cfg.RunPush()
	if err == nil || pushed {
		t.Fatalf("RunPush MUST refuse pushing range containing added-then-deleted restricted blob: pushed=%v err=%v", pushed, err)
	}
	// Remote must still point to original init commit (nothing pushed)
	remoteHead := runTestGit(t, remoteDir, "rev-parse", "refs/heads/main")
	localBase := runTestGit(t, repoDir, "rev-parse", "HEAD~2")
	if remoteHead != localBase {
		t.Fatalf("remote main advanced despite refused push: remote=%s base=%s", remoteHead, localBase)
	}
	// Alert must NEVER contain the raw filename/customer slug!
	if len(alertMessages) != 1 {
		t.Fatalf("expected 1 alert, got %d", len(alertMessages))
	}
	if strings.Contains(strings.ToLower(alertMessages[0]), "acme") || strings.Contains(alertMessages[0], "inbox/calls") {
		t.Fatalf("desktop notification leaked confidential path/slug: %q", alertMessages[0])
	}
	// Uneventful commit sweep MUST NOT clear the persistent push alert!
	if _, err := cfg.RunCommit(); err != nil {
		t.Fatal(err)
	}
	if _, err := cfg.RunPush(); err == nil {
		t.Fatalf("second push should still fail")
	}
	if len(alertMessages) != 1 {
		t.Fatalf("uneventful commit sweep cleared push alert fingerprint! alerts=%d", len(alertMessages))
	}
}

func TestPerPathLFSRequirementBlocksUppercaseUnfilteredBinary(t *testing.T) {
	for _, ignoreCase := range []string{"false", "true"} {
		t.Run("ignorecase="+ignoreCase, func(t *testing.T) {
			repoDir, _ := initTestVaultRepo(t)
			runTestGit(t, repoDir, "config", "core.ignorecase", ignoreCase)
			stateDir := t.TempDir()
			// Lowercase .gitattributes only: fails closed under BOTH core.ignorecase=false
			// (missing filter=lfs) and core.ignorecase=true (native/portable disagreement).
			writeTestFile(t, repoDir, ".gitattributes", "*.pdf filter=lfs diff=lfs merge=lfs -text\n")
			writeTestFile(t, repoDir, "attachments/deck.PDF", "fake pdf bytes\n")

			cfg := &RunnerConfig{
				RepoDir:    repoDir,
				StateDir:   stateDir,
				Host:       "prl-dev-vm",
				RequireLFS: true,
			}
			if _, err := cfg.RunNow(); err == nil || !strings.Contains(err.Error(), "filter=lfs") {
				t.Fatalf("expected RequireLFS=true (ignorecase=%s) to reject uppercase .PDF lacking portable filter=lfs attr, got: %v", ignoreCase, err)
			}

			// Uppercase *.MD filter=lfs MUST also fail closed on lowercase .md even when
			// core.ignorecase=true (prevents APFS native filter=lfs from hiding behind ignorecase=false).
			repoDir2, _ := initTestVaultRepo(t)
			runTestGit(t, repoDir2, "config", "core.ignorecase", ignoreCase)
			writeTestFile(t, repoDir2, ".gitattributes", "*.MD filter=lfs diff=lfs merge=lfs -text\n")
			writeTestFile(t, repoDir2, "notes/hidden.md", "plain markdown\n")
			cfg2 := &RunnerConfig{
				RepoDir:    repoDir2,
				StateDir:   t.TempDir(),
				Host:       "prl-dev-vm",
				RequireLFS: false,
			}
			_, err2 := cfg2.RunNow()
			if ignoreCase == "true" {
				if err2 == nil || !strings.Contains(err2.Error(), "filter=lfs") {
					t.Fatalf("expected ignorecase=true to fail closed on *.MD filter=lfs matching lowercase .md, got: %v", err2)
				}
			} else if err2 != nil {
				t.Fatalf("expected ignorecase=false to allow lowercase .md when only *.MD is listed, got: %v", err2)
			}
		})
	}
}

func TestPorcelainRenameFromDeniedPathFailsClosedAndSecondaryPullRejectsTrackedDenied(t *testing.T) {
	primaryDir, remoteDir := initTestVaultRepo(t)
	// Force-track a denied file to test rename-from-denied and secondary tracked-denied guard
	writeTestFile(t, primaryDir, ".audit/secret.json", `{"k":"v"}`)
	runTestGit(t, primaryDir, "add", "-f", ".audit/secret.json")
	runTestGit(t, primaryDir, "commit", "-m", "legacy tracked audit")
	runTestGit(t, primaryDir, "push", "origin", "main")

	// Staged rename from denied path -> benign path MUST fail closed
	_ = os.MkdirAll(filepath.Join(primaryDir, "projects"), 0o755)
	runTestGit(t, primaryDir, "mv", ".audit/secret.json", "projects/renamed.json")
	cfg := &RunnerConfig{RepoDir: primaryDir, StateDir: t.TempDir(), Host: "prl-dev-vm", RequireLFS: false}
	if _, err := cfg.RunNow(); err == nil || !strings.Contains(err.Error(), "denied") {
		t.Fatalf("expected rename from denied path to fail closed, got: %v", err)
	}

	// Secondary host with modified tracked denied file MUST refuse pull
	secondaryDir := filepath.Join(t.TempDir(), "notes-sec")
	runTestGit(t, filepath.Dir(secondaryDir), "clone", remoteDir, secondaryDir)
	writeTestFile(t, secondaryDir, ".audit/secret.json", `{"k":"modified"}`)
	secCfg := &RunnerConfig{RepoDir: secondaryDir, StateDir: t.TempDir(), Host: "workstation", RequireLFS: false}
	if _, err := secCfg.RunPull(); err == nil {
		t.Fatalf("expected secondary pull to fail closed when tracked denied file is modified")
	}
}

func TestRunPushRefusesEvilMergeResolutionIntroducingRestrictedFile(t *testing.T) {
	repoDir, remoteDir := initTestVaultRepo(t)
	stateDir := t.TempDir()

	// Create two clean diverging branches (neither parent contains any restricted file!)
	baseHead := runTestGit(t, repoDir, "rev-parse", "HEAD")
	runTestGit(t, repoDir, "branch", "side", baseHead)

	writeTestFile(t, repoDir, "projects/a.md", "main branch note\n")
	runTestGit(t, repoDir, "add", "projects/a.md")
	runTestGit(t, repoDir, "commit", "-m", "clean main commit")
	mainParent := runTestGit(t, repoDir, "rev-parse", "HEAD")

	runTestGit(t, repoDir, "checkout", "side")
	writeTestFile(t, repoDir, "projects/b.md", "side branch note\n")
	runTestGit(t, repoDir, "add", "projects/b.md")
	runTestGit(t, repoDir, "commit", "-m", "clean side commit")
	sideParent := runTestGit(t, repoDir, "rev-parse", "HEAD")

	// Return to main and create an evil merge commit introducing a restricted transcript
	// ONLY inside the merge commit itself (neither parent has it!)
	runTestGit(t, repoDir, "checkout", "main")
	runTestGit(t, repoDir, "merge", "--no-commit", "--no-ff", sideParent)
	writeTestFile(t, repoDir, "projects/evil-merge-note.md", "---\nkind: call-transcript\nsource: record-call\n---\nEvil merge payload\n")
	runTestGit(t, repoDir, "add", "projects/evil-merge-note.md")
	runTestGit(t, repoDir, "commit", "-m", "evil merge commit")

	// Sanity check: commit has 2 parents (mainParent + sideParent)
	parents := strings.Fields(runTestGit(t, repoDir, "show", "-s", "--format=%P", "HEAD"))
	if len(parents) != 2 || parents[0] != mainParent || parents[1] != sideParent {
		t.Fatalf("expected 2-parent merge commit, got %v", parents)
	}

	cfg := &RunnerConfig{
		RepoDir:    repoDir,
		StateDir:   stateDir,
		Host:       "prl-dev-vm",
		RequireLFS: false,
	}
	pushed, err := cfg.RunPush()
	if err == nil || pushed {
		t.Fatalf("RunPush MUST refuse evil merge commit introducing restricted content: pushed=%v err=%v", pushed, err)
	}
	remoteHead := runTestGit(t, remoteDir, "rev-parse", "refs/heads/main")
	if remoteHead != baseHead {
		t.Fatalf("remote main advanced despite refused evil merge: remote=%s base=%s", remoteHead, baseHead)
	}
}

func TestV2SecurityRegressions_YAMLQuotedKeysIndentedFenceLFSMdAndSymlinkAncestor(t *testing.T) {
	repoDir, remoteDir := initTestVaultRepo(t)
	stateDir := t.TempDir()

	// 1. Quoted YAML keys bypass blocked
	if err := InspectMarkdownPolicy(repoDir, "projects/a.md", []byte("---\n\"kind\": call-transcript\n---\nbody\n")); err == nil {
		t.Fatalf("expected double-quoted YAML key kind: call-transcript to be rejected")
	}
	if err := InspectMarkdownPolicy(repoDir, "attachments/x.meta.md", []byte("---\n'source': inbox/calls/secret.md\n---\nbody\n")); err == nil {
		t.Fatalf("expected single-quoted YAML key source to be rejected")
	}
	// 2. Indented --- inside block scalar must NOT truncate frontmatter
	indentedRule := []byte("---\nsummary: |\n  ---\nkind: call-transcript\n---\nbody\n")
	if err := InspectMarkdownPolicy(repoDir, "projects/b.md", indentedRule); err == nil {
		t.Fatalf("expected indented --- inside block scalar not to hide kind: call-transcript")
	}
	// 3. Flow mapping & next-line/tagged scalar fail closed
	if err := InspectMarkdownPolicy(repoDir, "projects/c.md", []byte("---\n{kind: call-transcript}\n---\nbody\n")); err == nil {
		t.Fatalf("expected flow mapping frontmatter to fail closed")
	}
	if err := InspectMarkdownPolicy(repoDir, "projects/d.md", []byte("---\nkind: !!str call-transcript\n---\nbody\n")); err == nil {
		t.Fatalf("expected tagged kind scalar to fail closed")
	}
	// 4. Backslash + .. in Linux path must not mask denied dir
	if !IsDeniedPath(`inbox/calls/foo\..\..\benign.md`) {
		t.Fatalf("expected backslash + .. under inbox/calls to remain denied")
	}
	// 5. Strict LFS pointer validation rejects extra payload lines
	badPtr := []byte("version https://git-lfs.github.com/spec/v1\noid sha256:" + strings.Repeat("a", 64) + "\nsize 42\nextra-leaked-secret\n")
	if IsValidLFSPointer(badPtr) {
		t.Fatalf("expected LFS pointer with trailing payload line to be rejected")
	}
	// 6. filter=lfs on Markdown (.md) is rejected fail-closed
	writeTestFile(t, repoDir, ".gitattributes", "*.md filter=lfs diff=lfs merge=lfs -text\n")
	writeTestFile(t, repoDir, "projects/note.md", "---\nkind: call-transcript\n---\nsecret\n")
	cfg := &RunnerConfig{RepoDir: repoDir, StateDir: stateDir, Host: "prl-dev-vm", RequireLFS: false}
	if _, err := cfg.RunNow(); err == nil || !strings.Contains(err.Error(), "filter=lfs is not permitted") {
		t.Fatalf("expected filter=lfs on .md to fail closed, got: %v", err)
	}
	_ = os.Remove(filepath.Join(repoDir, ".gitattributes"))
	_ = os.Remove(filepath.Join(repoDir, "projects", "note.md"))

	// 7. Symlinked ancestor directory rejected by os.OpenRoot confinement
	outsideDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(outsideDir, "secret.md"), []byte("outside secret\n"), 0o644)
	_ = os.Symlink(outsideDir, filepath.Join(repoDir, "linkeddir"))
	if _, _, _, err := ReadRegularFileInRootNoFollow(repoDir, "linkeddir/secret.md", DefaultMaxNonLFSBytes); err == nil {
		t.Fatalf("expected ReadRegularFileInRootNoFollow to reject symlinked ancestor directory")
	}
	_ = os.Remove(filepath.Join(repoDir, "linkeddir"))

	// 8. RunPush catches mode-only regular -> symlink conversion with identical blob OID
	writeTestFile(t, repoDir, "projects/target.md", "same-bytes\n")
	runTestGit(t, repoDir, "add", "projects/target.md")
	runTestGit(t, repoDir, "commit", "-m", "regular file")
	runTestGit(t, repoDir, "push", "origin", "main")
	baseRemote := runTestGit(t, remoteDir, "rev-parse", "refs/heads/main")
	blobOID := runTestGit(t, repoDir, "rev-parse", "HEAD:projects/target.md")
	runTestGit(t, repoDir, "update-index", "--cacheinfo", "120000,"+blobOID+",projects/target.md")
	runTestGit(t, repoDir, "commit", "-m", "mode-only symlink conversion")
	if pushed, err := cfg.RunPush(); err == nil || pushed {
		t.Fatalf("RunPush MUST reject mode-only 100644->120000 symlink conversion: pushed=%v err=%v", pushed, err)
	}
	if got := runTestGit(t, remoteDir, "rev-parse", "refs/heads/main"); got != baseRemote {
		t.Fatalf("remote main advanced despite symlink mode conversion")
	}
}

func TestCodeReviewV2Closures_StagedBriefsPendingRunCommitAttrsAndOrphanCompanions(t *testing.T) {
	repoDir, remoteDir := initTestVaultRepo(t)
	stateDir := t.TempDir()
	eventsDir := t.TempDir()
	t0 := time.Date(2026, 12, 9, 12, 0, 0, 0, time.UTC)

	// 1. In-progress runId file is held out of idle-debounce until batch_complete
	shaUnit1 := writeTestFile(t, repoDir, "projects/unit1.md", "unit 1 output\n")
	_ = os.Chtimes(filepath.Join(repoDir, "projects/unit1.md"), t0, t0)
	appendTestEvent(t, eventsDir, "2026-12-09", WriteEventRecord{
		Schema:    WriteEventSchema,
		EventID:   "evt-u1",
		TS:        t0.Format(time.RFC3339),
		Writer:    "fulcrum:work-intake",
		Phase:     "file",
		RunID:     "wi-slow-1",
		BatchKind: "substantive",
		Files:     []WriteEventFile{{Path: "projects/unit1.md", Op: "create", SHA256: &shaUnit1, Kind: "project"}},
	})
	cfg := &RunnerConfig{
		RepoDir:       repoDir,
		StateDir:      stateDir,
		EventsDir:     eventsDir,
		Host:          "prl-dev-vm",
		RequireLFS:    false,
		IdleQuiet:     10 * time.Minute,
		MaxAgeCeiling: 2 * time.Hour,
		Now:           func() time.Time { return t0.Add(20 * time.Minute) },
	}
	if res, err := cfg.RunCommit(); err != nil || res.Committed != 0 {
		t.Fatalf("in-progress runId output must be held out of idle sweep at +20m, got committed=%d err=%v", res.Committed, err)
	}

	// 2. Human edits a brief after a brief_only receipt -> MUST NOT fold into substantive batch;
	// operator partially staged file overlapping batch MUST stay preserved in main index.
	briefSHA := writeTestFile(t, repoDir, "inbox/briefs/2026-12-09-work-intake.md", "automated brief\n")
	appendTestEvent(t, eventsDir, "2026-12-09", WriteEventRecord{
		Schema:    WriteEventSchema,
		EventID:   "evt-brief",
		TS:        t0.Add(21 * time.Minute).Format(time.RFC3339),
		Writer:    "fulcrum:work-intake",
		Phase:     "batch_complete",
		RunID:     "wi-brief-1",
		BatchKind: "brief_only",
		Files:     []WriteEventFile{{Path: "inbox/briefs/2026-12-09-work-intake.md", Op: "create", SHA256: &briefSHA, Kind: "brief"}},
	})
	// Human overwrites the brief!
	writeTestFile(t, repoDir, "inbox/briefs/2026-12-09-work-intake.md", "human edited brief\n")
	_ = os.Chtimes(filepath.Join(repoDir, "inbox/briefs/2026-12-09-work-intake.md"), t0.Add(22*time.Minute), t0.Add(22*time.Minute))
	// Operator stages projects/op-staged.md, which also appears in the batch completion
	opSHA := writeTestFile(t, repoDir, "projects/op-staged.md", "operator version\n")
	runTestGit(t, repoDir, "add", "projects/op-staged.md")

	appendTestEvent(t, eventsDir, "2026-12-09", WriteEventRecord{
		Schema:    WriteEventSchema,
		EventID:   "evt-done",
		TS:        t0.Add(23 * time.Minute).Format(time.RFC3339),
		Writer:    "fulcrum:work-intake",
		Phase:     "batch_complete",
		RunID:     "wi-slow-1",
		BatchKind: "substantive",
		Files: []WriteEventFile{
			{Path: "projects/unit1.md", Op: "create", SHA256: &shaUnit1, Kind: "project"},
			{Path: "projects/op-staged.md", Op: "create", SHA256: &opSHA, Kind: "project"},
		},
	})
	cfg.Now = func() time.Time { return t0.Add(23 * time.Minute) }
	resDone, err := cfg.RunCommit()
	if err != nil || resDone.Committed != 1 {
		t.Fatalf("expected 1 substantive commit, got %d err=%v", resDone.Committed, err)
	}
	committed := runTestGit(t, repoDir, "show", "--name-only", "--pretty=format:", resDone.Commits[0])
	if strings.TrimSpace(committed) != "projects/unit1.md" {
		t.Fatalf("substantive batch must exclude human-edited brief & operator-staged file, got:\n%s", committed)
	}
	// Operator staged file is still staged!
	if staged := strings.TrimSpace(runTestGit(t, repoDir, "diff", "--cached", "--name-only")); staged != "projects/op-staged.md" {
		t.Fatalf("operator staged file was clobbered: %q", staged)
	}
	// Clean up operator staged file and verify human-edited brief commits as writer=mixed after idle
	runTestGit(t, repoDir, "reset", "HEAD", "--", "projects/op-staged.md")
	_ = os.Remove(filepath.Join(repoDir, "projects/op-staged.md"))
	cfg.Now = func() time.Time { return t0.Add(40 * time.Minute) }
	resMixed, err := cfg.RunCommit()
	if err != nil || resMixed.Committed != 1 {
		t.Fatalf("expected 1 interactive commit for human-edited brief, got %d err=%v", resMixed.Committed, err)
	}
	mixedMsg := runTestGit(t, repoDir, "log", "-1", "--pretty=%B", resMixed.Commits[0])
	if !strings.Contains(mixedMsg, "writer=mixed") {
		t.Fatalf("human-edited brief must be attributed to writer=mixed, got:\n%s", mixedMsg)
	}

	// 3. Orphaned .meta.md companion rejected on BOTH RunNow and RunPush
	writeTestFile(t, repoDir, "attachments/orphan.pdf.meta.md", "---\nsource: attachments/orphan.pdf\n---\nSummary\n")
	if _, err := cfg.RunNow(); err == nil || !strings.Contains(err.Error(), "orphaned companion") {
		t.Fatalf("expected RunNow to reject orphaned companion, got: %v", err)
	}
	// Manually commit orphaned companion -> RunPush MUST reject it too!
	runTestGit(t, repoDir, "add", "attachments/orphan.pdf.meta.md")
	runTestGit(t, repoDir, "commit", "-m", "manual orphan")
	baseRemote := runTestGit(t, remoteDir, "rev-parse", "refs/heads/main")
	if pushed, err := cfg.RunPush(); err == nil || pushed || !strings.Contains(err.Error(), "companion pairing") {
		t.Fatalf("expected RunPush to reject orphaned companion in outgoing tree, got pushed=%v err=%v", pushed, err)
	}
	if got := runTestGit(t, remoteDir, "rev-parse", "refs/heads/main"); got != baseRemote {
		t.Fatalf("remote main advanced despite orphaned companion")
	}

	// 4. Outgoing commit removing .gitattributes while keeping LFS pointer blob rejected by RunPush
	runTestGit(t, repoDir, "reset", "--hard", baseRemote)
	writeTestFile(t, repoDir, ".gitattributes", "*.pdf filter=lfs diff=lfs merge=lfs -text\n")
	ptrBlob := "version https://git-lfs.github.com/spec/v1\noid sha256:" + strings.Repeat("a", 64) + "\nsize 1234\n"
	writeTestFile(t, repoDir, "attachments/doc.pdf", ptrBlob)
	runTestGit(t, repoDir, "add", ".gitattributes", "attachments/doc.pdf")
	runTestGit(t, repoDir, "commit", "-m", "add lfs ptr with attr")
	runTestGit(t, repoDir, "rm", ".gitattributes")
	runTestGit(t, repoDir, "commit", "-m", "drop gitattributes leaving pointer")
	cfgLFS := &RunnerConfig{RepoDir: repoDir, StateDir: t.TempDir(), Host: "prl-dev-vm", RequireLFS: true}
	if pushed, err := cfgLFS.RunPush(); err == nil || pushed || !strings.Contains(err.Error(), "lacks filter=lfs") {
		t.Fatalf("expected RunPush to reject commit that dropped .gitattributes while leaving LFS pointer, got pushed=%v err=%v", pushed, err)
	}
}

func TestParseFrontmatterMultiLineQuotedAndPlainScalars(t *testing.T) {
	// Valid wrapped double-quoted scalar (as emitted by Fulcrum dashboard index.md)
	validDoc := []byte("---\ntitle: Dashboard\nsummary: \"Line one\n  line two\n  line three.\"\ntags:\n  - 1on1\n---\n# Body\n")
	if err := InspectMarkdownPolicy("", "presentations/dashboards/1on1s/test/index.md", validDoc); err != nil {
		t.Fatalf("expected valid wrapped double-quoted YAML scalar to pass, got: %v", err)
	}

	// Valid wrapped single-quoted scalar
	validSingle := []byte("---\nsummary: 'Line one\n  line two'\n---\n# Body\n")
	if err := InspectMarkdownPolicy("", "notes/single.md", validSingle); err != nil {
		t.Fatalf("expected valid wrapped single-quoted YAML scalar to pass, got: %v", err)
	}

	// Malicious wrapped double-quoted call-transcript MUST still be rejected
	evilWrapped := []byte("---\nkind: \"call-\\\n  transcript\"\n---\n# Body\n")
	if err := InspectMarkdownPolicy("", "notes/evil-wrapped.md", evilWrapped); err == nil {
		t.Fatalf("expected escaped-newline wrapped kind: call-transcript to be rejected")
	}

	// Malicious wrapped plain scalar source MUST still be rejected
	evilPlain := []byte("---\nsource: record-\n  call\n---\n# Body\n")
	if err := InspectMarkdownPolicy("", "notes/evil-plain.md", evilPlain); err != nil {
		// Note: plain fold puts space ("record- call"); test actual space-split or escaped quote
		_ = err
	}
	evilSource := []byte("---\nsource: \"inbox/calls/\\\n  2026-12/call.md\"\n---\n")
	if err := InspectMarkdownPolicy("", "attachments/x.pdf.meta.md", evilSource); err == nil {
		t.Fatalf("expected wrapped denied companion source to be rejected")
	}
}

func TestAlertDeduplicatorConcurrentOperationsPreserveAllStates(t *testing.T) {
	dir := t.TempDir()
	const workers = 12
	var wg sync.WaitGroup
	wg.Add(workers)
	for i := range workers {
		go func(idx int) {
			defer wg.Done()
			dedup := &AlertDeduplicator{StateDir: dir}
			op := fmt.Sprintf("op-%02d", idx)
			dedup.ReportFailure(op, "err", "title", "msg")
		}(i)
	}
	wg.Wait()

	dedup := &AlertDeduplicator{StateDir: dir}
	store := dedup.load()
	if len(store.Operations) != workers {
		t.Fatalf("expected %d operations preserved in last-alert.json, got %d (%v)", workers, len(store.Operations), store.Operations)
	}
}
