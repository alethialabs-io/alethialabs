// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/alethialabs-io/alethialabs/packages/core/sandbox"
	"github.com/alethialabs-io/alethialabs/packages/core/verify"
)

// Cloud-capacity failures of `tofu apply` (#9543).
//
// A cloud can refuse a create because the region or zone has no room for the requested size. That
// is not a fault in the customer's design and not a fault in our templates, and it was reported as
// one: the job failed with the generic "tofu apply failed", and the nightly filed it as a floor
// FAIL. The Azure full bar lost three €15.50 runs this way to one Postgres Flexible Server in
// swedencentral (runs 47315731817 and 50018272929, both attempts of the latter).
//
// What the provider actually prints, captured from those runs (azurerm 5.16.0):
//
//	Error: creating Flexible Server (…): polling after CreateOrUpdate: polling failed: the Azure API
//	returned the following error:
//
//	Status: "RegionalAllocationFailed"
//	Message: "We do not have sufficient capacity for the requested compute size in this region."
//
// and, on the retried attempt, `Status: "CapacityNotAvailable"` / "Capacity is not available in this
// region/zone. Please retry after some time." Both arrive through the long-running-operation poller:
// Azure ACCEPTED the create and failed it afterwards.
//
// AKS has its own code, and it arrives the other way: a synchronous `unexpected status 400 …
// "code": "AKSCapacityHeavyUsage"` on the CreateOrUpdate PUT ("Creating a new cluster is unavailable
// at this time in region swedencentral"), so nothing was created. Run 50366981533 (#9259) hit it on
// both attempts; without the marker, the retry read as "failed for a different reason".
//
// This file does two things with that:
//
//  1. ClassifyCapacityError recognises the failure from the provider's own error CODE, and the deploy
//     wraps it in *ApplyCapacityError, whose message tells the user what to do ("try another size,
//     zone or region") instead of "tofu apply failed".
//  2. RunDeployWithCapacityRetry runs the whole deploy once more after a back-off, for the codes whose
//     retry semantics are verified (see capacityMarkers' Retryable).
//
// WHY A RETRY IS SAFE, and why it is a whole deploy rather than a second `tofu apply`:
//
//   - The saved plan cannot be re-applied. The failed apply persisted every resource it DID create
//     (tofu writes state as resources complete, through the console's http backend), so the state
//     serial moved and tofu refuses the old plan as stale. The retry therefore re-plans from that
//     state, and the new plan goes through EVERY gate again — node fit, cost ceiling, spend policy,
//     the verification and compatibility gates — and is sealed in its own evidence receipt. Nothing
//     is applied that the gates did not see.
//   - It cannot double-create the resource that failed. azurerm's create for this resource does NOT
//     write the id into state before polling unless the provider feature
//     `persist_id_on_create_before_polling_for_completion` is set (its default is false, and our
//     template sets `features {}`), so the failed server is absent from state. On the retry, the
//     same create first GETs the resource and, if Azure kept the failed one, refuses with
//     `a resource with the ID … already exists - to be managed via Terraform this resource needs to
//     be imported into the State` (tf.ImportAsExistsError). That is the OrphanCertain wedge orphan.go
//     already classifies, so the worst case of a retry is a precise diagnosis, never a second server.
//     Source: terraform-provider-azurerm v5.16.0,
//     internal/services/postgres/resources/postgresql_flexible_server/r_create.go (the
//     ImportAsExistsError check, then CreateOrUpdateCallbackThenPoll with sdk.SetIDCallback), and
//     internal/sdk/resource_id_callback.go (the callback is nil unless the feature is set).
//   - A job bound to a REVIEWED plan is never retried: it must apply exactly that plan, and a new
//     plan is not it. It still gets the capacity classification.
//
// The other clouds' capacity codes are CLASSIFIED (so the user gets the same message) but not
// retried: the double-create argument above is the azurerm create pattern, and it has not been
// verified for the aws, google or alicloud providers' resources.

