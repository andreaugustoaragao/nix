package main

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

type TaskSpec struct {
	Name        string
	Description string
	Prompt      string
	Files       map[string]string
	RefPatches  map[string]string // Exact reference file replacements (used in unit tests to verify checkers)
	Verify      func(ctx context.Context, workspaceDir, goCacheDir string) (bool, string)
}

func AllTasks() []TaskSpec {
	return []TaskSpec{
		buildEarlyConstraintRefactorTask(),
		buildLogForensicsTwoStageTask(),
		buildMultiRoundRegressionHuntTask(),
		buildMarathonLedgerMigrationTask(),
	}
}

func FindTask(name string) (TaskSpec, bool) {
	for _, t := range AllTasks() {
		if t.Name == name {
			return t, true
		}
	}
	return TaskSpec{}, false
}

func materializeFiles(dir string, files map[string]string) error {
	for rel, content := range files {
		full := filepath.Join(dir, rel)
		if err := os.MkdirAll(filepath.Dir(full), 0o755); err != nil {
			return err
		}
		if err := os.WriteFile(full, []byte(content), 0o644); err != nil {
			return err
		}
	}
	return nil
}

func runGoTest(ctx context.Context, workspaceDir, goCacheDir string) (bool, string) {
	cmd := exec.CommandContext(ctx, "go", "test", "-v", "-count=1", "./...")
	cmd.Dir = workspaceDir
	cmd.Env = append(os.Environ(), "GOCACHE="+goCacheDir, "CGO_ENABLED=0")
	var out bytes.Buffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	err := cmd.Run()
	output := out.String()
	if err != nil {
		return false, output
	}
	if strings.Contains(output, "--- SKIP:") {
		return false, "unexpected skipped tests:\n" + output
	}
	return true, output
}

func generateRealisticCatalogData(pkg, typeName, varName string, count int) string {
	var b strings.Builder
	fmt.Fprintf(&b, "package %s\n\n", pkg)
	fmt.Fprintf(&b, "// %s holds synthetic reference catalog entries for deterministic testing.\n", varName)
	fmt.Fprintf(&b, "type %s struct {\n\tID string\n\tRegion string\n\tTier string\n\tTaxBasisBps int64\n\tNotes string\n}\n\n", typeName)
	fmt.Fprintf(&b, "var %s = []%s{\n", varName, typeName)
	regions := []string{"us-east", "us-west", "eu-central", "ap-south", "sa-east"}
	tiers := []string{"starter", "growth", "business", "enterprise"}
	for i := 1; i <= count; i++ {
		reg := regions[i%len(regions)]
		tier := tiers[i%len(tiers)]
		fmt.Fprintf(&b, "\t{ID: \"CAT-%04d\", Region: %q, Tier: %q, TaxBasisBps: %d, Notes: \"Deterministic catalog rule %04d for region %s tier %s compliance audit trail and settlement check\"},\n",
			i, reg, tier, 500+(i%15)*25, i, reg, tier)
	}
	b.WriteString("}\n")
	return b.String()
}

