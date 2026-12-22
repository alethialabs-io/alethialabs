// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"io"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/provisioner"
	"github.com/alethialabs-io/alethialabs/packages/core/verify"
)

// TestSignStageReceipt pins who signs a sandboxed stage's receipt: the runner, for a trusted stage
// whose receipt names the plan it handed back; never for an untrusted stage, a mismatched plan or a
// receipt already signed. An untrusted stage is signed only when its receipt names the plan hash the
// runner recorded itself.
func TestSignStageReceipt(t *testing.T) {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv(verify.SigningKeyEnv, base64.StdEncoding.EncodeToString(priv))
	plan := []byte("the saved plan")
	unsigned := func(planSHA string) *provisioner.PlanResult {
		return &provisioner.PlanResult{
			PlanFileBytes: plan,
			VerifyReceipt: &verify.SignedReceipt{Receipt: verify.Receipt{PlanSHA256: planSHA}, Algorithm: "none"},
		}
	}

	r := unsigned(verify.PlanSHA256(plan))
	signStageReceipt(r, true, "", io.Discard)
	if r.VerifyReceipt.Algorithm != "ed25519" {
		t.Fatalf("a trusted stage's receipt must be signed, got %q", r.VerifyReceipt.Algorithm)
	}
	if err := r.VerifyReceipt.VerifySelf(); err != nil {
		t.Errorf("the signature must verify: %v", err)
	}

	digest := verify.PlanSHA256(plan)
	for name, tc := range map[string]struct {
		r        *provisioner.PlanResult
		trusted  bool
		recorded string
	}{
		"untrusted stage, no recorded plan":      {unsigned(digest), false, ""},
		"untrusted stage, another recorded plan": {unsigned(digest), false, verify.PlanSHA256([]byte("another plan"))},
		"untrusted stage, receipt names another": {&provisioner.PlanResult{VerifyReceipt: &verify.SignedReceipt{Receipt: verify.Receipt{PlanSHA256: "forged"}, Algorithm: "none"}}, false, digest},
		"plan hash differs":                      {unsigned("not-the-plan"), true, ""},
		"plan hash differs, even when recorded":  {unsigned("not-the-plan"), false, "not-the-plan"},
	} {
		signStageReceipt(tc.r, tc.trusted, tc.recorded, io.Discard)
		if tc.r.VerifyReceipt.Algorithm != "none" {
			t.Errorf("%s: the receipt must stay unsigned, got %q", name, tc.r.VerifyReceipt.Algorithm)
		}
	}

	// An untrusted stage whose receipt names the plan the runner recorded is signed.
	byo := unsigned(digest)
	signStageReceipt(byo, false, digest, io.Discard)
	if byo.VerifyReceipt.Algorithm != "ed25519" {
		t.Fatalf("an untrusted stage naming the recorded plan must be signed, got %q", byo.VerifyReceipt.Algorithm)
	}
	if err := byo.VerifyReceipt.VerifySelf(); err != nil {
		t.Errorf("the signature must verify: %v", err)
	}
	byoNoFile := &provisioner.PlanResult{VerifyReceipt: &verify.SignedReceipt{Receipt: verify.Receipt{PlanSHA256: digest}, Algorithm: "none"}}
	signStageReceipt(byoNoFile, false, digest, io.Discard)
	if byoNoFile.VerifyReceipt.Algorithm != "ed25519" {
		t.Errorf("an apply stage (no plan file returned) naming the recorded plan must be signed, got %q", byoNoFile.VerifyReceipt.Algorithm)
	}

	signed := &provisioner.PlanResult{VerifyReceipt: &verify.SignedReceipt{Algorithm: "ed25519", Signature: "keep"}}
	signStageReceipt(signed, true, "", io.Discard)
	if signed.VerifyReceipt.Signature != "keep" {
		t.Error("a receipt already signed must be left alone")
	}
	signStageReceipt(nil, true, "", io.Discard)
	signStageReceipt(&provisioner.PlanResult{}, true, "", io.Discard)
}
