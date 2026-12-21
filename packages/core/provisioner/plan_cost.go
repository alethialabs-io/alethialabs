// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"fmt"
	"io"
	"strings"

	tfjson "github.com/hashicorp/terraform-json"

	"github.com/alethialabs-io/alethialabs/packages/core/infracost"
)

// CostEstimate statuses, as the console reads them from execution_metadata.cost_estimate
// (apps/console/types/jsonb.types.ts PlanCostEstimate).
const (
	// CostEstimatePriced: the plan carries a cost breakdown.
	CostEstimatePriced = "priced"
	// CostEstimateUnpriced: the plan carries none; Reason says why.
	CostEstimateUnpriced = "unpriced"
)

// CostReason says why a plan carries no cost breakdown. The console's PlanCostUnpricedReason mirrors
// this set; packages/core/jsonbmirror locks the two together.
type CostReason string

const (
	// CostReasonNoPricingKey: the runner holds no INFRACOST_API_KEY, so Infracost was never run. On
	// the hosted service this is an operator configuration gap, never something the user can fix.
	CostReasonNoPricingKey CostReason = "no_pricing_key"
	// CostReasonEstimateFailed: Infracost ran and failed (a bad key, the pricing API unreachable, a
	// plan it could not read). Detail carries the error, with the key redacted.
	CostReasonEstimateFailed CostReason = "estimate_failed"
	// CostReasonNoResult: Infracost ran without error but produced no breakdown.
	CostReasonNoResult CostReason = "no_result"
)

// costDetailMax bounds the error text carried to the console: enough to name the failure, never a
// whole CLI transcript in a jsonb column.
const costDetailMax = 300

// CostEstimate says whether a plan was priced and, when it was not, why. Before it existed a plan
// that Infracost never ran on, and one it failed on, both reached the console as the same silent
// absence of a breakdown, and the review panel could only say "not priced" — on prod (2026-12-21)
// an AWS EKS plan asked a person to deploy with no cost and no reason (INFRACOST_API_KEY was never
// delivered to the runner).
type CostEstimate struct {
	Status string     `json:"status"`
	Reason CostReason `json:"reason,omitempty"`
	Detail string     `json:"detail,omitempty"`
}

// infracostRunner prices one plan file with Infracost. The seam the tests drive instead of a binary.
type infracostRunner func(planInput, apiKey string) (*infracost.CostBreakdown, error)

// runInfracostCLI is the production infracostRunner: the pinned Infracost CLI over the plan file.
func runInfracostCLI(planInput, apiKey string) (*infracost.CostBreakdown, error) {
	cli := infracost.NewInfracostCLI(infracost.ResolvedInfracostVersion(), apiKey)
	return cli.RunInfracost(planInput, []string{"INFRACOST_API_KEY=" + apiKey})
}

// pricePlan prices a plan the industry-standard way — a per-resource monthly breakdown before
// anything is applied — and always says what happened. A Hetzner plan is priced from Hetzner's list
// prices (Infracost cannot price it, #9321); every other plan goes to Infracost when the runner has
// a key. It never fails the plan: cost is an overlay, and its absence is recorded with its reason
// instead of being left for the console to guess at.
func pricePlan(dryRun bool, plan *tfjson.Plan, planInput, apiKey string, run infracostRunner, stdout, stderr io.Writer) (*infracost.CostBreakdown, CostEstimate) {
	if b := hetznerPlanCost(dryRun, plan, stdout); b != nil {
		return b, CostEstimate{Status: CostEstimatePriced}
	}
	if apiKey == "" {
		// An apply without a cost ceiling passes no key on purpose (the plan job priced it), so only a
		// plan says so in its log.
		if dryRun {
			fmt.Fprintln(stdout, "Cost estimate: not priced — this runner has no Infracost API key (INFRACOST_API_KEY), so the plan was not sent for pricing.")
		}
		return nil, CostEstimate{Status: CostEstimateUnpriced, Reason: CostReasonNoPricingKey}
	}
	b, err := run(planInput, apiKey)
	if err != nil {
		detail := redactCostDetail(err.Error(), apiKey)
		fmt.Fprintf(stderr, "Warning: Infracost analysis failed: %s\n", detail)
		return nil, CostEstimate{Status: CostEstimateUnpriced, Reason: CostReasonEstimateFailed, Detail: detail}
	}
	if b == nil {
		fmt.Fprintln(stdout, "Cost estimate: not priced — Infracost returned no breakdown for this plan.")
		return nil, CostEstimate{Status: CostEstimateUnpriced, Reason: CostReasonNoResult}
	}
	return b, CostEstimate{Status: CostEstimatePriced}
}

// redactCostDetail removes the pricing key from an error before it is logged or stored, and bounds
// its length. An Infracost failure can echo its environment; the key must never reach the job log or
// execution_metadata.
func redactCostDetail(msg, apiKey string) string {
	if apiKey != "" {
		msg = strings.ReplaceAll(msg, apiKey, "[redacted]")
	}
	msg = strings.TrimSpace(msg)
	if r := []rune(msg); len(r) > costDetailMax {
		msg = string(r[:costDetailMax]) + "…"
	}
	return msg
}
