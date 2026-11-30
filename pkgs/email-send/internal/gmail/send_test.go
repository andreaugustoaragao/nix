package gmail

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestAttachmentParsingAndStaging(t *testing.T) {
	dir := t.TempDir()
	src := filepath.Join(dir, "pasted-image-abc.png")
	content := []byte("fake-png-bytes-for-test")
	if err := os.WriteFile(src, content, 0o644); err != nil {
		t.Fatal(err)
	}

	spec1, err := ParseAttachmentSpec(src)
	if err != nil {
		t.Fatalf("ParseAttachmentSpec(plain): %v", err)
	}
	if spec1.DisplayName != "pasted-image-abc.png" {
		t.Fatalf("unexpected display name: %q", spec1.DisplayName)
	}

	spec2, err := ParseAttachmentSpec(src + ":pier-location-change.png")
	if err != nil {
		t.Fatalf("ParseAttachmentSpec(aliased): %v", err)
	}
	if spec2.DisplayName != "pier-location-change.png" {
		t.Fatalf("unexpected aliased display name: %q", spec2.DisplayName)
	}

	if _, err := ParseAttachmentSpec(filepath.Join(dir, "missing.png")); err == nil {
		t.Fatalf("expected error for missing file")
	}

	paths, receipts, cleanup, err := stageAttachments([]AttachmentSpec{spec2, spec2})
	if err != nil {
		t.Fatalf("stageAttachments: %v", err)
	}
	stageDir := filepath.Dir(paths[0])

	sum := sha256.Sum256(content)
	wantHash := hex.EncodeToString(sum[:])

	if len(paths) != 2 || len(receipts) != 2 {
		t.Fatalf("expected 2 staged attachments, got %d / %d", len(paths), len(receipts))
	}
	if receipts[0].Name != "pier-location-change.png" || receipts[1].Name != "pier-location-change-2.png" {
		t.Fatalf("unexpected deduplicated names: %+v", receipts)
	}
	if receipts[0].SHA256 != wantHash || receipts[0].Bytes != int64(len(content)) {
		t.Fatalf("receipt mismatch: %+v", receipts[0])
	}

	cleanup()
	if _, err := os.Stat(stageDir); !os.IsNotExist(err) {
		t.Fatalf("expected stage dir %s to be removed on cleanup", stageDir)
	}
}
func TestVerifyDraftState(t *testing.T) {
	req := SendRequest{
		To:      []string{"ptognini@avaya.com"},
		CC:      []string{"cc@avaya.com"},
		BCC:     []string{"bcc@avaya.com"},
		Subject: "Location change",
		Body:    "Pier,\n\nAs discussed, updated.\n\nAndre",
	}

	// Gmail contenteditable innerText doubles blank lines; normalized body must match.
	okSnap := draftSnapshot{
		Subject: "Location change",
		Body:    "Pier,\n\n\nAs discussed, updated.\n\n\nAndre\n",
		To:      []string{"ptognini@avaya.com"},
		CC:      []string{"cc@avaya.com"},
		BCC:     []string{"bcc@avaya.com"},
		All:     []string{"ptognini@avaya.com", "cc@avaya.com", "bcc@avaya.com"},
	}
	if err := verifyDraftState(req, okSnap); err != nil {
		t.Fatalf("expected valid draft to pass, got %v", err)
	}

	// Truncated body must fail closed.
	badBody := okSnap
	badBody.Body = "Pier,"
	if err := verifyDraftState(req, badBody); err == nil {
		t.Fatalf("expected truncated body to fail verification")
	}

	// Extra unexpected recipient must fail closed.
	extraRecip := okSnap
	extraRecip.To = []string{"ptognini@avaya.com", "leak@external.com"}
	extraRecip.All = []string{"ptognini@avaya.com", "leak@external.com", "cc@avaya.com", "bcc@avaya.com"}
	if err := verifyDraftState(req, extraRecip); err == nil {
		t.Fatalf("expected unexpected recipient to fail verification")
	}

	// Bcc landing in To must fail closed even when total set matches.
	bccLeak := okSnap
	bccLeak.To = []string{"ptognini@avaya.com", "bcc@avaya.com"}
	bccLeak.BCC = nil
	if err := verifyDraftState(req, bccLeak); err == nil {
		t.Fatalf("expected Bcc->To mixup to fail verification")
	}
}

