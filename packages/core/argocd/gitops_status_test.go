// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package argocd

import (
	"encoding/json"
	"errors"
	"os"
	"strings"
	"testing"
)

// appsAppJSON is a trimmed real-shape `kubectl get application apps -o json` payload:
// two workload resources (one degraded, one synced), a non-workload Service that must
// NOT become a service row, and a synced revision.
const appsAppJSON = `{
  "metadata": {"name": "apps"},
  "status": {
    "health": {"status": "Degraded"},
    "sync": {"status": "OutOfSync", "revision": "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432"},
    "resources": [
      {"kind": "Deployment", "name": "api-gateway", "namespace": "default", "status": "Synced", "health": {"status": "Healthy"}},
      {"kind": "Deployment", "name": "checkout-web", "namespace": "default", "status": "Synced", "health": {"status": "Degraded", "message": "Deployment exceeded its progress deadline"}},
      {"kind": "StatefulSet", "name": "orders-worker", "namespace": "default", "status": "OutOfSync", "health": {"status": "Healthy"}},
      {"kind": "Service", "name": "api-gateway", "namespace": "default", "status": "Synced", "health": {"status": "Healthy"}},
      {"kind": "ConfigMap", "name": "app-config", "namespace": "default", "status": "Synced"}
    ]
  }
}`

// TestParseAppsStatus asserts the workload filter, per-resource health/sync mapping,
// aggregate status, and revision extraction.
func TestParseAppsStatus(t *testing.T) {
	agg, revision, services, err := parseAppsStatus([]byte(appsAppJSON))
	if err != nil {
		t.Fatalf("parseAppsStatus: %v", err)
	}
	if agg.Health != "Degraded" || agg.Sync != "OutOfSync" {
		t.Errorf("aggregate = %+v, want Degraded/OutOfSync", agg)
	}
	if revision != "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432" {
		t.Errorf("revision = %q", revision)
	}
	if len(services) != 3 {
		t.Fatalf("services = %v, want 3 workload rows (Service/ConfigMap filtered)", services)
	}
	if got := services["checkout-web"]; got.Health != "Degraded" || got.Sync != "Synced" {
		t.Errorf("checkout-web = %+v, want Degraded/Synced", got)
	}
	if got := services["checkout-web"]; got.Message != "Deployment exceeded its progress deadline" {
		t.Errorf("checkout-web message = %q", got.Message)
	}
	if got := services["api-gateway"]; got.Message != "" {
		t.Errorf("healthy row must carry no message, got %q", got.Message)
	}
	if got := services["orders-worker"]; got.Health != "Healthy" || got.Sync != "OutOfSync" {
		t.Errorf("orders-worker = %+v, want Healthy/OutOfSync", got)
	}
}

// TestParseAppsStatusEmptyResources asserts the honest-unknown fallback: an Application
// with no resources list yields an EMPTY services map (unreadable ≠ zero services) and
// normalises blank statuses to Unknown.
func TestParseAppsStatusEmptyResources(t *testing.T) {
	agg, revision, services, err := parseAppsStatus([]byte(`{"status": {"health": {}, "sync": {}}}`))
	if err != nil {
		t.Fatalf("parseAppsStatus: %v", err)
	}
	if agg.Health != "Unknown" || agg.Sync != "Unknown" {
		t.Errorf("aggregate = %+v, want Unknown/Unknown", agg)
	}
	if revision != "" || len(services) != 0 {
		t.Errorf("revision=%q services=%v, want empty", revision, services)
	}
}

// TestParseAppsStatusInvalidJSON asserts a parse failure returns an error (the caller
// downgrades to a warning + Unknown), never a fabricated status.
func TestParseAppsStatusInvalidJSON(t *testing.T) {
	_, _, _, err := parseAppsStatus([]byte("not-json"))
	if err == nil {
		t.Fatal("want error on invalid JSON")
	}
}

