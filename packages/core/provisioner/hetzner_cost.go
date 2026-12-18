// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"fmt"
	"io"

	tfjson "github.com/hashicorp/terraform-json"

	"github.com/alethialabs-io/alethialabs/packages/core/format"
	"github.com/alethialabs-io/alethialabs/packages/core/hcloudcost"
	"github.com/alethialabs-io/alethialabs/packages/core/infracost"
)

// hetznerPlanCost prices a PLAN that holds Hetzner resources from Hetzner's list prices, and returns
// nil for any other plan, which Infracost prices as before.
//
// Infracost prices AWS, Azure and Google only. On a Hetzner plan it reports every hcloud_* resource
// as unsupported, so a Hetzner plan reached the console with no cost and the review panel said "not
// priced" (#9321). Hetzner's list prices are public and flat, so packages/core/hcloudcost prices the
// plan itself, without Infracost and without its key.
//
// Plan jobs only (dryRun). The apply path prices a plan only for the cost ceiling, which is in USD;
// a Hetzner apply is guarded by the spend policy instead, and keeps its behaviour.
func hetznerPlanCost(dryRun bool, plan *tfjson.Plan, stdout io.Writer) *infracost.CostBreakdown {
	if !dryRun {
		return nil
	}
	b := hcloudcost.Breakdown(plan)
	if b == nil {
		return nil
	}
	fmt.Fprintf(stdout, "Cost estimate (Hetzner list prices of %s): %s for %d priced resources\n",
		hcloudcost.PricesAsOf,
		format.MonthlyRate(b.Summary.TotalMonthly, format.Exact, b.Currency),
		b.Summary.ResourcesWithCost)
	return b
}
