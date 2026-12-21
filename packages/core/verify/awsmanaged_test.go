// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package verify

import (
	"io/fs"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"
)

// TestAWSManagedCatalogDecodes: the embedded catalog is well formed — every entry a default version
// id and a document whose statements parse. A catalog that silently decoded to nothing would turn
// every managed attachment back into a coverage gap with no test noticing.
func TestAWSManagedCatalogDecodes(t *testing.T) {
	if awsManaged.Snapshot == "" || awsManaged.Partition != "aws" || len(awsManaged.Policies) == 0 {
		t.Fatalf("catalog did not decode: snapshot %q partition %q, %d policies", awsManaged.Snapshot, awsManaged.Partition, len(awsManaged.Policies))
	}
	version := regexp.MustCompile(`^v[0-9]+$`)
	for key, p := range awsManaged.Policies {
		if !version.MatchString(p.VersionID) {
			t.Errorf("%s: version_id %q", key, p.VersionID)
		}
		doc, _, _, ok := lookupAWSManagedPolicy(awsManagedPolicyPrefix + key)
		if !ok || len(doc.Statements) == 0 {
			t.Errorf("%s: no statements", key)
		}
		for _, st := range doc.Statements {
			if st.Effect == "" || (len(st.Action) == 0 && len(st.NotAction) == 0) {
				t.Errorf("%s: a statement with no effect or action: %+v", key, st)
			}
		}
	}
}

// TestLeastPrivilegeJudgesTheCatalogDocument: a catalogued attachment is judged on its document —
// not waved through because it is catalogued. The same ARN with an admin document fails.
func TestLeastPrivilegeJudgesTheCatalogDocument(t *testing.T) {
	attach := plannedResource{
		address: "module.x.aws_iam_role_policy_attachment.this", rtype: "aws_iam_role_policy_attachment",
		after: map[string]any{"policy_arn": appSyncARN}, afterUnknown: map[string]any{},
	}
	if c := controlLeastPrivilege([]plannedResource{attach}); c.Status != StatusPass || c.Coverage != "" {
		t.Fatalf("catalogued AWSAppSyncPushToCloudWatchLogs: %s, coverage %q; want pass, no blind spot", c.Status, c.Coverage)
	}

	saved := awsManaged
	t.Cleanup(func() { awsManaged = saved })
	awsManaged = awsManagedCatalog{Snapshot: "test", Partition: "aws", Policies: map[string]awsManagedPolicy{
		"service-role/AWSAppSyncPushToCloudWatchLogs": {VersionID: "v9", Document: map[string]any{
			"Version":   "2012-10-17",
			"Statement": []any{map[string]any{"Effect": "Allow", "Action": "*", "Resource": "*"}},
		}},
		"Warned": {VersionID: "v1", Document: map[string]any{
			"Statement": map[string]any{"Effect": "Allow", "Action": []any{"iam:*"}, "Resource": "*"},
		}},
	}}
	if c := controlLeastPrivilege([]plannedResource{attach}); c.Status != StatusFail || len(c.Findings) != 1 {
		t.Fatalf("an admin catalog document: %s %+v, want fail", c.Status, c.Findings)
	}
	attach.after = map[string]any{"policy_arn": awsManagedPolicyPrefix + "Warned"}
	if c := controlLeastPrivilege([]plannedResource{attach}); c.Status != StatusWarn {
		t.Fatalf("an iam:* catalog document: %s, want warn", c.Status)
	}
}

// TestManagedPolicyOutsideTheCatalogStaysABlindSpot: another partition, an unknown name, a
// customer-managed lookalike.
func TestManagedPolicyOutsideTheCatalogStaysABlindSpot(t *testing.T) {
	for _, arn := range []string{
		"arn:aws-cn:iam::aws:policy/AmazonEKSClusterPolicy",
		"arn:aws-us-gov:iam::aws:policy/AmazonEKSClusterPolicy",
		"arn:aws:iam::aws:policy/ReadOnlyAccess",
		"arn:aws:iam::aws:policy/",
	} {
		if _, _, _, ok := lookupAWSManagedPolicy(arn); ok {
			t.Errorf("%s resolved from the catalog", arn)
		}
	}
	if _, _, _, ok := lookupAWSManagedPolicy("arn:aws:iam::111122223333:policy/AmazonEKSClusterPolicy"); ok {
		t.Error("a customer-managed policy named like a managed one resolved from the catalog")
	}
}

// externalModuleManagedPolicies are the AWS-managed policies the registry modules the AWS template
// calls can attach, which a scan of this repo's .tf files cannot see:
//   - terraform-aws-modules/eks 21.30.2 main.tf (cluster role; the auto-mode set; local outposts)
//     and eks-managed-node-group (node role, with iam_role_attach_cni_policy = true);
//   - modules/eks/variables.tf's default eks_node_additional_policies is a .tf literal, read below.
var externalModuleManagedPolicies = []string{
	"AmazonEKSClusterPolicy", "AmazonEKSComputePolicy", "AmazonEKSBlockStoragePolicy",
	"AmazonEKSBlockStoragePolicyV2", "AmazonEKSLoadBalancingPolicy", "AmazonEKSNetworkingPolicy",
	"AmazonEKSLocalOutpostClusterPolicy", "AmazonEKSWorkerNodeMinimalPolicy", "AmazonEC2ContainerRegistryPullOnly",
	"AmazonEKSWorkerNodePolicy", "AmazonEC2ContainerRegistryReadOnly", "AmazonEKS_CNI_Policy",
}

// TestTemplatesAttachOnlyCataloguedManagedPolicies: every AWS-managed policy the bundled AWS template
// names is in the catalog, so an apply of it judges every attachment. Adding one to a template
// without vendoring it fails here, not as a blind spot on a customer's receipt.
func TestTemplatesAttachOnlyCataloguedManagedPolicies(t *testing.T) {
	for _, name := range externalModuleManagedPolicies {
		if _, ok := awsManaged.Policies[name]; !ok {
			t.Errorf("%s (attached by a registry module the template calls) is not in the catalog", name)
		}
	}
	root := filepath.Join("..", "..", "..", "infra", "templates", "project", "aws")
	if _, err := os.Stat(root); err != nil {
		t.Skipf("no monorepo checkout (%v): the template half runs where the templates are", err)
	}
	arn := regexp.MustCompile(`arn:(?:aws|\$\{[^}]+\}):iam::aws:policy/([A-Za-z0-9_+=,.@/-]+)`)
	seen := 0
	err := filepath.WalkDir(root, func(path string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() || !strings.HasSuffix(path, ".tf") {
			return err
		}
		src, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		for _, m := range arn.FindAllStringSubmatch(string(src), -1) {
			seen++
			if _, ok := awsManaged.Policies[m[1]]; !ok {
				t.Errorf("%s attaches AWS-managed %s, which aws_managed_policies.json does not vendor", path, m[1])
			}
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if seen == 0 {
		t.Fatal("found no AWS-managed policy ARN in the AWS template: the scan is broken, not the template clean")
	}
}

// TestAWSManagedCatalogThatDoesNotDecodeIsEmpty: a broken catalog degrades to "every managed ARN is
// a coverage gap", never to a panic in the runner.
func TestAWSManagedCatalogThatDoesNotDecodeIsEmpty(t *testing.T) {
	if c := decodeAWSManaged([]byte("{")); len(c.Policies) != 0 || c.Snapshot != "" {
		t.Fatalf("a broken catalog decoded to %+v", c)
	}
}
