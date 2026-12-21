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
// the container backend returns its receipt unsigned. For a TRUSTED stage — Alethia's bundled
// templates, the same code that signs in-process on a runner that runs jobs in-process — the runner
// signs it here. When the stage handed back the saved plan, the receipt must name that plan's hash
// first. An untrusted stage's receipt stays unsigned: its contents are whatever the stage wrote,
// and a signature would vouch for them.
//
// A receipt already signed (the in-process path) or absent is left alone.
func signStageReceipt(result *provisioner.PlanResult, trusted bool, stdout io.Writer) {
	if result == nil || result.VerifyReceipt == nil || result.VerifyReceipt.Algorithm != "none" || !trusted {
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
	result.VerifyReceipt = provisioner.SignReceipt(receipt, stdout)
}