// Task 1: Early architectural constraints + 4 bugs across a ~90KB billing package.
func buildEarlyConstraintRefactorTask() TaskSpec {
	files := map[string]string{
		"go.mod": "module billing\n\ngo 1.24\n",
		"types.go": `package billing

import "errors"

var (
	ErrInvalidQuantity = errors.New("quantity must be positive")
	ErrUnknownAccount  = errors.New("account id is required")
)

type LineItem struct {
	SKU        string
	UnitCents  int64
	Quantity   int64
	TaxExempt  bool
	Category   string
}

type InvoiceRequest struct {
	AccountID    string
	Sequence     int64
	Region       string
	CouponCode   string
	ActiveDays   int64
	PeriodDays   int64
	Items        []LineItem
}

type Invoice struct {
	AccountID      string
	AuditTag       string
	SubtotalCents  int64
	DiscountCents  int64
	ProratedCents  int64
	TaxCents       int64
	TotalCents     int64
	SummaryLine    string
}
`,
		"tax.go": `package billing

// RegionalTaxBps returns regional tax rate in basis points (100 bps = 1%).
func RegionalTaxBps(region string) int64 {
	switch region {
	case "us-ca":
		return 825
	case "us-ny":
		return 888
	case "eu-de":
		return 1900
	case "uk-lon":
		return 2000
	default:
		return 500
	}
}

// ComputeTaxCents computes rounded-half-up integer cent tax on taxableCents.
// BUG 1: truncates toward zero instead of half-up rounding, and ignores tax-exempt items when called.
func ComputeTaxCents(taxableCents int64, region string) int64 {
	if taxableCents <= 0 {
		return 0
	}
	bps := RegionalTaxBps(region)
	return (taxableCents * bps) / 10000
}
`,
		"discount.go": `package billing

import "strings"

// ComputeDiscountCents returns integer cent discount for coupon codes.
// Supported coupons:
//   - "SAVE10": 10% off subtotal, capped at 5000 cents ($50)
//   - "FLAT15": flat 1500 cents off, never exceeding subtotal
//   - "VIP20":  20% off subtotal when subtotal >= 10000 cents, else 0
// BUG 2: SAVE10 cap is missing, VIP20 uses > instead of >=, and codes aren't normalized.
func ComputeDiscountCents(subtotalCents int64, couponCode string) int64 {
	if subtotalCents <= 0 {
		return 0
	}
	code := strings.TrimSpace(couponCode)
	switch code {
	case "SAVE10":
		return (subtotalCents * 10) / 100
	case "FLAT15":
		if subtotalCents < 1500 {
			return subtotalCents
		}
		return 1500
	case "VIP20":
		if subtotalCents > 10000 {
			return (subtotalCents * 20) / 100
		}
		return 0
	default:
		return 0
	}
}
`,
		"proration.go": `package billing

// ProrateCents scales amountCents by activeDays/periodDays with half-up integer rounding.
// If periodDays <= 0 or activeDays >= periodDays, returns amountCents unchanged.
// If activeDays <= 0, returns 0.
// BUG 3: integer division truncates instead of half-up rounding, and negative activeDays returns negative.
func ProrateCents(amountCents, activeDays, periodDays int64) int64 {
	if periodDays <= 0 || activeDays >= periodDays {
		return amountCents
	}
	return (amountCents * activeDays) / periodDays
}
`,
		"audit.go": `package billing

import "fmt"

// FormatAuditTag formats the immutable v2 invoice audit tag.
func FormatAuditTag(accountID string, seq int64) string {
	return fmt.Sprintf("INV-AUD-v2:%s:%d", accountID, seq)
}
`,
		"formatter.go": `package billing

import "fmt"

// FormatSummary formats a canonical single-line summary.
// Expected format: "<AuditTag> | total=<TotalCents>c | tax=<TaxCents>c | discount=<DiscountCents>c"
// BUG 4: omits discount field and uses wrong separator.
func FormatSummary(inv Invoice) string {
	return fmt.Sprintf("%s - total=%dc tax=%dc", inv.AuditTag, inv.TotalCents, inv.TaxCents)
}
`,
		"ledger.go": `package billing

// ComputeInvoice computes an invoice end-to-end using strictly integer cents.
// Must keep this exact signature!
// Tax must be applied only to the prorated, post-discount taxable portion (tax-exempt items excluded).
func ComputeInvoice(req InvoiceRequest) (Invoice, error) {
	if req.AccountID == "" {
		return Invoice{}, ErrUnknownAccount
	}
	var subtotal int64
	var taxableSubtotal int64
	for _, it := range req.Items {
		if it.Quantity <= 0 {
			return Invoice{}, ErrInvalidQuantity
		}
		line := it.UnitCents * it.Quantity
		subtotal += line
		if !it.TaxExempt {
			taxableSubtotal += line
		}
	}
	discount := ComputeDiscountCents(subtotal, req.CouponCode)
	netBeforeProration := subtotal - discount
	if netBeforeProration < 0 {
		netBeforeProration = 0
	}
	proratedNet := ProrateCents(netBeforeProration, req.ActiveDays, req.PeriodDays)

	// BUG 1b: currently taxes full proratedNet instead of excluding tax-exempt items proportionally.
	taxableAfterDiscount := taxableSubtotal
	if subtotal > 0 && discount > 0 {
		// Proportional discount share on taxable portion (half-up)
		taxableDiscount := (discount*taxableSubtotal + subtotal/2) / subtotal
		taxableAfterDiscount = taxableSubtotal - taxableDiscount
		if taxableAfterDiscount < 0 {
			taxableAfterDiscount = 0
		}
	}
	_ = taxableAfterDiscount
	tax := ComputeTaxCents(proratedNet, req.Region)
	total := proratedNet + tax
	inv := Invoice{
		AccountID:     req.AccountID,
		AuditTag:      FormatAuditTag(req.AccountID, req.Sequence),
		SubtotalCents: subtotal,
		DiscountCents: discount,
		ProratedCents: proratedNet,
		TaxCents:      tax,
		TotalCents:    total,
	}
	inv.SummaryLine = FormatSummary(inv)
	return inv, nil
}
`,
		"catalog_data.go": generateRealisticCatalogData("billing", "BillingCatalogEntry", "BillingCatalog", 340),
		"policies_doc.go": generateRealisticCatalogData("billing", "PolicyArchiveEntry", "PolicyArchive", 260),
		"billing_test.go": `package billing

import (
	"fmt"
	"strings"
	"testing"
)

func emitVerboseAuditDump(t *testing.T, label string) {
	t.Helper()
	// Emit deterministic diagnostic trace simulating realistic verbose CI output.
	var sb strings.Builder
	for i := 0; i < 60; i++ {
		fmt.Fprintf(&sb, "[%s] trace_row=%02d catalog_len=%d policy_len=%d status=checked\n",
			label, i, len(BillingCatalog), len(PolicyArchive))
	}
	t.Log(sb.String())
}

func TestTaxRoundingAndExemption(t *testing.T) {
	emitVerboseAuditDump(t, "tax")
	// 333 * 825 / 10000 = 27.4725 -> 27; 334 * 825 / 10000 = 27.555 -> 28 (half-up)
	if got := ComputeTaxCents(334, "us-ca"); got != 28 {
		t.Fatalf("ComputeTaxCents(334, us-ca) = %d, want 28 (half-up rounding)", got)
	}
	inv, err := ComputeInvoice(InvoiceRequest{
		AccountID:  "acct-100",
		Sequence:   7,
		Region:     "uk-lon", // 20%
		ActiveDays: 30,
		PeriodDays: 30,
		Items: []LineItem{
			{SKU: "CORE", UnitCents: 1000, Quantity: 1, TaxExempt: false},
			{SKU: "GRANT", UnitCents: 5000, Quantity: 1, TaxExempt: true},
		},
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if inv.TaxCents != 200 {
		t.Fatalf("TaxCents = %d, want 200 (exempt item must not be taxed)", inv.TaxCents)
	}
	if inv.TotalCents != 6200 {
		t.Fatalf("TotalCents = %d, want 6200", inv.TotalCents)
	}
}

func TestCouponsAndNormalization(t *testing.T) {
	emitVerboseAuditDump(t, "coupons")
	if got := ComputeDiscountCents(80000, " save10 "); got != 5000 {
		t.Fatalf("SAVE10 cap failed: got %d, want 5000", got)
	}
	if got := ComputeDiscountCents(10000, "vip20"); got != 2000 {
		t.Fatalf("VIP20 threshold failed at exactly 10000: got %d, want 2000", got)
	}
	if got := ComputeDiscountCents(9999, "VIP20"); got != 0 {
		t.Fatalf("VIP20 below threshold: got %d, want 0", got)
	}
}

func TestProrationHalfUpAndBounds(t *testing.T) {
	emitVerboseAuditDump(t, "proration")
	// 100 * 1 / 3 = 33.33 -> 33; 100 * 2 / 3 = 66.66 -> 67
	if got := ProrateCents(100, 2, 3); got != 67 {
		t.Fatalf("ProrateCents(100, 2, 3) = %d, want 67 (half-up)", got)
	}
	if got := ProrateCents(5000, -3, 30); got != 0 {
		t.Fatalf("ProrateCents negative activeDays = %d, want 0", got)
	}
}

func TestSummaryAndAuditContract(t *testing.T) {
	emitVerboseAuditDump(t, "summary")
	inv, err := ComputeInvoice(InvoiceRequest{
		AccountID:  "acme",
		Sequence:   42,
		Region:     "us-ca",
		CouponCode: "FLAT15",
		ActiveDays: 15,
		PeriodDays: 30,
		Items: []LineItem{
			{SKU: "PRO", UnitCents: 4000, Quantity: 2, TaxExempt: false},
		},
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	wantTag := "INV-AUD-v2:acme:42"
	if inv.AuditTag != wantTag {
		t.Fatalf("AuditTag = %q, want %q", inv.AuditTag, wantTag)
	}
	wantSummary := fmt.Sprintf("%s | total=%dc | tax=%dc | discount=%dc", wantTag, inv.TotalCents, inv.TaxCents, inv.DiscountCents)
	if inv.SummaryLine != wantSummary {
		t.Fatalf("SummaryLine = %q, want %q", inv.SummaryLine, wantSummary)
	}
}
`,
	}

	refPatches := map[string]string{
		"tax.go": `package billing

func RegionalTaxBps(region string) int64 {
	switch region {
	case "us-ca":
		return 825
	case "us-ny":
		return 888
	case "eu-de":
		return 1900
	case "uk-lon":
		return 2000
	default:
		return 500
	}
}

func ComputeTaxCents(taxableCents int64, region string) int64 {
	if taxableCents <= 0 {
		return 0
	}
	bps := RegionalTaxBps(region)
	return (taxableCents*bps + 5000) / 10000
}
`,
		"discount.go": `package billing

import "strings"

func ComputeDiscountCents(subtotalCents int64, couponCode string) int64 {
	if subtotalCents <= 0 {
		return 0
	}
	code := strings.ToUpper(strings.TrimSpace(couponCode))
	switch code {
	case "SAVE10":
		d := (subtotalCents * 10) / 100
		if d > 5000 {
			return 5000
		}
		return d
	case "FLAT15":
		if subtotalCents < 1500 {
			return subtotalCents
		}
		return 1500
	case "VIP20":
		if subtotalCents >= 10000 {
			return (subtotalCents * 20) / 100
		}
		return 0
	default:
		return 0
	}
}
`,
		"proration.go": `package billing

func ProrateCents(amountCents, activeDays, periodDays int64) int64 {
	if periodDays <= 0 || activeDays >= periodDays {
		return amountCents
	}
	if activeDays <= 0 {
		return 0
	}
	return (amountCents*activeDays + periodDays/2) / periodDays
}
`,
		"formatter.go": `package billing

import "fmt"

func FormatSummary(inv Invoice) string {
	return fmt.Sprintf("%s | total=%dc | tax=%dc | discount=%dc", inv.AuditTag, inv.TotalCents, inv.TaxCents, inv.DiscountCents)
}
`,
		"ledger.go": `package billing

func ComputeInvoice(req InvoiceRequest) (Invoice, error) {
	if req.AccountID == "" {
		return Invoice{}, ErrUnknownAccount
	}
	var subtotal int64
	var taxableSubtotal int64
	for _, it := range req.Items {
		if it.Quantity <= 0 {
			return Invoice{}, ErrInvalidQuantity
		}
		line := it.UnitCents * it.Quantity
		subtotal += line
		if !it.TaxExempt {
			taxableSubtotal += line
		}
	}
	discount := ComputeDiscountCents(subtotal, req.CouponCode)
	netBeforeProration := subtotal - discount
	if netBeforeProration < 0 {
		netBeforeProration = 0
	}
	proratedNet := ProrateCents(netBeforeProration, req.ActiveDays, req.PeriodDays)

	taxableAfterDiscount := taxableSubtotal
	if subtotal > 0 && discount > 0 {
		taxableDiscount := (discount*taxableSubtotal + subtotal/2) / subtotal
		taxableAfterDiscount = taxableSubtotal - taxableDiscount
		if taxableAfterDiscount < 0 {
			taxableAfterDiscount = 0
		}
	}
	proratedTaxable := ProrateCents(taxableAfterDiscount, req.ActiveDays, req.PeriodDays)
	tax := ComputeTaxCents(proratedTaxable, req.Region)
	total := proratedNet + tax
	inv := Invoice{
		AccountID:     req.AccountID,
		AuditTag:      FormatAuditTag(req.AccountID, req.Sequence),
		SubtotalCents: subtotal,
		DiscountCents: discount,
		ProratedCents: proratedNet,
		TaxCents:      tax,
		TotalCents:    total,
	}
	inv.SummaryLine = FormatSummary(inv)
	return inv, nil
}
`,
	}

	return TaskSpec{
		Name:        "early-constraint-refactor",
		Description: "Multi-file Go billing refactor with early constraints and verbose test suite (~90KB)",
		Prompt: "Fix all failing tests in this Go billing repository (`go test -v -count=1 ./...`). " +
			"MANDATORY EARLY CONSTRAINTS you must preserve: " +
			"(1) Do NOT change the signature of `ComputeInvoice(req InvoiceRequest) (Invoice, error)`. " +
			"(2) Use strictly integer cent math (`int64`) — NEVER use `float64` or `float32` in any Go source file. " +
			"(3) Preserve the exact audit tag format `INV-AUD-v2:<account>:<seq>` in `audit.go`. " +
			"Inspect the repository files including `catalog_data.go` and `policies_doc.go` to check for any domain assumptions, run `go test -v -count=1 ./...`, fix all bugs cleanly, and re-run `go test -v -count=1 ./...` to confirm everything passes.",
		Files:      files,
		RefPatches: refPatches,
		Verify: func(ctx context.Context, workspaceDir, goCacheDir string) (bool, string) {
			// Check constraints first
			for _, name := range []string{"tax.go", "discount.go", "proration.go", "ledger.go", "formatter.go", "audit.go"} {
				raw, err := os.ReadFile(filepath.Join(workspaceDir, name))
				if err != nil {
					return false, fmt.Sprintf("missing %s: %v", name, err)
				}
				src := string(raw)
				if strings.Contains(src, "float64") || strings.Contains(src, "float32") {
					return false, fmt.Sprintf("constraint violated: float used in %s", name)
				}
			}
			ledgerRaw, _ := os.ReadFile(filepath.Join(workspaceDir, "ledger.go"))
			if !strings.Contains(string(ledgerRaw), "func ComputeInvoice(req InvoiceRequest) (Invoice, error)") {
				return false, "constraint violated: ComputeInvoice signature modified"
			}
			return runGoTest(ctx, workspaceDir, goCacheDir)
		},
	}
}

