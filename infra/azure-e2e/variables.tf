# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

variable "subscription_id" {
  description = <<-EOT
    The Azure subscription the e2e nightly provisions into. Azure has NO permissions boundary, so the
    SUBSCRIPTION is the blast-radius boundary: the e2e service principal is granted Contributor +
    User Access Administrator on THIS subscription only. Use a DEDICATED e2e subscription (the Azure
    analogue of a dedicated AWS account) — never a subscription that also holds prod/shared resources.
  EOT
  type        = string

  validation {
    condition     = can(regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", var.subscription_id))
    error_message = "subscription_id must be a GUID."
  }
}

variable "github_repo" {
  description = "owner/repo whose Actions runs may federate into the e2e service principal via OIDC. Bound EXACTLY in the federated credential subject — no wildcard."
  type        = string
  default     = "alethialabs-io/alethialabs"

  validation {
    condition     = can(regex("^[^/]+/[^/]+$", var.github_repo))
    error_message = "github_repo must be exactly owner/repo."
  }
}

variable "e2e_github_branch" {
  description = "Branch whose Actions runs may federate into the e2e SP. The `schedule` trigger runs on the default branch, so this is `main`. The OIDC `sub` is bound EXACTLY to repo:<repo>:ref:refs/heads/<this> — PRs and other branches cannot federate."
  type        = string
  default     = "main"
}

variable "e2e_github_environment" {
  description = "Optional GitHub Actions environment to ADDITIONALLY trust (adds a second federated credential with subject repo:<repo>:environment:<this>). Empty = ref-only (tightest). Only set if the nightly pins `environment:` AND the environment is branch-restricted to e2e_github_branch."
  type        = string
  default     = ""
}

variable "location" {
  description = "Azure region for the stack's own metadata resources (the budget/action group are subscription-global; this is only where the consumption-budget resource is homed). MUST NOT be named like a prod region."
  type        = string
  default     = "germanywestcentral"

  validation {
    # Defense-in-depth naming guard: refuse an obviously-prod-looking location label.
    condition     = !can(regex("(?i)prod|production|staging", var.location))
    error_message = "location must not be a prod/staging-labelled region."
  }
}

variable "e2e_monthly_budget_usd" {
  description = "Monthly cost ceiling (USD) for the e2e Azure spend. Alerts fire at 50/80/100% actual + 100% forecast. A safety net — the nightly itself is a single tiny ephemeral AKS cluster torn down each run."
  type        = number
  default     = 100

  validation {
    condition     = var.e2e_monthly_budget_usd > 0 && var.e2e_monthly_budget_usd <= 500
    error_message = "e2e_monthly_budget_usd must be 0 < x <= 500."
  }
}

variable "e2e_budget_alert_emails" {
  description = "Email addresses notified by the budget action group + BOTH budget notifications. REQUIRED, deliberately, and for the same measured reason as its aws-oidc twin (#3105, #3108): it feeds the action group's email receivers AND contact_emails on every threshold, so defaulting it to [] rendered a budget in the portal while silently unsubscribing the maintainer from their own cost alerts. It holds personal addresses and this repo is public, so it is the one input here that cannot be committed — supply it via the gitignored emails.auto.tfvars (see README). Pass [] explicitly to opt out."
  type        = list(string)
}

variable "entra_owner_object_ids" {
  description = <<-EOT
    Entra object ids set as `owners` on the five directory objects this stack creates: both
    applications, both service principals and the AKS admin group (#4903).

    A FIXED list, not "whoever runs the plan". The stack used to write
    `owners = [data.azuread_client_config.current.object_id]`, so a plan run as the agent service
    principal planned to replace the maintainer with that principal on all five objects. On
    2026-12-03 a `-refresh=false` plan as `alethia-agent-ops` showed exactly that: 5 to change, every
    one an owner swap. Applying it would have removed the maintainer as owner of the identities the
    nightly runs as.

    REQUIRED, with no default, for the same reason as `e2e_budget_alert_emails`: these are personal
    object ids and this repo is public, so they come from the gitignored `owners.auto.tfvars` (see
    README). Without it a plan exits 1 with "No value for required variable" instead of choosing an
    owner. Nothing here checks that the list is the RIGHT one; the plan shows any owner change.
  EOT
  type        = list(string)

  validation {
    condition = length(var.entra_owner_object_ids) > 0 && alltrue([
      for id in var.entra_owner_object_ids :
      can(regex("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", id))
    ])
    error_message = "entra_owner_object_ids must name at least one owner, each a lowercase Entra object id GUID. An object with no owner can be managed only by a directory admin."
  }
}

variable "name_prefix" {
  description = "Prefix for the stack's Entra/Azure object names — keeps them grouped + auditable."
  type        = string
  default     = "alethia-e2e"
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

variable "spend_reporter_github_repos" {
  description = "The repos whose spend-report job may federate into the spend-reporter application, each in the exact form its OIDC `sub` uses (`gh api repos/<owner>/<repo>/actions/oidc/customization/sub`). alethialabs-io/ops was created after GitHub's immutable-subject change, so it is keyed by owner and repo IDs. One federated credential each. #7970 cutover: both repos for the first apply; the second apply drops the public one."
  type        = list(string)
  default     = ["alethialabs-io/alethialabs", "alethialabs-io@293964056/ops@1477720266"]

  validation {
    condition     = length(var.spend_reporter_github_repos) > 0 && alltrue([for r in var.spend_reporter_github_repos : can(regex("^[A-Za-z0-9_.-]+(@[0-9]+)?/[A-Za-z0-9_.-]+(@[0-9]+)?$", r))])
    error_message = "spend_reporter_github_repos must name at least one repo, each as owner/repo or owner@id/repo@id (no wildcard, no ':')."
  }
}

variable "spend_reporter_github_environment" {
  description = "GitHub Actions environment the weekly spend report job selects (spend-report.yml). The spend-reporter application trusts EXACTLY repo:<repo>:environment:<this>. The environment must be branch-restricted to main (infra/github/environments.tf)."
  type        = string
  default     = "spend-report"

  validation {
    condition     = can(regex("^[A-Za-z0-9_.-]+$", var.spend_reporter_github_environment))
    error_message = "spend_reporter_github_environment must be a plain environment name (no '*', ':' or spaces)."
  }
}

variable "rg_scope_enabled" {
  type        = bool
  description = "Create the resource-group-scoped e2e identity (rg-scope.tf): the connector's Provisioner role on ONE group and the read-only catalog role on the subscription, nothing else. Off by default."
  default     = false
}
