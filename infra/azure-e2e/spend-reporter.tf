# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# ── The weekly spend report's Azure identity ───────────────────────────────────────────────────
# A SEPARATE application, not a grant on the e2e SP, and the reason is that SP's reach. The e2e SP
# holds Contributor + User Access Administrator on this subscription (roles.tf) — escalation-capable
# by design, so it can provision a whole AKS estate. Contributor already carries Cost Management
# reads, so the cheapest change would have been to federate the report into it; that would hand a
# weekly read-only email job a token that can grant Owner. This application holds ONE built-in role,
# Cost Management Reader, on the same subscription and nothing else.
#
# TRUST: one federated credential per repo in var.spend_reporter_github_repos, each the spend-report
# ENVIRONMENT subject of that repo (the #7970 cutover: the public repo and alethialabs-io/ops, until
# the second apply drops the public one). The environment is restricted to `main` in each repo, and it
# is the only subject the report job presents. The e2e SP's own credentials (main.tf) are untouched.

locals {
  spend_reporter_subjects = { for r in var.spend_reporter_github_repos : r => "repo:${r}:environment:${var.spend_reporter_github_environment}" }
}

resource "azuread_application" "spend_reporter" {
  display_name = "${var.name_prefix}-spend-reporter"
  description  = "Alethia weekly spend report (spend-report.yml): Cost Management Reader on the e2e subscription, nothing else. Federated to GitHub OIDC (spend-report environment). See infra/azure-e2e/spend-reporter.tf."
  owners       = [data.azuread_client_config.current.object_id]
}

resource "azuread_service_principal" "spend_reporter" {
  client_id                    = azuread_application.spend_reporter.client_id
  app_role_assignment_required = false
  owners                       = [data.azuread_client_config.current.object_id]
}

resource "azuread_application_federated_identity_credential" "spend_reporter" {
  for_each       = local.spend_reporter_subjects
  application_id = azuread_application.spend_reporter.id
  # The public repo's credential keeps its original name (a rename replaces it); every other repo's
  # is suffixed with its repo name, ids stripped (alethialabs-io@1/ops@2 -> gh-oidc-spend-report-ops).
  display_name = each.key == "alethialabs-io/alethialabs" ? "gh-oidc-spend-report" : "gh-oidc-spend-report-${split("@", split("/", each.key)[1])[0]}"
  description  = "GitHub Actions OIDC — ${each.value}"
  audiences    = [local.token_audience]
  issuer       = local.github_oidc_issuer
  subject      = each.value
}

# The credential was a single resource before #7970; the public repo's keeps its object.
moved {
  from = azuread_application_federated_identity_credential.spend_reporter
  to   = azuread_application_federated_identity_credential.spend_reporter["alethialabs-io/alethialabs"]
}

# Read cost data and budgets; no write, no role assignment, no resource reads beyond cost. Same
# scope as every assignment in roles.tf: the subscription, nothing wider.
resource "azurerm_role_assignment" "spend_reporter_cost_reader" {
  scope                = local.subscription_scope
  role_definition_name = "Cost Management Reader"
  principal_id         = azuread_service_principal.spend_reporter.object_id
  principal_type       = "ServicePrincipal"
}