// TestSanitizeGitopsError asserts a git token embedded in an error VALUE is redacted —
// the runner's metadata scrub is key-based and cannot catch it.
func TestSanitizeGitopsError(t *testing.T) {
	token := "ghp_supersecrettoken123"
	err := errors.New("git clone https://x-access-token:" + token + "@github.com/acme/apps failed: exit 128")
	got := SanitizeGitopsError(err, token)
	if strings.Contains(got, token) {
		t.Fatalf("token survived sanitization: %q", got)
	}
	if !strings.Contains(got, "[REDACTED]") {
		t.Errorf("want [REDACTED] marker, got %q", got)
	}
	if SanitizeGitopsError(nil, token) != "" {
		t.Error("nil error must sanitize to empty string")
	}
	// Empty token must be a no-op, not a corruption.
	if got := SanitizeGitopsError(errors.New("plain failure"), ""); got != "plain failure" {
		t.Errorf("empty-token sanitize = %q", got)
	}
	// No tokens at all is a no-op.
	if got := SanitizeGitopsError(errors.New("plain failure")); got != "plain failure" {
		t.Errorf("no-token sanitize = %q", got)
	}
}

// TestSanitizeGitopsErrorMultipleTokens asserts every supplied token — apps-repo AND per-repo BYO —
// is redacted from a single error string; the redactor only knows the values it's given (#948).
func TestSanitizeGitopsErrorMultipleTokens(t *testing.T) {
	appsTok := "ghp_appsrepotoken"
	byoTok := "glpat-byorepotoken"
	err := errors.New("clone https://x-access-token:" + byoTok + "@gitlab.com/acme/chart failed; apps token " + appsTok + " also present")
	got := SanitizeGitopsError(err, appsTok, byoTok)
	if strings.Contains(got, appsTok) || strings.Contains(got, byoTok) {
		t.Fatalf("a token survived multi-token sanitization: %q", got)
	}
	if strings.Count(got, "[REDACTED]") != 2 {
		t.Errorf("want both tokens redacted, got %q", got)
	}
}

// TestRedactTokens covers the standalone redactor: empty inputs are no-ops, non-empty tokens
// are replaced, and empty strings in the list are skipped (never redacting the whole message).
func TestRedactTokens(t *testing.T) {
	if got := RedactTokens("nothing to redact"); got != "nothing to redact" {
		t.Errorf("no tokens = %q", got)
	}
	// The empty token must be skipped (not match-everything); only "X" is redacted.
	if got := RedactTokens("a secret X here", "", "X"); got != "a secret [REDACTED] here" {
		t.Errorf("empty token must be skipped: %q", got)
	}
}

// TestGitopsStatusJSONShape locks the wire shape the console's zod schema
// (gitopsStatusReportSchema) parses — a rename here breaks the TS contract.
func TestGitopsStatusJSONShape(t *testing.T) {
	gs := GitopsStatus{
		Mode:       "gitops",
		AppsRepo:   "https://github.com/acme/apps",
		ArgocdApp:  UserAppsApplicationName,
		Revision:   "abc123",
		FailedStep: GitopsStepGitToken,
		Error:      "no git access token",
		AppHealth:  &AddOnHealth{Health: "Unknown", Sync: "Unknown"},
		Services:   map[string]ServiceHealth{"web": {Health: "Healthy", Sync: "Synced"}},
	}
	b, err := json.Marshal(gs)
	if err != nil {
		t.Fatalf("marshal: %v", err)
	}
	for _, key := range []string{
		`"mode":"gitops"`, `"apps_repo"`, `"argocd_app":"apps"`, `"revision"`,
		`"failed_step":"git_token"`, `"error"`, `"app_health"`, `"services"`,
		`"health":"Healthy"`, `"sync":"Synced"`,
	} {
		if !strings.Contains(string(b), key) {
			t.Errorf("wire shape missing %s in %s", key, b)
		}
	}
	// Direct mode must omit every optional field.
	b, _ = json.Marshal(GitopsStatus{Mode: "direct"})
	if string(b) != `{"mode":"direct"}` {
		t.Errorf("direct-mode wire shape = %s, want only mode", b)
	}
}