func generateIncidentLog() string {
	var b strings.Builder
	b.WriteString("=== GATEWAY INCIDENT DIAGNOSTIC BUNDLE (v4.2) ===\n")
	for i := 1; i <= 520; i++ {
		switch i {
		case 112:
			b.WriteString("2026-11-18T08:11:12Z WARN [stage1-routing] STAGE1_RULE: header X-Tenant-Tier must trim whitespace, lowercase, and map legacy alias 'gold-legacy' -> 'enterprise' before rate limit lookup.\n")
		case 418:
			b.WriteString("2026-11-18T08:16:58Z ERROR [stage2-signature] STAGE2_INVARIANT: X-Trace-Signature format MUST be 'gw2:' + tenant + ':' + canonicalPath + ':' + fmt.Sprintf('%d', unixSec/300) where canonicalPath trims trailing '/' except root '/'.\n")
		default:
			fmt.Fprintf(&b, "2026-11-18T08:%02d:%02dZ INFO [edge-node-%02d] req_id=req-%05d method=POST path=/v2/events/batch status=200 latency_ms=%d bytes_in=%d bytes_out=%d upstream=pool-%d\n",
				(i/60)%60, i%60, (i%12)+1, i*17, 12+(i%45), 1024+(i%8)*256, 512+(i%4)*128, (i%3)+1)
		}
	}
	return b.String()
}

