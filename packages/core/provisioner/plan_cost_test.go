// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"bytes"
	"encoding/json"
	"errors"
	"strings"
	"testing"

	tfjson "github.com/hashicorp/terraform-json"

	"github.com/alethialabs-io/alethialabs/packages/core/infracost"
)

// eksPlan is a plan that creates one EKS cluster — the prod plan of 2026-12-21 in miniature.
func eksPlan() *tfjson.Plan {
	return &tfjson.Plan{ResourceChanges: []*tfjson.ResourceChange{{
		Address: "module.eks.aws_eks_cluster.this", Mode: tfjson.ManagedResourceMode, Type: "aws_eks_cluster",
		Change: &tfjson.Change{Actions: tfjson.Actions{tfjson.ActionCreate}, After: map[string]any{}},
	}}}
}

// mustNotRun is an infracostRunner that fails the test when called.
func mustNotRun(t *testing.T) infracostRunner {
	return func(string, string) (*infracost.CostBreakdown, error) {
		t.Fatal("Infracost must not run here")
		return nil, nil
	}
}

func TestPricePlan_NoKeySaysSoInsteadOfStayingSilent(t *testing.T) {
	var out, errOut bytes.Buffer
	b, est := pricePlan(true, eksPlan(), "plan.json", "", mustNotRun(t), &out, &errOut)
	if b != nil {
		t.Fatal("no key, no breakdown")
	}
	if est.Status != CostEstimateUnpriced || est.Reason != CostReasonNoPricingKey {
		t.Fatalf("estimate = %+v, want unpriced/no_pricing_key", est)
	}
	if !strings.Contains(out.String(), "INFRACOST_API_KEY") {
		t.Errorf("the plan log must name the missing key; got %q", out.String())
	}
}

func TestPricePlan_ApplyWithoutCeilingStaysQuiet(t *testing.T) {
	var out, errOut bytes.Buffer
	_, est := pricePlan(false, eksPlan(), "plan.json", "", mustNotRun(t), &out, &errOut)
	if est.Reason != CostReasonNoPricingKey {
		t.Fatalf("estimate = %+v", est)
	}
	if out.Len() != 0 || errOut.Len() != 0 {
		t.Errorf("an apply passes no key on purpose and must not log a cost line; got %q / %q", out.String(), errOut.String())
	}
}

func TestPricePlan_PricesWithInfracostWhenKeyed(t *testing.T) {
	want := &infracost.CostBreakdown{Currency: "USD", TotalMonthlyCost: "73.0000"}
	var gotInput, gotKey string
	run := func(input, key string) (*infracost.CostBreakdown, error) {
		gotInput, gotKey = input, key
		return want, nil
	}
	var out, errOut bytes.Buffer
	b, est := pricePlan(true, eksPlan(), "plan.json", "ico-test", run, &out, &errOut)
	if b != want {
		t.Fatalf("breakdown = %+v, want Infracost's", b)
	}
	if est.Status != CostEstimatePriced || est.Reason != "" {
		t.Errorf("estimate = %+v, want priced", est)
	}
	if gotInput != "plan.json" || gotKey != "ico-test" {
		t.Errorf("Infracost got (%q, %q)", gotInput, gotKey)
	}
}

func TestPricePlan_FailureIsRecordedWithTheKeyRedacted(t *testing.T) {
	key := "ico-SECRETVALUE"
	run := func(string, string) (*infracost.CostBreakdown, error) {
		return nil, errors.New("infracost breakdown failed: invalid API key " + key)
	}
	var out, errOut bytes.Buffer
	b, est := pricePlan(true, eksPlan(), "plan.json", key, run, &out, &errOut)
	if b != nil {
		t.Fatal("a failed estimate carries no breakdown")
	}
	if est.Status != CostEstimateUnpriced || est.Reason != CostReasonEstimateFailed {
		t.Fatalf("estimate = %+v, want unpriced/estimate_failed", est)
	}
	if strings.Contains(est.Detail, key) || strings.Contains(errOut.String(), key) {
		t.Fatalf("the pricing key leaked: detail=%q log=%q", est.Detail, errOut.String())
	}
	if !strings.Contains(est.Detail, "invalid API key [redacted]") {
		t.Errorf("detail = %q, want the redacted error", est.Detail)
	}
}

func TestPricePlan_EmptyResultIsNotPriced(t *testing.T) {
	run := func(string, string) (*infracost.CostBreakdown, error) { return nil, nil }
	var out, errOut bytes.Buffer
	_, est := pricePlan(true, eksPlan(), "plan.json", "k", run, &out, &errOut)
	if est.Status != CostEstimateUnpriced || est.Reason != CostReasonNoResult {
		t.Errorf("estimate = %+v, want unpriced/no_result", est)
	}
}

func TestPricePlan_HetznerNeedsNoKey(t *testing.T) {
	var out, errOut bytes.Buffer
	b, est := pricePlan(true, cpx22Plan(), "plan.json", "", mustNotRun(t), &out, &errOut)
	if b == nil || est.Status != CostEstimatePriced {
		t.Fatalf("a Hetzner plan is priced from list prices without a key; got %v %+v", b, est)
	}
}

func TestRedactCostDetail_BoundsLength(t *testing.T) {
	got := redactCostDetail(strings.Repeat("é", costDetailMax+50), "")
	if n := len([]rune(got)); n != costDetailMax+1 {
		t.Errorf("runes = %d, want %d (bounded + ellipsis)", n, costDetailMax+1)
	}
}

// The wire shape the console parses (apps/console/lib/plan/cost-estimate.ts). Changing a JSON name
// here without the console breaks the review panel's reason silently.
func TestCostEstimate_WireShape(t *testing.T) {
	b, err := json.Marshal(CostEstimate{Status: CostEstimateUnpriced, Reason: CostReasonNoPricingKey})
	if err != nil {
		t.Fatal(err)
	}
	if string(b) != `{"status":"unpriced","reason":"no_pricing_key"}` {
		t.Errorf("wire = %s", b)
	}
}