func TestVerifySentMessage(t *testing.T) {
	req := SendRequest{
		To:      []string{"ptognini@avaya.com"},
		Subject: "Location change effective Jan 1, 2027",
		Body:    "Pier,\n\nAs discussed, updated.\n\nAndre",
	}
	attach := []AttachmentReceipt{{Name: "pier-location-change.png", Bytes: 43403}}

	okMsg := sentMessageSnapshot{
		URL:         "https://mail.google.com/mail/u/0/#sent/FMfcgz123",
		Subject:     "Location change effective Jan 1, 2027",
		MessageID:   "msg-a:r123456",
		Recipients:  []string{"aragao@avaya.com", "ptognini@avaya.com"},
		Attachments: []string{"pier-location-change.png"},
		Body:        "Pier,\n\nAs discussed, updated.\n\nAndre",
	}
	if err := verifySentMessage(req, attach, okMsg); err != nil {
		t.Fatalf("expected valid sent message to pass, got %v", err)
	}

	badBody := okMsg
	badBody.Body = "truncated"
	if err := verifySentMessage(req, attach, badBody); err == nil {
		t.Fatalf("expected mismatched body to fail verification")
	}

	// Missing named attachment must fail closed even if subject matches.
	noAttach := okMsg
	noAttach.Attachments = nil
	if err := verifySentMessage(req, attach, noAttach); err == nil {
		t.Fatalf("expected missing attachment to fail verification")
	}

	// Wrong attachment name must fail closed.
	wrongAttach := okMsg
	wrongAttach.Attachments = []string{"other-file.png"}
	if err := verifySentMessage(req, attach, wrongAttach); err == nil {
		t.Fatalf("expected wrong attachment name to fail verification")
	}

	// Missing recipient in opened message header must fail closed.
	wrongRecip := okMsg
	wrongRecip.Recipients = []string{"aragao@avaya.com"}
	if err := verifySentMessage(req, attach, wrongRecip); err == nil {
		t.Fatalf("expected missing recipient to fail verification")
	}

	withAcct := req
	withAcct.Account = "aragao@avaya.com"
	withSender := okMsg
	withSender.Sender = "aragao@avaya.com"
	if err := verifySentMessage(withAcct, attach, withSender); err != nil {
		t.Fatalf("expected Account+Sender match: %v", err)
	}
	noSender := withSender
	noSender.Sender = ""
	if err := verifySentMessage(withAcct, attach, noSender); err == nil {
		t.Fatalf("expected missing sender to fail when Account set")
	}
	badSender := withSender
	badSender.Sender = "other@avaya.com"
	if err := verifySentMessage(withAcct, attach, badSender); err == nil {
		t.Fatalf("expected sender mismatch to fail when Account set")
	}
}

func TestVerifyExactAttachmentNames(t *testing.T) {
	want := []AttachmentReceipt{{Name: "a.png"}, {Name: "b.pdf"}}
	if err := verifyExactAttachmentNames(want, []string{"a.png", "b.pdf"}); err != nil {
		t.Fatalf("expected exact match: %v", err)
	}
	if err := verifyExactAttachmentNames(nil, nil); err != nil {
		t.Fatalf("expected empty multisets to match: %v", err)
	}
	if err := verifyExactAttachmentNames(nil, []string{"stray.png"}); err == nil {
		t.Fatal("expected extra attachment when none requested")
	}
	dup := []AttachmentReceipt{{Name: "x.png"}, {Name: "x.png"}}
	if err := verifyExactAttachmentNames(dup, []string{"x.png", "x.png"}); err != nil {
		t.Fatalf("duplicate multiset: %v", err)
	}
	if err := verifyExactAttachmentNames(dup, []string{"x.png"}); err == nil {
		t.Fatal("expected missing duplicate attachment")
	}
}

func TestVerifySentMessageSenderAndAttachments(t *testing.T) {
	req := SendRequest{
		Account: "aragao@avaya.com",
		To:      []string{"peer@avaya.com"},
		Subject: "Sync",
		Body:    "Done.",
	}
	msg := sentMessageSnapshot{
		MessageID:  "msg-out",
		Subject:    "Sync",
		Sender:     "aragao@avaya.com",
		Recipients: []string{"peer@avaya.com"},
		Body:       "Done.",
	}
	if err := verifySentMessage(req, nil, msg); err != nil {
		t.Fatalf("expected sender-bound outgoing message: %v", err)
	}
	inbound := msg
	inbound.Sender = "peer@avaya.com"
	inbound.Recipients = []string{"aragao@avaya.com"}
	if err := verifySentMessage(req, nil, inbound); err == nil {
		t.Fatal("inbound reply must not pass as our outgoing send")
	}
	extra := msg
	extra.Attachments = []string{"unexpected.bin"}
	if err := verifySentMessage(req, nil, extra); err == nil {
		t.Fatal("unexpected attachment must fail when none requested")
	}
}