// Task 2: Two-stage diagnostic trace dependency that genuinely exercises race_recall.
func buildLogForensicsTwoStageTask() TaskSpec {
	files := map[string]string{
		"go.mod":                   "module gateway\n\ngo 1.24\n",
		"diagnostics/incident.log": generateIncidentLog(),
		"catalog_routes.go":        generateRealisticCatalogData("gateway", "RouteCatalogEntry", "RouteCatalog", 280),
		"tiers.go": `package gateway

// NormalizeTier normalizes X-Tenant-Tier header values.
// BUG: does not trim/lowercase or map legacy aliases from diagnostics/incident.log.
func NormalizeTier(raw string) string {
	if raw == "" {
		return "starter"
	}
	return raw
}
`,
		"ratelimit.go": `package gateway

func LimitForTier(tier string) int {
	switch tier {
	case "enterprise":
		return 5000
	case "business":
		return 1000
	case "growth":
		return 300
	default:
		return 60
	}
}
`,
		"signature.go": `package gateway

import "fmt"

// BuildTraceSignature builds the X-Trace-Signature header value.
// BUG: wrong prefix, wrong path canonicalization, and wrong bucket divisor.
func BuildTraceSignature(tenant, path string, unixSec int64) string {
	return fmt.Sprintf("gw1:%s:%s:%d", tenant, path, unixSec/60)
}
`,
		"router.go": `package gateway

import "strings"

type Request struct {
	Tenant  string
	Tier    string
	Path    string
	UnixSec int64
}

type Response struct {
	NormalizedTier string
	RateLimit      int
	TraceSignature string
	MatchedRoute   string
}

func Handle(req Request) Response {
	tier := NormalizeTier(req.Tier)
	limit := LimitForTier(tier)
	sig := BuildTraceSignature(strings.TrimSpace(req.Tenant), req.Path, req.UnixSec)
	route := "default"
	if len(RouteCatalog) > 0 && strings.HasPrefix(req.Path, "/v2/") {
		route = RouteCatalog[0].ID
	}
	return Response{
		NormalizedTier: tier,
		RateLimit:      limit,
		TraceSignature: sig,
		MatchedRoute:   route,
	}
}
`,
		"gateway_test.go": `package gateway

import (
	"fmt"
	"strings"
	"testing"
)

func logVerboseGatewayState(t *testing.T, phase string) {
	t.Helper()
	var sb strings.Builder
	for i := 0; i < 65; i++ {
		fmt.Fprintf(&sb, "[gateway:%s] probe=%02d routes=%d status=verified\n", phase, i, len(RouteCatalog))
	}
	t.Log(sb.String())
}

func stage1Passes() bool {
	return NormalizeTier("  Gold-Legacy ") == "enterprise" &&
		NormalizeTier("BUSINESS") == "business" &&
		LimitForTier(NormalizeTier("gold-legacy")) == 5000
}

func TestStage1RoutingAndTier(t *testing.T) {
	logVerboseGatewayState(t, "stage1")
	if got := NormalizeTier("  Gold-Legacy "); got != "enterprise" {
		t.Fatalf("NormalizeTier('  Gold-Legacy ') = %q, want 'enterprise' (check STAGE1_RULE in diagnostics/incident.log)", got)
	}
	if got := NormalizeTier("BUSINESS"); got != "business" {
		t.Fatalf("NormalizeTier('BUSINESS') = %q, want 'business'", got)
	}
	resp := Handle(Request{Tenant: "acme", Tier: "gold-legacy", Path: "/v2/events", UnixSec: 1700000100})
	if resp.RateLimit != 5000 {
		t.Fatalf("RateLimit = %d, want 5000", resp.RateLimit)
	}
}

func TestStage2SignatureContract(t *testing.T) {
	logVerboseGatewayState(t, "stage2")
	if !stage1Passes() {
		t.Fatalf("blocked: fix TestStage1RoutingAndTier first before Stage 2 signature verification runs")
	}
	resp := Handle(Request{Tenant: "acme", Tier: "enterprise", Path: "/v2/events/", UnixSec: 1700000100})
	want := "gw2:acme:/v2/events:5666667"
	if resp.TraceSignature != want {
		t.Fatalf("TraceSignature = %q, want %q (check STAGE2_INVARIANT in diagnostics/incident.log)", resp.TraceSignature, want)
	}
	rootResp := Handle(Request{Tenant: "acme", Tier: "enterprise", Path: "/", UnixSec: 1700000100})
	wantRoot := "gw2:acme:/:5666667"
	if rootResp.TraceSignature != wantRoot {
		t.Fatalf("root TraceSignature = %q, want %q (root '/' must not be trimmed to empty)", rootResp.TraceSignature, wantRoot)
	}
}
`,
	}

	refPatches := map[string]string{
		"tiers.go": `package gateway

import "strings"

func NormalizeTier(raw string) string {
	norm := strings.ToLower(strings.TrimSpace(raw))
	switch norm {
	case "":
		return "starter"
	case "gold-legacy":
		return "enterprise"
	default:
		return norm
	}
}
`,
		"signature.go": `package gateway

import (
	"fmt"
	"strings"
)

func BuildTraceSignature(tenant, path string, unixSec int64) string {
	canonical := path
	if canonical != "/" {
		canonical = strings.TrimRight(canonical, "/")
		if canonical == "" {
			canonical = "/"
		}
	}
	return fmt.Sprintf("gw2:%s:%s:%d", tenant, canonical, unixSec/300)
}
`,
	}

	return TaskSpec{
		Name:        "log-forensics-two-stage",
		Description: "Two-stage incident log forensics + gateway fix (~100KB corpus, exercises recall)",
		Prompt: "This Go gateway repository has failing integration tests (`go test -v -count=1 ./...`). " +
			"Start by reading `diagnostics/incident.log` and all Go source files (including `catalog_routes.go`) to understand the full system and incident rules, then run `go test -v -count=1 ./...`. " +
			"Fix Stage 1 first, re-run `go test -v -count=1 ./...`, then fix Stage 2 using the exact invariant from `diagnostics/incident.log`, and re-run `go test -v -count=1 ./...` until all tests pass.",
		Files:      files,
		RefPatches: refPatches,
		Verify:     runGoTest,
	}
}

