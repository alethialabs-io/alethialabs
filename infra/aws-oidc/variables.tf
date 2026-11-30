# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

variable "aws_region" {
  description = "Region the provider operates in (IAM is global; used for the provider + STS)."
  type        = string
  default     = "eu-central-1"
}

variable "state_bucket_name" {
  description = "S3 bucket holding OpenTofu state for the control-plane + status stacks."
  type        = string
  default     = "alethia-tofu-state-270587882865"
}

variable "prod_env_secret_name" {
  description = "Secrets Manager secret holding the prod runtime + infra secrets (one JSON blob)."
  type        = string
  default     = "alethia/prod/env"
}

# ── GitHub OIDC scoping (parameterized — owner/repo can change without edits) ──

variable "github_repo" {
  description = "owner/repo whose Actions runs may assume the deploy roles via OIDC. Set after the org transfer."
  type        = string
  default     = "alethialabs-io/alethialabs"
}

variable "github_branch" {
  description = "Branch whose Actions runs may assume the deploy roles (the apply branch). Only main-triggered jobs (never PRs) can assume."
  type        = string
  default     = "main"
}

variable "github_environment" {
  description = "GitHub Actions environment whose jobs may assume the deploy roles. A job that sets `environment: <this>` gets an `...:environment:<this>` OIDC sub, which the trust also allows. Keep the environment branch-restricted to github_branch."
  type        = string
  default     = "production"
}

variable "web_deploy_repo" {
  description = "The private repo that deploys the staff app (apps/admin) to the production box, in the form its OIDC `sub` claim uses. Its deploy job reads the box's ssh key from the prod secret through alethia-deploy-reader ONLY (never the state/ECR/ECS roles). See infra/aws-oidc/README.md."
  type        = string
  # GitHub gives repos created after its immutable-subject change a sub keyed by owner and repo
  # IDs: repo:<owner>@<owner_id>/<repo>@<repo_id>:... (gh api repos/alethialabs-io/web/actions/oidc/customization/sub
  # -> use_immutable_subject: true). The first deploy from alethialabs-io/web was refused against the
  # name-only form. The ID form is kept, not opted out of: a renamed, or deleted and recreated,
  # repo of the same name can no longer present this subject.
  default = "alethialabs-io@293964056/web@1474247330"
}

variable "web_deploy_environment" {
  description = "GitHub Actions environment the web repo's deploy job selects. It must be restricted to that repo's main branch (deployment-branch policy), so the sub cannot be minted from a PR or another branch."
  type        = string
  default     = "production"
}

variable "cli_release_environment" {
  description = "GitHub Actions environment selected by the CLI release job so its TAG-triggered run can present a trustable OIDC sub. Adds an exact `repo:<repo>:environment:<this>` sub to alethia-deploy-reader ONLY (never to the state/ECR/ECS roles). The environment must be restricted to the `cli-v*` TAG pattern - see infra/github/environments.tf."
  type        = string
  default     = "cli-release"
}

variable "spend_reporter_environment" {
  description = "GitHub Actions environment the weekly spend report job (spend-report.yml) selects. alethia-spend-reporter trusts the exact `repo:<repo>:environment:<this>` sub and nothing else. The environment MUST be restricted to `main` (infra/github/environments.tf) before this role exists - an unrestricted environment is selectable from any branch."
  type        = string
  default     = "spend-report"

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+$", var.spend_reporter_environment))
    error_message = "spend_reporter_environment must be a plain environment name (no '*', ':' or spaces) - it is interpolated into an exact OIDC subject."
  }
}

variable "spend_reporter_github_repos" {
  description = "The repos whose spend-report job may assume alethia-spend-reporter, each in the exact form its OIDC `sub` uses (`gh api repos/<owner>/<repo>/actions/oidc/customization/sub`). alethialabs-io/ops was created after GitHub's immutable-subject change, so it is keyed by owner and repo IDs. #7970 cutover: both repos for the first apply; the second apply drops the public one once spend-report.yml runs from ops."
  type        = list(string)
  default     = ["alethialabs-io/alethialabs", "alethialabs-io@293964056/ops@1477720266"]

  validation {
    condition     = length(var.spend_reporter_github_repos) > 0 && alltrue([for r in var.spend_reporter_github_repos : can(regex("^[A-Za-z0-9_.-]+(@[0-9]+)?/[A-Za-z0-9_.-]+(@[0-9]+)?$", r))])
    error_message = "spend_reporter_github_repos must name at least one repo, each as owner/repo or owner@id/repo@id (no wildcard, no ':')."
  }
}

variable "oidc_provider_arn" {
  description = "ARN of the existing GitHub OIDC provider. Empty = look it up by URL (it already exists from infra/email-ses/bootstrap)."
  type        = string
  default     = ""
}

variable "admin_principal_arns" {
  description = "Extra IAM principals allowed to assume the deploy + e2e roles (e.g. an admin for local apply). Empty = OIDC only. Must be concrete IAM ARNs — a wildcard would open the roles to any AWS account."
  type        = list(string)
  default     = []

  validation {
    # A `*` here would render `Principal: { AWS: "*" }` — anyone, anywhere could assume these
    # (broadly-permissioned) roles. Require concrete arn:aws:iam:: principals.
    condition = alltrue([
      for a in var.admin_principal_arns : !strcontains(a, "*") && startswith(a, "arn:aws:iam::")
    ])
    error_message = "admin_principal_arns entries must be concrete arn:aws:iam:: ARNs with no '*' wildcard."
  }
}