func TestValidateThreadID(t *testing.T) {
	for _, ok := range []string{"abcd", "FMfcgzQZV0JzT9V3bld2", "a-b_c"} {
		if err := ValidateThreadID(ok); err != nil {
			t.Fatalf("valid %q: %v", ok, err)
		}
	}
	for _, bad := range []string{"", "abc", strings.Repeat("x", 129), "bad space"} {
		if err := ValidateThreadID(bad); err == nil {
			t.Fatalf("expected invalid thread id %q", bad)
		}
	}
}

func TestValidateReplyFlags(t *testing.T) {
	if err := ValidateReplyFlags("", true); err == nil {
		t.Fatal("expected --reply-all without thread to fail")
	}
	if err := ValidateReplyFlags("thread1234", true); err != nil {
		t.Fatalf("reply-all with thread: %v", err)
	}
}

func TestValidateExactRecipientsFlags(t *testing.T) {
	if err := ValidateExactRecipientsFlags("", true); err == nil {
		t.Fatal("expected --exact-recipients without thread to fail")
	}
	if err := ValidateExactRecipientsFlags("thread1234", true); err != nil {
		t.Fatalf("exact-recipients with thread: %v", err)
	}
}

func TestExtractEmailFromAccountLabel(t *testing.T) {
	got, err := extractEmailFromAccountLabel("Google Account: André Rondó Garcia (aragao@avaya.com)")
	if err != nil || got != "aragao@avaya.com" {
		t.Fatalf("paren form: got %q err %v", got, err)
	}
	got, err = extractEmailFromAccountLabel("Google Account aragao@avaya.com")
	if err != nil || got != "aragao@avaya.com" {
		t.Fatalf("token form: got %q err %v", got, err)
	}
	if _, err := extractEmailFromAccountLabel(""); err == nil {
		t.Fatal("expected error for empty label")
	}
	if _, err := extractEmailFromAccountLabel("Google Account"); err == nil {
		t.Fatal("expected error when no email token")
	}
}

func TestVerifyDraftStateExactRecipients(t *testing.T) {
	req := SendRequest{
		ReplyThreadID:   "FMfcgzQZV0",
		ExactRecipients: true,
		To:              []string{"only@avaya.com"},
		Subject:         "Team sync",
		Body:            "Reply body",
	}
	leaked := draftSnapshot{
		Subject: "Team sync",
		Body:    "Reply body",
		To:      []string{"only@avaya.com", "inherited-peer@avaya.com"},
		All:     []string{"only@avaya.com", "inherited-peer@avaya.com"},
	}
	if err := verifyDraftState(req, leaked); err == nil {
		t.Fatal("expected inherited reply recipient to fail under exact recipients")
	}
	exact := draftSnapshot{
		Subject: "Team sync",
		Body:    "Reply body",
		To:      []string{"only@avaya.com"},
		All:     []string{"only@avaya.com"},
	}
	if err := verifyDraftState(req, exact); err != nil {
		t.Fatalf("expected exact To set to pass: %v", err)
	}
}

func TestNormalizeAndVerifyReplySubject(t *testing.T) {
	cases := map[string]string{
		"Re: Hello":     "Hello",
		"RE: FWD:  Hi":  "Hi",
		"  Fwd: Team  ": "Team",
	}
	for in, want := range cases {
		if got := NormalizeReplySubject(in); got != want {
			t.Fatalf("NormalizeReplySubject(%q) = %q, want %q", in, got, want)
		}
	}
	if err := VerifyReplySubject("Re: Budget", "Fwd: Budget"); err != nil {
		t.Fatalf("matching normalized subjects: %v", err)
	}
	if err := VerifyReplySubject("Re: Budget", "Budget"); err != nil {
		t.Fatalf("Re: Budget should match Budget: %v", err)
	}
	if err := VerifyReplySubject("Budget Q1", "Budget Q2"); err == nil {
		t.Fatal("expected subject mismatch")
	}
}

