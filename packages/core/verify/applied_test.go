// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package verify

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"encoding/json"
	"strings"
	"testing"

	tfjson "github.com/hashicorp/terraform-json"
)

// The prod shape of 2026-12-21 (beta run 3, AWS "Cluster only", eu-west-1): a fresh EKS cluster, so
// the fluent-bit IRSA role's trust policy names an OIDC issuer that does not exist at plan time, and
// its permissions are one AWS-managed policy attached by ARN.
const (
	irsaMod    = "module.irsa_fluentbit_cloudwatch[0]"
	irsaRole   = irsaMod + ".aws_iam_role.this[0]"
	irsaAttach = irsaMod + `.aws_iam_role_policy_attachment.this["aws_managed_policy"]`
	irsaIssuer = "oidc.eks.eu-west-1.amazonaws.com/id/5E1D8C3A9F0B7E2D4C6A8B1F3E5D7C9A"
	appSyncARN = "arn:aws:iam::aws:policy/service-role/AWSAppSyncPushToCloudWatchLogs"
)

// trustPolicy is the trust document terraform-aws-modules/iam iam-role-for-service-accounts-eks
// (5.34.0) renders for one service account, with the sub condition spelled by test/op/value.
func trustPolicy(op, sub string) string {
	return `{"Version":"2012-10-17","Statement":[{"Sid":"","Effect":"Allow",` +
		`"Principal":{"Federated":"arn:aws:iam::111122223333:oidc-provider/` + irsaIssuer + `"},` +
		`"Action":"sts:AssumeRoleWithWebIdentity",` +
		`"Condition":{"` + op + `":{"` + irsaIssuer + `:sub":"` + sub + `","` + irsaIssuer + `:aud":"sts.amazonaws.com"}}}]}`
}

// freshClusterPlan is the plan: the role's trust policy known only after apply, the attachment's
// ARN a literal.
func freshClusterPlan() *tfjson.Plan {
	create := tfjson.Actions{tfjson.ActionCreate}
	return &tfjson.Plan{ResourceChanges: []*tfjson.ResourceChange{
		{
			Address: irsaRole, ModuleAddress: irsaMod, Mode: tfjson.ManagedResourceMode, Type: "aws_iam_role",
			ProviderName: "registry.opentofu.org/hashicorp/aws",
			Change: &tfjson.Change{Actions: create,
				After:        map[string]any{"name": "irsa-fluentbit-cloudwatch-beta"},
				AfterUnknown: map[string]any{"assume_role_policy": true, "arn": true, "id": true},
			},
		},
		{
			Address: irsaAttach, ModuleAddress: irsaMod, Mode: tfjson.ManagedResourceMode, Type: "aws_iam_role_policy_attachment",
			ProviderName: "registry.opentofu.org/hashicorp/aws",
			Change: &tfjson.Change{Actions: create,
				After:        map[string]any{"policy_arn": appSyncARN, "role": "irsa-fluentbit-cloudwatch-beta"},
				AfterUnknown: map[string]any{"id": true},
			},
		},
	}}
}

// appliedState is the state the apply wrote, with the role's trust policy as given.
func appliedState(trust string) *tfjson.State {
	return &tfjson.State{Values: &tfjson.StateValues{RootModule: &tfjson.StateModule{
		ChildModules: []*tfjson.StateModule{{
			Address: irsaMod,
			Resources: []*tfjson.StateResource{
				{Address: irsaRole, Mode: tfjson.ManagedResourceMode, Type: "aws_iam_role", AttributeValues: map[string]any{
					"name": "irsa-fluentbit-cloudwatch-beta", "arn": "arn:aws:iam::111122223333:role/irsa-fluentbit-cloudwatch-beta",
					"assume_role_policy": trust,
				}},
				{Address: irsaAttach, Mode: tfjson.ManagedResourceMode, Type: "aws_iam_role_policy_attachment", AttributeValues: map[string]any{
					"id": "irsa-fluentbit-cloudwatch-beta-2026", "policy_arn": appSyncARN, "role": "irsa-fluentbit-cloudwatch-beta",
				}},
			},
		}},
	}}}
}

