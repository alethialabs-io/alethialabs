# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Resource-group scope — deploying through a connection whose role is assigned on ONE resource group.
#
# The subscription mode (the default) is unchanged: the template creates `rg-<project>-<environment>`
# and owns it. The resource-group mode exists for the customers that mode cannot serve: an enterprise
# team that holds Owner or User Access Administrator on a resource group and nothing above it, and a
# subscription several teams (or companies) share, where a vendor identity with subscription-wide
# create/delete over clusters and key vaults is not acceptable. It is the scope Azure's own landing
# zone guidance gives an application team, and the one HCP Terraform, Spacelift and Pulumi document
# for their Azure identities: the customer picks the scope, the vendor asks for no more.
#
# In this mode, set by var.existing_resource_group_name (the runner fills it from the connection,
# never from the design):
#
#   - The project deploys into that group. It is read, never created, changed or deleted, so a
#     destroy removes the project's resources and leaves the group as it found it.
#   - Nothing is created at subscription scope. The two things the template used to do there are
#     turned off in main.tf: resource-provider registration (a subscription action, done up front by
#     the connector setup instead) and Key Vault soft-delete recovery/purge (which lives at
#     /subscriptions/<id>/providers/Microsoft.KeyVault/locations/<region>/deletedVaults).
#   - AKS still gets its node resource group (`MC_…`, derived in checks_naming.tf from the group
#     actually in use). The AKS resource provider creates that group with its own first-party
#     identity when it creates the cluster, so the connection needs no right to create resource
#     groups, and the group is the cluster's to manage, not ours. That is what the AKS FAQ documents
#     (the node resource group is created by AKS, must be new, and cannot be pre-created or placed
#     inside another group); no Microsoft page states the RG-only caller case outright, so it is
#     proven by running a deploy with ONLY the group-scoped role, not assumed.
#   - Anything the design names OUTSIDE the group — an existing VNet, an adopted identity, a Log
#     Analytics workspace — is refused at plan, below, with what to do about it: the connection's
#     role does not reach it, and the apply would otherwise fail on a 403 half way through.
#
# The preconditions sit on the data source that reads the group, so they run at PLAN, before
# anything is created, and only in this mode.

locals {
  resource_group_scoped = var.existing_resource_group_name != ""

  # The group every resource in this template is created in, whichever mode is in use. Both
  # expressions reference the resource, not a variable, so the dependency on the group (create it
  # first, delete it last) is kept in the subscription mode.
  resource_group_name = local.resource_group_scoped ? one(data.azurerm_resource_group.scope[*].name) : one(azurerm_resource_group.main[*].name)
  resource_group_id   = local.resource_group_scoped ? one(data.azurerm_resource_group.scope[*].id) : one(azurerm_resource_group.main[*].id)

  # The resource group segment of an ARM id (`/subscriptions/<s>/resourceGroups/<rg>/…`), lowercased
  # because ARM compares resource group names case-insensitively. "" for an empty or malformed id.
  scope_rg_lower = lower(var.existing_resource_group_name)
  scope_outside_refs = {
    for k, rg in {
      "the existing VNet (vnet_id)"                                                      = var.provision_vnet ? "" : try(split("/", var.vnet_id)[4], "")
      "the adopted external-secrets identity (external_secrets_identity_resource_group)" = var.external_secrets_identity_name == "" ? "" : var.external_secrets_identity_resource_group
      "the MySQL server identity (mysql_server_identity_id)"                             = try(split("/", var.mysql_server_identity_id)[4], "")
      "the database Log Analytics workspace (azure_db_log_workspace_id)"                 = try(split("/", var.azure_db_log_workspace_id)[4], "")
      "the cache Log Analytics workspace (azure_cache_log_workspace_id)"                 = try(split("/", var.azure_cache_log_workspace_id)[4], "")
    } : k => rg if rg != "" && lower(rg) != local.scope_rg_lower
  }
}

data "azurerm_resource_group" "scope" {
  count = local.resource_group_scoped ? 1 : 0
  name  = var.existing_resource_group_name

  lifecycle {
    precondition {
      condition     = length(local.scope_outside_refs) == 0
      error_message = "SCOPE-001: this Azure connection is scoped to the resource group '${var.existing_resource_group_name}', and the design uses ${join(", ", [for k, rg in local.scope_outside_refs : "${k} in resource group '${rg}'"])}. The connection's role does not reach another resource group, so the apply would fail part way. Move it into '${var.existing_resource_group_name}', let Alethia create it, or connect this subscription with the subscription scope."
    }
  }
}
