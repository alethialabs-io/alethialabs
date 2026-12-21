// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package verify

import (
	_ "embed"
	"encoding/json"
	"strings"
)

// The AWS-managed policy catalog (aws_managed_policies.json): the documents of the AWS-managed
// policies the project templates attach, vendored so LEASTPRIV-001 can judge an attachment that
// names one by ARN.
//
// WHY VENDORED. A plan carries an aws_iam_role_policy_attachment's policy_arn and nothing else;
// the document lives in AWS. Before this catalog every such attachment was a coverage gap, so an
// apply of the bundled AWS template could never evaluate every applicable control (prod
// 2026-12-21: `…irsa_fluentbit_cloudwatch[0].aws_iam_role_policy_attachment.this["aws_managed_policy"]:
// AWS-managed policy body not in plan`). Fetching the document at gate time would make the verdict
// depend on the network and on whatever AWS serves that minute; a vendored snapshot keeps the gate
// pure and deterministic (same plan + same catalog = same verdict), and the snapshot is pinned by
// CatalogVersion like every other input to a verdict.
//
// WHAT IT DOES NOT CLAIM. A document is the DEFAULT version on the snapshot date. AWS revises
// managed policies (they only ever gain or narrow permissions in place, never change identity),
// so a receipt says "judged against the snapshot", which is exactly what CatalogVersion records.
// A policy not in the catalog, or an ARN in another partition (aws-cn, aws-us-gov publish their own
// documents), stays an honest coverage gap.

//go:embed aws_managed_policies.json
var awsManagedPoliciesJSON []byte

// awsManagedCatalog is the decoded catalog: policy key ("<path/>Name", the ARN after
// "arn:aws:iam::aws:policy/") → its vendored default version.
type awsManagedCatalog struct {
	Snapshot  string                      `json:"snapshot"`
	Partition string                      `json:"partition"`
	Policies  map[string]awsManagedPolicy `json:"policies"`
}

// awsManagedPolicy is one vendored policy version.
type awsManagedPolicy struct {
	VersionID string         `json:"version_id"`
	Document  map[string]any `json:"document"`
}

// awsManaged is decoded once at init. A catalog that does not decode is a build defect, and the
// test suite reads it; at runtime it degrades to an empty catalog (every managed ARN a coverage
// gap, as before) rather than panicking the runner.
var awsManaged = decodeAWSManaged(awsManagedPoliciesJSON)

// decodeAWSManaged decodes a catalog document; one that does not decode is the empty catalog.
func decodeAWSManaged(b []byte) awsManagedCatalog {
	var c awsManagedCatalog
	if err := json.Unmarshal(b, &c); err != nil {
		return awsManagedCatalog{}
	}
	return c
}

// awsManagedPolicyPrefix is the ARN prefix of an AWS-managed policy in the partition the catalog
// was read from.
const awsManagedPolicyPrefix = "arn:aws:iam::aws:policy/"

// lookupAWSManagedPolicy returns the vendored document for an AWS-managed policy ARN, parsed the
// way an inline policy is, plus the key and version it was read from. ok is false for an ARN that
// is not an AWS-managed policy in the catalog's partition, or not in the catalog.
func lookupAWSManagedPolicy(arn string) (doc *iamDoc, key, version string, ok bool) {
	key, found := strings.CutPrefix(arn, awsManagedPolicyPrefix)
	if !found || key == "" {
		return nil, "", "", false
	}
	p, found := awsManaged.Policies[key]
	if !found || p.Document == nil {
		return nil, "", "", false
	}
	return parseIAMDocument(p.Document), key, p.VersionID, true
}