// control returns the named control of a report, failing when it is absent.
func control(t *testing.T, rep *Report, id string) ControlResult {
	t.Helper()
	for _, c := range rep.Controls {
		if c.ID == id {
			return c
		}
	}
	t.Fatalf("report has no %s: %+v", id, rep.Controls)
	return ControlResult{}
}

// TestFreshClusterPlanIsNotEvaluableOnTheTrustOnly is the measured pre-apply report, after the
// managed-policy catalog: LEASTPRIV-001 now judges the attachment (no blind spot); OIDC-001 still
// cannot read a trust policy that does not exist yet, and says so.
func TestFreshClusterPlanIsNotEvaluableOnTheTrustOnly(t *testing.T) {
	rep, err := Evaluate(context.Background(), freshClusterPlan())
	if err != nil {
		t.Fatal(err)
	}
	if c := control(t, rep, "LEASTPRIV-001"); c.Status != StatusPass || c.Coverage != "" {
		t.Errorf("LEASTPRIV-001 = %s, coverage %q; want pass with no blind spot", c.Status, c.Coverage)
	}
	if c := control(t, rep, "OIDC-001"); c.Status != StatusNotEvaluable || !strings.Contains(c.Coverage, "assume_role_policy not known until apply") {
		t.Errorf("OIDC-001 = %s, coverage %q; want not_evaluable naming the unknown trust", c.Status, c.Coverage)
	}
	if rep.Verdict != StatusNotEvaluable || rep.Phase != "" {
		t.Errorf("verdict %s phase %q, want not_evaluable on the plan", rep.Verdict, rep.Phase)
	}
}

// TestEvaluateAppliedJudgesEveryControl: against the applied state the same plan evaluates every
// applicable control — the bar this change exists for.
func TestEvaluateAppliedJudgesEveryControl(t *testing.T) {
	rep, err := EvaluateApplied(context.Background(), freshClusterPlan(),
		appliedState(trustPolicy("StringEquals", "system:serviceaccount:logging:fluent-bit")), Options{})
	if err != nil {
		t.Fatal(err)
	}
	if rep.Phase != PhaseApplied {
		t.Errorf("Phase = %q, want %q", rep.Phase, PhaseApplied)
	}
	if rep.Verdict != StatusPass || rep.Summary.NotEvaluable != 0 {
		t.Fatalf("verdict %s %+v, want pass with nothing not_evaluable: %+v", rep.Verdict, rep.Summary, rep.Controls)
	}
	for _, c := range rep.Controls {
		if c.Coverage != "" && c.Coverage != "no resources in scope for this control in this plan" {
			t.Errorf("%s still reports a blind spot after apply: %q", c.ID, c.Coverage)
		}
	}
	if c := control(t, rep, "OIDC-001"); c.Status != StatusPass {
		t.Errorf("OIDC-001 = %s, want pass on a subject-bound trust", c.Status)
	}
}

// TestEvaluateAppliedCatchesAnUnboundTrust: the post-apply pass is a judgement, not a formality — a
// trust the plan could not show and that turns out wildcard-bound, or bound to no subject, fails.
func TestEvaluateAppliedCatchesAnUnboundTrust(t *testing.T) {
	for name, trust := range map[string]string{
		"StringLike wildcard sub": trustPolicy("StringLike", "system:serviceaccount:*:*"),
		"no sub condition": `{"Version":"2012-10-17","Statement":[{"Effect":"Allow","Principal":{"Federated":"arn:aws:iam::111122223333:oidc-provider/` +
			irsaIssuer + `"},"Action":"sts:AssumeRoleWithWebIdentity","Condition":{"StringEquals":{"` + irsaIssuer + `:aud":"sts.amazonaws.com"}}}]}`,
	} {
		t.Run(name, func(t *testing.T) {
			rep, err := EvaluateApplied(context.Background(), freshClusterPlan(), appliedState(trust), Options{})
			if err != nil {
				t.Fatal(err)
			}
			if c := control(t, rep, "OIDC-001"); c.Status != StatusFail {
				t.Fatalf("OIDC-001 = %s, want fail", c.Status)
			}
			if !rep.Blocking() {
				t.Errorf("a failing post-apply report must read as blocking")
			}
		})
	}
}