// CapacityFailureClass is the execution_metadata.failure_class value of a job that failed because
// the cloud had no capacity for the requested size.
const CapacityFailureClass = "cloud_capacity"

// CapacityErrorPrefix opens every *ApplyCapacityError message. The runner reads a stage's error as
// TEXT when it crosses the container sandbox, so CapacityFailureOf falls back to this prefix.
const CapacityErrorPrefix = "cloud capacity: "

// CapacityVerdictBanner opens the one log line a deploy prints when it FAILS on cloud capacity after
// any retry it was allowed. It is printed only for the final outcome — not for an attempt that was
// then retried and succeeded — so a log reader (the e2e nightly's proof capture) can key on it.
const CapacityVerdictBanner = "DEPLOY FAILED ON CLOUD CAPACITY:"

// capacityHint is the user-facing advice: the only things that change the outcome are the size, the
// zone and the region, and none of them is a fault to fix in the design.
const capacityHint = "the cloud region is out of capacity for this size; try another size, zone or region"

// capacityMarker is one provider error code that means "no capacity for this size here".
type capacityMarker struct {
	Code  string
	Cloud string
	// Retryable: the code's retry semantics are verified (see the file comment). Only azurerm today.
	Retryable bool
	// NothingCreated: the cloud refuses this code synchronously, before any resource exists, so a
	// retry costs only a re-plan and may be repeated on a longer schedule (capacityRetryPolicy).
	NothingCreated bool
	Source         string
}

// capacityMarkers are matched as case-sensitive substrings of the apply error, in order — so a more
// specific code is listed before a code it contains (RegionalAllocationFailed before
// AllocationFailed). Error codes, not prose: the codes are API contract, the messages are not.
var capacityMarkers = []capacityMarker{
	// AKS refuses a NEW cluster in a region under heavy load with a synchronous 400 on the
	// CreateOrUpdate PUT — before any long-running operation exists, so nothing was created and the
	// retry cannot double-create it (azurerm's kubernetes_cluster create also GETs first and refuses
	// an existing cluster with tf.ImportAsExistsError, like the Flexible Server above).
	{Code: "AKSCapacityHeavyUsage", Cloud: "azure", Retryable: true, NothingCreated: true,
		Source: "captured: azurerm_kubernetes_cluster, swedencentral, run 50366981533 attempts 1 and 2 (`unexpected status 400 … \"code\": \"AKSCapacityHeavyUsage\"`)"},
	{Code: "RegionalAllocationFailed", Cloud: "azure", Retryable: true,
		Source: "captured: Postgres Flexible Server, swedencentral, runs 47315731817 and 50018272929 attempt 1"},
	{Code: "ZonalAllocationFailed", Cloud: "azure", Retryable: true,
		Source: "Azure allocation-failure code (learn.microsoft.com: troubleshoot allocation failures)"},
	{Code: "CapacityNotAvailable", Cloud: "azure", Retryable: true,
		Source: "captured: Postgres Flexible Server, swedencentral, run 50018272929 attempt 2"},
	{Code: "OverconstrainedZonalAllocationRequest", Cloud: "azure", Retryable: true,
		Source: "Azure allocation-failure code (learn.microsoft.com: troubleshoot allocation failures)"},
	{Code: "OverconstrainedAllocationRequest", Cloud: "azure", Retryable: true,
		Source: "Azure allocation-failure code (learn.microsoft.com: troubleshoot allocation failures)"},
	{Code: "AllocationFailed", Cloud: "azure", Retryable: true,
		Source: "Azure allocation-failure code; also the azurerm_managed_redis failure orphan.go records"},
	{Code: "InsufficientCapacity", Cloud: "azure", Retryable: true,
		Source: "captured: azurerm_managed_redis, westeurope (`InsufficientCapacity: retry using a different size or region`)"},
	{Code: "InsufficientInstanceCapacity", Cloud: "aws",
		Source: "EC2 API error code"},
	{Code: "InsufficientDBInstanceCapacity", Cloud: "aws",
		Source: "RDS API error code"},
	{Code: "InsufficientCacheClusterCapacity", Cloud: "aws",
		Source: "ElastiCache API error code"},
	{Code: "ZONE_RESOURCE_POOL_EXHAUSTED", Cloud: "gcp",
		Source: "Compute Engine operation error code (also covers ZONE_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS)"},
	{Code: "GCE_STOCKOUT", Cloud: "gcp",
		Source: "Compute Engine / GKE stockout error code"},
}

