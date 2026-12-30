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
	failsAtApply            = "nothing refuses it: the plan passes and the provider refuses the apply"
	refusedAtPlan           = "a precondition or variable validation refuses the plan"
	refusedByProviderAtPlan = "the provider's own schema validation refuses the plan"
)

// templateNames lists the capped names that are NOT already shortened by a digest. Names the
// templates already shorten (ElastiCache Redis, EKS node groups, the GKE node pool, Azure Key Vault,
// resource group, storage, ACR, Cosmos DB, Service Bus, Managed Redis, WAF policy, Application
// Gateway, Alibaba Tablestore and Container Registry, and the names in shortenedNames below) fit at
// any input length and are not listed.
//
// Hetzner has no entry any more: the cluster name is shortened to the 63 a label value holds and
// every server and bucket name to 63. On AWS the EKS cluster name is shortened to 33 characters,
// which bounds every IAM role named after it (the longest prefix is 29 characters, so 62 of 64), and
// the Valkey names and the RDS identifier are shortened to their own caps; the two AWS names below
// are not shortened yet.
var templateNames = []templateName{
	// AWS: an S3 bucket, "<project>-s3-<3>-<env>-<suffix>", limited to 63 and refused at plan by
	// modules/s3's validation. The suffix is at least one character.
	{"aws", "aws/modules/s3/variables.tf", `length(lower(replace("${var.project_name}-s3-xxx-${var.environment}-${b.bucket_name_suffix}", "/[^-a-zA-Z0-9]/", ""))) <= 63`, len("-s3-xxx-") + len("-") + 1, 63, refusedAtPlan},
	// AWS: the opt-in Redis Firehose log role, "role-<3>-<env>-<project>", an IAM role name (64).
	{"aws", "aws/modules/redis/locals.tf", `firehose_role_name     = "role-${local.name_stem}"`, len("role-") + 3 + 1 + 1, 64, refusedByProviderAtPlan},
	// GCP: every id shares the stem "<env>-<project>", held to 30 by a precondition (NAMING-001).
	{"gcp", "gcp/checks_naming.tf", `gcp_name_stem_len = length("${var.environment}-${var.project_name}")`, 1, 30, refusedAtPlan},
	// Azure: the AKS cluster name, "aks-<3>-<env>-<project>", limited to 63.
	{"azure", "azure/locals.tf", `aks_name = "aks-${local.location_short}-${var.environment}-${var.project_name}"`, len("aks-") + 3 + 1 + 1, 63, failsAtApply},
	// Alibaba: the ACK cluster name, "<project>-<env>", taken as a 63-character label.
	{"alibaba", "alibaba/locals.tf", `ack_name     = "${var.project_name}-${var.environment}"`, 1, 63, failsAtApply},
}

// shortenedName is a capped name a template shortens with a digest once it would pass its limit, and
// leaves byte for byte as it is while it fits. The expression is the fallback's own text, so a
// change that drops the shortening fails here; the tofu tests next to each template pin the names
// themselves, the ones that fit and the shortened ones.
type shortenedName struct {
	file, expr string
}

var shortenedNames = []shortenedName{
	// AWS: the EKS cluster name, to the 33 characters modules/eks allows (aws/module_eks.tftest.hcl).
	{"aws/locals.tf", `eks_name_short = length(local.eks_name_full) <= local.eks_name_max ? local.eks_name_full : format("%s-%s", replace(substr(local.eks_name_full, 0, local.eks_name_max - 8), "/[-_]+$/", ""), substr(sha256(local.eks_name_full), 0, 7))`},
	// AWS: the serverless Valkey cache name, user id and user group id, to ElastiCache's 40
	// (aws/module_valkey.tftest.hcl).
	{"aws/modules/valkey/locals.tf", `cache_name      = length(local.cache_name_full) <= local.name_max ? local.cache_name_full : format(`},
	{"aws/modules/valkey/locals.tf", `user_name       = length(local.user_name_full) <= local.name_max ? local.user_name_full : format(`},
	{"aws/modules/valkey/locals.tf", `user_group_name = length(local.user_group_name_full) <= local.name_max ? local.user_group_name_full : format(`},
	// AWS: the Aurora cluster identifier, to 44 while the Enhanced Monitoring role is created and 63
	// otherwise (aws/module_rds.tftest.hcl).
	{"aws/modules/rds/locals.tf", `? local.derived_cluster_identifier_full`},
	// Hetzner: the cluster name to 63, the server names to 63 and the bucket names to 63
	// (hetzner/naming.tftest.hcl).
	{"hetzner/main.tf", `cluster_name      = length(local.cluster_name_full) <= 63 ? local.cluster_name_full : format(`},
	{"hetzner/servers.tf", `length("${local.cluster_name}-worker-${i + 1}") <= local.server_name_max`},
	{"hetzner/buckets.tf", `length("${local.cluster_name}-${name}") <= 63`},
	// Civo: the cluster name to 63, the bucket and credential names to 63 (civo/naming.tftest.hcl).
	{"civo/cluster.tf", `cluster_name      = length(local.cluster_name_full) <= 63 ? local.cluster_name_full : format(`},
	{"civo/buckets.tf", `length("${local.cluster_name}-${b.name}") <= 63`},
	{"civo/buckets.tf", `length("${local.cluster_name}-objects") <= 63`},
}

// todaysBudgets pins, per cloud, the largest len(environment) + len(project_name) every listed name
// accepts. Hetzner left this table when its capped names were shortened, and AWS's budget rose from
// 28 to the two names still listed; a change to it must be made here on purpose.
var todaysBudgets = map[string]int{
	"aws":     53, // an S3 bucket with a one-character suffix, refused at plan
	"gcp":     29, // the shared stem, refused at plan
	"azure":   54, // the AKS cluster name
	"alibaba": 62, // the ACK cluster name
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
// the longest resource name with the longest environment name exceeds every listed cloud's budget,
// so such a pair is refused at plan on GCP and by AWS's S3 and Firehose names, and fails at apply on
// Azure and Alibaba. It pins the size of the gap that remains.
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

// TestShortenedTemplateNames checks that each digest fallback listed in shortenedNames is still
// written that way in its template.
func TestShortenedTemplateNames(t *testing.T) {
	root := filepath.Join("..", "..", "..", "infra", "templates", "project")
	for _, n := range shortenedNames {
		src, err := os.ReadFile(filepath.Join(root, n.file))
		if err != nil {
			t.Fatalf("read %s: %v", n.file, err)
		}
		if !strings.Contains(string(src), n.expr) {
			t.Errorf("%s no longer contains %q: update this table", n.file, n.expr)
		}
	}
}
