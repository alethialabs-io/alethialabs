// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"errors"
	"fmt"
	"strings"
	"testing"
)

// tagPolicyDenied is one of the beta run's forty IAM policy failures (2026-12-21), account id and
// request id zeroed, in tofu's diagnostic form.
func tagPolicyDenied(n int) string {
	return fmt.Sprintf("╷\n│ Error: creating IAM Policy (alethia-beta-r1-p%d): operation error IAM: CreatePolicy, https response error StatusCode: 403, RequestID: 00000000-0000-0000-0000-00000000000%d, api error AccessDenied: User: arn:aws:sts::000000000000:assumed-role/AlethiaDeploy/alethia is not authorized to perform: iam:TagPolicy on resource: policy alethia-beta-r1-p%d because no identity-based policy allows the iam:TagPolicy action\n│ \n│   with module.eks[0].aws_iam_policy.p%d,\n│   on main.tf line 1, in resource \"aws_iam_policy\" \"p%d\":\n╵\n", n, n, n, n, n)
}

func TestClassifyPermissionError(t *testing.T) {
	t.Run("forty refusals of one action are one finding, counted", func(t *testing.T) {
		var b strings.Builder
		for i := 1; i <= 4; i++ {
			b.WriteString(tagPolicyDenied(i))
		}
		f, ok := ClassifyPermissionError(b.String())
		if !ok {
			t.Fatal("not classified")
		}
		if f.Cloud != "aws" || f.Code != "AccessDenied" || f.Action != "iam:TagPolicy" || f.Resources != 4 {
			t.Errorf("finding = %+v", f)
		}
		if f.Address != "module.eks[0].aws_iam_policy.p1" {
			t.Errorf("address = %q, want the first refused resource", f.Address)
		}
		hint := f.Hint()
		for _, want := range []string{"the connected role is missing iam:TagPolicy", "re-run the connection setup", "on 4 resources"} {
			if !strings.Contains(hint, want) {
				t.Errorf("hint %q does not contain %q", hint, want)
			}
		}
	})

	t.Run("the same error printed twice counts once", func(t *testing.T) {
		text := tagPolicyDenied(1) + "\ntofu apply failed: " + tagPolicyDenied(1)
		f, ok := ClassifyPermissionError(text)
		if !ok || f.Resources != 1 {
			t.Errorf("finding = %+v ok=%v", f, ok)
		}
	})

	t.Run("the wall form, with no newlines between errors", func(t *testing.T) {
		text := strings.ReplaceAll(tagPolicyDenied(1)+tagPolicyDenied(2), "\n", " ")
		f, ok := ClassifyPermissionError(text)
		if !ok || f.Action != "iam:TagPolicy" || f.Resources != 2 {
			t.Errorf("finding = %+v ok=%v", f, ok)
		}
	})

	t.Run("azure and gcp name the refused action their own way", func(t *testing.T) {
		az := `Error: creating Resource Group: unexpected status 403 (403 Forbidden) with error: AuthorizationFailed: The client 'x' with object id 'y' does not have authorization to perform action 'Microsoft.Resources/subscriptions/resourcegroups/write' over scope '/subscriptions/z'`
		f, ok := ClassifyPermissionError(az)
		if !ok || f.Cloud != "azure" || f.Action != "Microsoft.Resources/subscriptions/resourcegroups/write" {
			t.Errorf("azure finding = %+v ok=%v", f, ok)
		}
		if !strings.Contains(f.Hint(), "the connected service principal") {
			t.Errorf("azure hint = %q", f.Hint())
		}
		gcp := `Error: Error creating Network: googleapi: Error 403: Required 'compute.networks.create' permission for 'projects/p/global/networks/n', Permission 'compute.networks.create' denied on resource, forbidden`
		f, ok = ClassifyPermissionError(gcp)
		if !ok || f.Cloud != "gcp" || f.Action != "compute.networks.create" {
			t.Errorf("gcp finding = %+v ok=%v", f, ok)
		}
	})

	t.Run("anything else is not a permission failure", func(t *testing.T) {
		for _, text := range []string{
			"Error: Invalid value for variable",
			"Error: creating Flexible Server: Status: \"RegionalAllocationFailed\"",
			"",
		} {
			if f, ok := ClassifyPermissionError(text); ok {
				t.Errorf("%q classified: %+v", text, f)
			}
		}
	})

	t.Run("PermissionFailureOf reads the error's text", func(t *testing.T) {
		if _, ok := PermissionFailureOf(nil); ok {
			t.Error("nil classified")
		}
		if _, ok := PermissionFailureOf(errors.New("tofu apply failed: " + tagPolicyDenied(3))); !ok {
			t.Error("text form not classified")
		}
	})
}