// CapacityFinding is what a capacity failure told us.
type CapacityFinding struct {
	// Code is the provider's error code, e.g. RegionalAllocationFailed.
	Code string `json:"code"`
	// Cloud is the cloud the code belongs to (azure, aws, gcp).
	Cloud string `json:"cloud"`
	// Address is the tofu address of the resource whose create failed, when tofu named it.
	Address string `json:"address,omitempty"`
	// Retryable reports whether a retry of this code is known not to double-create the resource.
	Retryable bool `json:"-"`
	// NothingCreated reports that the cloud refused before creating anything (see capacityMarker).
	NothingCreated bool `json:"-"`
}

// Hint is the user-facing advice plus what failed, e.g. "the cloud region is out of capacity for
// this size; try another size, zone or region (azure RegionalAllocationFailed on module.db…)".
func (f CapacityFinding) Hint() string {
	detail := f.Cloud + " " + f.Code
	if f.Address != "" {
		detail += " on " + f.Address
	}
	return capacityHint + " (" + detail + ")"
}

// ClassifyCapacityError reports whether text is a cloud-capacity failure, from the provider's error
// code. PURE: no cloud calls.
func ClassifyCapacityError(text string) (CapacityFinding, bool) {
	for _, m := range capacityMarkers {
		if i := strings.Index(text, m.Code); i >= 0 {
			return CapacityFinding{
				Code:           m.Code,
				Cloud:          m.Cloud,
				Address:        withAddressAfter(text, i),
				Retryable:      m.Retryable,
				NothingCreated: m.NothingCreated,
			}, true
		}
	}
	return CapacityFinding{}, false
}

// withAddressAfter returns the address of the resource whose error contains offset i: tofu prints
// `with <address>,` BENEATH each error, so it is the first such line after i. An apply that failed
// on several resources prints one block per resource, and the FIRST `with` line of the whole text
// names whichever failed first — run 50366981533 reported the Flexible Server's CapacityNotAvailable
// "on module.aks[0]…". Falls back to the first address anywhere when none follows i.
func withAddressAfter(text string, i int) string {
	if i >= 0 && i <= len(text) {
		if addr := firstSubmatch(reWithAddress, text[i:]); addr != "" {
			return addr
		}
	}
	return firstSubmatch(reWithAddress, text)
}

// ApplyCapacityError is a deploy that failed because the cloud had no capacity for the requested
// size. It wraps the apply error (an *ApplyOrphanError when orphan.go found evidence, so errors.As
// still reaches the orphan finding) and puts the user's next step first in the message.
type ApplyCapacityError struct {
	Finding CapacityFinding
	// Attempts is how many deploys ran: 1, or more after retries.
	Attempts int
	// NotRetried says why a first failure was not retried, when it was not.
	NotRetried string
	// LeftBehind: the retry found the resource the failed create left in the cloud (the
	// `already exists … needs to be imported` refusal), so it must be reconciled first.
	LeftBehind bool
	// Receipt is the evidence receipt sealed for the plan this attempt applied, before it applied.
	// A retry that succeeds carries it in PlanResult.CapacityRetries, because that plan changed the
	// cloud too. Not part of the message.
	Receipt *verify.SignedReceipt
	Err     error
}