func TestVerifySentMessageReply(t *testing.T) {
	req := SendRequest{
		ReplyThreadID: "FMfcgzQZV0",
		Subject:       "Re: Team sync",
		To:            []string{"peer@avaya.com"},
		Body:          "Thanks, see you then.",
	}
	attach := []AttachmentReceipt{{Name: "notes.pdf", Bytes: 100}}
	okMsg := sentMessageSnapshot{
		URL:         "https://mail.google.com/mail/u/0/#sent/FMfcgz123",
		Subject:     "Fwd: Team sync",
		MessageID:   "msg-reply-new",
		Recipients:  []string{"peer@avaya.com", "aragao@avaya.com"},
		Attachments: []string{"notes.pdf"},
		Body:        "Thanks, see you then.",
	}
	if err := verifySentMessage(req, attach, okMsg); err != nil {
		t.Fatalf("reply sent verification: %v", err)
	}

	merged := SendRequest{
		ReplyThreadID: "FMfcgzQZV0",
		Subject:       "Re: Team sync",
		To:            []string{"peer@avaya.com", "other@avaya.com"},
		CC:            []string{"cc@avaya.com"},
		Body:          "All set.",
	}
	mergedMsg := sentMessageSnapshot{
		URL:        "https://mail.google.com/mail/u/0/#all/FMfcgzQZV0",
		Subject:    "Team sync",
		MessageID:  "msg-merged-new",
		Recipients: []string{"peer@avaya.com", "other@avaya.com", "cc@avaya.com", "aragao@avaya.com"},
		Body:       "All set.",
	}
	if err := verifySentMessage(merged, nil, mergedMsg); err != nil {
		t.Fatalf("merged multi-recipient reply verification: %v", err)
	}

	omitCC := merged
	omitCC.CC = nil
	mergedMsg2 := mergedMsg
	mergedMsg2.Recipients = []string{"peer@avaya.com", "other@avaya.com", "aragao@avaya.com"}
	if err := verifySentMessage(omitCC, nil, mergedMsg2); err != nil {
		t.Fatalf("merged To without CC in request: %v", err)
	}

	missingCC := merged
	mergedMsg3 := mergedMsg
	mergedMsg3.Recipients = []string{"peer@avaya.com", "other@avaya.com", "aragao@avaya.com"}
	if err := verifySentMessage(missingCC, nil, mergedMsg3); err == nil {
		t.Fatal("explicit CC on reply-all must be verified in sent headers")
	}
}

func TestURLHashThreadSegment(t *testing.T) {
	thread := "FMfcgzQZV0JzT9V3bld2"
	href := "https://mail.google.com/mail/u/0/#all/" + thread
	if !URLHashThreadSegment(href, thread) {
		t.Fatalf("expected exact hash segment match for %q", thread)
	}
	if URLHashThreadSegment(href, "mail") {
		t.Fatal("loose mail substring must not match thread id mail")
	}
	if URLHashThreadSegment("https://mail.google.com/mail/u/0/#inbox", thread) {
		t.Fatal("inbox hash must not match thread id")
	}
	if strings.Contains("https://mail.google.com/mail/u/0/", "mail") && URLHashThreadSegment("https://mail.google.com/mail/u/0/", "mail") {
		t.Fatal("hostname mail substring trap: includes must not substitute for hash segment")
	}
}

func TestMergeReplyRecipientSets(t *testing.T) {
	baseline := draftSnapshot{
		To: []string{"peer@avaya.com"},
		CC: []string{"inherited-cc@avaya.com"},
	}
	expectedTo := mergeAddressLists(baseline.To, []string{"other@avaya.com"})
	expectedCC := mergeAddressLists(baseline.CC, nil)
	verified := draftSnapshot{
		To: []string{"peer@avaya.com", "other@avaya.com"},
		CC: []string{"inherited-cc@avaya.com"},
	}
	if err := verifyExactAddressSet("To", expectedTo, verified.To); err != nil {
		t.Fatalf("merged To: %v", err)
	}
	if err := verifyExactAddressSet("Cc", expectedCC, verified.CC); err != nil {
		t.Fatalf("inherited Cc: %v", err)
	}
}

func TestWithAccountsLockContextCancel(t *testing.T) {
	dir := t.TempDir()
	held := make(chan struct{})
	release := make(chan struct{})
	go func() {
		_ = WithAccountsLock(context.Background(), dir, func() error {
			close(held)
			<-release
			return nil
		})
	}()
	select {
	case <-held:
	case <-time.After(3 * time.Second):
		t.Fatal("timeout waiting for lock holder")
	}
	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	err := WithAccountsLock(ctx, dir, func() error { return nil })
	if err == nil {
		t.Fatal("expected context cancellation while waiting for contended lock")
	}
	if !errors.Is(err, context.DeadlineExceeded) && err != context.Canceled {
		t.Fatalf("expected context error, got %v", err)
	}
	close(release)
}