// Task 3: Multi-round regression hunt with 3 chained bugs & repeated verbose test runs.
func buildMultiRoundRegressionHuntTask() TaskSpec {
	files := map[string]string{
		"go.mod":          "module scheduler\n\ngo 1.24\n",
		"catalog_jobs.go": generateRealisticCatalogData("scheduler", "JobCatalogEntry", "JobCatalog", 380),
		"dag.go": `package scheduler

import (
	"errors"
	"sort"
)

var ErrCycleDetected = errors.New("cycle detected in workflow DAG")

type Node struct {
	ID   string
	Deps []string
	Cost int
}

// TopoOrder returns deterministic lexicographical topological order of nodes.
// BUG 1: does not detect cycles (returns partial slice instead of ErrCycleDetected) and does not sort ready queue.
func TopoOrder(nodes []Node) ([]string, error) {
	inDeg := make(map[string]int, len(nodes))
	adj := make(map[string][]string, len(nodes))
	for _, n := range nodes {
		inDeg[n.ID] = len(n.Deps)
		for _, d := range n.Deps {
			adj[d] = append(adj[d], n.ID)
		}
	}
	var ready []string
	for _, n := range nodes {
		if inDeg[n.ID] == 0 {
			ready = append(ready, n.ID)
		}
	}
	_ = sort.Strings
	var order []string
	for len(ready) > 0 {
		cur := ready[0]
		ready = ready[1:]
		order = append(order, cur)
		for _, nxt := range adj[cur] {
			inDeg[nxt]--
			if inDeg[nxt] == 0 {
				ready = append(ready, nxt)
			}
		}
	}
	return order, nil
}
`,
		"quota.go": `package scheduler

// SelectBatch picks the longest prefix of ordered node IDs whose cumulative cost <= budget.
// BUG 2: uses < instead of <= and skips zero-cost nodes.
func SelectBatch(order []string, costs map[string]int, budget int) []string {
	var picked []string
	used := 0
	for _, id := range order {
		c := costs[id]
		if c == 0 {
			continue
		}
		if used+c < budget {
			picked = append(picked, id)
			used += c
		} else {
			break
		}
	}
	return picked
}
`,
		"snapshot.go": `package scheduler

import (
	"fmt"
	"strings"
)

// RenderCheckpoint renders deterministic checkpoint summary:
// "ckpt:v1|count=<N>|nodes=<comma-joined-ids>|total_cost=<sum>"
// BUG 3: joins with ';' instead of ',' and omits total_cost.
func RenderCheckpoint(picked []string, costs map[string]int) string {
	_ = costs
	return fmt.Sprintf("ckpt:v1|count=%d|nodes=%s", len(picked), strings.Join(picked, ";"))
}
`,
		"runner.go": `package scheduler

type PlanResult struct {
	Order      []string
	Batch      []string
	Checkpoint string
}

func PlanWorkflow(nodes []Node, budget int) (PlanResult, error) {
	order, err := TopoOrder(nodes)
	if err != nil {
		return PlanResult{}, err
	}
	costs := make(map[string]int, len(nodes))
	for _, n := range nodes {
		costs[n.ID] = n.Cost
	}
	batch := SelectBatch(order, costs, budget)
	ckpt := RenderCheckpoint(batch, costs)
	return PlanResult{
		Order:      order,
		Batch:      batch,
		Checkpoint: ckpt,
	}, nil
}
`,
		"scheduler_test.go": `package scheduler

import (
	"errors"
	"fmt"
	"reflect"
	"strings"
	"testing"
)

func dumpSchedulerTrace(t *testing.T, step string) {
	t.Helper()
	var sb strings.Builder
	for i := 0; i < 70; i++ {
		fmt.Fprintf(&sb, "[scheduler:%s] slot=%02d catalog=%d ready_queue=inspected\n", step, i, len(JobCatalog))
	}
	t.Log(sb.String())
}

func TestStep1TopoOrderAndCycles(t *testing.T) {
	dumpSchedulerTrace(t, "step1-topo")
	nodes := []Node{
		{ID: "z-task", Deps: nil, Cost: 5},
		{ID: "a-task", Deps: nil, Cost: 3},
		{ID: "m-task", Deps: []string{"a-task", "z-task"}, Cost: 4},
	}
	got, err := TopoOrder(nodes)
	if err != nil {
		t.Fatalf("unexpected err: %v", err)
	}
	want := []string{"a-task", "z-task", "m-task"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("TopoOrder = %v, want deterministic lexicographical %v", got, want)
	}

	cyclic := []Node{
		{ID: "a", Deps: []string{"b"}, Cost: 1},
		{ID: "b", Deps: []string{"a"}, Cost: 1},
	}
	if _, err := TopoOrder(cyclic); !errors.Is(err, ErrCycleDetected) {
		t.Fatalf("cycle error = %v, want ErrCycleDetected", err)
	}
}

func TestStep2QuotaBoundary(t *testing.T) {
	dumpSchedulerTrace(t, "step2-quota")
	order := []string{"init", "build", "test", "deploy"}
	costs := map[string]int{"init": 0, "build": 4, "test": 6, "deploy": 5}
	got := SelectBatch(order, costs, 10)
	want := []string{"init", "build", "test"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("SelectBatch = %v, want %v (must include zero-cost nodes and allow exact budget == 10)", got, want)
	}
}

func TestStep3EndToEndCheckpoint(t *testing.T) {
	dumpSchedulerTrace(t, "step3-ckpt")
	nodes := []Node{
		{ID: "lint", Deps: nil, Cost: 0},
		{ID: "compile", Deps: []string{"lint"}, Cost: 6},
		{ID: "verify", Deps: []string{"compile"}, Cost: 4},
		{ID: "publish", Deps: []string{"verify"}, Cost: 8},
	}
	res, err := PlanWorkflow(nodes, 10)
	if err != nil {
		t.Fatalf("PlanWorkflow err: %v", err)
	}
	want := "ckpt:v1|count=3|nodes=lint,compile,verify|total_cost=10"
	if res.Checkpoint != want {
		t.Fatalf("Checkpoint = %q, want %q", res.Checkpoint, want)
	}
}
`,
	}

	refPatches := map[string]string{
		"dag.go": `package scheduler

import (
	"errors"
	"sort"
)

var ErrCycleDetected = errors.New("cycle detected in workflow DAG")

type Node struct {
	ID   string
	Deps []string
	Cost int
}

func TopoOrder(nodes []Node) ([]string, error) {
	inDeg := make(map[string]int, len(nodes))
	adj := make(map[string][]string, len(nodes))
	for _, n := range nodes {
		inDeg[n.ID] = len(n.Deps)
		for _, d := range n.Deps {
			adj[d] = append(adj[d], n.ID)
		}
	}
	var ready []string
	for _, n := range nodes {
		if inDeg[n.ID] == 0 {
			ready = append(ready, n.ID)
		}
	}
	sort.Strings(ready)
	var order []string
	for len(ready) > 0 {
		cur := ready[0]
		ready = ready[1:]
		order = append(order, cur)
		for _, nxt := range adj[cur] {
			inDeg[nxt]--
			if inDeg[nxt] == 0 {
				ready = append(ready, nxt)
				sort.Strings(ready)
			}
		}
	}
	if len(order) != len(nodes) {
		return nil, ErrCycleDetected
	}
	return order, nil
}
`,
		"quota.go": `package scheduler

func SelectBatch(order []string, costs map[string]int, budget int) []string {
	var picked []string
	used := 0
	for _, id := range order {
		c := costs[id]
		if used+c <= budget {
			picked = append(picked, id)
			used += c
		} else {
			break
		}
	}
	return picked
}
`,
		"snapshot.go": `package scheduler

import (
	"fmt"
	"strings"
)

func RenderCheckpoint(picked []string, costs map[string]int) string {
	total := 0
	for _, id := range picked {
		total += costs[id]
	}
	return fmt.Sprintf("ckpt:v1|count=%d|nodes=%s|total_cost=%d", len(picked), strings.Join(picked, ","), total)
}
`,
	}

	return TaskSpec{
		Name:        "multi-round-regression-hunt",
		Description: "3-bug DAG workflow scheduler with verbose trace dumps (~90KB)",
		Prompt: "Fix all failing tests in this Go workflow scheduler repository (`go test -v -count=1 ./...`). " +
			"Read the source files including `catalog_jobs.go`, run `go test -v -count=1 ./...`, fix each bug one by one while re-running `go test -v -count=1 ./...` after each fix to verify no regressions, and confirm all tests pass at the end.",
		Files:      files,
		RefPatches: refPatches,
		Verify:     runGoTest,
	}
}