// Error puts the user's next step first, then what the retry found, then the provider's own error.
func (e *ApplyCapacityError) Error() string {
	var b strings.Builder
	b.WriteString(CapacityErrorPrefix)
	b.WriteString(e.Finding.Hint())
	b.WriteString(".")
	switch {
	case e.LeftBehind:
		b.WriteString(" The deploy was retried once, and the retry found the resource the failed create left in the cloud; it is not in tofu state and must be imported or removed before the next apply.")
	case e.Attempts > 1:
		b.WriteString(" The deploy was retried once after a back-off and the cloud was still out of capacity.")
	case e.NotRetried != "":
		b.WriteString(" Not retried: " + e.NotRetried + ".")
	}
	if e.Err != nil {
		b.WriteString("\n\n")
		b.WriteString(e.Err.Error())
	}
	return b.String()
}

// Unwrap keeps errors.Is/As transparent to the apply failure (and any *ApplyOrphanError in it).
func (e *ApplyCapacityError) Unwrap() error { return e.Err }

// CapacityFailureOf reports whether err is a deploy that failed on cloud capacity. It prefers the
// typed error and falls back to the message, because a stage run in the container sandbox hands its
// error to the runner as text. The fallback keys on CapacityErrorPrefix — on what the provisioner
// DECIDED — and only then re-reads the code, so a message that merely mentions a code is not enough.
func CapacityFailureOf(err error) (CapacityFinding, bool) {
	if err == nil {
		return CapacityFinding{}, false
	}
	var ce *ApplyCapacityError
	if errors.As(err, &ce) {
		return ce.Finding, true
	}
	msg := err.Error()
	if !strings.Contains(msg, CapacityErrorPrefix+capacityHint) {
		return CapacityFinding{}, false
	}
	return ClassifyCapacityError(msg)
}

// CapacityRetry records an attempt that failed on capacity and was then retried successfully. It
// lands in execution_metadata.capacity_retries, with the receipt of the plan that attempt applied:
// that plan changed the cloud (every resource before the failed one), and the receipt of the retry
// covers only what was left.
type CapacityRetry struct {
	Code          string                `json:"code"`
	Cloud         string                `json:"cloud"`
	Address       string                `json:"address,omitempty"`
	VerifyReceipt *verify.SignedReceipt `json:"verify_receipt,omitempty"`
}

// capacityRetryPolicy is how a capacity failure is retried. Backoff is the wait before the first
// retry. LongBackoffs are the waits before further retries, used only for a code the cloud refuses
// before creating anything (CapacityFinding.NothingCreated): AKS's region-level
// AKSCapacityHeavyUsage lasts for hours in a busy region, so one retry two minutes later rarely
// outlives it, and repeating a refusal that created nothing costs only a re-plan. A retry is skipped
// when the job's own deadline would not leave room for the wait and a deploy after it
// (capacityRetryMinRemaining). Sleep is a field so tests run without waiting.
type capacityRetryPolicy struct {
	Backoff      time.Duration
	LongBackoffs []time.Duration
	Sleep        func(ctx context.Context, d time.Duration) error
}

// capacityRetryMinRemaining is how much of the job's time a retry needs after its wait: a re-plan
// and an apply that gets at least as far as the refused create.
const capacityRetryMinRemaining = 15 * time.Minute

// defaultCapacityRetry waits two minutes, and for a code that created nothing, five and then ten
// more. Azure's own message is "Please retry after some time" and publishes no interval; a capacity
// shortage is not a sub-second blip, and each retry costs a re-plan, so a short back-off would only
// spend the retry on the same shortage.
var defaultCapacityRetry = capacityRetryPolicy{
	Backoff:      2 * time.Minute,
	LongBackoffs: []time.Duration{5 * time.Minute, 10 * time.Minute},
	Sleep:        sleepCtx,
}

// RunDeployWithCapacityRetry runs RunDeployV2 and, when it fails on a retryable cloud-capacity code,
// runs the WHOLE deploy again after a back-off (see the file comment for why that is safe, and
// capacityRetryPolicy for how many times).
func RunDeployWithCapacityRetry(ctx context.Context, params DeployParams) (*PlanResult, error) {
	return runDeployWithCapacityRetry(ctx, params, os.Getenv, RunDeployV2)
}

