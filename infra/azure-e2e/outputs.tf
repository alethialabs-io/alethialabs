# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

output "e2e_azure_client_id" {
  description = "Set as the repo Actions VARIABLE E2E_AZURE_CLIENT_ID (the ARM_CLIENT_ID the azure nightly federates into). Its presence gates the azure path of e2e-nightly.yml."
  value       = azuread_application.e2e.client_id
}

output "e2e_azure_tenant_id" {
  description = "Set as the repo Actions VARIABLE E2E_AZURE_TENANT_ID (ARM_TENANT_ID)."
  value       = data.azuread_client_config.current.tenant_id
}

output "e2e_azure_subscription_id" {
  description = "Set as the repo Actions VARIABLE E2E_AZURE_SUBSCRIPTION_ID (ARM_SUBSCRIPTION_ID) — the dedicated e2e subscription."
  value       = var.subscription_id
}

output "aks_admin_group_object_id" {
  description = "The Entra admin group OBJECT ID. Wire it into the azure nightly cluster JSON (VARIABLE ALETHIA_E2E_AZURE_ADMIN_GROUP_OBJECT_ID, or in ALETHIA_E2E_CLUSTER_JSON) so the runner's AAD token — a member of this group — is authorized as AKS cluster-admin at create time (BYOC A2.2 self-admin)."
  value       = azuread_group.aks_admins.object_id
}

output "e2e_service_principal_object_id" {
  description = "The e2e service principal's object id (a member of the admin group; the principal the subscription role assignments target)."
  value       = azuread_service_principal.e2e.object_id
}

output "e2e_budget_action_group_id" {
  description = "The monitor action group the e2e budget alerts publish to (hang a kill-switch here later)."
  value       = azurerm_monitor_action_group.e2e_budget.id
}

# ── E2E assertion broker trust (#4226) ────────────────────────────────────────
output "e2e_broker_credential_id" {
  description = "The federated identity credential trusting the E2E assertion broker, or null while e2e_broker_issuer_url is unset. A broker assertion is exchanged for the SAME application (e2e_azure_client_id)."
  value       = one(azuread_application_federated_identity_credential.e2e_broker[*].credential_id)
}

# ── Weekly spend report ───────────────────────────────────────────────────────
output "spend_reporter_client_id" {
  description = "Set as the repo Actions VARIABLE SPEND_AZURE_CLIENT_ID (the Cost Management Reader application spend-report.yml federates into). Tenant + subscription reuse E2E_AZURE_TENANT_ID / E2E_AZURE_SUBSCRIPTION_ID."
  value       = azuread_application.spend_reporter.client_id
}

# ── Keyless MySQL server identity (#8799) ─────────────────────────────────────
output "mysql_server_identity_id" {
  description = "Resource id of the standing MySQL server identity. Set it as the repo Actions VARIABLE E2E_KEYLESS_DB_AZURE_MYSQL_SERVER_IDENTITY; a keyless azure·mysql run attaches it to the server through the template's mysql_server_identity_id. Useful only after a tenant admin grants it Directory Readers."
  value       = azurerm_user_assigned_identity.mysql_server.id
}

output "mysql_server_identity_principal_id" {
  description = "Object (principal) id of the standing MySQL server identity — the principal a tenant admin grants the Entra Directory Readers role to, once."
  value       = azurerm_user_assigned_identity.mysql_server.principal_id
}

output "mysql_server_identity_client_id" {
  description = "Client id of the standing MySQL server identity."
  value       = azurerm_user_assigned_identity.mysql_server.client_id
}