// TestEvaluateAppliedKeepsWhatTheStateLacks: a resource the apply never wrote keeps its plan
// values, so its unknown stays an honest not_evaluable instead of leaving the tally.
func TestEvaluateAppliedKeepsWhatTheStateLacks(t *testing.T) {
	st := appliedState(trustPolicy("StringEquals", "system:serviceaccount:logging:fluent-bit"))
	st.Values.RootModule.ChildModules[0].Resources = st.Values.RootModule.ChildModules[0].Resources[1:]
	for name, state := range map[string]*tfjson.State{"role missing": st, "nil state": nil, "empty state": {}} {
		t.Run(name, func(t *testing.T) {
			rep, err := EvaluateApplied(context.Background(), freshClusterPlan(), state, Options{})
			if err != nil {
				t.Fatal(err)
			}
			if c := control(t, rep, "OIDC-001"); c.Status != StatusNotEvaluable {
				t.Fatalf("OIDC-001 = %s, want not_evaluable", c.Status)
			}
		})
	}
	rep, err := EvaluateApplied(context.Background(), nil, nil, Options{})
	if err != nil || rep.Verdict != StatusNotEvaluable || rep.Phase != PhaseApplied {
		t.Fatalf("nil plan: %+v %v", rep, err)
	}
}

// TestEvaluateAppliedReadsOnlyThePlannedResources: state the plan did not change (a resource left
// untouched by this apply) is outside the report, exactly as it is outside the plan's.
func TestEvaluateAppliedReadsOnlyThePlannedResources(t *testing.T) {
	st := appliedState(trustPolicy("StringEquals", "system:serviceaccount:logging:fluent-bit"))
	st.Values.RootModule.Resources = append(st.Values.RootModule.Resources, &tfjson.StateResource{
		Address: "aws_iam_access_key.untouched", Mode: tfjson.ManagedResourceMode, Type: "aws_iam_access_key",
		AttributeValues: map[string]any{"user": "legacy"},
	})
	rep, err := EvaluateApplied(context.Background(), freshClusterPlan(), st, Options{})
	if err != nil {
		t.Fatal(err)
	}
	if c := control(t, rep, "KEYLESS-001"); c.Status != StatusPass {
		t.Errorf("KEYLESS-001 = %s: a resource this plan did not touch entered the post-apply report", c.Status)
	}
}

// postApplyReceipt is a receipt carrying a sealed post-apply verdict.
func postApplyReceipt(t *testing.T) Receipt {
	t.Helper()
	rep, err := EvaluateApplied(context.Background(), freshClusterPlan(),
		appliedState(trustPolicy("StringEquals", "system:serviceaccount:logging:fluent-bit")), Options{})
	if err != nil {
		t.Fatal(err)
	}
	pre, err := Evaluate(context.Background(), freshClusterPlan())
	if err != nil {
		t.Fatal(err)
	}
	r := BuildReceipt(BuildReceiptParams{Report: pre, PlanBytes: []byte("plan"), EvaluatedAt: "2026-12-21T10:00:00Z"})
	r.PostApply = NewPostApplyEvidence(rep, appliedState("x"), "2026-12-21T10:05:00Z")
	return r
}

// TestPostApplyIsCanonicalForAnOlderVerifier: a verifier that predates post_apply (and the console's
// receipt-canonical.ts) canonicalizes it as an unknown field — sorted at every depth. This build must
// produce those same bytes, or every older verifier rejects what it signs.
func TestPostApplyIsCanonicalForAnOlderVerifier(t *testing.T) {
	r := postApplyReceipt(t)
	signed, err := canonicalBytes(r)
	if err != nil {
		t.Fatal(err)
	}
	// An older build does not model post_apply, so it re-encodes that subtree as an unknown field:
	// sortedNode, every key sorted at every depth. This build must already have produced exactly that.
	pa := parseJSON(signed).get("post_apply")
	if pa == nil {
		t.Fatalf("no post_apply in the canonical bytes: %s", signed)
	}
	var mine, older bytes.Buffer
	pa.encode(&mine)
	sortedNode(pa).encode(&older)
	if !bytes.Equal(mine.Bytes(), older.Bytes()) {
		t.Fatalf("post_apply canonical form differs from an older verifier's:\n new: %s\n old: %s", mine.Bytes(), older.Bytes())
	}
	// It is placed after the receipt-1 keys, as an unknown key would be.
	if !bytes.HasSuffix(signed, append([]byte(`"post_apply":`), append(mine.Bytes(), '}')...)) {
		t.Errorf("post_apply is not the last key of the receipt: %s", signed)
	}
	// And the nested report really is sorted: "catalog_version" leads, not receipt-1's "verdict".
	if !bytes.Contains(signed, []byte(`"report":{"catalog_version":`)) {
		t.Errorf("post_apply.report is not key-sorted: %s", signed)
	}
}

