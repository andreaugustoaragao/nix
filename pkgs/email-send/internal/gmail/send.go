package gmail

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"email-send/internal/browser"
	"email-send/internal/cdp"
)

// AttachmentSpec describes a local file to attach and an optional display filename.
type AttachmentSpec struct {
	SourcePath  string
	DisplayName string
}

// AttachmentReceipt records exact uploaded file metadata.
type AttachmentReceipt struct {
	Name       string `json:"name"`
	SourcePath string `json:"source_path"`
	Bytes      int64  `json:"bytes"`
	SHA256     string `json:"sha256"`
}

// SendRequest specifies one deterministic Gmail compose/send operation.
type SendRequest struct {
	Account     string
	To          []string
	CC          []string
	BCC         []string
	Subject     string
	Body        string
	Attachments []AttachmentSpec
	Send        bool
	KeepDraft   bool
	CDPPort       int
	OperationID   string
	ReplyThreadID string
	ReplyAll      bool
	Digest           string
	ExactRecipients  bool
	// BeforeSend runs immediately before clicking Gmail Send (used to persist dispatching state).
	BeforeSend func() error
}

// Receipt is the machine-readable result emitted to stdout.
type Receipt struct {
	Status          string              `json:"status"`
	OperationID     string              `json:"operation_id,omitempty"`
	Account         string              `json:"account"`
	To              []string            `json:"to"`
	CC              []string            `json:"cc,omitempty"`
	BCC             []string            `json:"bcc,omitempty"`
	Subject         string              `json:"subject"`
	Body            string              `json:"body"`
	Attachments     []AttachmentReceipt `json:"attachments,omitempty"`
	VerifiedInSent  bool                `json:"verified_in_sent"`
	SentMessageID   string              `json:"sent_message_id,omitempty"`
	SentMessageURL  string              `json:"sent_message_url,omitempty"`
	SentRowPreview  string              `json:"sent_row_preview,omitempty"`
	SentAtUTC       string              `json:"sent_at_utc,omitempty"`
	ElapsedMS       int64               `json:"elapsed_ms"`
	ReplyThreadID   string              `json:"reply_thread_id,omitempty"`
	ReplyAll        bool                `json:"reply_all,omitempty"`
	Digest          string              `json:"digest,omitempty"`
}

var threadIDPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{4,128}$`)
var replyPrefixPattern = regexp.MustCompile(`(?i)^(re:\s*|fwd:\s*)+`)

// ValidateThreadID rejects malformed Gmail thread identifiers.
func ValidateThreadID(id string) error {
	id = strings.TrimSpace(id)
	if id == "" {
		return fmt.Errorf("empty thread id")
	}
	if !threadIDPattern.MatchString(id) {
		return fmt.Errorf("invalid thread id %q", id)
	}
	return nil
}

// ValidateReplyFlags rejects --reply-all without an in-thread reply target.
func ValidateReplyFlags(replyThreadID string, replyAll bool) error {
	if replyAll && strings.TrimSpace(replyThreadID) == "" {
		return fmt.Errorf("--reply-all requires --reply-thread")
	}
	return nil
}

// ValidateExactRecipientsFlags rejects --exact-recipients without an in-thread reply target.
func ValidateExactRecipientsFlags(replyThreadID string, exactRecipients bool) error {
	if exactRecipients && strings.TrimSpace(replyThreadID) == "" {
		return fmt.Errorf("--exact-recipients requires --reply-thread")
	}
	return nil
}

// NormalizeReplySubject strips leading Re:/Fwd: prefixes (case-insensitive) and trims whitespace.
func NormalizeReplySubject(s string) string {
	s = strings.TrimSpace(s)
	for {
		trimmed := replyPrefixPattern.ReplaceAllString(s, "")
		trimmed = strings.TrimSpace(trimmed)
		if trimmed == s {
			break
		}
		s = trimmed
	}
	return s
}

// VerifyReplySubject ensures expected (if non-empty) matches the live thread subject after normalization.
func VerifyReplySubject(expected, actual string) error {
	expected = strings.TrimSpace(expected)
	if expected == "" {
		return nil
	}
	want := NormalizeReplySubject(expected)
	got := NormalizeReplySubject(actual)
	if want != got {
		return fmt.Errorf("reply subject mismatch: want %q (normalized %q), thread has %q (normalized %q)",
			expected, want, actual, got)
	}
	return nil
}

// ParseAttachmentSpec parses "path" or "path:displayname".
func ParseAttachmentSpec(raw string) (AttachmentSpec, error) {
	s := strings.TrimSpace(raw)
	if s == "" {
		return AttachmentSpec{}, fmt.Errorf("empty attachment path")
	}
	// If the literal path exists, treat the whole string as SourcePath.
	if _, err := os.Stat(s); err == nil {
		return AttachmentSpec{SourcePath: s, DisplayName: filepath.Base(s)}, nil
	}
	// Otherwise support "source_path:display_name" where display_name has no path separators.
	if idx := strings.LastIndex(s, ":"); idx > 0 {
		src := s[:idx]
		name := strings.TrimSpace(s[idx+1:])
		if name != "" && !strings.ContainsAny(name, `/\`) {
			if _, err := os.Stat(src); err == nil {
				return AttachmentSpec{SourcePath: src, DisplayName: name}, nil
			}
		}
	}
	return AttachmentSpec{}, fmt.Errorf("attachment not found: %s", raw)
}

func stageAttachments(specs []AttachmentSpec) ([]string, []AttachmentReceipt, func(), error) {
	if len(specs) == 0 {
		return nil, nil, func() {}, nil
	}
	tmpDir, err := os.MkdirTemp("", "email-send-attach-*")
	if err != nil {
		return nil, nil, func() {}, fmt.Errorf("create attachment stage dir: %w", err)
	}
	cleanup := func() { _ = os.RemoveAll(tmpDir) }

	paths := make([]string, 0, len(specs))
	receipts := make([]AttachmentReceipt, 0, len(specs))
	seenNames := make(map[string]int)

	for _, spec := range specs {
		absSrc, err := filepath.Abs(spec.SourcePath)
		if err != nil {
			cleanup()
			return nil, nil, func() {}, fmt.Errorf("abs path %s: %w", spec.SourcePath, err)
		}
		info, err := os.Stat(absSrc)
		if err != nil {
			cleanup()
			return nil, nil, func() {}, fmt.Errorf("stat attachment %s: %w", absSrc, err)
		}
		if info.IsDir() || info.Size() == 0 {
			cleanup()
			return nil, nil, func() {}, fmt.Errorf("attachment %s must be a non-empty regular file", absSrc)
		}
		name := spec.DisplayName
		if name == "" {
			name = filepath.Base(absSrc)
		}
		if seenNames[name] > 0 {
			ext := filepath.Ext(name)
			base := strings.TrimSuffix(name, ext)
			name = fmt.Sprintf("%s-%d%s", base, seenNames[name]+1, ext)
		}
		seenNames[spec.DisplayName]++

		dst := filepath.Join(tmpDir, name)
		sum, n, err := copyAndHash(absSrc, dst)
		if err != nil {
			cleanup()
			return nil, nil, func() {}, err
		}
		paths = append(paths, dst)
		receipts = append(receipts, AttachmentReceipt{
			Name:       name,
			SourcePath: absSrc,
			Bytes:      n,
			SHA256:     sum,
		})
	}
	return paths, receipts, cleanup, nil
}

func copyAndHash(src, dst string) (string, int64, error) {
	in, err := os.Open(src)
	if err != nil {
		return "", 0, fmt.Errorf("open %s: %w", src, err)
	}
	defer in.Close()

	out, err := os.OpenFile(dst, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0o600)
	if err != nil {
		return "", 0, fmt.Errorf("create staged file %s: %w", dst, err)
	}
	defer out.Close()

	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(out, h), in)
	if err != nil {
		return "", 0, fmt.Errorf("stage attachment %s: %w", src, err)
	}
	if err := out.Close(); err != nil {
		return "", 0, err
	}
	return hex.EncodeToString(h.Sum(nil)), n, nil
}

// URLHashThreadSegment reports whether the URL hash's final path segment equals threadID
// (avoids loose href.includes matching e.g. "mail" in the hostname).
func URLHashThreadSegment(href, threadID string) bool {
	threadID = strings.TrimSpace(threadID)
	if threadID == "" {
		return false
	}
	hash := href
	if i := strings.Index(hash, "#"); i >= 0 {
		hash = hash[i+1:]
	} else {
		return false
	}
	if q := strings.Index(hash, "?"); q >= 0 {
		hash = hash[:q]
	}
	hash = strings.Trim(hash, "/")
	if hash == "" {
		return false
	}
	parts := strings.Split(hash, "/")
	seg := strings.TrimSpace(parts[len(parts)-1])
	return seg == threadID
}

func mergeAddressLists(lists ...[]string) []string {
	seen := make(map[string]struct{})
	var out []string
	for _, list := range lists {
		for _, a := range list {
			s := strings.ToLower(strings.TrimSpace(a))
			if s == "" {
				continue
			}
			if _, ok := seen[s]; ok {
				continue
			}
			seen[s] = struct{}{}
			out = append(out, s)
		}
	}
	return out
}

// Execute runs the end-to-end deterministic Gmail compose, attach, optional send, and verification flow.
func Execute(ctx context.Context, client *browser.Client, req SendRequest) (*Receipt, error) {
	started := time.Now()
	req.ReplyThreadID = strings.TrimSpace(req.ReplyThreadID)
	if err := ValidateReplyFlags(req.ReplyThreadID, req.ReplyAll); err != nil {
		return nil, err
	}
	if err := ValidateExactRecipientsFlags(req.ReplyThreadID, req.ExactRecipients); err != nil {
		return nil, err
	}
	if strings.TrimSpace(req.ReplyThreadID) != "" {
		if err := ValidateThreadID(req.ReplyThreadID); err != nil {
			return nil, err
		}
		if strings.TrimSpace(req.Body) == "" {
			return nil, fmt.Errorf("--body or --body-file is required")
		}
	} else {
		if req.ReplyAll {
			return nil, fmt.Errorf("--reply-all requires --reply-thread")
		}
		if len(req.To) == 0 {
			return nil, fmt.Errorf("at least one --to recipient is required")
		}
		if strings.TrimSpace(req.Subject) == "" {
			return nil, fmt.Errorf("--subject is required")
		}
		if strings.TrimSpace(req.Body) == "" {
			return nil, fmt.Errorf("--body or --body-file is required")
		}
	}

	stagedPaths, attachReceipts, cleanupStage, err := stageAttachments(req.Attachments)
	if err != nil {
		return nil, err
	}
	defer cleanupStage()

	if strings.TrimSpace(req.ReplyThreadID) != "" {
		return executeThreadReply(ctx, client, req, started, stagedPaths, attachReceipts)
	}

	const page = "main"
	_, targetID, err := client.Start(ctx, "email-send", "https://mail.google.com/mail/u/0/#inbox")
	if err != nil {
		return nil, err
	}
	defer func() { _ = client.Finish() }()

	if err := client.Viewport(ctx, page, 1280, 900); err != nil {
		return nil, fmt.Errorf("set viewport: %w", err)
	}

	// Wait for Gmail shell + Compose button to load.
	if err := client.WaitForCondition(ctx, page,
		`Boolean(document.querySelector('div[role="button"][gh="cm"], [role="button"]')) && (document.title || '').includes('@')`,
		25*time.Second); err != nil {
		return nil, fmt.Errorf("wait for Gmail inbox: %w", err)
	}

	// Fail closed unless active Google account matches expected email.
	var acctInfo struct {
		Title   string `json:"title"`
		Account string `json:"account"`
		URL     string `json:"url"`
	}
	if err := client.Evaluate(ctx, page, `({
		title: document.title || '',
		account: document.querySelector('a[aria-label*="Google Account"], button[aria-label*="Google Account"]')?.getAttribute('aria-label') || '',
		url: location.href
	})`, &acctInfo); err != nil {
		return nil, fmt.Errorf("verify Gmail account: %w", err)
	}
	effectiveAccount := strings.TrimSpace(req.Account)
	if effectiveAccount == "" {
		observed, err := extractEmailFromAccountLabel(acctInfo.Account)
		if err != nil {
			return nil, fmt.Errorf("resolve active mailbox before compose: %w", err)
		}
		effectiveAccount = observed
	}
	if req.Account != "" && gmailAccountMismatch(acctInfo.Account, req.Account) {
		return nil, fmt.Errorf("active Gmail account mismatch: want %q, got account=%q title=%q url=%q",
			req.Account, acctInfo.Account, acctInfo.Title, acctInfo.URL)
	}

	// Open a fresh Compose dialog.
	if err := client.ClickRole(ctx, page, "button", "Compose"); err != nil {
		return nil, fmt.Errorf("click Compose: %w", err)
	}
	if err := client.WaitForCondition(ctx, page,
		`Boolean(document.querySelector('div[role="dialog"] input[name="subjectbox"]'))`,
		15*time.Second); err != nil {
		return nil, fmt.Errorf("wait for Compose dialog: %w", err)
	}

	// Expand Compose dialog if Gmail opened it minimized.
	var dlgHeight float64
	if err := client.Evaluate(ctx, page,
		`document.querySelector('div[role="dialog"]')?.getBoundingClientRect().height || 0`, &dlgHeight); err != nil {
		return nil, err
	}
	if dlgHeight < 200 {
		if err := client.ClickRole(ctx, page, "button", "Maximize"); err != nil {
			return nil, fmt.Errorf("maximize Compose dialog: %w", err)
		}
		if err := client.WaitForCondition(ctx, page,
			`(document.querySelector('div[role="dialog"]')?.getBoundingClientRect().height || 0) >= 200`,
			10*time.Second); err != nil {
			return nil, fmt.Errorf("wait for Compose maximize: %w", err)
		}
	}

	// Verify fresh empty draft before filling.
	var preCheck struct {
		Subject string   `json:"subject"`
		Chips   []string `json:"chips"`
	}
	if err := client.Evaluate(ctx, page, `(() => {
		const dlg = document.querySelector('div[role="dialog"]');
		return {
			subject: dlg?.querySelector('input[name="subjectbox"]')?.value || '',
			chips: Array.from(dlg?.querySelectorAll('[data-hovercard-id]') || []).map(e => e.getAttribute('data-hovercard-id') || '')
		};
	})()`, &preCheck); err != nil {
		return nil, err
	}
	if preCheck.Subject != "" || len(preCheck.Chips) > 0 {
		return nil, fmt.Errorf("refusing to reuse non-empty Compose dialog (subject=%q chips=%v)", preCheck.Subject, preCheck.Chips)
	}

	port := req.CDPPort
	if port <= 0 {
		var discErr error
		port, discErr = client.DiscoverCDPPort()
		if discErr != nil {
			return nil, fmt.Errorf("discover CDP port: %w", discErr)
		}
	}

	// Fill To/Cc/Bcc recipients in one continuous CDP session so Gmail never blurs/collapses the input.
	if err := fillRecipients(ctx, port, targetID, "To", req.To); err != nil {
		return nil, err
	}
	if len(req.CC) > 0 {
		if err := fillRecipients(ctx, port, targetID, "Cc", req.CC); err != nil {
			return nil, err
		}
	}
	if len(req.BCC) > 0 {
		if err := fillRecipients(ctx, port, targetID, "Bcc", req.BCC); err != nil {
			return nil, err
		}
	}

	// Fill Subject and Body.
	if err := client.FillRole(ctx, page, "textbox", "Subject", req.Subject); err != nil {
		return nil, fmt.Errorf("fill Subject: %w", err)
	}
	if err := client.FillRole(ctx, page, "textbox", "Message Body", req.Body); err != nil {
		return nil, fmt.Errorf("fill Message Body: %w", err)
	}

	// Upload attachments via CDP DOM.setFileInputFiles on our task-owned page target.
	if len(stagedPaths) > 0 {
		if err := cdp.SetFileInputFiles(ctx, port, targetID, `div[role="dialog"] input[type="file"][name="Filedata"]`, stagedPaths); err != nil {
			return nil, fmt.Errorf("upload attachments: %w", err)
		}
		namesJSON, _ := json.Marshal(attachmentNames(attachReceipts))
		waitAttachExpr := fmt.Sprintf(`(() => {
			const dlg = document.querySelector('div[role="dialog"]');
			if (!dlg) return false;
			if (dlg.querySelector('[role="progressbar"]')) return false;
			const txt = dlg.innerText || '';
			return %s.every(name => txt.includes(name));
		})()`, string(namesJSON))
		if err := client.WaitForCondition(ctx, page, waitAttachExpr, 30*time.Second); err != nil {
			return nil, fmt.Errorf("wait for attachment upload completion: %w", err)
		}
	}

	// Verify composed fields (subject, normalized body, and exact To/Cc/Bcc recipient sets) before preview/send.
	var verified draftSnapshot
	if err := client.Evaluate(ctx, page, `(() => {
		const dlg = document.querySelector('div[role="dialog"]');
		const readChips = (root) => {
			if (!root) return [];
			const seen = new Set();
			for (const el of root.querySelectorAll('[data-hovercard-id]')) {
				const id = (el.getAttribute('data-hovercard-id') || '').trim().toLowerCase();
				if (id) seen.add(id);
			}
			return Array.from(seen);
		};
		const fieldChips = (nameAttr, ariaLabel) => {
			if (!dlg) return [];
			const byName = dlg.querySelector('div[name="' + nameAttr + '"]');
			if (byName) return readChips(byName);
			const inp = dlg.querySelector('input[aria-label="' + ariaLabel + '"]');
			const row = inp ? (inp.closest('div[name]') || inp.closest('tr')) : null;
			return readChips(row);
		};
		return {
			subject: dlg?.querySelector('input[name="subjectbox"]')?.value || '',
			body: (dlg?.querySelector('div[aria-label="Message Body"]')?.innerText || '').trim(),
			to: fieldChips('to', 'To recipients'),
			cc: fieldChips('cc', 'CC recipients'),
			bcc: fieldChips('bcc', 'BCC recipients'),
			all: readChips(dlg)
		};
	})()`, &verified); err != nil {
		return nil, fmt.Errorf("verify composed draft: %w", err)
	}
	if err := verifyDraftState(req, verified); err != nil {
		return nil, err
	}

	receipt := &Receipt{
		OperationID: req.OperationID,
		Account:     effectiveAccount,
		To:          req.To,
		CC:          req.CC,
		BCC:         req.BCC,
		Subject:     req.Subject,
		Body:        req.Body,
		Attachments: attachReceipts,
		Digest:      strings.TrimSpace(req.Digest),
	}

	if !req.Send {
		if !req.KeepDraft {
			// Discard dry-run draft cleanly so inbox/Drafts stay uncluttered.
			_ = client.Evaluate(ctx, page, `(() => {
				const btn = document.querySelector('div[role="dialog"] div[role="button"][aria-label*="Discard draft"]');
				if (btn) btn.click();
				return Boolean(btn);
			})()`, nil)
			_ = client.WaitForCondition(ctx, page, `!document.querySelector('div[role="dialog"]')`, 5*time.Second)
		}
		receipt.Status = "dry_run"
		receipt.ElapsedMS = time.Since(started).Milliseconds()
		return receipt, nil
	}

	// Dismiss any covering desktop-notification banner (.vh) before clicking Send.
	_ = client.Evaluate(ctx, page, `(() => {
		const close = document.querySelector('.vh [aria-label="Close"], .vh .bBe');
		if (close) close.click();
		return Boolean(close);
	})()`, nil)

	// Persist dispatching state before clicking Send so post-click timeouts never silently retry.
	if req.BeforeSend != nil {
		if err := req.BeforeSend(); err != nil {
			return nil, fmt.Errorf("pre-send state transition failed (Send NOT clicked): %w", err)
		}
	}

	// Trigger Gmail Send button.
	if err := client.ClickRole(ctx, page, "button", "Send"); err != nil {
		return nil, fmt.Errorf("click Send: %w", err)
	}

	// Wait for "Message sent" confirmation and Compose dialog close.
	if err := client.WaitForCondition(ctx, page, `(() => {
		const dlg = document.querySelector('div[role="dialog"]');
		const alerts = Array.from(document.querySelectorAll('[role="alert"], .bAq, .vh'))
			.map(e => (e.innerText || '').trim());
		return !dlg && alerts.some(a => /message sent/i.test(a));
	})()`, 20*time.Second); err != nil {
		return nil, fmt.Errorf("wait for Message sent confirmation: %w", err)
	}
	receipt.SentAtUTC = time.Now().UTC().Format(time.RFC3339)

	// Open the exact freshly sent message via Gmail's "View message" toast link (falling back to #sent top row).
	var clickedViewMsg bool
	_ = client.Evaluate(ctx, page, `(() => {
		const link = document.querySelector('#link_vsm') ||
			Array.from(document.querySelectorAll('[role="alert"] span, [role="alert"] a, .vh span, .vh a'))
				.find(e => /^view message$/i.test((e.innerText || '').trim()));
		if (!link) return false;
		link.click();
		return true;
	})()`, &clickedViewMsg)

	subjJSON, _ := json.Marshal(req.Subject)
	waitOpenedExpr := fmt.Sprintf(`(() => {
		const h = document.querySelector('div[role="main"] h2.hP');
		const msgs = document.querySelectorAll('div[role="main"] [data-message-id]');
		return Boolean(h && (h.innerText || '').trim() === %s && msgs.length > 0);
	})()`, string(subjJSON))

	opened := false
	if clickedViewMsg {
		if err := client.WaitForCondition(ctx, page, waitOpenedExpr, 10*time.Second); err == nil {
			opened = true
		}
	}
	if !opened {
		if err := client.Navigate(ctx, page, "https://mail.google.com/mail/u/0/#sent"); err != nil {
			return nil, fmt.Errorf("navigate to Sent: %w", err)
		}
		waitSentRowExpr := fmt.Sprintf(`(() => {
			const row = document.querySelector('div[role="main"] tr.zA');
			return Boolean(row && (row.innerText || '').includes(%s));
		})()`, string(subjJSON))
		if err := client.WaitForCondition(ctx, page, waitSentRowExpr, 15*time.Second); err != nil {
			return nil, fmt.Errorf("locate top Sent row for subject %q: %w", req.Subject, err)
		}
		var rowClicked bool
		if err := client.Evaluate(ctx, page, fmt.Sprintf(`(() => {
			const row = document.querySelector('div[role="main"] tr.zA');
			if (!row || !(row.innerText || '').includes(%s)) return false;
			row.click();
			return true;
		})()`, string(subjJSON)), &rowClicked); err != nil || !rowClicked {
			return nil, fmt.Errorf("open top Sent row for subject %q: %v", req.Subject, err)
		}
		if err := client.WaitForCondition(ctx, page, waitOpenedExpr, 15*time.Second); err != nil {
			return nil, fmt.Errorf("wait for opened Sent message: %w", err)
		}
	}

	// Wait briefly if Gmail is still rendering attachment cards on the newly opened message.
	if len(attachReceipts) > 0 {
		namesJSON, _ := json.Marshal(attachmentNames(attachReceipts))
		waitAttachCardsExpr := fmt.Sprintf(`(() => {
			const msgs = Array.from(document.querySelectorAll('div[role="main"] [data-message-id]'));
			const msg = msgs[msgs.length - 1];
			if (!msg) return false;
			const found = new Set();
			for (const el of msg.querySelectorAll('[download_url]')) {
				const du = el.getAttribute('download_url') || '';
				const parts = du.split(':');
				if (parts.length >= 3) found.add(decodeURIComponent(parts[1]));
			}
			for (const el of msg.querySelectorAll('span.aV3')) {
				const t = (el.innerText || '').trim();
				if (t) found.add(t);
			}
			return %s.every(n => found.has(n));
		})()`, string(namesJSON))
		_ = client.WaitForCondition(ctx, page, waitAttachCardsExpr, 8*time.Second)
	}

	var sentMsg sentMessageSnapshot
	if err := client.Evaluate(ctx, page, `(() => {
		const msgs = Array.from(document.querySelectorAll('div[role="main"] [data-message-id]'));
		const msg = msgs[msgs.length - 1];
		const subject = (document.querySelector('div[role="main"] h2.hP')?.innerText || '').trim();
		if (!msg) return {url: location.href, subject};
		const hdr = msg.querySelector('.gE') || msg.querySelector('h3');
		const senderEl = hdr?.querySelector('span.gD[email]') || hdr?.querySelector('.gD[email]') || hdr?.querySelector('span.go[email]');
		const sender = (senderEl?.getAttribute('email') || '').trim().toLowerCase();
		const recipSet = new Set();
		for (const el of msg.querySelectorAll('[email]')) {
			const addr = (el.getAttribute('email') || '').trim().toLowerCase();
			if (addr) recipSet.add(addr);
		}
		const attachSet = new Set();
		for (const el of msg.querySelectorAll('[download_url]')) {
			const du = el.getAttribute('download_url') || '';
			const parts = du.split(':');
			if (parts.length >= 3 && parts[1]) attachSet.add(decodeURIComponent(parts[1]));
		}
		for (const el of msg.querySelectorAll('span.aV3')) {
			const t = (el.innerText || '').trim();
			if (t) attachSet.add(t);
		}
		return {
			url: location.href,
			subject,
			messageId: msg.getAttribute('data-legacy-message-id') || msg.getAttribute('data-message-id') || '',
			sender,
			recipients: Array.from(recipSet),
			attachments: Array.from(attachSet),
			body: (msg.querySelector('.a3s')?.innerText || '').trim(),
			preview: (msg.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 260)
		};
	})()`, &sentMsg); err != nil {
		return nil, fmt.Errorf("inspect opened sent message: %w", err)
	}

	verifySentReq := req
	verifySentReq.Account = effectiveAccount
	if err := verifySentMessage(verifySentReq, attachReceipts, sentMsg); err != nil {
		return nil, fmt.Errorf("sent message verification failed: %w", err)
	}

	receipt.Status = "sent"
	receipt.VerifiedInSent = true
	receipt.SentMessageID = sentMsg.MessageID
	receipt.SentMessageURL = sentMsg.URL
	receipt.SentRowPreview = sentMsg.Preview
	receipt.ElapsedMS = time.Since(started).Milliseconds()
	return receipt, nil
}

func fillRecipients(ctx context.Context, cdpPort int, targetID, field string, addrs []string) error {
	var focusExpr string
	switch field {
	case "To":
		focusExpr = `(() => {
			const dlg = document.querySelector('div[role="dialog"]');
			if (!dlg) return false;
			const hl = dlg.querySelector('.aoD.hl');
			if (hl) hl.focus();
			const inp = dlg.querySelector('input[aria-label="To recipients"]');
			if (!inp) return false;
			inp.focus();
			return document.activeElement === inp;
		})()`
	case "Cc":
		focusExpr = `(() => {
			const dlg = document.querySelector('div[role="dialog"]');
			if (!dlg) return false;
			const btn = dlg.querySelector('span[aria-label*="Add Cc"]');
			if (btn) btn.click();
			const inp = dlg.querySelector('input[aria-label="CC recipients"]');
			if (!inp) return false;
			inp.focus();
			return document.activeElement === inp;
		})()`
	case "Bcc":
		focusExpr = `(() => {
			const dlg = document.querySelector('div[role="dialog"]');
			if (!dlg) return false;
			const btn = dlg.querySelector('span[aria-label*="Add Bcc"]');
			if (btn) btn.click();
			const inp = dlg.querySelector('input[aria-label="BCC recipients"]');
			if (!inp) return false;
			inp.focus();
			return document.activeElement === inp;
		})()`
	default:
		return fmt.Errorf("unknown recipient field %q", field)
	}
	if err := cdp.FillRecipientChips(ctx, cdpPort, targetID, focusExpr, addrs); err != nil {
		return fmt.Errorf("fill %s (%v): %w", field, addrs, err)
	}
	return nil
}

func attachmentNames(list []AttachmentReceipt) []string {
	out := make([]string, len(list))
	for i, a := range list {
		out[i] = a.Name
	}
	return out
}

func attachmentNameMultiset(names []string) map[string]int {
	m := make(map[string]int)
	for _, n := range names {
		n = strings.TrimSpace(n)
		if n == "" {
			continue
		}
		m[n]++
	}
	return m
}

func verifyExactAttachmentNames(expected []AttachmentReceipt, got []string) error {
	want := attachmentNameMultiset(attachmentNames(expected))
	have := attachmentNameMultiset(got)
	for name, count := range want {
		if have[name] != count {
			return fmt.Errorf("attachment verification mismatch: want %q x%d, got multiset %v", name, count, got)
		}
	}
	for name, count := range have {
		if want[name] != count {
			return fmt.Errorf("attachment verification mismatch: unexpected %q x%d (want multiset from %d receipts)", name, count, len(expected))
		}
	}
	return nil
}

// jsReplyAttachmentHelper reads Gmail inline-reply attachment cards (shared across pre-check, upload wait, pre-Send).
const jsReplyAttachmentHelper = `
const readReplyAttachmentCardNames = (root) => {
	const names = [];
	let unreadable = 0;
	if (!root) return { names, unreadable };
	const candidates = [];
	for (const sel of ['[download_url]', '.dL', '.vI', 'span.aV3', '[aria-label*="Remove attachment" i]']) {
		for (const el of root.querySelectorAll(sel)) candidates.push(el);
	}
	const seen = new Set();
	for (const el of candidates) seen.add(el);
	const unique = [...seen];
	const cards = [];
	for (const c of unique) {
		let nested = false;
		for (const other of unique) {
			if (other !== c && other.contains(c)) { nested = true; break; }
		}
		if (!nested) cards.push(c);
	}
	const pickName = (card) => {
		const dl = card.matches?.('[download_url]') ? card : card.querySelector('[download_url]');
		if (dl) {
			const du = dl.getAttribute('download_url') || '';
			const parts = du.split(':');
			if (parts.length >= 3 && parts[1]) return decodeURIComponent(parts[1]).trim();
		}
		const aV3 = card.matches?.('span.aV3') ? card : card.querySelector('span.aV3');
		if (aV3) {
			const t = (aV3.innerText || '').trim();
			if (t) return t;
		}
		const vI = card.matches?.('.vI') ? card : card.querySelector('.vI');
		if (vI) {
			const t = (vI.innerText || '').trim();
			if (t) return t;
		}
		const rm = card.matches?.('[aria-label*="Remove attachment" i]') ? card : card.querySelector('[aria-label*="Remove attachment" i]');
		if (rm) {
			const aria = (rm.getAttribute('aria-label') || '').trim();
			const m = aria.match(/Remove attachment\s+(.+)/i);
			if (m && m[1]) return m[1].trim();
		}
		return '';
	};
	for (const card of cards) {
		const name = pickName(card);
		if (name) names.push(name);
		else unreadable++;
	}
	return { names, unreadable };
};
const replyAttachmentMultisetEqual = (wantNames, gotNames) => {
	const tally = (arr) => {
		const m = new Map();
		for (const n of arr) {
			const k = (n || '').trim();
			if (!k) continue;
			m.set(k, (m.get(k) || 0) + 1);
		}
		return m;
	};
	const w = tally(wantNames);
	const g = tally(gotNames);
	if (w.size !== g.size) return false;
	for (const [k, v] of w) {
		if (g.get(k) !== v) return false;
	}
	return true;
};
const chipSetEqual = (want, got) => {
	const norm = (arr) => new Set((arr || []).map(a => (a || '').trim().toLowerCase()).filter(Boolean));
	const w = norm(want);
	const g = norm(got);
	if (w.size !== g.size) return false;
	for (const x of w) if (!g.has(x)) return false;
	return true;
};
`

// jsQuoteStrippedBodyText walks a quote-stripped .a3s clone without relying on detached innerText.
const jsQuoteStrippedBodyText = `
const quoteStrippedBodyText = (a3s) => {
	const SKIP_SEL = '.gmail_quote, .gmail_attr, .yj6qo, .adL';
	const SKIP_TAGS = new Set(['SCRIPT', 'STYLE']);
	const BLOCK_TAGS = new Set(['DIV', 'P', 'LI', 'TR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'PRE', 'BLOCKQUOTE']);
	const walk = (node) => {
		if (!node) return '';
		if (node.nodeType === Node.TEXT_NODE) return node.nodeValue || '';
		if (node.nodeType !== Node.ELEMENT_NODE) return '';
		const el = node;
		if (SKIP_TAGS.has(el.tagName) || el.matches?.(SKIP_SEL)) return '';
		if (el.tagName === 'BR') return '\n';
		if (BLOCK_TAGS.has(el.tagName)) {
			let out = '\n';
			for (const ch of el.childNodes) out += walk(ch);
			return out + '\n';
		}
		let out = '';
		for (const ch of el.childNodes) out += walk(ch);
		return out;
	};
	if (!a3s) return '';
	const clone = a3s.cloneNode(true);
	clone.querySelectorAll(SKIP_SEL).forEach(e => e.remove());
	return walk(clone).trim();
};
`

type draftSnapshot struct {
	Subject string   `json:"subject"`
	Body    string   `json:"body"`
	To      []string `json:"to"`
	CC      []string `json:"cc"`
	BCC     []string `json:"bcc"`
	All     []string `json:"all"`
}

func verifyDraftState(req SendRequest, got draftSnapshot) error {
	if got.Subject != req.Subject {
		return fmt.Errorf("subject verification mismatch: want %q, got %q", req.Subject, got.Subject)
	}
	if normalizeBody(got.Body) != normalizeBody(req.Body) {
		return fmt.Errorf("body verification mismatch: want %q, got %q", normalizeBody(req.Body), normalizeBody(got.Body))
	}
	expectedAll := append(append(append([]string{}, req.To...), req.CC...), req.BCC...)
	if err := verifyExactAddressSet("all recipients", expectedAll, got.All); err != nil {
		return err
	}
	if err := verifyExactAddressSet("To", req.To, got.To); err != nil {
		return err
	}
	if err := verifyExactAddressSet("Cc", req.CC, got.CC); err != nil {
		return err
	}
	if err := verifyExactAddressSet("Bcc", req.BCC, got.BCC); err != nil {
		return err
	}
	return nil
}

func normalizeBody(s string) string {
	s = strings.ReplaceAll(s, "\r\n", "\n")
	s = strings.ReplaceAll(s, "\r", "\n")
	lines := strings.Split(s, "\n")
	out := make([]string, 0, len(lines))
	for _, line := range lines {
		trimmed := strings.TrimSpace(line)
		if trimmed != "" {
			out = append(out, trimmed)
		}
	}
	return strings.Join(out, "\n")
}

func verifyExactAddressSet(label string, want, got []string) error {
	wantSet := make(map[string]struct{}, len(want))
	for _, w := range want {
		if s := strings.ToLower(strings.TrimSpace(w)); s != "" {
			wantSet[s] = struct{}{}
		}
	}
	gotSet := make(map[string]struct{}, len(got))
	for _, g := range got {
		if s := strings.ToLower(strings.TrimSpace(g)); s != "" {
			gotSet[s] = struct{}{}
		}
	}
	for w := range wantSet {
		if _, ok := gotSet[w]; !ok {
			return fmt.Errorf("%s verification mismatch: missing %q (got %v)", label, w, got)
		}
	}
	for g := range gotSet {
		if _, ok := wantSet[g]; !ok {
			return fmt.Errorf("%s verification mismatch: unexpected recipient %q (want %v)", label, g, want)
		}
	}
	return nil
}

type sentMessageSnapshot struct {
	URL         string   `json:"url"`
	Subject     string   `json:"subject"`
	MessageID   string   `json:"messageId"`
	Sender      string   `json:"sender"`
	Recipients  []string `json:"recipients"`
	Attachments []string `json:"attachments"`
	Body        string   `json:"body"`
	Preview     string   `json:"preview"`
}

func verifySentMessage(req SendRequest, expectedAttachments []AttachmentReceipt, got sentMessageSnapshot) error {
	if got.MessageID == "" {
		return fmt.Errorf("missing message ID in opened thread (%s)", got.URL)
	}
	if strings.TrimSpace(req.ReplyThreadID) != "" {
		if strings.TrimSpace(req.Subject) != "" {
			if err := VerifyReplySubject(req.Subject, got.Subject); err != nil {
				return err
			}
		}
	} else if got.Subject != req.Subject {
		return fmt.Errorf("opened subject mismatch: want %q, got %q", req.Subject, got.Subject)
	}
	if normalizeBody(got.Body) != normalizeBody(req.Body) {
		return fmt.Errorf("body verification mismatch: want %q, got %q", normalizeBody(req.Body), normalizeBody(got.Body))
	}
	recipSet := make(map[string]struct{}, len(got.Recipients))
	for _, r := range got.Recipients {
		if s := strings.ToLower(strings.TrimSpace(r)); s != "" {
			recipSet[s] = struct{}{}
		}
	}
	present := func(label string, want []string) error {
		for _, w := range want {
			if _, ok := recipSet[w]; !ok {
				return fmt.Errorf("%s recipient %q not found in opened message headers %v", label, w, got.Recipients)
			}
		}
		return nil
	}
	wantTo := mergeAddressLists(req.To)
	wantCC := mergeAddressLists(req.CC)
	wantBCC := mergeAddressLists(req.BCC)
	if len(wantTo) > 0 {
		if err := present("To", wantTo); err != nil {
			return err
		}
	}
	if len(wantCC) > 0 {
		if err := present("Cc", wantCC); err != nil {
			return err
		}
	}
	if len(wantBCC) > 0 {
		if err := present("Bcc", wantBCC); err != nil {
			return err
		}
	}
	if req.Account != "" {
		wantSender := strings.ToLower(strings.TrimSpace(req.Account))
		gotSender := strings.ToLower(strings.TrimSpace(got.Sender))
		if gotSender == "" {
			return fmt.Errorf("sent message sender missing in opened thread (want account %q)", req.Account)
		}
		if gotSender != wantSender {
			return fmt.Errorf("sent message sender mismatch: want %q, got %q", req.Account, got.Sender)
		}
	}
	if err := verifyExactAttachmentNames(expectedAttachments, got.Attachments); err != nil {
		return err
	}
	return nil
}

func executeThreadReply(ctx context.Context, client *browser.Client, req SendRequest, started time.Time, stagedPaths []string, attachReceipts []AttachmentReceipt) (*Receipt, error) {
	const page = "main"
	threadURL := fmt.Sprintf("https://mail.google.com/mail/u/0/#all/%s", req.ReplyThreadID)
	_, targetID, err := client.Start(ctx, "email-send", threadURL)
	if err != nil {
		return nil, err
	}
	defer func() { _ = client.Finish() }()

	if err := client.Viewport(ctx, page, 1280, 900); err != nil {
		return nil, fmt.Errorf("set viewport: %w", err)
	}

	threadJSON, _ := json.Marshal(req.ReplyThreadID)
	waitThreadExpr := fmt.Sprintf(`(() => {
		const wantID = %s;
		const main = document.querySelector('div[role="main"]');
		const h = main?.querySelector('h2.hP');
		const msgs = main?.querySelectorAll('[data-message-id]') || [];
		const hash = (location.hash || '').split('?')[0];
		const seg = hash.split('/').filter(Boolean).pop() || '';
		if (seg !== wantID) return false;
		const leg = main?.querySelector('[data-legacy-thread-id]');
		if (leg) {
			const lt = (leg.getAttribute('data-legacy-thread-id') || '').trim();
			if (lt && lt !== wantID) return false;
		}
		return Boolean(h && msgs.length > 0);
	})()`, string(threadJSON))
	if err := client.WaitForCondition(ctx, page, waitThreadExpr, 30*time.Second); err != nil {
		return nil, fmt.Errorf("wait for Gmail thread %s: %w", req.ReplyThreadID, err)
	}

	var acctInfo struct {
		Title   string `json:"title"`
		Account string `json:"account"`
		URL     string `json:"url"`
	}
	if err := client.Evaluate(ctx, page, `({
		title: document.title || '',
		account: document.querySelector('a[aria-label*="Google Account"], button[aria-label*="Google Account"]')?.getAttribute('aria-label') || '',
		url: location.href
	})`, &acctInfo); err != nil {
		return nil, fmt.Errorf("verify Gmail account: %w", err)
	}
	effectiveAccount := strings.TrimSpace(req.Account)
	if effectiveAccount == "" {
		observed, err := extractEmailFromAccountLabel(acctInfo.Account)
		if err != nil {
			return nil, fmt.Errorf("resolve active mailbox before reply: %w", err)
		}
		effectiveAccount = observed
	}
	if req.Account != "" && gmailAccountMismatch(acctInfo.Account, req.Account) {
		return nil, fmt.Errorf("active Gmail account mismatch: want %q, got account=%q title=%q url=%q",
			req.Account, acctInfo.Account, acctInfo.Title, acctInfo.URL)
	}
	accountJSON, _ := json.Marshal(strings.ToLower(strings.TrimSpace(effectiveAccount)))

	type threadSnap struct {
		PreMsgIDs     []string `json:"preMsgIDs"`
		ThreadSubject string   `json:"threadSubject"`
	}
	var snap threadSnap
	if err := client.Evaluate(ctx, page, `(() => {
		const root = document.querySelector('div[role="main"]');
		const ids = new Set();
		for (const el of root?.querySelectorAll('[data-message-id]') || []) {
			const mid = (el.getAttribute('data-message-id') || '').trim();
			const leg = (el.getAttribute('data-legacy-message-id') || '').trim();
			if (mid) ids.add(mid);
			if (leg) ids.add(leg);
		}
		return {
			preMsgIDs: Array.from(ids),
			threadSubject: (root?.querySelector('h2.hP')?.innerText || '').trim()
		};
	})()`, &snap); err != nil {
		return nil, fmt.Errorf("snapshot thread: %w", err)
	}
	if err := VerifyReplySubject(req.Subject, snap.ThreadSubject); err != nil {
		return nil, err
	}
	preSet := make(map[string]struct{}, len(snap.PreMsgIDs))
	for _, id := range snap.PreMsgIDs {
		preSet[id] = struct{}{}
	}

	var composerOpen bool
	if err := client.Evaluate(ctx, page, `(() => {
		const main = document.querySelector('div[role="main"]');
		if (!main) return false;
		for (const tb of main.querySelectorAll('div[role="textbox"][aria-label="Message Body"]')) {
			if (tb.closest('div[role="dialog"]')) continue;
			const r = tb.getBoundingClientRect();
			if (tb.offsetParent !== null || (r.width > 0 && r.height > 0)) return true;
		}
		return false;
	})()`, &composerOpen); err != nil {
		return nil, fmt.Errorf("probe inline reply composer: %w", err)
	}
	if composerOpen {
		return nil, errors.New("refusing to send: inline reply composer already open on thread")
	}

	replyLabel := "Reply"
	if req.ReplyAll {
		replyLabel = "Reply all"
	}
	replyLabelJSON, _ := json.Marshal(replyLabel)
	clickReplyExpr := fmt.Sprintf(`(() => {
		const main = document.querySelector('div[role="main"]');
		if (!main) return false;
		const want = %s;
		const vis = (el) => {
			const r = el.getBoundingClientRect();
			return el.offsetParent !== null || (r.width > 0 && r.height > 0);
		};
		const msgs = Array.from(main.querySelectorAll('[data-message-id]'));
		const lastMsg = msgs.length ? msgs[msgs.length - 1] : null;
		const scopes = [];
		if (lastMsg) scopes.push(lastMsg);
		const amns = [...main.querySelectorAll('div.amn')].filter(vis);
		let bottomBar = null;
		for (const bar of amns) {
			if (!lastMsg) break;
			const contained = lastMsg.contains(bar);
			const following = (lastMsg.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
			if (!contained && !following) continue;
			let inEarlier = false;
			for (let i = 0; i < msgs.length - 1; i++) {
				if (msgs[i].contains(bar)) { inEarlier = true; break; }
			}
			if (inEarlier) continue;
			bottomBar = bar;
		}
		if (bottomBar) scopes.push(bottomBar);
		if (scopes.length === 0) return false;
		const matches = [];
		for (const scope of scopes) {
			for (const el of scope.querySelectorAll('[role="link"], [role="button"], span[role="link"]')) {
				const t = (el.innerText || el.getAttribute('aria-label') || '').trim();
				if (t === want && vis(el)) matches.push(el);
			}
		}
		if (matches.length === 0) return false;
		matches[matches.length - 1].click();
		return true;
	})()`, string(replyLabelJSON))
	var clicked bool
	if err := client.Evaluate(ctx, page, clickReplyExpr, &clicked); err != nil || !clicked {
		return nil, fmt.Errorf("click %q on thread: missing or failed", replyLabel)
	}

	anchorReplyRootExpr := `(() => {
		const main = document.querySelector('div[role="main"]');
		if (!main || document.querySelector('div[role="dialog"]')) return false;
		const tbs = Array.from(main.querySelectorAll('div[role="textbox"][aria-label="Message Body"]'))
			.filter(tb => !tb.closest('div[role="dialog"]'));
		const vis = tbs.filter(tb => {
			const r = tb.getBoundingClientRect();
			return tb.offsetParent !== null || (r.width > 0 && r.height > 0);
		});
		if (vis.length !== 1) return false;
		const tb = vis[0];
		const root = tb.closest('.M9') || tb.closest('form');
		if (!root) return false;
		for (const el of document.querySelectorAll('[data-fulcrum-reply-root]')) {
			el.removeAttribute('data-fulcrum-reply-root');
		}
		root.setAttribute('data-fulcrum-reply-root', '1');
		return (tb.innerText || '').trim() === '';
	})()`
	if err := client.WaitForCondition(ctx, page, anchorReplyRootExpr, 15*time.Second); err != nil {
		return nil, fmt.Errorf("wait for anchored inline reply composer: %w", err)
	}

	var preExistingAttach bool
	if err := client.Evaluate(ctx, page, `(() => {
		`+jsReplyAttachmentHelper+`
		const root = document.querySelector('[data-fulcrum-reply-root="1"]');
		const cards = readReplyAttachmentCardNames(root);
		return cards.names.length > 0 || cards.unreadable > 0;
	})()`, &preExistingAttach); err != nil {
		return nil, fmt.Errorf("check pre-existing inline attachments: %w", err)
	}
	if preExistingAttach {
		return nil, errors.New("refusing to reuse inline reply with pre-existing attachment cards")
	}

	var baseline draftSnapshot
	if err := client.Evaluate(ctx, page, `(() => {
		const root = document.querySelector('[data-fulcrum-reply-root="1"]');
		const readChips = (el) => {
			const seen = new Set();
			for (const c of el?.querySelectorAll('[data-hovercard-id]') || []) {
				const id = (c.getAttribute('data-hovercard-id') || '').trim().toLowerCase();
				if (id) seen.add(id);
			}
			return Array.from(seen);
		};
		const fieldChips = (nameAttr, ariaLabel) => {
			if (!root) return [];
			const byName = root.querySelector('div[name="' + nameAttr + '"]');
			if (byName) return readChips(byName);
			const inp = root.querySelector('input[aria-label="' + ariaLabel + '"]');
			const row = inp ? (inp.closest('div[name]') || inp.closest('tr')) : null;
			return readChips(row);
		};
		return {
			to: fieldChips('to', 'To recipients'),
			cc: fieldChips('cc', 'CC recipients'),
			bcc: fieldChips('bcc', 'BCC recipients')
		};
	})()`, &baseline); err != nil {
		return nil, fmt.Errorf("snapshot baseline inline recipients: %w", err)
	}
	if len(req.To) == 0 && len(baseline.To) == 0 {
		return nil, errors.New("refusing reply with empty To: no explicit --to and no baseline recipients")
	}

	var expectedTo, expectedCC, expectedBCC []string
	if req.ExactRecipients {
		expectedTo = mergeAddressLists(req.To)
		expectedCC = mergeAddressLists(req.CC)
		expectedBCC = mergeAddressLists(req.BCC)
	} else {
		expectedTo = mergeAddressLists(baseline.To, req.To)
		expectedCC = mergeAddressLists(baseline.CC, req.CC)
		expectedBCC = mergeAddressLists(baseline.BCC, req.BCC)
	}

	port := req.CDPPort
	if port <= 0 {
		var discErr error
		port, discErr = client.DiscoverCDPPort()
		if discErr != nil {
			return nil, fmt.Errorf("discover CDP port: %w", discErr)
		}
	}

	if len(req.To) > 0 {
		if err := fillInlineRecipients(ctx, port, targetID, "To", req.To); err != nil {
			return nil, err
		}
	}
	if len(req.CC) > 0 {
		if err := fillInlineRecipients(ctx, port, targetID, "Cc", req.CC); err != nil {
			return nil, err
		}
	}
	if len(req.BCC) > 0 {
		if err := fillInlineRecipients(ctx, port, targetID, "Bcc", req.BCC); err != nil {
			return nil, err
		}
	}

	bodyJSON, _ := json.Marshal(req.Body)
	fillBodyExpr := fmt.Sprintf(`(() => {
		const tb = document.querySelector('[data-fulcrum-reply-root="1"] div[role="textbox"][aria-label="Message Body"]');
		if (!tb) return false;
		tb.focus();
		tb.innerText = %s;
		tb.dispatchEvent(new InputEvent('input', {bubbles: true}));
		return true;
	})()`, string(bodyJSON))
	var bodyFilled bool
	if err := client.Evaluate(ctx, page, fillBodyExpr, &bodyFilled); err != nil {
		return nil, fmt.Errorf("fill inline Message Body: %w", err)
	}
	if !bodyFilled {
		return nil, errors.New("fill inline Message Body: textbox not found in reply composer")
	}

	fileSel := `[data-fulcrum-reply-root="1"] input[type="file"][name="Filedata"]`
	if len(stagedPaths) > 0 {
		var fileCount float64
		if err := client.Evaluate(ctx, page, `document.querySelectorAll('[data-fulcrum-reply-root="1"] input[type="file"][name="Filedata"]').length`, &fileCount); err != nil {
			return nil, fmt.Errorf("count inline file inputs: %w", err)
		}
		if int(fileCount) != 1 {
			return nil, fmt.Errorf("expected exactly 1 Filedata input in reply composer, got %v", fileCount)
		}
		if err := cdp.SetFileInputFiles(ctx, port, targetID, fileSel, stagedPaths); err != nil {
			return nil, fmt.Errorf("upload inline attachments: %w", err)
		}
		namesJSON, _ := json.Marshal(attachmentNames(attachReceipts))
		waitAttachExpr := fmt.Sprintf(`(() => {
			%s
			const root = document.querySelector('[data-fulcrum-reply-root="1"]');
			if (!root || root.querySelector('[role="progressbar"]')) return false;
			const got = readReplyAttachmentCardNames(root);
			return got.unreadable === 0 && replyAttachmentMultisetEqual(%s, got.names);
		})()`, jsReplyAttachmentHelper, string(namesJSON))
		if err := client.WaitForCondition(ctx, page, waitAttachExpr, 30*time.Second); err != nil {
			return nil, fmt.Errorf("wait for inline attachment upload: %w", err)
		}
	}

	var verified draftSnapshot
	if err := client.Evaluate(ctx, page, `(() => {
		const main = document.querySelector('div[role="main"]');
		const root = document.querySelector('[data-fulcrum-reply-root="1"]');
		const readChips = (el) => {
			const seen = new Set();
			for (const c of el?.querySelectorAll('[data-hovercard-id]') || []) {
				const id = (c.getAttribute('data-hovercard-id') || '').trim().toLowerCase();
				if (id) seen.add(id);
			}
			return Array.from(seen);
		};
		const fieldChips = (nameAttr, ariaLabel) => {
			if (!root) return [];
			const byName = root.querySelector('div[name="' + nameAttr + '"]');
			if (byName) return readChips(byName);
			const inp = root.querySelector('input[aria-label="' + ariaLabel + '"]');
			const row = inp ? (inp.closest('div[name]') || inp.closest('tr')) : null;
			return readChips(row);
		};
		return {
			subject: (main?.querySelector('h2.hP')?.innerText || '').trim(),
			body: (root?.querySelector('div[aria-label="Message Body"]')?.innerText || '').trim(),
			to: fieldChips('to', 'To recipients'),
			cc: fieldChips('cc', 'CC recipients'),
			bcc: fieldChips('bcc', 'BCC recipients'),
			all: readChips(root)
		};
	})()`, &verified); err != nil {
		return nil, fmt.Errorf("verify inline reply draft: %w", err)
	}

	verifyReq := req
	verifyReq.Subject = snap.ThreadSubject
	verifyReq.To = expectedTo
	verifyReq.CC = expectedCC
	verifyReq.BCC = expectedBCC
	if err := verifyDraftState(verifyReq, verified); err != nil {
		return nil, err
	}

	subjectOut := snap.ThreadSubject
	if strings.TrimSpace(req.Subject) != "" {
		subjectOut = req.Subject
	}

	receipt := &Receipt{
		OperationID:   req.OperationID,
		Account:       effectiveAccount,
		To:            verified.To,
		CC:            verified.CC,
		BCC:           verified.BCC,
		Subject:       subjectOut,
		Body:          req.Body,
		Attachments:   attachReceipts,
		ReplyThreadID: req.ReplyThreadID,
		ReplyAll:      req.ReplyAll,
		Digest:        strings.TrimSpace(req.Digest),
	}

	if !req.Send {
		if !req.KeepDraft {
			_ = client.Evaluate(ctx, page, `(() => {
				const root = document.querySelector('[data-fulcrum-reply-root="1"]');
				const btn = root?.querySelector('[aria-label*="Discard draft"], [data-tooltip*="Discard"]');
				if (btn) btn.click();
				return Boolean(btn);
			})()`, nil)
			_ = client.WaitForCondition(ctx, page, `!document.querySelector('[data-fulcrum-reply-root="1"]')`, 5*time.Second)
		}
		receipt.Status = "dry_run"
		receipt.ElapsedMS = time.Since(started).Milliseconds()
		return receipt, nil
	}

	if req.BeforeSend != nil {
		if err := req.BeforeSend(); err != nil {
			return nil, fmt.Errorf("pre-send state transition failed (Send NOT clicked): %w", err)
		}
	}

	attachNamesJSON, _ := json.Marshal(attachmentNames(attachReceipts))
	toJSON, _ := json.Marshal(expectedTo)
	ccJSON, _ := json.Marshal(expectedCC)
	bccJSON, _ := json.Marshal(expectedBCC)
	sendClickExpr := fmt.Sprintf(`(() => {
		%s
		const wantThreadID = %s;
		const main = document.querySelector('div[role="main"]');
		const root = document.querySelector('[data-fulcrum-reply-root="1"]');
		if (!root || !main) return false;
		if (!main.contains(root)) return false;
		const hash = (location.hash || '').split('?')[0];
		const seg = hash.split('/').filter(Boolean).pop() || '';
		if (seg !== wantThreadID) return false;
		const legEl = main.querySelector('[data-legacy-thread-id]');
		if (legEl) {
			const lt = (legEl.getAttribute('data-legacy-thread-id') || '').trim();
			if (lt && lt !== wantThreadID) return false;
		}
		const readChips = (el) => {
			const seen = new Set();
			for (const c of el?.querySelectorAll('[data-hovercard-id]') || []) {
				const id = (c.getAttribute('data-hovercard-id') || '').trim().toLowerCase();
				if (id) seen.add(id);
			}
			return Array.from(seen);
		};
		const fieldChips = (nameAttr, ariaLabel) => {
			const byName = root.querySelector('div[name="' + nameAttr + '"]');
			if (byName) return readChips(byName);
			const inp = root.querySelector('input[aria-label="' + ariaLabel + '"]');
			const row = inp ? (inp.closest('div[name]') || inp.closest('tr')) : null;
			return readChips(row);
		};
		if (!chipSetEqual(%s, fieldChips('to', 'To recipients'))) return false;
		if (!chipSetEqual(%s, fieldChips('cc', 'CC recipients'))) return false;
		if (!chipSetEqual(%s, fieldChips('bcc', 'BCC recipients'))) return false;
		const cards = readReplyAttachmentCardNames(root);
		if (cards.unreadable > 0 || !replyAttachmentMultisetEqual(%s, cards.names)) return false;
		const btn = Array.from(root.querySelectorAll('[role="button"]')).find(b => /^send$/i.test((b.innerText || b.getAttribute('aria-label') || '').trim()));
		if (btn) { btn.click(); return true; }
		return false;
	})()`, jsReplyAttachmentHelper, string(threadJSON), string(toJSON), string(ccJSON), string(bccJSON), string(attachNamesJSON))
	var sentClick bool
	if err := client.Evaluate(ctx, page, sendClickExpr, &sentClick); err != nil {
		return nil, fmt.Errorf("click Send in inline reply composer: %w", err)
	}
	if !sentClick {
		return nil, errors.New("click Send in inline reply composer: Send button not found")
	}

	preJSON, _ := json.Marshal(snap.PreMsgIDs)
	waitThreadAfterSendExpr := fmt.Sprintf(`(() => {
		const wantID = %s;
		const pre = new Set(%s);
		const wantAcct = (%s || '').trim().toLowerCase();
		const main = document.querySelector('div[role="main"]');
		const h = main?.querySelector('h2.hP');
		const hash = (location.hash || '').split('?')[0];
		const seg = hash.split('/').filter(Boolean).pop() || '';
		if (seg !== wantID) return false;
		const leg = main?.querySelector('[data-legacy-thread-id]');
		if (leg) {
			const lt = (leg.getAttribute('data-legacy-thread-id') || '').trim();
			if (lt && lt !== wantID) return false;
		}
		const extractSender = (m) => {
			const hdr = m.querySelector('.gE') || m.querySelector('h3');
			if (!hdr) return '';
			const el = hdr.querySelector('span.gD[email]') || hdr.querySelector('.gD[email]') || hdr.querySelector('span.go[email]');
			return (el?.getAttribute('email') || '').trim().toLowerCase();
		};
		const msgs = main?.querySelectorAll('[data-message-id]') || [];
		let hasNew = false;
		for (const el of msgs) {
			const mid = (el.getAttribute('data-message-id') || '').trim();
			const legId = (el.getAttribute('data-legacy-message-id') || '').trim();
			if (!mid && !legId) continue;
			if (mid && pre.has(mid)) continue;
			if (legId && pre.has(legId)) continue;
			if (wantAcct) {
				const sender = extractSender(el);
				if (sender !== wantAcct) continue;
			}
			hasNew = true;
			break;
		}
		return Boolean(h && hasNew);
	})()`, string(threadJSON), string(preJSON), string(accountJSON))
	waitSentToastExpr := `(() => {
		const alerts = Array.from(document.querySelectorAll('[role="alert"], .bAq, .vh')).map(e => (e.innerText || '').trim());
		return alerts.some(a => /message sent/i.test(a));
	})()`
	if err := client.WaitForCondition(ctx, page, waitSentToastExpr, 25*time.Second); err != nil {
		return nil, fmt.Errorf("wait for inline reply Message sent confirmation: %w", err)
	}
	receipt.SentAtUTC = time.Now().UTC().Format(time.RFC3339)

	threadNavURL := fmt.Sprintf("https://mail.google.com/mail/u/0/#all/%s", req.ReplyThreadID)
	if err := client.Navigate(ctx, page, threadNavURL); err != nil {
		return nil, fmt.Errorf("reload thread for sent verification: %w", err)
	}
	if err := client.WaitForCondition(ctx, page, waitThreadAfterSendExpr, 30*time.Second); err != nil {
		if err2 := client.Navigate(ctx, page, fmt.Sprintf("https://mail.google.com/mail/u/0/#sent/%s", req.ReplyThreadID)); err2 != nil {
			return nil, fmt.Errorf("wait for thread %s after send: %w", req.ReplyThreadID, err)
		}
		if err2 := client.WaitForCondition(ctx, page, waitThreadAfterSendExpr, 30*time.Second); err2 != nil {
			return nil, fmt.Errorf("wait for thread %s in #sent after send: %w", req.ReplyThreadID, err2)
		}
	}

	if len(attachReceipts) > 0 {
		namesJSON, _ := json.Marshal(attachmentNames(attachReceipts))
		waitAttachCardsExpr := fmt.Sprintf(`(() => {
			const pre = new Set(%s);
			const msgs = Array.from(document.querySelectorAll('div[role="main"] [data-message-id]'));
			let msg = null;
			for (const m of msgs) {
				const mid = (m.getAttribute('data-message-id') || '').trim();
				const leg = (m.getAttribute('data-legacy-message-id') || '').trim();
				if (mid && pre.has(mid)) continue;
				if (leg && pre.has(leg)) continue;
				msg = m;
			}
			if (!msg) return false;
			const found = new Set();
			for (const el of msg.querySelectorAll('[download_url]')) {
				const du = el.getAttribute('download_url') || '';
				const parts = du.split(':');
				if (parts.length >= 3) found.add(decodeURIComponent(parts[1]));
			}
			for (const el of msg.querySelectorAll('span.aV3')) {
				const t = (el.innerText || '').trim();
				if (t) found.add(t);
			}
			return %s.every(n => found.has(n));
		})()`, string(preJSON), string(namesJSON))
		_ = client.WaitForCondition(ctx, page, waitAttachCardsExpr, 8*time.Second)
	}

	preSetJSON, _ := json.Marshal(snap.PreMsgIDs)
	inspectSentExpr := fmt.Sprintf(`(() => {
		%s
		%s
		const pre = new Set(%s);
		const wantAcct = (%s || '').trim().toLowerCase();
		const msgs = Array.from(document.querySelectorAll('div[role="main"] [data-message-id]'));
		const unseen = msgs.filter(m => {
			const mid = (m.getAttribute('data-message-id') || '').trim();
			const leg = (m.getAttribute('data-legacy-message-id') || '').trim();
			if (mid && pre.has(mid)) return false;
			if (leg && pre.has(leg)) return false;
			return true;
		});
		const subject = (document.querySelector('div[role="main"] h2.hP')?.innerText || '').trim();
		const extractSender = (m) => {
			const hdr = m.querySelector('.gE') || m.querySelector('h3');
			if (!hdr) return '';
			const el = hdr.querySelector('span.gD[email]') || hdr.querySelector('.gD[email]') || hdr.querySelector('span.go[email]');
			return (el?.getAttribute('email') || '').trim().toLowerCase();
		};
		const extractRecipients = (m) => {
			const out = new Set();
			const hdr = m.querySelector('.gE') || m.querySelector('h3');
			const senderEl = hdr?.querySelector('span.gD[email]') || hdr?.querySelector('.gD[email]') || hdr?.querySelector('span.go[email]');
			for (const el of m.querySelectorAll('span.g2[email], .hb [email], .gE [email]')) {
				if (el === senderEl || (senderEl && senderEl.contains(el))) continue;
				const addr = (el.getAttribute('email') || '').trim().toLowerCase();
				if (addr) out.add(addr);
			}
			return Array.from(out);
		};
		const outgoing = unseen.filter(m => {
			const sender = extractSender(m);
			if (!wantAcct) return true;
			return sender === wantAcct;
		});
		if (outgoing.length !== 1) {
			return {url: location.href, subject, error: outgoing.length === 0 ? 'no unseen outgoing message matched account' : 'multiple unseen outgoing messages match account'};
		}
		const msg = outgoing[0];
		const mid = (msg.getAttribute('data-message-id') || '').trim();
		const leg = (msg.getAttribute('data-legacy-message-id') || '').trim();
		const hash = (location.hash || '').split('?')[0];
		const seg = hash.split('/').filter(Boolean).pop() || '';
		const wantID = %s;
		if (seg !== wantID) return {url: location.href, subject, error: 'thread hash segment mismatch'};
		const sender = extractSender(msg);
		const attachCards = readReplyAttachmentCardNames(msg);
		const attachNames = attachCards.names;
		const a3s = msg.querySelector('.a3s');
		const body = quoteStrippedBodyText(a3s);
		return {
			url: location.href,
			subject,
			messageId: leg || mid,
			messageIdModern: mid,
			messageIdLegacy: leg,
			sender,
			recipients: extractRecipients(msg),
			attachments: attachNames,
			unreadableAttachments: attachCards.unreadable,
			body,
			preview: (msg.innerText || '').replace(/\\s+/g, ' ').trim().slice(0, 260)
		};
	})()`, jsQuoteStrippedBodyText, jsReplyAttachmentHelper, string(preSetJSON), string(accountJSON), string(threadJSON))

	type sentInspect struct {
		sentMessageSnapshot
		Error                   string `json:"error"`
		MessageIDModern         string `json:"messageIdModern"`
		MessageIDLegacy         string `json:"messageIdLegacy"`
		UnreadableAttachments   int    `json:"unreadableAttachments"`
	}
	var inspect sentInspect
	if err := client.Evaluate(ctx, page, inspectSentExpr, &inspect); err != nil {
		return nil, fmt.Errorf("inspect sent reply message: %w", err)
	}
	if inspect.Error != "" {
		return nil, fmt.Errorf("sent reply thread inspection: %s", inspect.Error)
	}
	if inspect.UnreadableAttachments > 0 {
		return nil, fmt.Errorf("sent reply has %d unreadable attachment card(s)", inspect.UnreadableAttachments)
	}
	if !URLHashThreadSegment(inspect.URL, req.ReplyThreadID) {
		return nil, fmt.Errorf("opened URL hash does not match thread %q: %s", req.ReplyThreadID, inspect.URL)
	}
	sentMsg := inspect.sentMessageSnapshot
	if inspect.MessageIDModern != "" {
		if _, ok := preSet[inspect.MessageIDModern]; ok {
			return nil, fmt.Errorf("sent data-message-id %q was already in thread before send", inspect.MessageIDModern)
		}
	}
	if inspect.MessageIDLegacy != "" {
		if _, ok := preSet[inspect.MessageIDLegacy]; ok {
			return nil, fmt.Errorf("sent data-legacy-message-id %q was already in thread before send", inspect.MessageIDLegacy)
		}
	}
	sentMsg.MessageID = inspect.MessageIDLegacy
	if sentMsg.MessageID == "" {
		sentMsg.MessageID = inspect.MessageIDModern
	}

	verifySentReq := req
	verifySentReq.Subject = subjectOut
	verifySentReq.To = receipt.To
	verifySentReq.CC = receipt.CC
	verifySentReq.BCC = receipt.BCC
	verifySentReq.Account = effectiveAccount
	if err := verifySentMessage(verifySentReq, attachReceipts, sentMsg); err != nil {
		return nil, fmt.Errorf("sent reply verification failed: %w", err)
	}

	receipt.Status = "sent"
	receipt.VerifiedInSent = true
	receipt.SentMessageID = sentMsg.MessageID
	receipt.SentMessageURL = sentMsg.URL
	receipt.SentRowPreview = sentMsg.Preview
	receipt.ElapsedMS = time.Since(started).Milliseconds()
	return receipt, nil
}

func fillInlineRecipients(ctx context.Context, cdpPort int, targetID, field string, addrs []string) error {
	var focusExpr string
	switch field {
	case "To":
		focusExpr = `(() => {
			const root = document.querySelector('[data-fulcrum-reply-root="1"]');
			if (!root) return false;
			const inp = root.querySelector('input[aria-label="To recipients"]');
			if (!inp) return false;
			inp.focus();
			return document.activeElement === inp;
		})()`
	case "Cc":
		focusExpr = `(() => {
			const root = document.querySelector('[data-fulcrum-reply-root="1"]');
			if (!root) return false;
			const btn = root.querySelector('span[aria-label*="Add Cc"]');
			if (btn) btn.click();
			const inp = root.querySelector('input[aria-label="CC recipients"]');
			if (!inp) return false;
			inp.focus();
			return document.activeElement === inp;
		})()`
	case "Bcc":
		focusExpr = `(() => {
			const root = document.querySelector('[data-fulcrum-reply-root="1"]');
			if (!root) return false;
			const btn = root.querySelector('span[aria-label*="Add Bcc"]');
			if (btn) btn.click();
			const inp = root.querySelector('input[aria-label="BCC recipients"]');
			if (!inp) return false;
			inp.focus();
			return document.activeElement === inp;
		})()`
	default:
		return fmt.Errorf("unknown recipient field %q", field)
	}
	if err := cdp.FillRecipientChips(ctx, cdpPort, targetID, focusExpr, addrs); err != nil {
		return fmt.Errorf("fill inline %s (%v): %w", field, addrs, err)
	}
	return nil
}

// extractEmailFromAccountLabel parses the single mailbox email from a Gmail account widget aria-label.
func extractEmailFromAccountLabel(label string) (string, error) {
	label = strings.TrimSpace(label)
	if label == "" {
		return "", fmt.Errorf("empty Google Account aria-label")
	}
	if strings.ContainsAny(label, "()") {
		if !strings.HasSuffix(label, ")") {
			return "", fmt.Errorf("malformed account label %q", label)
		}
		open := strings.LastIndexByte(label, '(')
		if open < 0 {
			return "", fmt.Errorf("malformed account label %q", label)
		}
		inside := strings.TrimSpace(label[open+1 : len(label)-1])
		if inside == "" || strings.ContainsAny(inside, " \t\r\n()") || !strings.Contains(inside, "@") {
			return "", fmt.Errorf("no mailbox email in account label %q", label)
		}
		return strings.ToLower(inside), nil
	}
	fields := strings.FieldsFunc(label, func(r rune) bool {
		return r == ' ' || r == '\t' || r == '\n' || r == '\r' || r == '<' || r == '>' || r == ',' || r == ';'
	})
	var tokens []string
	for _, f := range fields {
		if strings.Contains(f, "@") {
			tokens = append(tokens, f)
		}
	}
	if len(tokens) != 1 {
		return "", fmt.Errorf("expected exactly one email in account label %q", label)
	}
	return strings.ToLower(strings.TrimSpace(tokens[0])), nil
}

// gmailAccountMismatch enforces exact whole-token single-mailbox identity (matching work-intake AccountMismatch).
func gmailAccountMismatch(probeAccount, want string) bool {
	want = strings.TrimSpace(want)
	if want == "" {
		return false
	}
	probeAccount = strings.TrimSpace(probeAccount)
	if probeAccount == "" {
		return true
	}
	if strings.ContainsAny(probeAccount, "()") {
		if !strings.HasSuffix(probeAccount, ")") {
			return true
		}
		open := strings.LastIndexByte(probeAccount, '(')
		if open < 0 {
			return true
		}
		inside := strings.TrimSpace(probeAccount[open+1 : len(probeAccount)-1])
		if inside == "" || strings.ContainsAny(inside, " \t\r\n()") || !strings.Contains(inside, "@") {
			return true
		}
		return !strings.EqualFold(inside, want)
	}
	fields := strings.FieldsFunc(probeAccount, func(r rune) bool {
		return r == ' ' || r == '\t' || r == '\n' || r == '\r' || r == '<' || r == '>' || r == ',' || r == ';'
	})
	var tokens []string
	for _, f := range fields {
		if strings.Contains(f, "@") {
			tokens = append(tokens, f)
		}
	}
	return len(tokens) != 1 || !strings.EqualFold(tokens[0], want)
}
