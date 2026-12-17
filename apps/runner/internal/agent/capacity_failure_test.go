// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/provisioner"
	"github.com/alethialabs-io/alethialabs/packages/core/verify"
)

// capturedCapacityApplyErr is the apply error from the Azure full-bar nightly run 50018272929
// attempt 1 (#9543), trimmed to the lines the classification reads; subscription id zeroed.
const capturedCapacityApplyErr = "exit status 1\n\nError: creating Flexible Server (Subscription: \"00000000-0000-0000-0000-000000000000\"): polling after CreateOrUpdate: polling failed: the Azure API returned the following error:\n\nStatus: \"RegionalAllocationFailed\"\nMessage: \"We do not have sufficient capacity for the requested compute size in this region.\"\n\n  with module.azure_db[0].azurerm_postgresql_flexible_server.this[0],\n"

// capacityStageErr is what the deploy stage returns for that failure.
func capacityStageErr() error {
	applyErr := errors.New(capturedCapacityApplyErr)
	cf, _ := provisioner.ClassifyCapacityError(capturedCapacityApplyErr)
	return &provisioner.ApplyCapacityError{Finding: cf, Attempts: 2,
		Err: &provisioner.ApplyOrphanError{Err: applyErr, Finding: provisioner.ClassifyApplyError(applyErr, "")}}
}

func TestWithCapacityFailure(t *testing.T) {
	typed := capacityStageErr()

	t.Run("a capacity failure is classed, with the user's next step", func(t *testing.T) {
		meta := withCapacityFailure(nil, typed)
		if meta[failureClassKey] != provisioner.CapacityFailureClass {
			t.Fatalf("failure_class = %v, want %q", meta[failureClassKey], provisioner.CapacityFailureClass)
		}
		hint, _ := meta[failureHintKey].(string)
		if !strings.Contains(hint, "try another size, zone or region") || !strings.Contains(hint, "RegionalAllocationFailed") {
			t.Errorf("failure_hint = %q", hint)
		}
	})

	t.Run("the container sandbox hands the error over as text", func(t *testing.T) {
		meta := withCapacityFailure(nil, errors.New(typed.Error()))
		if meta[failureClassKey] != provisioner.CapacityFailureClass {
			t.Errorf("text form not classed: %v", meta)
		}
	})

	t.Run("the orphan finding recorded before it is kept", func(t *testing.T) {
		f, ok := applyOrphanFinding(typed)
		if !ok || f.Address == "" {
			t.Fatalf("the orphan finding is not reachable through the capacity error: %+v", f)
		}
		meta := withCapacityFailure(map[string]any{"orphan_risk": true, "orphan_resource_address": f.Address}, typed)
		if meta["orphan_risk"] != true || meta["orphan_resource_address"] != f.Address || meta[failureClassKey] != provisioner.CapacityFailureClass {
			t.Errorf("metadata = %v", meta)
		}
	})

	t.Run("any other failure is left alone", func(t *testing.T) {
		for _, err := range []error{
			errors.New("tofu apply failed: Error: Invalid value for variable"),
			// Mentions a capacity code but the provisioner did not decide it was a capacity failure.
			fmt.Errorf("the deploy was retried once after the cloud ran out of capacity, and the retry failed for a different reason: %w", errors.New("x")),
			errors.New("tofu apply failed: " + capturedCapacityApplyErr),
		} {
			if meta := withCapacityFailure(nil, err); meta != nil {
				t.Errorf("%q was classed: %v", err, meta)
			}
		}
	})
}

// A deploy that succeeded on a capacity retry records the failed attempt and its receipt.
func TestDeployMetadata_CarriesCapacityRetries(t *testing.T) {
	receipt := &verify.SignedReceipt{Algorithm: "none"}
	cf, _ := provisioner.ClassifyCapacityError(capturedCapacityApplyErr)
	md := buildDeployMetadata(&provisioner.PlanResult{
		ClusterName:     "c",
		CapacityRetries: []provisioner.CapacityRetry{{Code: cf.Code, Cloud: cf.Cloud, Address: cf.Address, VerifyReceipt: receipt}},
	})
	if dropped := scrubMetadataTree(md); len(dropped) > 0 {
		t.Fatalf("capacity_retries tripped the secret denylist: %v", dropped)
	}
	got, ok := md["capacity_retries"].([]provisioner.CapacityRetry)
	if !ok || len(got) != 1 || got[0].Code != "RegionalAllocationFailed" || got[0].VerifyReceipt != receipt {
		t.Fatalf("capacity_retries = %#v", md["capacity_retries"])
	}
	if md := buildDeployMetadata(&provisioner.PlanResult{ClusterName: "x"}); md["capacity_retries"] != nil {
		t.Errorf("a deploy with no capacity retry must omit the key, got %v", md["capacity_retries"])
	}
}
