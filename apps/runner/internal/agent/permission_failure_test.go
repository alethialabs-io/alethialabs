// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package agent

import (
	"errors"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/provisioner"
)

// capturedTagPolicyDenied is two of the beta run's IAM policy refusals (2026-12-21) as the deploy
// stage returns them, account and request ids zeroed.
const capturedTagPolicyDenied = "tofu apply failed: exit status 1\n\n" +
	"Error: creating IAM Policy (alethia-p1): operation error IAM: CreatePolicy, https response error StatusCode: 403, RequestID: 0, api error AccessDenied: User: arn:aws:sts::000000000000:assumed-role/AlethiaDeploy/alethia is not authorized to perform: iam:TagPolicy on resource: policy alethia-p1 because no identity-based policy allows the iam:TagPolicy action\n\n  with module.eks[0].aws_iam_policy.p1,\n\n" +
	"Error: creating IAM Policy (alethia-p2): operation error IAM: CreatePolicy, https response error StatusCode: 403, RequestID: 1, api error AccessDenied: User: arn:aws:sts::000000000000:assumed-role/AlethiaDeploy/alethia is not authorized to perform: iam:TagPolicy on resource: policy alethia-p2 because no identity-based policy allows the iam:TagPolicy action\n\n  with module.eks[0].aws_iam_policy.p2,\n"

func TestWithPermissionFailure(t *testing.T) {
	t.Run("a refused permission is classed, with the user's next step", func(t *testing.T) {
		meta := withPermissionFailure(nil, errors.New(capturedTagPolicyDenied))
		if meta[failureClassKey] != provisioner.PermissionFailureClass {
			t.Fatalf("failure_class = %v, want %q", meta[failureClassKey], provisioner.PermissionFailureClass)
		}
		hint, _ := meta[failureHintKey].(string)
		for _, want := range []string{"missing iam:TagPolicy", "re-run the connection setup", "on 2 resources"} {
			if !strings.Contains(hint, want) {
				t.Errorf("failure_hint %q does not contain %q", hint, want)
			}
		}
	})

	t.Run("what an earlier branch recorded is kept, and a capacity class wins", func(t *testing.T) {
		meta := withPermissionFailure(map[string]any{"orphan_risk": true}, errors.New(capturedTagPolicyDenied))
		if meta["orphan_risk"] != true || meta[failureClassKey] != provisioner.PermissionFailureClass {
			t.Errorf("metadata = %v", meta)
		}
		capacity := map[string]any{failureClassKey: provisioner.CapacityFailureClass, failureHintKey: "x"}
		meta = withPermissionFailure(capacity, errors.New(capturedTagPolicyDenied))
		if meta[failureClassKey] != provisioner.CapacityFailureClass || meta[failureHintKey] != "x" {
			t.Errorf("the capacity class was overwritten: %v", meta)
		}
	})

	t.Run("any other failure is left alone", func(t *testing.T) {
		for _, err := range []error{
			errors.New("tofu apply failed: Error: Invalid value for variable"),
			errors.New("tofu apply failed: " + capturedCapacityApplyErr),
		} {
			if meta := withPermissionFailure(nil, err); meta != nil {
				t.Errorf("%q was classed: %v", err, meta)
			}
		}
	})
}
