// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package provisioner

import (
	"strings"
	"testing"
)

// Each case is the error as the provider prints it (shapes from the sources on each marker; ids
// zeroed), the class it must get, and the words the hint must carry: the fix a person can act on.
func TestClassifyAccountBlock(t *testing.T) {
	cases := []struct {
		name  string
		text  string
		class string
		code  string
		want  []string
	}{
		{
			name: "alibaba risk control",
			text: "Error: [ERROR] service/ecs: Resource alicloud_instance RunInstances Failed!!! [SDK alibaba-cloud-sdk-go ERROR]:\n" +
				"SDKError:\n   StatusCode: 403\n   Code: RISK.RISK_CONTROL_REJECTION\n   Message: code: 403, The account is rejected by risk control. request id: 3F1A-0000\n\n" +
				"  with module.cluster.alicloud_instance.bastion,\n",
			class: AccountRestrictedFailureClass, code: "RISK.RISK_CONTROL_REJECTION",
			want: []string{"risk control", "support ticket (Account → Other)", "request id 3F1A-0000", "module.cluster.alicloud_instance.bastion"},
		},
		{
			name: "alibaba KMS default key slot taken",
			text: "Error: [ERROR] service/kms: Resource alicloud_kms_key CreateKey Failed!!! [SDK alibaba-cloud-sdk-go ERROR]:\n" +
				"SDKError:\n   StatusCode: 400\n   Code: Rejected.LimitExceeded\n   Message: the number of created resources reaches the upper limit\n\n" +
				"  with alicloud_kms_key.ack_secrets[0],\n",
			class: QuotaFailureClass, code: "Rejected.LimitExceeded",
			want: []string{"one default key per region", "ack_secrets_encryption_kms_key_id", "KMS instance"},
		},
		{
			name: "azure postgres region restricted",
			text: "Error: creating Flexible Server (Subscription: \"0\"): performing Create: unexpected status 400 (400 Bad Request) with error: " +
				"LocationIsOfferRestricted: Subscriptions are restricted from provisioning in location 'swedencentral'. Try again in a different location.\n" +
				"  with module.db[0].azurerm_postgresql_flexible_server.this,\n",
			class: AccountRestrictedFailureClass, code: "LocationIsOfferRestricted",
			want: []string{"Service and subscription limits (quotas)", "Azure Database for PostgreSQL flexible server", "region access"},
		},
		{
			name:  "azure postgres restriction said only in prose",
			text:  "Error: creating Flexible Server: polling failed: Status: \"Failed\" Message: \"Provisioning is restricted in this region. Please choose a different region.\"\n",
			class: AccountRestrictedFailureClass, code: "Provisioning is restricted in this region",
			want: []string{"region access"},
		},
		{
			name:  "azure SKU not available to the subscription",
			text:  "Error: creating Kubernetes Cluster: unexpected status 400 with error: SkuNotAvailable: The requested size for resource '/x' is currently not available in location 'westeurope' zones '1' for subscription '0'.\n",
			class: AccountRestrictedFailureClass, code: "SkuNotAvailable",
			want: []string{"may not use the requested size", "Compute-VM (core-vCPUs) subscription limit increases"},
		},
		{
			name: "azure AKS cores quota",
			text: "Error: creating Kubernetes Cluster: unexpected status 400 (400 Bad Request) with response: {\"code\": \"QuotaExceeded\", \"message\": \"Preflight validation check for resource(s) for container service aks in resource group rg failed. " +
				"Message: Operation could not be completed as it results in exceeding approved standardDSv3Family Cores quota.\"}\n",
			class: QuotaFailureClass, code: "QuotaExceeded",
			want: []string{"standardDSv3Family Cores quota", "Usage + quotas → Request increase"},
		},
		{
			name:  "azure OperationNotAllowed on a core quota",
			text:  "Error: Code=\"OperationNotAllowed\" Message=\"Operation results in exceeding quota limits of Core. Maximum allowed: 4, Current in use: 4, Additional requested: 2.\"\n",
			class: QuotaFailureClass, code: "OperationNotAllowed",
			want: []string{"has reached a quota", "Request increase"},
		},
		{
			name:  "aws not subscribed",
			text:  "Error: creating EC2 Instance: operation error EC2: RunInstances, https response error StatusCode: 401, RequestID: 0, api error OptInRequired: You are not subscribed to this service. Please go to http://aws.amazon.com to subscribe.\n",
			class: AccountSetupFailureClass, code: "OptInRequired",
			want: []string{"not subscribed", "AWS Marketplace", "24 hours"},
		},
		{
			name:  "aws pending verification",
			text:  "Error: creating EKS Cluster: operation error EC2: CreateVpc, https response error StatusCode: 400, RequestID: 0, api error PendingVerification: Your request for accessing resources in this region is being validated.\n",
			class: AccountSetupFailureClass, code: "PendingVerification",
			want: []string{"pending verification", "AWS Support case"},
		},
		{
			name: "aws vCPU limit inside an EKS node group",
			text: "Error: waiting for EKS Node Group create: unexpected state 'CREATE_FAILED'. last error: AsgInstanceLaunchFailures: Could not launch On-Demand Instances. " +
				"VcpuLimitExceeded - You have requested more vCPU capacity than your current vCPU limit of 16 allows.\n" +
				"  with module.eks[0].aws_eks_node_group.default,\n",
			class: QuotaFailureClass, code: "VcpuLimitExceeded",
			want: []string{"On-Demand vCPU quota", "Service Quotas console", "module.eks[0].aws_eks_node_group.default"},
		},
		{
			name: "gcp API not enabled",
			text: "Error: Error creating Network: googleapi: Error 403: Compute Engine API has not been used in project 1 before or it is disabled. " +
				"Enable it by visiting https://console.developers.google.com/apis/api/compute.googleapis.com/overview?project=1 then retry.\n" +
				"Details:\n[\n  {\n    \"@type\": \"type.googleapis.com/google.rpc.ErrorInfo\",\n    \"domain\": \"googleapis.com\",\n" +
				"    \"metadata\": {\n      \"consumer\": \"projects/1\",\n      \"service\": \"compute.googleapis.com\"\n    },\n    \"reason\": \"SERVICE_DISABLED\"\n  }\n]\n",
			class: AccountSetupFailureClass, code: "SERVICE_DISABLED",
			want: []string{"Compute Engine API (compute.googleapis.com) is not enabled", "gcloud services enable compute.googleapis.com"},
		},
		{
			name:  "gcp CPU quota",
			text:  "Error: Error waiting for instance to create: Quota 'CPUS' exceeded.  Limit: 24.0 in region europe-west1.\n  Code: QUOTA_EXCEEDED\n",
			class: QuotaFailureClass, code: "QUOTA_EXCEEDED",
			want: []string{"CPUS quota", "Quotas & System Limits"},
		},
		{
			name:  "gke regional quota",
			text:  "Error: error creating NodePool: googleapi: Error 403: Insufficient regional quota to satisfy request: resource \"SSD_TOTAL_GB\": request requires '300.0' and is short '50.0'., GCE_QUOTA_EXCEEDED\n",
			class: QuotaFailureClass, code: "GCE_QUOTA_EXCEEDED",
			want: []string{"SSD_TOTAL_GB quota"},
		},
		{
			name:  "hetzner resource limit",
			text:  "Error: server limit exceeded (resource_limit_exceeded, 0a1b2c)\n\n  with module.cluster.hcloud_server.worker[2],\n",
			class: QuotaFailureClass, code: "resource_limit_exceeded",
			want: []string{"Hetzner Cloud project has reached a resource limit", "Request limit increase", "module.cluster.hcloud_server.worker[2]"},
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f, ok := ClassifyAccountSetupError(c.text)
			if !ok {
				t.Fatal("not classed")
			}
			if f.Class != c.class || f.Code != c.code {
				t.Errorf("class/code = %q/%q, want %q/%q", f.Class, f.Code, c.class, c.code)
			}
			for _, w := range c.want {
				if !strings.Contains(f.Hint(), w) {
					t.Errorf("hint %q does not contain %q", f.Hint(), w)
				}
			}
			if _, isCap := ClassifyCapacityError(c.text); isCap {
				t.Errorf("also classed as capacity; the runner would record capacity first")
			}
		})
	}

	t.Run("the other codes, and hints when the error names less", func(t *testing.T) {
		for _, c := range []struct {
			text, code, want string
		}{
			{"Error: LocationIsOfferRestrictedARM: x\n", "LocationIsOfferRestrictedARM", "region access"},
			{"Error: RegionIsOfferRestricted: Subscriptions are restricted from provisioning in this region.\n", "RegionIsOfferRestricted", "region access"},
			{"Error: googleapi: Error 403: Kubernetes Engine API has not been used in project 1 before or it is disabled., accessNotConfigured\n",
				"accessNotConfigured", "the Kubernetes Engine API is not enabled"},
			{"Error: googleapi: Error 403: x\n \"reason\": \"SERVICE_DISABLED\"\n", "SERVICE_DISABLED", "the API the deploy needs is not enabled"},
			{"Error: googleapi: Error 403: see /apis/api/sqladmin.googleapis.com/overview, \"reason\": \"SERVICE_DISABLED\"\n",
				"SERVICE_DISABLED", "the sqladmin.googleapis.com API is not enabled"},
			{"Error: googleapi: Error 403: This API method requires billing to be enabled. \"reason\": \"BILLING_DISABLED\"\n", "BILLING_DISABLED", "link a billing account"},
			{"Error: googleapi: Error 403: something, quotaExceeded\n", "quotaExceeded", "has reached a quota"},
			{"Error: x\n   Code: RISK.RISK_CONTROL_REJECTION\n   Message: rejected\n", "RISK.RISK_CONTROL_REJECTION", "ask for the account to be reviewed, then deploy again"},
		} {
			f, ok := ClassifyAccountSetupError(c.text)
			if !ok || f.Code != c.code {
				t.Errorf("%q: finding = %+v, ok = %v, want code %q", c.text, f, ok, c.code)
				continue
			}
			if !strings.Contains(f.Hint(), c.want) {
				t.Errorf("%q: hint %q does not contain %q", c.text, f.Hint(), c.want)
			}
		}
	})

	t.Run("codes are whole tokens, and generic codes need their context", func(t *testing.T) {
		for _, text := range []string{
			// Rejected.LimitExceeded off KMS is some other limit.
			"Error: x\n   Code: Rejected.LimitExceeded\n   Message: too many vswitches\n  with alicloud_vswitch.a,\n",
			// OperationNotAllowed that is not about a quota.
			"Error: Code=\"OperationNotAllowed\" Message=\"The operation is not allowed on a deallocated VM.\"\n",
			// A longer identifier containing a code.
			"Error: Code=\"ResourceQuotaExceededX\" Message=\"x\"\n",
			"Error: unexpected EOF",
		} {
			if f, ok := ClassifyAccountSetupError(text); ok {
				t.Errorf("classed %q as %+v", text, f)
			}
		}
	})

	t.Run("the ACK set-up class keeps its own hint", func(t *testing.T) {
		f, ok := ClassifyAccountSetupError(capturedAckNotEnabled)
		if !ok || f.Class != AccountSetupFailureClass || !strings.Contains(f.Hint(), "re-run the Alibaba connection setup") {
			t.Fatalf("finding = %+v, ok = %v", f, ok)
		}
	})
}
