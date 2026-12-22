// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/verify"
)

// signedPlanReceipt returns a receipt over digest signed by priv.
func signedPlanReceipt(t *testing.T, priv ed25519.PrivateKey, digest string) *verify.SignedReceipt {
	t.Helper()
	sr, err := verify.Sign(verify.Receipt{PlanSHA256: digest}, priv, "k1")
	if err != nil {
		t.Fatal(err)
	}
	return sr
}

// TestCheckPlanReceipt pins every refusal: no receipt, a recorded digest or a receipt naming another
// plan, a receipt signed by another key or tampered with; and the one acceptance.
func TestCheckPlanReceipt(t *testing.T) {
	pub, priv, _ := ed25519.GenerateKey(rand.Reader)
	_, otherPriv, _ := ed25519.GenerateKey(rand.Reader)
	digest := strings.Repeat("ab", 32)
	other := strings.Repeat("cd", 32)
	str := func(s string) *string { return &s }

	if err := checkPlanReceipt(&PlanReceipt{PlanSHA256: str(digest), VerifyReceipt: signedPlanReceipt(t, priv, digest)}, digest, pub); err != nil {
		t.Fatalf("a receipt this key signed over the applied plan must pass: %v", err)
	}
	tampered := signedPlanReceipt(t, priv, digest)
	tampered.Receipt.Version = "edited"
	for name, pr := range map[string]*PlanReceipt{
		"no plan receipt at all":     nil,
		"no receipt":                 {PlanSHA256: str(digest)},
		"no recorded digest":         {VerifyReceipt: signedPlanReceipt(t, priv, digest)},
		"recorded digest differs":    {PlanSHA256: str(other), VerifyReceipt: signedPlanReceipt(t, priv, digest)},
		"receipt names another plan": {PlanSHA256: str(digest), VerifyReceipt: signedPlanReceipt(t, priv, other)},
		"signed by another key":      {PlanSHA256: str(digest), VerifyReceipt: signedPlanReceipt(t, otherPriv, digest)},
		"tampered after signing":     {PlanSHA256: str(digest), VerifyReceipt: tampered},
		"unsigned receipt":           {PlanSHA256: str(digest), VerifyReceipt: &verify.SignedReceipt{Receipt: verify.Receipt{PlanSHA256: digest}, Algorithm: "none"}},
	} {
		if err := checkPlanReceipt(pr, digest, pub); err == nil {
			t.Errorf("%s: want a refusal", name)
		}
	}
}

// planReceiptAPI is an API client that also reads plan receipts.
type planReceiptAPI struct {
	covRunAPI
	pr  *PlanReceipt
	err error
}

func (a *planReceiptAPI) GetPlanReceipt(string) (*PlanReceipt, error) { return a.pr, a.err }

// TestVerifiedReviewedPlanDigest pins that the apply is signed against the reviewed plan only after
// the plan's receipt verifies under this runner's own key.
func TestVerifiedReviewedPlanDigest(t *testing.T) {
	_, priv, _ := ed25519.GenerateKey(rand.Reader)
	digest := strings.Repeat("ab", 32)
	str := func(s string) *string { return &s }

	t.Setenv(verify.SigningKeyEnv, "")
	w := &Runner{api: &planReceiptAPI{pr: &PlanReceipt{PlanSHA256: str(digest), VerifyReceipt: signedPlanReceipt(t, priv, digest)}}}
	if got := w.verifiedReviewedPlanDigest("plan-1", digest, &bytes.Buffer{}); got != "" {
		t.Errorf("a runner with no signing key must sign nothing, got %q", got)
	}

	t.Setenv(verify.SigningKeyEnv, base64.StdEncoding.EncodeToString(priv))
	var out bytes.Buffer
	if got := w.verifiedReviewedPlanDigest("plan-1", digest, &out); got != digest {
		t.Errorf("a verified plan receipt: got %q, want the digest\n%s", got, out.String())
	}

	w.api = &planReceiptAPI{err: errors.New("status 403")}
	out.Reset()
	if got := w.verifiedReviewedPlanDigest("plan-1", digest, &out); got != "" || !strings.Contains(out.String(), "403") {
		t.Errorf("an unreadable plan receipt: got %q\n%s", got, out.String())
	}

	w.api = newCovRunAPI()
	out.Reset()
	if got := w.verifiedReviewedPlanDigest("plan-1", digest, &out); got != "" || !strings.Contains(out.String(), "cannot read") {
		t.Errorf("a client without the call: got %q\n%s", got, out.String())
	}
}

// TestGetPlanReceipt pins the client's route, its decoding and its refusal of a non-200 answer.
func TestGetPlanReceipt(t *testing.T) {
	digest := strings.Repeat("ab", 32)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/jobs/missing/plan-receipt" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		if r.URL.Path != "/api/jobs/plan-1/plan-receipt" {
			t.Errorf("path = %s", r.URL.Path)
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"plan_sha256":    digest,
			"verify_receipt": map[string]any{"receipt": map[string]any{"plan_sha256": digest}, "algorithm": "ed25519"},
		})
	}))
	defer srv.Close()
	c := NewRunnerAPIClient(srv.URL, "r1", "tok")
	pr, err := c.GetPlanReceipt("plan-1")
	if err != nil || pr.PlanSHA256 == nil || *pr.PlanSHA256 != digest || pr.VerifyReceipt.Receipt.PlanSHA256 != digest {
		t.Fatalf("got %+v, %v", pr, err)
	}
	if _, err := c.GetPlanReceipt("missing"); err == nil {
		t.Error("a 403 must be an error")
	}
}