// runDeployWithCapacityRetry is RunDeployWithCapacityRetry with the environment and the deploy injected.
func runDeployWithCapacityRetry(ctx context.Context, params DeployParams, getenv func(string) string,
	deploy func(context.Context, DeployParams) (*PlanResult, error)) (*PlanResult, error) {
	policy, note := capacityRetryFromEnv(getenv)
	if note != "" && params.Stderr != nil {
		fmt.Fprintln(params.Stderr, note)
	}
	return policy.run(ctx, params, deploy)
}

// CapacityRetryScheduleEnv overrides the capacity-retry waits: a comma-separated list of durations,
// the first before the first retry and the rest before the further retries a refusal that created
// nothing gets (e.g. "2m,5m,10m", the default; "2m" for one retry). The e2e harness sets one entry,
// so a region still refusing ends the leg as a capacity failure that it re-runs elsewhere.
const CapacityRetryScheduleEnv = sandbox.CapacityRetryScheduleEnv

// CapacityRetryWaits returns every wait the deploy would take under getenv's schedule, in order: the
// first before the first retry, the rest only for a refusal that created nothing.
func CapacityRetryWaits(getenv func(string) string) []time.Duration {
	p, _ := capacityRetryFromEnv(getenv)
	return append([]time.Duration{p.Backoff}, p.LongBackoffs...)
}

// capacityRetryFromEnv returns the policy the deploy uses, and a line to log when the setting was
// present but unusable (then the default applies).
func capacityRetryFromEnv(getenv func(string) string) (capacityRetryPolicy, string) {
	raw := strings.TrimSpace(getenv(CapacityRetryScheduleEnv))
	if raw == "" {
		return defaultCapacityRetry, ""
	}
	var waits []time.Duration
	for _, part := range strings.Split(raw, ",") {
		d, err := time.ParseDuration(strings.TrimSpace(part))
		if err != nil || d <= 0 {
			return defaultCapacityRetry, fmt.Sprintf("Warning: %s=%q is not a list of positive durations; using the default capacity-retry schedule", CapacityRetryScheduleEnv, raw)
		}
		waits = append(waits, d)
	}
	return capacityRetryPolicy{Backoff: waits[0], LongBackoffs: waits[1:], Sleep: defaultCapacityRetry.Sleep}, ""
}

// capacityNotRetriedReason returns why a capacity failure must not be retried, or "" when it may be.
func capacityNotRetriedReason(ctx context.Context, params DeployParams, f CapacityFinding) string {
	switch {
	case ctx.Err() != nil:
		return "the job was cancelled or ran out of time"
	case params.DryRun:
		return "this was a plan, not an apply"
	case params.PlanFile != "":
		return "this deploy applies a reviewed plan, and a retry would have to compute a new one"
	case !f.Retryable || f.Cloud != params.Provider:
		return "a retry of " + f.Cloud + " " + f.Code + " is not known to be safe from creating the resource twice"
	}
	return ""
}