# ── E2E nightly provisioning role (BYOC A1.1) ────────────────────────────────
# `alethia-e2e-nightly` is the OIDC role the T2 real-cloud nightly (.github/workflows/
# e2e-nightly.yml) assumes to provision + tear down a genuine, ephemeral AWS EKS cluster.
# Unlike the deploy roles above (S3/ECR-scoped), this one needs broad provisioning
# reach — so its blast radius is capped by a permissions boundary + a hard region lock +
# a monthly Budget, NOT by a narrow action list. It runs in the SHARED platform account,
# so the region lock keeps it off every prod region (state/SES eu-central-1, fleet eu-west-1).

variable "e2e_region" {
  description = "The single AWS region the e2e nightly may operate in (hard-denied everywhere else). Cheapest EC2 + the global-service home, so the region lock is a clean single-region allow. MUST NOT be a prod region (eu-central-1 / eu-west-1)."
  type        = string
  default     = "us-east-1"

  validation {
    condition     = !contains(["eu-central-1", "eu-west-1"], var.e2e_region)
    error_message = "e2e_region must not be a prod region (eu-central-1 hosts state/SES, eu-west-1 hosts the runner fleet)."
  }
}

variable "e2e_github_branch" {
  description = "Branch whose Actions runs may assume the e2e-nightly role. The `schedule` trigger runs on the default branch, so this is `main`. The OIDC `sub` is bound EXACTLY to `repo:<repo>:ref:refs/heads/<this>` (StringEquals, never a wildcard) — PRs and other branches cannot assume it."
  type        = string
  default     = "main"
}

variable "e2e_github_environment" {
  description = "Optional GitHub Actions environment to ADDITIONALLY trust (adds an exact `repo:<repo>:environment:<this>` sub). Empty = ref-only (tightest). Only set this if the nightly job pins `environment:` AND the environment is branch-restricted to e2e_github_branch."
  type        = string
  default     = ""
}

variable "e2e_monthly_budget_usd" {
  description = "Monthly cost ceiling (USD) for the e2e AWS spend. Alerts fire at 50/80/100% actual + 100% forecast. A safety net — the nightly itself is a single tiny ephemeral cluster torn down each run."
  type        = number
  default     = 100
}

variable "e2e_budget_alert_emails" {
  description = "Email addresses subscribed to the e2e budget SNS topic + notified directly by the Budget. REQUIRED, deliberately: this value feeds BOTH the Budget's direct subscribers and the SNS subscriptions, so defaulting it to [] made a bare apply silently unsubscribe the maintainer from their own cost alerts. It holds personal addresses, so it is the one input that cannot live in this public repo — supply it via the gitignored emails.auto.tfvars (see README). Pass [] explicitly to opt out."
  type        = list(string)
}

# ── Runner-release role resource scoping (release-runner / deploy-fleet-aws) ──

variable "runner_aws_region" {
  description = "Region of the runner ECR repo + ECS cluster."
  type        = string
  default     = "eu-west-1"
}

variable "runner_ecr_repository" {
  description = "ECR repository the runner image is pushed to."
  type        = string
  default     = "alethia-runner-dev-runner"
}

variable "runner_ecs_cluster" {
  description = "ECS cluster running the managed runner service."
  type        = string
  default     = "alethia-runner-dev-eu-west-1-cluster"
}

variable "runner_ecs_service" {
  description = "ECS service rolled on a new runner release."
  type        = string
  default     = "alethia-runner-dev-eu-west-1-service"
}

variable "e2e_dns_zone_name" {
  description = "Public DNS zone the T2 nightly's ACM/cert proof validates against (#1773), e.g. \"e2e.alethialabs.io\". Long-lived and stable — see e2e-dns.tf for why it is not per-run. Empty (the default) creates no zone, so this stack stays a no-op for anyone who has not delegated one yet."
  type        = string
  default     = ""
}

# ── E2E assertion broker (#4226) ─────────────────────────────────────────────
variable "e2e_broker_issuer_url" {
  description = <<-EOT
    The HTTPS origin of the E2E assertion broker (apps/e2e-issuer) — exactly the `E2E_ISSUER_URL` the
    Worker is deployed with, which is the `iss` of every assertion it mints. The committed
    terraform.tfvars sets it to https://e2e-issuer.alethialabs.io; the broker trust is created
    whenever it is non-null, and null (the default here) creates none. Apply only after the issuer
    serves at that origin (docs/testing/e2e-state-migration.md, infra/e2e-issuer/README.md). To plan
    without the broker, pass -var-file=<(printf 'e2e_broker_issuer_url = null\n'); a plain -var
    e2e_broker_issuer_url=null passes the string "null", not null.

    A bare origin only: no path, no port, no trailing slash, lowercase host. That is the only shape
    the Worker serves (normalizedIssuer() in apps/e2e-issuer/src/worker.ts refuses anything with a
    path), every cloud compares `iss` byte-for-byte, and it keeps the console's own issuer
    (https://alethialabs.io/api/oidc, which HAS a path) from being pasted here by mistake.

    Choosing the origin is the maintainer's decision (#4547); see
    docs/testing/e2e-federation-apply-runbook.md. Set it in terraform.tfvars in a reviewed PR, never
    with -var at apply time: the next bare apply reads terraform.tfvars again and rewrites or
    REMOVES the trust.
  EOT
  type        = string
  default     = null

  validation {
    condition = var.e2e_broker_issuer_url == null || (
      can(regex("^https://[a-z0-9]([a-z0-9-]*[a-z0-9])?(\\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$", var.e2e_broker_issuer_url)) &&
      var.e2e_broker_issuer_url != "https://token.actions.githubusercontent.com"
    )
    error_message = "e2e_broker_issuer_url must be null or a bare lowercase https origin (no path, port or trailing slash) that is not the GitHub Actions issuer."
  }
}
