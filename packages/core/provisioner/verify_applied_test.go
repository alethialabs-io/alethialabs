// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"io"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/verify"
	tfjson "github.com/hashicorp/terraform-json"
)

// fakeStateReader is the applied state, or an error reading it.
type fakeStateReader struct {
	state *tfjson.State
	err   error
}

func (f fakeStateReader) ShowStateJSON(context.Context) (*tfjson.State, error) { return f.state, f.err }

const appliedRole = "module.irsa[0].aws_iam_role.this[0]"

// irsaPlan is a fresh-cluster plan: one IRSA role whose trust is known only after apply.
func irsaPlan() *tfjson.Plan {
	return &tfjson.Plan{ResourceChanges: []*tfjson.ResourceChange{{
		Address: appliedRole, ModuleAddress: "module.irsa[0]", Mode: tfjson.ManagedResourceMode, Type: "aws_iam_role",
		Change: &tfjson.Change{
			Actions:      tfjson.Actions{tfjson.ActionCreate},
			After:        map[string]any{"name": "irsa"},
			AfterUnknown: map[string]any{"assume_role_policy": true},
		},
	}}}
}

// irsaState is the applied state with the role's trust bound by op to sub.
func irsaState(op, sub string) *tfjson.State {
	issuer := "oidc.eks.eu-west-1.amazonaws.com/id/ABC"
	trust := `{"Statement":[{"Effect":"Allow","Principal":{"Federated":"arn:aws:iam::1:oidc-provider/` + issuer +
		`"},"Action":"sts:AssumeRoleWithWebIdentity","Condition":{"` + op + `":{"` + issuer + `:sub":"` + sub + `"}}}]}`
	return &tfjson.State{Values: &tfjson.StateValues{RootModule: &tfjson.StateModule{ChildModules: []*tfjson.StateModule{{
		Address: "module.irsa[0]",
		Resources: []*tfjson.StateResource{{
			Address: appliedRole, Mode: tfjson.ManagedResourceMode, Type: "aws_iam_role",
			AttributeValues: map[string]any{"name": "irsa", "assume_role_policy": trust},
		}},
	}}}}}
}

// preApplyResult is what the deploy holds after the pre-apply gate and attachReceipt.
func preApplyResult(t *testing.T) *PlanResult {
	t.Helper()
	pre, err := verify.Evaluate(context.Background(), irsaPlan())
	if err != nil {
		t.Fatal(err)
	}
	if pre.Verdict != verify.StatusNotEvaluable {
		t.Fatalf("pre-apply verdict %s, want not_evaluable (the trust is unknown at plan)", pre.Verdict)
	}
	receipt := verify.BuildReceipt(verify.BuildReceiptParams{Report: pre, PlanBytes: []byte("plan")})
	return &PlanResult{VerifyReport: pre, VerifyReceipt: &verify.SignedReceipt{Receipt: receipt, Algorithm: "none"}}
}

// TestVerifyAppliedResolvesTheTrust: after the apply the trust exists, the report is evaluable, it
// replaces the job's verify result, and it is sealed into the receipt beside the pre-apply verdict.
func TestVerifyAppliedResolvesTheTrust(t *testing.T) {
	t.Setenv(verify.SigningKeyEnv, "")
	result := preApplyResult(t)
	var out bytes.Buffer
	err := verifyApplied(context.Background(), fakeStateReader{state: irsaState("StringEquals", "system:serviceaccount:logging:fluent-bit")},
		irsaPlan(), result, nil, &out, io.Discard)
	if err != nil {
		t.Fatalf("verifyApplied: %v", err)
	}
	if result.VerifyReport.Verdict != verify.StatusPass || result.VerifyReport.Phase != verify.PhaseApplied {
		t.Fatalf("verify result = %s / %q, want pass / applied", result.VerifyReport.Verdict, result.VerifyReport.Phase)
	}
	r := result.VerifyReceipt.Receipt
	if r.Verdict != verify.StatusNotEvaluable {
		t.Errorf("the receipt's own verdict changed to %s; it must stay the pre-apply decision", r.Verdict)
	}
	if r.PostApply == nil || r.PostApply.Verdict != verify.StatusPass || len(r.PostApply.StateSHA256) != 64 {
		t.Fatalf("post_apply = %+v, want a sealed pass bound to the state", r.PostApply)
	}
	if !strings.Contains(out.String(), "Verification after apply: verdict=pass") {
		t.Errorf("log does not state the post-apply verdict:\n%s", out.String())
	}
}

