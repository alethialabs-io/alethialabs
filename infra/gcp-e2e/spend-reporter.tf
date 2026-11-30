# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# ── The weekly spend report's GCP identity ─────────────────────────────────────────────────────
# A service account that can READ: the billing account (open or closed, and its budgets), and the
# budget notifications this stack's budget already publishes to `alethia-e2e-nightly-budget-alerts`
# (e2e-budget.tf). The Budget API holds a budget's AMOUNT, never its spend — the spend is only ever
# in those notifications (`costAmount`, month to date), so a pull subscription is how the report
# gets a number at all.
#
# ⚠️ THE E2E TRUST IS NOT CHANGED. This file adds a binding on a NEW service account and never edits
# the e2e provider (e2e-nightly.tf), whose condition admits only var.github_repo. The spend report
# runs from more than one repo during the #7970 cutover (the public repo and alethialabs-io/ops), so
# it federates through its OWN provider in the same pool, `alethia-spend-gh-provider`, whose condition
# admits exactly the spend-report environment subject of each repo in var.spend_reporter_github_repos
# and nothing else. A principal is keyed by POOL and subject, not by provider, so the bindings below
# (`principal://…/subject/…`, one per subject, never the repo-wide principalSet the e2e SA uses) are
# what that token can reach: the spend-reporter SA, and no other. A token from ops cannot match the e2e
# SA's `attribute.repository/<public repo>` principalSet. A gcp-e2e apply has dropped the dispatch
# trust before (terraform.tfvars, #3108); nothing here depends on, or alters, `e2e_github_environment`.
#
# Apply it with -target (scripts/spend-report/README.md): this stack's committed tfvars also carry
# the e2e broker trust, which an untargeted apply would create as well.

locals {
  # One exact subject per repo, keyed by repo so the public repo's binding keeps its address.
  spend_reporter_subjects = { for r in var.spend_reporter_github_repos : r => "repo:${r}:environment:${var.spend_reporter_github_environment}" }
  # EXACTLY one subject per binding — never the principalSet://…/attribute.repository/<repo> form,
  # which would admit every workflow on main.
  # Built from the variables directly (not from the local above) so scripts/check-tfvars-safety.mjs,
  # which follows one level of locals, can resolve it.
  spend_reporter_principals = { for r in var.spend_reporter_github_repos : r => "principal://iam.googleapis.com/${google_iam_workload_identity_pool.e2e.name}/subject/repo:${r}:environment:${var.spend_reporter_github_environment}" }
  # The spend provider's whole gate: an OR of exact subject equalities, nothing else.
  spend_reporter_attr_condition = join(" || ", [for sub in values(local.spend_reporter_subjects) : "assertion.sub == \"${sub}\""])
}

# The spend report's own provider in the e2e pool (see the header). Exact subjects only.
resource "google_iam_workload_identity_pool_provider" "spend_reporter" {
  workload_identity_pool_id          = google_iam_workload_identity_pool.e2e.workload_identity_pool_id
  workload_identity_pool_provider_id = "alethia-spend-gh-provider"
  display_name                       = "GitHub OIDC (spend report)"
  description                        = "Admits only the spend-report environment subject of each repo in spend_reporter_github_repos. See infra/gcp-e2e/spend-reporter.tf."

  attribute_mapping = {
    "google.subject"       = "assertion.sub"
    "attribute.repository" = "assertion.repository"
    "attribute.ref"        = "assertion.ref"
  }

  attribute_condition = local.spend_reporter_attr_condition

  oidc {
    issuer_uri        = var.github_oidc_issuer
    allowed_audiences = []
  }
}

resource "google_service_account" "spend_reporter" {
  account_id   = "alethia-spend-reporter"
  display_name = "Alethia weekly spend report"
  description  = "Federated (WIF) by spend-report.yml only. Billing account viewer + subscriber on the e2e budget-alerts subscription. Reads, never writes. See infra/gcp-e2e/spend-reporter.tf."

  depends_on = [google_project_service.apis]
}

resource "google_service_account_iam_member" "spend_reporter_wif" {
  for_each           = local.spend_reporter_principals
  service_account_id = google_service_account.spend_reporter.name
  role               = "roles/iam.workloadIdentityUser"
  member             = each.value
}

# The binding was a single resource before #7970; the public repo's keeps its object.
moved {
  from = google_service_account_iam_member.spend_reporter_wif
  to   = google_service_account_iam_member.spend_reporter_wif["alethialabs-io/alethialabs"]
}

# Billing Account Viewer: `billing.accounts.get` (is it open?) and `billing.budgets.get/list`. It also
# reads the account's cost views, which is the point of the role. No write of any kind.
resource "google_billing_account_iam_member" "spend_reporter_viewer" {
  billing_account_id = var.billing_account_id
  role               = "roles/billing.viewer"
  member             = "serviceAccount:${google_service_account.spend_reporter.email}"
}

# The report's own pull subscription. Messages are NOT acknowledged by the report — they age out
# at the retention below, so each week's pull sees the last seven days of notifications and can
# estimate the 7-day spend from the earliest and latest `costAmount`. Never expires: a weekly
# reader is "inactive" for six days at a time, and the 31-day default would delete it after a month
# of missed runs, silently.
resource "google_pubsub_subscription" "spend_reporter" {
  name    = "alethia-spend-reporter"
  project = var.project_id
  topic   = google_pubsub_topic.e2e_budget.id

  ack_deadline_seconds       = 600
  message_retention_duration = "604800s"

  expiration_policy {
    ttl = ""
  }
}

resource "google_pubsub_subscription_iam_member" "spend_reporter_subscriber" {
  project      = var.project_id
  subscription = google_pubsub_subscription.spend_reporter.name
  role         = "roles/pubsub.subscriber"
  member       = "serviceAccount:${google_service_account.spend_reporter.email}"
}