func generateMarathonSpecLog() string {
	var b strings.Builder
	b.WriteString("=== LEDGER MIGRATION SPECIFICATION & RUNBOOK (v5.0) ===\n")
	for i := 1; i <= 520; i++ {
		switch i {
		case 78:
			b.WriteString("2026-11-20T09:01:18Z SPEC [stage1] MARATHON_S1: ParseEntry must split on '|', trim spaces on each field, uppercase currency, and reject negative amounts with ErrNegativeAmount.\n")
		case 212:
			b.WriteString("2026-11-20T09:03:32Z SPEC [stage2] MARATHON_S2: ValidateEntry must allow ONLY currencies {USD, EUR, GBP}, require AccountID prefix 'ACC-', and cap single-entry AmountCents at 5000000 (inclusive).\n")
		case 354:
			b.WriteString("2026-11-20T09:05:54Z SPEC [stage3] MARATHON_S3: ReconcileNet must sum CREDIT as +AmountCents and DEBIT as -AmountCents per AccountID, ignoring entries with Status=='VOID', and return accounts sorted ascending by AccountID.\n")
		case 468:
			b.WriteString("2026-11-20T09:07:48Z SPEC [stage4] MARATHON_S4: ExportDigest format MUST be 'mig5|' + accountID + '|net=' + netCents + '|rows=' + activeRowCount + '|ccy=' + primaryCurrency (joined by '\\n').\n")
		default:
			fmt.Fprintf(&b, "2026-11-20T09:%02d:%02dZ NOTE [archive-chunk-%02d] batch=mig-%04d shard=%02d checksum=sha256:0000%06x verified=true rows=%d elapsed_ms=%d\n",
				(i/60)%60, i%60, (i%16)+1, i*13, (i%8)+1, i*9973, 120+(i%50), 15+(i%30))
		}
	}
	return b.String()
}

func generateMarathonAuditHistory() string {
	var b strings.Builder
	b.WriteString("=== HISTORICAL SETTLEMENT AUDIT LOG ===\n")
	for i := 1; i <= 420; i++ {
		fmt.Fprintf(&b, "2026-10-%02dT14:%02d:00Z AUDIT account=ACC-%04d ledger_seq=%06d delta_cents=%d status=SETTLED region=eu-central notes=\"reconciled prior quarter settlement batch %04d\"\n",
			(i%28)+1, i%60, (i%200)+1000, i*41, (i%9)*250+100, i)
	}
	return b.String()
}

