# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The RESOURCE-GROUP-SCOPED e2e identity (opt-in: rg_scope_enabled). It proves the connector's
# resource-group scope the only way that is proof: a deploy and a destroy run as an identity that
# holds the Alethia Provisioner role on ONE resource group and nothing that writes above it. The
# nightly's own identity (main.tf, roles.tf) is subscription-wide, so a run under it cannot show that
# a deploy stays inside a group — an outside create would simply succeed.
#
# The role is built from infra/connector/azure/permissions.json, the same source the customer setup
# script and module are generated from: the same actions, the same resource-group subtractions, the
# same ABAC condition on role-assignment writes, and the same read-only catalog role on the
# subscription. A drift between what customers get and what this leg proves is therefore impossible
# by construction rather than checked after the fact.
#
# Wiring (maintainer, after `tofu apply` with rg_scope_enabled = true): set the repo Actions VARIABLES
# E2E_AZURE_RG_CLIENT_ID (output e2e_rg_scope_client_id) and E2E_AZURE_RG_NAME (output
# e2e_rg_scope_resource_group). A dispatch of e2e-nightly with azure_scope = resource_group then runs
# under it; until both are set that dispatch green-skips with a notice.

locals {
  connector_permissions = jsondecode(file("${path.module}/../connector/azure/permissions.json"))

  rg_scope_group_name = "${var.name_prefix}-rgscope"
  rg_scope_group_id   = one(azurerm_resource_group.rg_scope[*].id)

  rg_scope_assignable_role_ids = join(", ", [for r in local.connector_permissions.assignableRoles : r.id])
}

resource "azurerm_resource_group" "rg_scope" {
  count    = var.rg_scope_enabled ? 1 : 0
  name     = local.rg_scope_group_name
  location = var.location
}

resource "azuread_application" "rg_scope" {
  count        = var.rg_scope_enabled ? 1 : 0
  display_name = "${var.name_prefix}-rgscope"
  description  = "Alethia e2e: the connector's resource-group scope. Holds the Alethia Provisioner role on ONE resource group only. Federated to GitHub OIDC (ref-bound). See infra/azure-e2e/rg-scope.tf."
  owners       = var.entra_owner_object_ids
}

resource "azuread_service_principal" "rg_scope" {
  count                        = var.rg_scope_enabled ? 1 : 0
  client_id                    = one(azuread_application.rg_scope[*].client_id)
  app_role_assignment_required = false
  owners                       = var.entra_owner_object_ids
}

# The same exact GitHub subjects the subscription-wide e2e identity trusts (main.tf).
resource "azuread_application_federated_identity_credential" "rg_scope_github" {
  for_each = var.rg_scope_enabled ? local.federated_subjects : {}

  application_id = one(azuread_application.rg_scope[*].id)
  display_name   = "gh-oidc-${each.key}"
  description    = "GitHub Actions OIDC — ${each.value}"
  audiences      = [local.token_audience]
  issuer         = local.github_oidc_issuer
  subject        = each.value
}

# The connector's Provisioner role, group-scoped exactly as the setup script makes it.
resource "azurerm_role_definition" "rg_scope_provisioner" {
  count       = var.rg_scope_enabled ? 1 : 0
  name        = "${local.connector_permissions.roleName} - ${local.rg_scope_group_name} (${substr(var.subscription_id, 0, 8)})"
  scope       = local.rg_scope_group_id
  description = "${local.connector_permissions.description} (${local.connector_permissions.versionMarker}=${local.connector_permissions.version})"

  permissions {
    actions          = flatten([for g in local.connector_permissions.actions : g.actions])
    not_actions      = concat(local.connector_permissions.notActions, local.connector_permissions.resourceGroupScope.notActions)
    data_actions     = local.connector_permissions.dataActions
    not_data_actions = local.connector_permissions.notDataActions
  }

  assignable_scopes = [local.rg_scope_group_id]
}

resource "azurerm_role_assignment" "rg_scope_provisioner" {
  count              = var.rg_scope_enabled ? 1 : 0
  scope              = local.rg_scope_group_id
  role_definition_id = one(azurerm_role_definition.rg_scope_provisioner[*].role_definition_resource_id)
  principal_id       = one(azuread_service_principal.rg_scope[*].object_id)
  principal_type     = "ServicePrincipal"

  condition_version = "2.0"
  condition         = "((!(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})) OR (@Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${local.rg_scope_assignable_role_ids}})) AND ((!(ActionMatches{'Microsoft.Authorization/roleAssignments/delete'})) OR (@Resource[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${local.rg_scope_assignable_role_ids}}))"
}

# The read-only catalog role on the subscription — the one subscription grant the scope has.
resource "azurerm_role_definition" "rg_scope_catalog_reader" {
  count       = var.rg_scope_enabled ? 1 : 0
  name        = "${local.connector_permissions.resourceGroupScope.catalogReaderName} (e2e ${substr(var.subscription_id, 0, 8)})"
  scope       = local.subscription_scope
  description = local.connector_permissions.resourceGroupScope.catalogReaderDescription

  permissions {
    actions = [for c in local.connector_permissions.resourceGroupScope.catalogReads : c.action]
  }

  assignable_scopes = [local.subscription_scope]
}

resource "azurerm_role_assignment" "rg_scope_catalog_reader" {
  count              = var.rg_scope_enabled ? 1 : 0
  scope              = local.subscription_scope
  role_definition_id = one(azurerm_role_definition.rg_scope_catalog_reader[*].role_definition_resource_id)
  principal_id       = one(azuread_service_principal.rg_scope[*].object_id)
  principal_type     = "ServicePrincipal"
}

# AKS self-admin for the clusters this identity creates, as for the subscription-wide identity.
resource "azuread_group_member" "rg_scope_sp" {
  count            = var.rg_scope_enabled ? 1 : 0
  group_object_id  = azuread_group.aks_admins.object_id
  member_object_id = one(azuread_service_principal.rg_scope[*].object_id)
}

output "e2e_rg_scope_client_id" {
  description = "Set as the repo Actions VARIABLE E2E_AZURE_RG_CLIENT_ID: the identity an e2e-nightly dispatch with azure_scope = resource_group runs as. Null until rg_scope_enabled."
  value       = one(azuread_application.rg_scope[*].client_id)
}

output "e2e_rg_scope_resource_group" {
  description = "Set as the repo Actions VARIABLE E2E_AZURE_RG_NAME: the one group that identity may write."
  value       = one(azurerm_resource_group.rg_scope[*].name)
}
