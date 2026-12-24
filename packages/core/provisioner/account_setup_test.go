// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"reflect"
	"strings"
	"testing"
)

// capturedAckNotEnabled is the e2e run 51498102183 failure (2026-12-24) as the deploy stage returns it,
// printed twice the way tofu and the runner both print it; the request id is zeroed.
const capturedAckNotEnabled = "tofu apply failed: exit status 1\n\n" +
	"Error: [ERROR] service/cs/resource_cs_managed_kubernetes.go:861: Resource alicloud_cs_managed_kubernetes CreateManagedKubernetesCluster Failed!!! [SDK alibaba-cloud-sdk-go ERROR]:\n" +
	"SDKError:\n   StatusCode: 400\n   Code: ErrorNotEnabled\n" +
	"   Message: code: 400, please enable cskpro container service before creating cluster request id: 0\n" +
	"   Data: {\"code\":\"ErrorNotEnabled\",\"message\":\"please enable cskpro container service before creating cluster\"}\n\n" +
	"  with module.cluster.alicloud_cs_managed_kubernetes.this,\n\n" +
	"Error: [ERROR] service/cs/resource_cs_managed_kubernetes.go:861: Resource alicloud_cs_managed_kubernetes CreateManagedKubernetesCluster Failed!!! [SDK alibaba-cloud-sdk-go ERROR]:\n" +
	"SDKError:\n   StatusCode: 400\n   Code: ErrorNotEnabled\n" +
	"   Message: code: 400, please enable cskpro container service before creating cluster request id: 0\n"

func TestClassifyAccountSetupError(t *testing.T) {
	t.Run("ACK never activated", func(t *testing.T) {
		f, ok := ClassifyAccountSetupError(capturedAckNotEnabled)
		if !ok {
			t.Fatal("ErrorNotEnabled on an ACK create was not classed")
		}
		if f.Code != "ErrorNotEnabled" || f.Address != "module.cluster.alicloud_cs_managed_kubernetes.this" {
			t.Errorf("finding = %+v", f)
		}
		for _, want := range []string{"not activated", "re-run the Alibaba connection setup", "https://cs.console.alibabacloud.com", "bills per cluster"} {
			if !strings.Contains(f.Hint(), want) {
				t.Errorf("hint %q does not contain %q", f.Hint(), want)
			}
		}
	})

	t.Run("the KMS service role ACK's secrets encryption needs", func(t *testing.T) {
		f, ok := ClassifyAccountSetupError("Error: CreateManagedKubernetesCluster Failed!!!\nSDKError:\n   StatusCode: 400\n   Code: ErrManagedSecurityRoleNotAttach\n   Message: x\n")
		if !ok || !reflect.DeepEqual(f.Missing, []string{"AliyunCSManagedSecurityRole"}) {
			t.Fatalf("finding = %+v, ok = %v", f, ok)
		}
		if !strings.Contains(f.Hint(), "the ACK service role AliyunCSManagedSecurityRole") {
			t.Errorf("hint = %q", f.Hint())
		}
	})

	t.Run("ACK's default role, named lowercase in a role ARN", func(t *testing.T) {
		text := "Error: x\n   Code: EntityNotExist.Role\n   Message: The role not exists: acs:ram::5767983785483306:role/aliyuncsdefaultrole\n" +
			"Error: y\n   Code: EntityNotExist.Role\n   Message: The role not exists: acs:ram::5767983785483306:role/aliyuncsmanagedkubernetesrole\n"
		f, ok := ClassifyAccountSetupError(text)
		if !ok || !reflect.DeepEqual(f.Missing, []string{"AliyunCSDefaultRole", "AliyunCSManagedKubernetesRole"}) {
			t.Fatalf("finding = %+v, ok = %v", f, ok)
		}
	})

	t.Run("anything else is not an account set-up failure", func(t *testing.T) {
		for _, text := range []string{
			"Error: x\n   Code: EntityNotExist.Role\n   Message: The role not exists: acs:ram::1:role/my-app-role\n",
			"Error: x\n   Code: ErrorNotEnabled\n   Message: please enable the OSS service\n",
			"Error: x\n   Code: Forbidden.RAM\n   Message: User not authorized to operate on the specified resource\n",
			"Error: Invalid value for variable",
		} {
			if f, ok := ClassifyAccountSetupError(text); ok {
				t.Errorf("classed %q as %+v", text, f)
			}
		}
	})
}