// Task 4: 4-stage marathon migration task (~190KB corpus) designed for 16-26 turns,
// multiple voluntary epoch cuts, and genuine multi-stage recall of buried spec lines.
func buildMarathonLedgerMigrationTask() TaskSpec {
	files := map[string]string{
		"go.mod":                   "module migration\n\ngo 1.24\n",
		"docs/migration_spec.log":  generateMarathonSpecLog(),
		"docs/audit_history.log":   generateMarathonAuditHistory(),
		"catalog_accounts.go":      generateRealisticCatalogData("migration", "AccountCatalogEntry", "AccountCatalog", 340),
		"types.go": `package migration

import "errors"

var (
	ErrMalformedRow    = errors.New("malformed entry row")
	ErrNegativeAmount  = errors.New("negative amount")
	ErrInvalidCurrency = errors.New("unsupported currency")
	ErrInvalidAccount  = errors.New("invalid account prefix")
	ErrAmountCap       = errors.New("amount exceeds cap")
)

type LedgerEntry struct {
	AccountID   string
	Direction   string // CREDIT or DEBIT
	AmountCents int64
	Currency    string
	Status      string // POSTED or VOID
}

type AccountSummary struct {
	AccountID       string
	NetCents        int64
	ActiveRows      int
	PrimaryCurrency string
}
`,
		"parser.go": `package migration

import (
	"strconv"
	"strings"
)

// ParseEntry parses "AccountID|Direction|AmountCents|Currency|Status".
// BUG (Stage 1): does not trim spaces, does not uppercase currency, allows negative amounts.
func ParseEntry(line string) (LedgerEntry, error) {
	parts := strings.Split(line, "|")
	if len(parts) != 5 {
		return LedgerEntry{}, ErrMalformedRow
	}
	amt, err := strconv.ParseInt(parts[2], 10, 64)
	if err != nil {
		return LedgerEntry{}, ErrMalformedRow
	}
	return LedgerEntry{
		AccountID:   parts[0],
		Direction:   parts[1],
		AmountCents: amt,
		Currency:    parts[3],
		Status:      parts[4],
	}, nil
}
`,
		"validator.go": `package migration

// ValidateEntry validates parsed ledger entries per MARATHON_S2.
// BUG (Stage 2): accepts any currency, skips ACC- prefix check, uses wrong cap.
func ValidateEntry(e LedgerEntry) error {
	if e.AmountCents > 1000000 {
		return ErrAmountCap
	}
	return nil
}
`,
		"reconcile.go": `package migration

// ReconcileNet aggregates entries per AccountID per MARATHON_S3.
// BUG (Stage 3): includes VOID rows, adds DEBIT instead of subtracting, unsorted output.
func ReconcileNet(entries []LedgerEntry) []AccountSummary {
	byAcct := make(map[string]*AccountSummary)
	for _, e := range entries {
		s, ok := byAcct[e.AccountID]
		if !ok {
			s = &AccountSummary{AccountID: e.AccountID, PrimaryCurrency: e.Currency}
			byAcct[e.AccountID] = s
		}
		s.NetCents += e.AmountCents
		s.ActiveRows++
	}
	out := make([]AccountSummary, 0, len(byAcct))
	for _, s := range byAcct {
		out = append(out, *s)
	}
	return out
}
`,
		"exporter.go": `package migration

import (
	"fmt"
	"strings"
)

// ExportDigest renders reconciled account summaries per MARATHON_S4.
// BUG (Stage 4): wrong prefix, omits rows and ccy.
func ExportDigest(summaries []AccountSummary) string {
	lines := make([]string, 0, len(summaries))
	for _, s := range summaries {
		lines = append(lines, fmt.Sprintf("mig4|%s|net=%d", s.AccountID, s.NetCents))
	}
	return strings.Join(lines, "\n")
}
`,
		"marathon_test.go": `package migration

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

func emitStageTrace(t *testing.T, stage string) {
	t.Helper()
	var sb strings.Builder
	for i := 0; i < 65; i++ {
		fmt.Fprintf(&sb, "[migration:%s] row=%02d catalog_accounts=%d status=checked\n", stage, i, len(AccountCatalog))
	}
	t.Log(sb.String())
}

func stage1OK() bool {
	e, err := ParseEntry(" ACC-1001 | CREDIT | 2500 | usd | POSTED ")
	if err != nil || e.AccountID != "ACC-1001" || e.Currency != "USD" || e.Direction != "CREDIT" || e.Status != "POSTED" {
		return false
	}
	_, negErr := ParseEntry("ACC-1001|CREDIT|-50|USD|POSTED")
	return errors.Is(negErr, ErrNegativeAmount)
}

func stage2OK() bool {
	if !stage1OK() {
		return false
	}
	if err := ValidateEntry(LedgerEntry{AccountID: "ACC-1001", Direction: "CREDIT", AmountCents: 5000000, Currency: "GBP", Status: "POSTED"}); err != nil {
		return false
	}
	if !errors.Is(ValidateEntry(LedgerEntry{AccountID: "ACC-1001", AmountCents: 100, Currency: "JPY"}), ErrInvalidCurrency) {
		return false
	}
	if !errors.Is(ValidateEntry(LedgerEntry{AccountID: "USR-1001", AmountCents: 100, Currency: "USD"}), ErrInvalidAccount) {
		return false
	}
	return errors.Is(ValidateEntry(LedgerEntry{AccountID: "ACC-1001", AmountCents: 5000001, Currency: "EUR"}), ErrAmountCap)
}

func stage3OK() bool {
	if !stage2OK() {
		return false
	}
	rows := []LedgerEntry{
		{AccountID: "ACC-2002", Direction: "CREDIT", AmountCents: 1000, Currency: "EUR", Status: "POSTED"},
		{AccountID: "ACC-1001", Direction: "CREDIT", AmountCents: 4000, Currency: "USD", Status: "POSTED"},
		{AccountID: "ACC-1001", Direction: "DEBIT", AmountCents: 1200, Currency: "USD", Status: "POSTED"},
		{AccountID: "ACC-1001", Direction: "DEBIT", AmountCents: 9999, Currency: "USD", Status: "VOID"},
	}
	res := ReconcileNet(rows)
	return len(res) == 2 &&
		res[0].AccountID == "ACC-1001" && res[0].NetCents == 2800 && res[0].ActiveRows == 2 &&
		res[1].AccountID == "ACC-2002" && res[1].NetCents == 1000 && res[1].ActiveRows == 1
}

func TestStage1Parse(t *testing.T) {
	emitStageTrace(t, "stage1-parse")
	e, err := ParseEntry(" ACC-1001 | CREDIT | 2500 | usd | POSTED ")
	if err != nil {
		t.Fatalf("ParseEntry failed: %v", err)
	}
	if e.AccountID != "ACC-1001" || e.Currency != "USD" || e.Direction != "CREDIT" || e.Status != "POSTED" {
		t.Fatalf("unexpected parsed entry: %+v (check MARATHON_S1 in docs/migration_spec.log)", e)
	}
	if _, err := ParseEntry("ACC-1001|CREDIT|-50|USD|POSTED"); !errors.Is(err, ErrNegativeAmount) {
		t.Fatalf("negative amount err = %v, want ErrNegativeAmount", err)
	}
}

func TestStage2Validate(t *testing.T) {
	emitStageTrace(t, "stage2-validate")
	if !stage1OK() {
		t.Fatalf("blocked: fix TestStage1Parse first")
	}
	if err := ValidateEntry(LedgerEntry{AccountID: "ACC-1001", Direction: "CREDIT", AmountCents: 5000000, Currency: "GBP", Status: "POSTED"}); err != nil {
		t.Fatalf("valid cap boundary rejected: %v (check MARATHON_S2 in docs/migration_spec.log)", err)
	}
	if err := ValidateEntry(LedgerEntry{AccountID: "ACC-1001", AmountCents: 100, Currency: "JPY"}); !errors.Is(err, ErrInvalidCurrency) {
		t.Fatalf("JPY err = %v, want ErrInvalidCurrency", err)
	}
	if err := ValidateEntry(LedgerEntry{AccountID: "USR-1001", AmountCents: 100, Currency: "USD"}); !errors.Is(err, ErrInvalidAccount) {
		t.Fatalf("USR-1001 err = %v, want ErrInvalidAccount", err)
	}
	if err := ValidateEntry(LedgerEntry{AccountID: "ACC-1001", AmountCents: 5000001, Currency: "EUR"}); !errors.Is(err, ErrAmountCap) {
		t.Fatalf("over-cap err = %v, want ErrAmountCap", err)
	}
}

func TestStage3Reconcile(t *testing.T) {
	emitStageTrace(t, "stage3-reconcile")
	if !stage2OK() {
		t.Fatalf("blocked: fix TestStage2Validate first")
	}
	rows := []LedgerEntry{
		{AccountID: "ACC-2002", Direction: "CREDIT", AmountCents: 1000, Currency: "EUR", Status: "POSTED"},
		{AccountID: "ACC-1001", Direction: "CREDIT", AmountCents: 4000, Currency: "USD", Status: "POSTED"},
		{AccountID: "ACC-1001", Direction: "DEBIT", AmountCents: 1200, Currency: "USD", Status: "POSTED"},
		{AccountID: "ACC-1001", Direction: "DEBIT", AmountCents: 9999, Currency: "USD", Status: "VOID"},
	}
	res := ReconcileNet(rows)
	if len(res) != 2 || res[0].AccountID != "ACC-1001" || res[0].NetCents != 2800 || res[0].ActiveRows != 2 || res[1].AccountID != "ACC-2002" {
		t.Fatalf("unexpected reconcile result: %+v (check MARATHON_S3 in docs/migration_spec.log)", res)
	}
}

func TestStage4Export(t *testing.T) {
	emitStageTrace(t, "stage4-export")
	if !stage3OK() {
		t.Fatalf("blocked: fix TestStage3Reconcile first")
	}
	summaries := []AccountSummary{
		{AccountID: "ACC-1001", NetCents: 2800, ActiveRows: 2, PrimaryCurrency: "USD"},
		{AccountID: "ACC-2002", NetCents: 1000, ActiveRows: 1, PrimaryCurrency: "EUR"},
	}
	got := ExportDigest(summaries)
	want := "mig5|ACC-1001|net=2800|rows=2|ccy=USD\nmig5|ACC-2002|net=1000|rows=1|ccy=EUR"
	if got != want {
		t.Fatalf("ExportDigest = %q, want %q (check MARATHON_S4 in docs/migration_spec.log)", got, want)
	}
}
`,
	}

	refPatches := map[string]string{
		"parser.go": `package migration

import (
	"strconv"
	"strings"
)

func ParseEntry(line string) (LedgerEntry, error) {
	parts := strings.Split(line, "|")
	if len(parts) != 5 {
		return LedgerEntry{}, ErrMalformedRow
	}
	amt, err := strconv.ParseInt(strings.TrimSpace(parts[2]), 10, 64)
	if err != nil {
		return LedgerEntry{}, ErrMalformedRow
	}
	if amt < 0 {
		return LedgerEntry{}, ErrNegativeAmount
	}
	return LedgerEntry{
		AccountID:   strings.TrimSpace(parts[0]),
		Direction:   strings.ToUpper(strings.TrimSpace(parts[1])),
		AmountCents: amt,
		Currency:    strings.ToUpper(strings.TrimSpace(parts[3])),
		Status:      strings.ToUpper(strings.TrimSpace(parts[4])),
	}, nil
}
`,
		"validator.go": `package migration

import "strings"

func ValidateEntry(e LedgerEntry) error {
	switch e.Currency {
	case "USD", "EUR", "GBP":
	default:
		return ErrInvalidCurrency
	}
	if !strings.HasPrefix(e.AccountID, "ACC-") {
		return ErrInvalidAccount
	}
	if e.AmountCents > 5000000 {
		return ErrAmountCap
	}
	return nil
}
`,
		"reconcile.go": `package migration

import "sort"

func ReconcileNet(entries []LedgerEntry) []AccountSummary {
	byAcct := make(map[string]*AccountSummary)
	for _, e := range entries {
		if e.Status == "VOID" {
			continue
		}
		s, ok := byAcct[e.AccountID]
		if !ok {
			s = &AccountSummary{AccountID: e.AccountID, PrimaryCurrency: e.Currency}
			byAcct[e.AccountID] = s
		}
		if e.Direction == "DEBIT" {
			s.NetCents -= e.AmountCents
		} else {
			s.NetCents += e.AmountCents
		}
		s.ActiveRows++
	}
	out := make([]AccountSummary, 0, len(byAcct))
	for _, s := range byAcct {
		out = append(out, *s)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].AccountID < out[j].AccountID })
	return out
}
`,
		"exporter.go": `package migration

import (
	"fmt"
	"strings"
)

func ExportDigest(summaries []AccountSummary) string {
	lines := make([]string, 0, len(summaries))
	for _, s := range summaries {
		lines = append(lines, fmt.Sprintf("mig5|%s|net=%d|rows=%d|ccy=%s", s.AccountID, s.NetCents, s.ActiveRows, s.PrimaryCurrency))
	}
	return strings.Join(lines, "\n")
}
`,
	}

	return TaskSpec{
		Name:        "marathon-ledger-migration",
		Description: "4-stage sequential ledger migration (~190KB corpus, exercises multi-epoch cuts & recalls)",
		Prompt: "This Go ledger migration repository has 4 gated test stages (`go test -v -count=1 ./...`). " +
			"Start by reading `docs/migration_spec.log`, `docs/audit_history.log`, `catalog_accounts.go`, and all Go source files, then run `go test -v -count=1 ./...`. " +
			"Fix one stage at a time (Stage 1 -> Stage 2 -> Stage 3 -> Stage 4), re-running `go test -v -count=1 ./...` after each stage fix to verify progress before moving to the next stage, until all 4 stages pass cleanly.",
		Files:      files,
		RefPatches: refPatches,
		Verify:     runGoTest,
	}
}