// TestVerifyAppliedSignsWhenAKeyIsConfigured: the re-sealed receipt is signed and verifies.
func TestVerifyAppliedSignsWhenAKeyIsConfigured(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	t.Setenv(verify.SigningKeyEnv, base64.StdEncoding.EncodeToString(priv))
	result := preApplyResult(t)
	if err := verifyApplied(context.Background(), fakeStateReader{state: irsaState("StringEquals", "system:serviceaccount:a:b")},
		irsaPlan(), result, nil, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	if result.VerifyReceipt.Algorithm != "ed25519" {
		t.Fatalf("algorithm %q, want the re-sealed receipt signed", result.VerifyReceipt.Algorithm)
	}
	if err := result.VerifyReceipt.Verify(pub); err != nil {
		t.Fatalf("the re-sealed receipt does not verify: %v", err)
	}
}

// TestVerifyAppliedFailsTheJobOnAFailingControl: a trust the plan could not show, applied wildcard-
// bound, fails the job — unless the operator's override waived that control.
func TestVerifyAppliedFailsTheJobOnAFailingControl(t *testing.T) {
	t.Setenv(verify.SigningKeyEnv, "")
	result := preApplyResult(t)
	err := verifyApplied(context.Background(), fakeStateReader{state: irsaState("StringLike", "system:serviceaccount:*:*")},
		irsaPlan(), result, nil, io.Discard, io.Discard)
	if err == nil || !strings.Contains(err.Error(), "OIDC-001") {
		t.Fatalf("err = %v, want a post-apply failure naming OIDC-001", err)
	}
	if result.VerifyReport.Verdict != verify.StatusFail || result.VerifyReceipt.Receipt.PostApply == nil {
		t.Fatalf("the failing verdict must still be recorded: %+v", result.VerifyReport)
	}

	waived := preApplyResult(t)
	override := &verify.Override{Controls: []string{"OIDC-001"}, Reason: "migration", By: "u"}
	if err := verifyApplied(context.Background(), fakeStateReader{state: irsaState("StringLike", "system:serviceaccount:*:*")},
		irsaPlan(), waived, override, io.Discard, io.Discard); err != nil {
		t.Fatalf("a waived control still failed the job: %v", err)
	}
}

// TestVerifyAppliedLeavesThePreApplyReportWhenItCannotRead: no state, no plan or no pre-apply
// report is not evidence of anything — the job keeps what the gate decided.
func TestVerifyAppliedLeavesThePreApplyReportWhenItCannotRead(t *testing.T) {
	t.Setenv(verify.SigningKeyEnv, "")
	result := preApplyResult(t)
	before := result.VerifyReport
	var errOut bytes.Buffer
	if err := verifyApplied(context.Background(), fakeStateReader{err: errors.New("backend unreachable")}, irsaPlan(), result, nil, io.Discard, &errOut); err != nil {
		t.Fatal(err)
	}
	if result.VerifyReport != before || result.VerifyReceipt.Receipt.PostApply != nil {
		t.Fatal("an unreadable state changed the recorded verdict")
	}
	if !strings.Contains(errOut.String(), "state unreadable") {
		t.Errorf("the skip is not logged: %q", errOut.String())
	}
	if err := verifyApplied(context.Background(), fakeStateReader{}, nil, result, nil, io.Discard, io.Discard); err != nil {
		t.Fatal(err)
	}
	empty := &PlanResult{}
	if err := verifyApplied(context.Background(), fakeStateReader{}, irsaPlan(), empty, nil, io.Discard, io.Discard); err != nil || empty.VerifyReport != nil {
		t.Fatalf("no pre-apply report: %v %+v", err, empty.VerifyReport)
	}
	// A report but no receipt: the report is still replaced; nothing to seal into.
	noReceipt := preApplyResult(t)
	noReceipt.VerifyReceipt = nil
	if err := verifyApplied(context.Background(), fakeStateReader{state: irsaState("StringEquals", "system:serviceaccount:a:b")},
		irsaPlan(), noReceipt, nil, io.Discard, io.Discard); err != nil || noReceipt.VerifyReport.Phase != verify.PhaseApplied {
		t.Fatalf("no receipt: %v %+v", err, noReceipt.VerifyReport)
	}
}
