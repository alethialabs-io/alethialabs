// SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
// SPDX-License-Identifier: AGPL-3.0-only

package cloud

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/alethialabs-io/alethialabs/packages/core/names"
)

// templateName is one cloud object name a project template derives from `environment` (the
// environment's name, at most names.EnvironmentNameMaxLength) and `project_name` (the resource name,
// at most names.SlugMaxLength), with a length limit that nothing in the template shortens to.
//
// The name is the fixed text plus both inputs, so what it allows is a BUDGET on
// len(environment) + len(project_name): limit - overhead.
type templateName struct {
	cloud string
	// The template file and the literal expression in it, so a change to the template that this
	// table does not follow fails here.
	file, expr string
	// Characters of the name that are neither input (prefixes, separators, region codes, suffixes).
	overhead int
	// The provider's length limit for this name.
	limit int
	// What happens today when the budget is exceeded.
	enforced string
}

const (
	failsAtApply  = "nothing refuses it: the plan passes and the provider refuses the apply"
	warnsAtPlan   = "a check block warns at plan; the provider refuses the apply"
	refusedAtPlan = "a precondition refuses the plan"
)

// templateNames lists the capped names that are NOT already shortened by a digest. Names the
// templates already shorten (ElastiCache Redis, EKS node groups, the GKE node pool, Azure Key Vault,
// resource group, storage, ACR, Cosmos DB, Service Bus, Managed Redis, WAF policy, Application
// Gateway, Alibaba Tablestore and Container Registry) fit at any input length and are not listed.
var templateNames = []templateName{
	// AWS. The region code is 3 characters (aws_regions_short); eks_name is "eks-<3>-<env>-<project>",
	// 9 characters of overhead. IAM role names are limited to 64, the EKS cluster name to 100, an
	// Aurora cluster identifier to 63. The serverless cache name takes ElastiCache's 40.
	{"aws", "aws/locals.tf", `eks_name             = "eks-${local.aws_regions_short[var.region]}-${var.environment}-${var.project_name}"`, 9, 100, warnsAtPlan},
	{"aws", "aws/irsa.tf", `role_name                  = "irsa-fluentbit-cloudwatch-${local.eks_name}"`, 26 + 9, 64, failsAtApply},
	{"aws", "aws/irsa.tf", `role_name                  = "KarpenterIRSA-${local.eks_name}"`, 14 + 9, 64, failsAtApply},
	{"aws", "aws/irsa.tf", `role_name                  = "rds-iam-auth-${local.eks_name}"`, 13 + 9, 64, failsAtApply},
	{"aws", "aws/irsa.tf", `role_name                  = "ecr-build-${local.eks_name}"`, 10 + 9, 64, warnsAtPlan},
	{"aws", "aws/helm-repo-pull.tf", `role_name                  = "helm-repo-pull-${local.eks_name}"`, 15 + 9, 64, warnsAtPlan},
	{"aws", "aws/registry-pull.tf", `role_name                  = "ecr-pull-xacct-${local.eks_name}"`, 15 + 9, 64, warnsAtPlan},
	{"aws", "aws/modules/valkey/locals.tf", `cache_name      = "${local.name_stem}-valkey"`, 3 + 1 + 1 + len("-valkey"), 40, failsAtApply},
	{"aws", "aws/modules/rds/locals.tf", `cluster_identifier = var.rds_cluster_name != "" ? var.rds_cluster_name : "rds-${local.name_stem}"`, len("rds-") + 3 + 1 + 1, 63, failsAtApply},
	// GCP: every id shares the stem "<env>-<project>", held to 30 by a precondition (NAMING-001).
	{"gcp", "gcp/checks_naming.tf", `gcp_name_stem_len = length("${var.environment}-${var.project_name}")`, 1, 30, refusedAtPlan},
	// Azure: the AKS cluster name, "aks-<3>-<env>-<project>", limited to 63.
	{"azure", "azure/locals.tf", `aks_name = "aks-${local.location_short}-${var.environment}-${var.project_name}"`, len("aks-") + 3 + 1 + 1, 63, failsAtApply},
	// Alibaba: the ACK cluster name, "<project>-<env>", taken as a 63-character label.
	{"alibaba", "alibaba/locals.tf", `ack_name     = "${var.project_name}-${var.environment}"`, 1, 63, failsAtApply},
	// Hetzner: a server is named "<project>-<env>-worker-<n>" and must be a hostname label (63); n
	// is taken as two digits.
	{"hetzner", "hetzner/servers.tf", `"${local.cluster_name}-worker-${i + 1}" => {`, 1 + len("-worker-") + 2, 63, failsAtApply},
}

// todaysBudgets pins, per cloud, the largest len(environment) + len(project_name) every listed name
// accepts. A follow-up shortens the names that fail at apply; until then this is the limit, and a
// change to it must be made here on purpose.
var todaysBudgets = map[string]int{
	"aws":     28, // the serverless Valkey cache name
	"gcp":     29, // the shared stem, refused at plan
	"azure":   54, // the AKS cluster name
	"alibaba": 62, // the ACK cluster name
	"hetzner": 52, // the worker server name
}

// TestTemplateNameBudgets pins today's per-cloud budget on environment name plus resource name, and
// that each listed derivation is still written that way in its template.
func TestTemplateNameBudgets(t *testing.T) {
	root := filepath.Join("..", "..", "..", "infra", "templates", "project")
	budgets := map[string]int{}
	for _, n := range templateNames {
		src, err := os.ReadFile(filepath.Join(root, n.file))
		if err != nil {
			t.Fatalf("read %s: %v", n.file, err)
		}
		if !strings.Contains(string(src), n.expr) {
			t.Errorf("%s no longer contains %q: update this table", n.file, n.expr)
		}
		budget := n.limit - n.overhead
		if b, ok := budgets[n.cloud]; !ok || budget < b {
			budgets[n.cloud] = budget
		}
	}
	for cloudName, want := range todaysBudgets {
		if got := budgets[cloudName]; got != want {
			t.Errorf("%s budget = %d, want %d", cloudName, got, want)
		}
	}
	if len(budgets) != len(todaysBudgets) {
		t.Errorf("budgets for %d clouds, pinned %d", len(budgets), len(todaysBudgets))
	}
}

// TestTemplateNameBudgetsAtTheLongestInputs states what the budget means at the inputs' own caps:
// the longest resource name with the longest environment name exceeds every cloud's budget, so
// such a pair is refused at plan only on GCP and otherwise fails at apply (or, for EKS, warns
// first). It pins the size of the gap the follow-up has to close.
func TestTemplateNameBudgetsAtTheLongestInputs(t *testing.T) {
	longest := names.SlugMaxLength + names.EnvironmentNameMaxLength
	if longest != 103 {
		t.Fatalf("longest resource name + environment name = %d, want 103 (63 + 40)", longest)
	}
	for cloudName, budget := range todaysBudgets {
		if longest <= budget {
			t.Errorf("%s: the longest inputs (%d) now fit its budget (%d); update this test", cloudName, longest, budget)
		}
	}
	for _, n := range templateNames {
		if n.enforced == "" {
			t.Errorf("%s %s: say what refuses an over-long name", n.cloud, n.file)
		}
	}
}