// run is RunDeployWithCapacityRetry with the deploy injected.
func (p capacityRetryPolicy) run(ctx context.Context, params DeployParams,
	deploy func(context.Context, DeployParams) (*PlanResult, error)) (*PlanResult, error) {
	stdout, stderr := params.Stdout, params.Stderr
	if stdout == nil {
		stdout = os.Stdout
	}
	if stderr == nil {
		stderr = os.Stderr
	}

	res, err := deploy(ctx, params)
	if err == nil {
		return res, nil
	}
	var first *ApplyCapacityError
	if !errors.As(err, &first) {
		return res, err
	}

	if reason := capacityNotRetriedReason(ctx, params, first.Finding); reason != "" {
		first.NotRetried = reason
		printCapacityVerdict(stderr, first)
		return res, err
	}
	waits := []time.Duration{p.Backoff}
	if first.Finding.NothingCreated {
		waits = append(waits, p.LongBackoffs...)
	}
	last := first
	failed := []*ApplyCapacityError{first}
	attempts := 1
	lastErr := err
	lastRes := res
	for i, wait := range waits {
		if i > 0 {
			if reason := capacityNotRetriedReason(ctx, params, last.Finding); reason != "" {
				break
			}
		}
		if dl, ok := ctx.Deadline(); ok && time.Until(dl) < wait+capacityRetryMinRemaining {
			if i == 0 {
				first.NotRetried = "the job's deadline leaves no room for a retry"
				printCapacityVerdict(stderr, first)
				return res, err
			}
			break
		}
		fmt.Fprintf(stdout, "Cloud capacity: %s. Retrying the deploy in %s (retry %d of %d): a fresh plan from tofu state, through every gate again.\n",
			last.Finding.Hint(), wait, i+1, len(waits))
		if sleepErr := p.Sleep(ctx, wait); sleepErr != nil {
			if i == 0 {
				first.NotRetried = "the job was cancelled or ran out of time during the back-off"
				printCapacityVerdict(stderr, first)
				return res, err
			}
			break
		}

		res2, err2 := deploy(ctx, params)
		attempts++
		lastRes, lastErr = res2, err2
		if err2 == nil {
			if res2 != nil {
				for _, f := range failed {
					res2.CapacityRetries = append(res2.CapacityRetries, CapacityRetry{
						Code: f.Finding.Code, Cloud: f.Finding.Cloud, Address: f.Finding.Address, VerifyReceipt: f.Receipt,
					})
				}
			}
			fmt.Fprintln(stdout, "Cloud capacity: the retried deploy succeeded.")
			return res2, nil
		}
		var again *ApplyCapacityError
		if errors.As(err2, &again) && again.Finding.NothingCreated && first.Finding.NothingCreated {
			// The cloud refused again before creating anything: the next, longer wait may outlive it.
			last = again
			failed = append(failed, again)
			continue
		}
		break
	}
	if attempts == 1 {
		printCapacityVerdict(stderr, first)
		return res, err
	}

	final := capacityRetryOutcome(first, lastErr, attempts)
	var fc *ApplyCapacityError
	if errors.As(final, &fc) {
		printCapacityVerdict(stderr, fc)
	}
	return lastRes, final
}

// capacityRetryOutcome decides what a failed retry reports, after attempts deploys in all.
//   - Out of capacity again → a capacity failure, with the attempts made.
//   - The retry was refused because the resource the first create failed on exists outside state
//     (orphan.go's OrphanCertain on the SAME address) → still a capacity failure, because that is
//     its cause, flagged LeftBehind so the message says it must be reconciled. The wrapped error
//     keeps the *ApplyOrphanError, so the runner records the importable address and cloud id.
//   - Anything else → that error, noting a retry happened. Not a capacity failure: the message must
//     not carry the capacity prefix, or CapacityFailureOf would read it as one.
func capacityRetryOutcome(first *ApplyCapacityError, err2 error, attempts int) error {
	var again *ApplyCapacityError
	if errors.As(err2, &again) {
		out := *again
		out.Attempts = attempts
		return &out
	}
	var oe *ApplyOrphanError
	if errors.As(err2, &oe) && oe.Finding.Evidence == OrphanCertain &&
		first.Finding.Address != "" && oe.Finding.Address == first.Finding.Address {
		return &ApplyCapacityError{Finding: first.Finding, Attempts: attempts, LeftBehind: true, Err: err2}
	}
	retried := "once"
	if attempts > 2 {
		retried = fmt.Sprintf("%d times", attempts-1)
	}
	return fmt.Errorf("the deploy was retried %s after the cloud ran out of capacity, and the last retry failed for a different reason: %w", retried, err2)
}

// printCapacityVerdict writes the one line a log reader keys on for a final capacity failure.
func printCapacityVerdict(w io.Writer, e *ApplyCapacityError) {
	fmt.Fprintf(w, "\n%s %s (attempts: %d)\n", CapacityVerdictBanner, e.Finding.Hint(), max(e.Attempts, 1))
}
