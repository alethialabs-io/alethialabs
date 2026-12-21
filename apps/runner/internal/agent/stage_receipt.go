// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"fmt"
	"io"

	"github.com/alethialabs-io/alethialabs/packages/core/provisioner"
	"github.com/alethialabs-io/alethialabs/packages/core/verify"
)

// signStageReceipt signs, in the runner process, the evidence receipt a sandboxed stage built.
//
// The receipt-signing key never enters a job container (it is a runner secret), so a stage run by
// the container backend returns its receipt unsigned, and the runner decides here whether to sign it.
//
// When the stage handed back the saved plan, the receipt must name that plan's hash. A TRUSTED stage
// (Alethia's bundled templates, the same code that signs in-process) is then signed. An UNTRUSTED
// stage is signed only when the receipt also names recordedPlanSHA: the hash the runner computed
// itself, from a plan file it holds (the reviewed plan it fetched, or the plan a plan-only pass
// returned before the apply). A hash the stage reports is never the reference. With no recorded
// hash, or a receipt naming another plan, the receipt stays unsigned and the log says why.
//
// A receipt already signed (the in-process path) or absent is left alone.
func signStageReceipt(result *provisioner.PlanResult, trusted bool, recordedPlanSHA string, stdout io.Writer) {
	if result == nil || result.VerifyReceipt == nil || result.VerifyReceipt.Algorithm != "none" {
		return
	}
	receipt := result.VerifyReceipt.Receipt
	if len(result.PlanFileBytes) > 0 {
		if got := verify.PlanSHA256(result.PlanFileBytes); got != receipt.PlanSHA256 {
			fmt.Fprintf(stdout, "Warning: the stage's receipt names plan %s but the saved plan is %s — leaving it unsigned\n",
				shortDigest(receipt.PlanSHA256), shortDigest(got))
			return
		}
	}
	if !trusted {
		switch {
		case recordedPlanSHA == "":
			fmt.Fprintln(stdout, "Evidence receipt left unsigned: the runner recorded no plan hash for this module's stage")
			return
		case receipt.PlanSHA256 != recordedPlanSHA:
			fmt.Fprintf(stdout, "Warning: the stage's receipt names plan %s but the runner recorded plan %s — leaving it unsigned\n",
				shortDigest(receipt.PlanSHA256), shortDigest(recordedPlanSHA))
			return
		}
	}
	result.VerifyReceipt = provisioner.SignReceipt(receipt, stdout)
}
