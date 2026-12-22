// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"fmt"

	"github.com/alethialabs-io/alethialabs/packages/core/format"
	"github.com/alethialabs-io/alethialabs/packages/core/infracost"
)

// costCeilingCurrency is the currency BOTH sides of this comparison are denominated in.
//
// It is not a guess and it is not configurable here: the ceiling arrives as
// DeployParams.CostCeilingMonthlyUSD, read from ALETHIA_COST_CEILING_MONTHLY_USD, and the estimate
// it is compared against is infracost's `totalMonthlyCost`, which this repo never asks for in any
// other currency (nothing sets INFRACOST_CURRENCY). The Hetzner list-price breakdown
// (packages/core/hcloudcost) is in EUR, so costCeilingBlock reads CostBreakdown.Currency and refuses
// a figure in any other currency rather than compare it. Naming the currency is what makes that standing
// assumption visible: the day the estimate is priced in something else, this constant is the line
// that has to change, rather than a `$` welded into a sentence.
const costCeilingCurrency = "USD"

// costCeilingBlock is the fail-closed cost guard for the real-apply path. When a
// non-zero monthly-USD ceiling is configured, a real apply must not proceed if the
// Infracost estimate exceeds it — or if no estimate could be produced at all: a ceiling
// was requested but we can't price the plan, so we REFUSE rather than let an unpriced
// plan through (mirrors gateRequiresReport's "no verdict is not a pass" ethos).
//
// A ceiling of 0 (or negative) DISABLES the guard — the default, so every existing caller
// (and every real customer apply) is unaffected. It is opt-in per deploy via
// DeployParams.CostCeilingMonthlyUSD, wired from ALETHIA_COST_CEILING_MONTHLY_USD in the
// runner; enabling it therefore requires a working INFRACOST_API_KEY (else the "no estimate"
// branch fail-closes).
//
// region is where the plan was priced; it is named in the over-ceiling message, because the same plan
// prices differently per region and a cheaper region is one of the ways under the ceiling. Empty
// leaves it out.
//
// Returns (blocked, human-readable message). The caller returns the message as an error and
// emits the gate-blocked metric. Pure + side-effect-free so it can be table-tested offline.
func costCeilingBlock(cb *infracost.CostBreakdown, ceilingUSD float64, region string) (bool, string) {
	if ceilingUSD <= 0 {
		return false, "" // guard disabled (default)
	}
	if cb == nil || cb.Summary == nil {
		return true, fmt.Sprintf(
			"cost ceiling BLOCKED apply: a %s ceiling is set but no Infracost estimate could be "+
				"produced (is INFRACOST_API_KEY set and did `infracost breakdown` succeed?) — refusing to "+
				"apply an unpriced plan", format.MonthlyRate(ceilingUSD, format.Exact, costCeilingCurrency))
	}
	// A breakdown in another currency cannot be compared with a USD ceiling: a Hetzner list-price
	// breakdown is in EUR (packages/core/hcloudcost). Such a figure must not read as under the
	// ceiling, so it refuses, like the no-estimate case above. Infracost writes "USD"; empty is
	// read as USD, its default.
	if cb.Currency != "" && cb.Currency != costCeilingCurrency {
		return true, fmt.Sprintf(
			"cost ceiling BLOCKED apply: the estimate is in %s and the ceiling is in %s, so the two "+
				"cannot be compared — refusing to apply a plan the ceiling did not check", cb.Currency, costCeilingCurrency)
	}
	if cb.Summary.TotalMonthly > ceilingUSD {
		// format.Exact, not Estimate: a ceiling and the figure that breached it are both exact
		// numbers the operator has to act on, and Estimate would render a $0.40 breach of a $0.30
		// ceiling as `<$1/mo exceeds the <$1/mo ceiling`. Both operands are strictly positive here
		// (the guard returned above for ceilingUSD <= 0, and TotalMonthly is greater still), so
		// MonthlyRate's negative-clamp gap cannot reach this line.
		where, cheaper := "", ""
		if region != "" {
			where = " (priced in " + region + "; prices differ by region)"
			cheaper = ", deploy to a region where it prices lower,"
		}
		return true, fmt.Sprintf(
			"cost ceiling BLOCKED apply: estimated %s exceeds the %s ceiling%s — shrink the plan "+
				"(cheaper node shape / single NAT / fewer resources)%s or raise the ceiling",
			format.MonthlyRate(cb.Summary.TotalMonthly, format.Exact, costCeilingCurrency),
			format.MonthlyRate(ceilingUSD, format.Exact, costCeilingCurrency), where, cheaper)
	}
	return false, ""
}