// TestParseServiceCertificates reads a Certificate and a Challenge list in cert-manager v1's shape
// (testdata/certificates) and requires one entry per public service whose certificate is not Ready
// (#10685): the Ready=False message, the failing challenge's reason where one exists, nothing for an
// issued certificate, and nothing for a Certificate that is not a service's `<service>-tls`.
func TestParseServiceCertificates(t *testing.T) {
	certs, err := os.ReadFile("testdata/certificates/certificates.json")
	if err != nil {
		t.Fatal(err)
	}
	challenges, err := os.ReadFile("testdata/certificates/challenges.json")
	if err != nil {
		t.Fatal(err)
	}
	got, err := parseServiceCertificates(certs, challenges)
	if err != nil {
		t.Fatal(err)
	}
	if _, ok := got["api"]; ok {
		t.Error("api: an issued certificate was reported")
	}
	if _, ok := got["customer-own"]; ok {
		t.Error("a Certificate outside the <service>-tls convention was reported as a service's")
	}
	web := got["web"]
	if web.Reason != "DoesNotExist" || web.Message != "Issuing certificate as Secret does not exist" {
		t.Errorf("web: %+v", web)
	}
	if !strings.HasPrefix(web.Challenge, "Waiting for DNS-01 challenge propagation") {
		t.Errorf("web: challenge %q, want the pending challenge's reason", web.Challenge)
	}
	admin := got["admin"]
	if admin.Reason != "Failed" || !strings.Contains(admin.Message, "rateLimited") || admin.Challenge != "" {
		t.Errorf("admin: %+v", admin)
	}
	if fresh := got["fresh"]; fresh.Reason != "Pending" || fresh.Message == "" {
		t.Errorf("fresh: a certificate with no status yet must read as pending, got %+v", fresh)
	}
	if len(got) != 3 {
		t.Errorf("got %d entries, want 3: %v", len(got), got)
	}
}

// TestParseServiceCertificatesWithoutChallenges keeps the certificate reasons when the challenge
// read failed or returned nothing, and gives nil when every certificate is issued.
func TestParseServiceCertificatesWithoutChallenges(t *testing.T) {
	certs, err := os.ReadFile("testdata/certificates/certificates.json")
	if err != nil {
		t.Fatal(err)
	}
	got, err := parseServiceCertificates(certs, nil)
	if err != nil {
		t.Fatal(err)
	}
	if got["web"].Challenge != "" || got["web"].Reason != "DoesNotExist" {
		t.Errorf("web without challenges: %+v", got["web"])
	}
	if got, err := parseServiceCertificates(certs, []byte("not json")); err != nil || got["admin"].Reason != "Failed" {
		t.Errorf("an unparseable challenge list must be ignored: %v %v", got, err)
	}
	issued := []byte(`{"items":[{"spec":{"secretName":"api-tls"},"status":{"conditions":[{"type":"Ready","status":"True"}]}}]}`)
	if got, err := parseServiceCertificates(issued, nil); err != nil || got != nil {
		t.Errorf("all issued: got %v, %v; want nil", got, err)
	}
	if _, err := parseServiceCertificates([]byte("{"), nil); err == nil {
		t.Error("a malformed certificate list must be an error")
	}
}

// TestGitopsStatusCarriesCertificates pins the wire key the console reads (`certificates`, each
// entry `reason` / `message` / `challenge`) and that an empty map is left out.
func TestGitopsStatusCarriesCertificates(t *testing.T) {
	raw, err := json.Marshal(GitopsStatus{Mode: "gitops", Certificates: map[string]CertificateStatus{
		"web": {Reason: "Failed", Message: "m", Challenge: "c"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	if want := `"certificates":{"web":{"reason":"Failed","message":"m","challenge":"c"}}`; !strings.Contains(string(raw), want) {
		t.Errorf("%s does not contain %s", raw, want)
	}
	raw, _ = json.Marshal(GitopsStatus{Mode: "gitops"})
	if strings.Contains(string(raw), "certificates") {
		t.Errorf("an empty certificate map was serialised: %s", raw)
	}
}