// TestPostApplyIsSigned: the post-apply verdict is covered by the receipt signature, survives a
// JSON round trip (Postgres jsonb keeps no key order), and decodes back to the report.
func TestPostApplyIsSigned(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	sr, err := Sign(postApplyReceipt(t), priv, KeyID(pub))
	if err != nil {
		t.Fatal(err)
	}
	b, err := json.Marshal(sr)
	if err != nil {
		t.Fatal(err)
	}
	var round SignedReceipt
	if err := json.Unmarshal(b, &round); err != nil {
		t.Fatal(err)
	}
	if err := round.Verify(pub); err != nil {
		t.Fatalf("a signed post-apply receipt does not verify after a round trip: %v", err)
	}
	dec, err := round.Receipt.PostApply.Decoded()
	if err != nil || dec.Verdict != StatusPass || dec.Phase != PhaseApplied {
		t.Fatalf("decoded post-apply report: %+v %v", dec, err)
	}
	if round.Receipt.Verdict != StatusNotEvaluable {
		t.Errorf("the receipt's own verdict must stay the pre-apply one, got %s", round.Receipt.Verdict)
	}
	round.Receipt.PostApply.Verdict = StatusFail
	if err := round.Verify(pub); err == nil {
		t.Fatal("tampering with the post-apply verdict still verified")
	}
}

// TestStateSHA256 binds a report to a state and is empty for none.
func TestStateSHA256(t *testing.T) {
	if StateSHA256(nil) != "" {
		t.Error("nil state should hash to empty")
	}
	broken := appliedState("a")
	broken.Values.RootModule.ChildModules[0].Resources[0].SensitiveValues = json.RawMessage("{")
	if StateSHA256(broken) != "" {
		t.Error("a state that does not encode should hash to empty, not to the hash of nothing")
	}
	a, b := StateSHA256(appliedState("a")), StateSHA256(appliedState("b"))
	if len(a) != 64 || a == b {
		t.Errorf("state hashes: %q %q", a, b)
	}
}

// TestPostApplyDecodedRefusesAMalformedReport: a sealed report that is not a Report shape, or not
// JSON at all, is an error rather than a zero report that reads as "nothing evaluated".
func TestPostApplyDecodedRefusesAMalformedReport(t *testing.T) {
	for name, rep := range map[string]map[string]any{
		"summary is not an object": {"summary": "x"},
		"not encodable":            {"x": make(chan int)},
	} {
		if _, err := (&PostApplyEvidence{Report: rep}).Decoded(); err == nil {
			t.Errorf("%s: decoded without error", name)
		}
	}
}

// TestStateValuesSkipsWhatIsNotAManagedInstance: data sources, nil entries, valueless resources and
// a missing root module contribute nothing.
func TestStateValuesSkipsWhatIsNotAManagedInstance(t *testing.T) {
	st := &tfjson.State{Values: &tfjson.StateValues{RootModule: &tfjson.StateModule{
		Resources: []*tfjson.StateResource{
			nil,
			{Address: "data.aws_iam_policy_document.x", Mode: tfjson.DataResourceMode, AttributeValues: map[string]any{"json": "{}"}},
			{Address: "aws_iam_role.novalues", Mode: tfjson.ManagedResourceMode},
			{Address: "aws_iam_role.kept", Mode: tfjson.ManagedResourceMode, AttributeValues: map[string]any{"name": "k"}},
		},
		ChildModules: []*tfjson.StateModule{nil},
	}}}
	got := stateValues(st)
	if len(got) != 1 || got["aws_iam_role.kept"] == nil {
		t.Fatalf("stateValues = %v, want only the managed instance with values", got)
	}
	if got := stateValues(&tfjson.State{Values: &tfjson.StateValues{}}); len(got) != 0 {
		t.Fatalf("no root module: %v", got)
	}
}
