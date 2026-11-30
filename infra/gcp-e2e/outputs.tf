# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

output "e2e_gcp_wif_provider" {
  description = "Full WIF provider resource name. Set as the repo Actions VARIABLE E2E_GCP_WIF_PROVIDER — google-github-actions/auth uses it as `workload_identity_provider` to enable the GCP T2 nightly (e2e-nightly.yml gates on it)."
  value       = google_iam_workload_identity_pool_provider.e2e.name
}

output "e2e_gcp_sa_email" {
  description = "The e2e provisioner service account email. Set as the repo Actions VARIABLE E2E_GCP_SA_EMAIL — e2e-nightly.yml reads exactly `vars.E2E_GCP_SA_EMAIL` and passes it to google-github-actions/auth as `service_account`. Both this AND the E2E_GCP_WIF_PROVIDER gate var must be set: the gate only checks the provider var, so setting that one alone enables the leg and then fails it with an empty service_account. See docs/testing/e2e-nightly-enablement.md."
  value       = google_service_account.e2e.email
}

output "e2e_gcp_budget_topic" {
  description = "Pub/Sub topic the e2e GCP Budget alerts publish to (hang a kill-switch here later)."
  value       = google_pubsub_topic.e2e_budget.id
}

output "e2e_gcp_project_number" {
  description = "The dedicated e2e project's number (the budget filter + WIF principal anchor)."
  value       = data.google_project.this.number
}

output "e2e_gcp_external_dns_sa_email" {
  description = "Standing external-dns identity the project template adopts via external_dns_service_account_email. Without it external-dns cannot list Cloud DNS zones and crash-loops on 403 while ArgoCD reports Synced (#2811)."
  value       = google_service_account.e2e_external_dns.email
}

output "e2e_gcp_keyless_app_db_sa_email" {
  description = "Standing app->Cloud SQL identity the keyless-db rider adopts via cloud_sql_app_service_account_email. Set it as the repo variable E2E_KEYLESS_DB_GCP_APP_SA; unset, a gcp keyless run is refused before spend."
  value       = google_service_account.e2e_app_db.email
}

# ── E2E assertion broker trust (#4226) ────────────────────────────────────────
output "e2e_broker_gcp_wif_audience" {
  description = "The STS `audience` a broker-assertion exchange must name — the broker provider's full resource name — or null while e2e_broker_issuer_url is unset. Distinct from the JWT `aud` (alethia-gcp-wif), which is what allowed_audiences pins."
  value       = one([for p in google_iam_workload_identity_pool_provider.e2e_broker : "//iam.googleapis.com/${p.name}"])
}

# ── Weekly spend report ───────────────────────────────────────────────────────
output "spend_reporter_wif_provider" {
  description = "Set as the repo Actions VARIABLE SPEND_GCP_WIF_PROVIDER in every repo that runs spend-report.yml. The spend report's own provider (spend-reporter.tf), not the e2e one."
  value       = google_iam_workload_identity_pool_provider.spend_reporter.name
}

output "spend_reporter_sa_email" {
  description = "Set as the repo Actions VARIABLE SPEND_GCP_SA_EMAIL. spend-report.yml federates through SPEND_GCP_WIF_PROVIDER (falling back to E2E_GCP_WIF_PROVIDER in the public repo) and impersonates this SA."
  value       = google_service_account.spend_reporter.email
}

output "spend_reporter_subscription" {
  description = "Set as the repo Actions VARIABLE SPEND_GCP_BUDGET_SUBSCRIPTION (projects/<p>/subscriptions/<s>) — where the report reads budget notifications."
  value       = google_pubsub_subscription.spend_reporter.id
}
