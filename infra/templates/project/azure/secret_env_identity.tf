# SPDX-FileCopyrightText: 2027 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Secret environment variables (#10684): the read grant of a service's OWN identity on its OWN secrets
# in the environment's Key Vault.
#
# The console writes each value, keyless, straight into this vault under a name the database computes
# (`alethia-<environment id>-<md5(service)>-<md5(VARIABLE)>`, apps/console/lib/db/schema/service-secret-env.ts).
# The value never passes through tofu, its state or a plan. This file adds only the read side: a
# "Key Vault Secrets User" assignment scoped to ONE secret for the service's managed identity
# (bucket_identity.tf), per secret listed in var.secret_env_bindings. The vault uses RBAC
# (modules/key-vault, rbac_authorization_enabled), which accepts a single secret as a role scope
# (https://learn.microsoft.com/azure/key-vault/general/rbac-guide#secret-scope-role-assignment).
# External Secrets reads through a namespaced SecretStore that authenticates as the service's own
# ServiceAccount (packages/core/manifests/secret_env.go), never through the vault-wide shared store.
#
# ORDER: a role assignment scoped to a secret needs the secret to exist. The console writes the value
# first and only then adds the variable's reference to the design, so any secret listed here already
# exists when the plan runs.
#
# Conditional by construction: nothing exists unless var.secret_env_bindings lists a service.

locals {
  secret_env_pairs = {
    for p in flatten([
      for svc, s in var.secret_env_bindings : [for name in s.secrets : { service = svc, name = name }]
    ]) : "${p.service}/${p.name}" => p
  }
}

resource "azurerm_role_assignment" "secret_env" {
  for_each = local.secret_env_pairs

  scope                = "${module.key_vault.vault_id}/secrets/${each.value.name}"
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.bucket_identity[each.value.service].principal_id
  principal_type       = "ServicePrincipal"
}
