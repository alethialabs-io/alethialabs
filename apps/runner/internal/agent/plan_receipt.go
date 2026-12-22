// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"crypto/ed25519"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/alethialabs-io/alethialabs/packages/core/verify"
)

// PlanReceipt is what the console recorded for a PLAN job: the digest of its plan file and the
// evidence receipt its runner signed over that plan (GET /api/jobs/{id}/plan-receipt).
type PlanReceipt struct {
	PlanSHA256    *string               `json:"plan_sha256"`
	VerifyReceipt *verify.SignedReceipt `json:"verify_receipt"`
}

// GetPlanReceipt reads a plan job's recorded digest and signed receipt. The console serves it to the
// runner that made the plan or the runner whose in-flight apply names it.
func (c *RunnerAPIClient) GetPlanReceipt(jobID string) (*PlanReceipt, error) {
	req, err := http.NewRequest("GET", fmt.Sprintf("%s/jobs/%s/plan-receipt", c.baseURL, jobID), nil)
	if err != nil {
		return nil, err
	}
	c.setRunnerHeaders(req)

	resp, err := c.httpClient.Do(req)
	if err != nil {
		return nil, fmt.Errorf("get plan receipt request failed: %w", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("get plan receipt returned status %d", resp.StatusCode)
	}
	var pr PlanReceipt
	if err := json.NewDecoder(io.LimitReader(resp.Body, 1<<20)).Decode(&pr); err != nil {
		return nil, fmt.Errorf("decode plan receipt: %w", err)
	}
	return &pr, nil
}

// planReceiptReader is the console call the runner needs to check a reviewed plan's receipt. An API
// client without it leaves the apply's receipt unsigned.
type planReceiptReader interface {
	GetPlanReceipt(jobID string) (*PlanReceipt, error)
}

// checkPlanReceipt confirms that the plan job's receipt is one this runner's key signed, and that
// both it and the console's recorded digest name digest: the SHA-256 the runner computed itself over
// the plan file it is about to apply. Any other answer is an error saying which check failed.
func checkPlanReceipt(pr *PlanReceipt, digest string, pub ed25519.PublicKey) error {
	switch {
	case pr == nil || pr.VerifyReceipt == nil:
		return errors.New("the plan job recorded no receipt")
	case pr.PlanSHA256 == nil || !strings.EqualFold(*pr.PlanSHA256, digest):
		return errors.New("the plan job's recorded digest is not the plan being applied")
	case !strings.EqualFold(pr.VerifyReceipt.Receipt.PlanSHA256, digest):
		return errors.New("the plan job's receipt names another plan")
	}
	if err := pr.VerifyReceipt.Verify(pub); err != nil {
		return fmt.Errorf("the plan job's receipt does not verify under this runner's key: %w", err)
	}
	return nil
}

// runnerPublicKey returns the public half of the runner's receipt-signing key, or nil when the runner
// has none.
func runnerPublicKey() ed25519.PublicKey {
	priv, _, ok, err := verify.SigningKeyFromEnv()
	if err != nil || !ok {
		return nil
	}
	pub, _ := priv.Public().(ed25519.PublicKey)
	return pub
}

// verifiedReviewedPlanDigest returns the reviewed plan's digest for an untrusted apply to be signed
// against, once the plan job's signed receipt has been checked (checkPlanReceipt). digest is the hash
// fetchReviewedPlan computed over the downloaded plan file. Any failure is logged and returns "",
// which leaves the apply's receipt unsigned.
func (w *Runner) verifiedReviewedPlanDigest(planJobID, digest string, stdout io.Writer) string {
	reader, ok := w.api.(planReceiptReader)
	if !ok {
		fmt.Fprintln(stdout, "Evidence receipt will stay unsigned: this runner cannot read the plan job's receipt")
		return ""
	}
	pub := runnerPublicKey()
	if pub == nil {
		return ""
	}
	pr, err := reader.GetPlanReceipt(planJobID)
	if err == nil {
		err = checkPlanReceipt(pr, digest, pub)
	}
	if err != nil {
		fmt.Fprintf(stdout, "Evidence receipt will stay unsigned: %v\n", err)
		return ""
	}
	fmt.Fprintf(stdout, "Plan job %s's signed receipt verified for plan %s.\n", planJobID, shortDigest(digest))
	return digest
}
