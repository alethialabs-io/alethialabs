# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only

# Binding credentials (#10683, service ledger D5).
#
# A service bound to the database or the cache reads its credentials from an in-cluster Secret that an
# ExternalSecret materializes from this project's Key Vault through the azurekv ClusterSecretStore
# (external-secrets' own workload identity, "Key Vault Secrets User" on this vault only —
# workload-identity.tf). Before this file nothing wrote those credentials to the vault, so the
# renderer referenced a Secret no ExternalSecret could ever fill.
#
# Each secret is JSON with `username` and `password` — the two properties every cloud's binding
# secret carries (packages/core/manifests/externalsecret.go, facetProperty) — so the connection
# string is composed in the cluster by the ExternalSecret's template, and no credential is ever an
# output, a log line or a file in the apps repository. The outputs below are secret NAMES only.
#
# The values already live in this template's state (random_password in the modules); the vault copy
# adds no new exposure beyond the vault, whose reads are RBAC-scoped and audited. A database marked
# iam_auth is still given its secret: the keyless binding never reads it (the renderer skips the
# ExternalSecret for a keyless target), and the bootstrap path keeps one source of the admin login.
#
# depends_on module.key_vault: the vault is RBAC-authorized and the provisioner's "Key Vault Secrets
# Officer" assignment lives in that module; without the edge the write races the assignment and 403s.

resource "azurerm_key_vault_secret" "binding_database_credentials" {
  count = var.create_azure_db ? 1 : 0

  name         = "alethia-binding-database"
  content_type = "application/json"
  key_vault_id = module.key_vault.vault_id
  value = jsonencode({
    username = try(module.azure_db[0].admin_username, null) != null ? module.azure_db[0].admin_username : ""
    password = try(module.azure_db[0].admin_password, null) != null ? module.azure_db[0].admin_password : ""
  })

  depends_on = [module.key_vault]

  tags = local.azure_default_tags
}

resource "azurerm_key_vault_secret" "binding_cache_credentials" {
  count = var.create_azure_cache ? 1 : 0

  name         = "alethia-binding-cache"
  content_type = "application/json"
  key_vault_id = module.key_vault.vault_id
  # Azure Managed Redis authenticates an access key as the password of the `default` user.
  value = jsonencode({
    username = "default"
    password = try(module.azure_cache[0].primary_access_key, null) != null ? module.azure_cache[0].primary_access_key : ""
  })

  depends_on = [module.key_vault]

  tags = local.azure_default_tags
}

output "azure_db_credentials_secret_name" {
  description = "Key Vault secret NAME (not the value) holding the database's binding credentials as JSON {username, password} — the ExternalSecret remoteRef key for a service bound to the database (#10683)"
  value       = one(azurerm_key_vault_secret.binding_database_credentials[*].name)
}

output "azure_cache_credentials_secret_name" {
  description = "Key Vault secret NAME (not the value) holding the cache's binding credentials as JSON {username, password} — the ExternalSecret remoteRef key for a service bound to the cache (#10683)"
  value       = one(azurerm_key_vault_secret.binding_cache_credentials[*].name)
}

output "azure_cache_port" {
  description = "The cache's port. Azure Managed Redis serves TLS only, on a single port (10000), so a binding must not assume 6379"
  value       = try(module.azure_cache[0].port, null) != null ? tostring(module.azure_cache[0].port) : null
}
