# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Proof that the resource-group-scoped e2e identity (rg-scope.tf) is the CUSTOMER's role, scoped the
# customer's way: built from infra/connector/azure/permissions.json, assignable and assigned on one
# group only, subtracting what the setup subtracts — and that nothing is planned while it is off.
#
# Providers are mocked, so this needs no credentials. Run with `tofu init -backend=false && tofu test`.

mock_provider "azurerm" {
  mock_data "azurerm_subscription" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000" }
  }
  mock_resource "azurerm_resource_group" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000000/resourceGroups/alethia-e2e-rgscope" }
  }
  mock_resource "azurerm_role_definition" {
    defaults = { role_definition_resource_id = "/subscriptions/00000000-0000-0000-0000-000000000000/providers/Microsoft.Authorization/roleDefinitions/88888888-8888-8888-8888-888888888888" }
  }
}
mock_provider "azuread" {
  mock_data "azuread_client_config" {
    defaults = {
      object_id = "11111111-1111-1111-1111-111111111111"
      tenant_id = "22222222-2222-2222-2222-222222222222"
    }
  }
  mock_resource "azuread_application" {
    defaults = { id = "/applications/33333333-3333-3333-3333-333333333333", client_id = "44444444-4444-4444-4444-444444444444" }
  }
  mock_resource "azuread_service_principal" {
    defaults = { object_id = "55555555-5555-5555-5555-555555555555" }
  }
  mock_resource "azuread_group" {
    defaults = { object_id = "66666666-6666-6666-6666-666666666666", id = "/groups/66666666-6666-6666-6666-666666666666" }
  }
}

variables {
  subscription_id         = "00000000-0000-0000-0000-000000000000"
  e2e_budget_alert_emails = []
  entra_owner_object_ids  = ["77777777-7777-7777-7777-777777777777"]
  e2e_github_environment  = ""
}

run "off_plans_nothing" {
  command = plan

  assert {
    condition     = length(azuread_application.rg_scope) == 0 && length(azurerm_role_assignment.rg_scope_provisioner) == 0
    error_message = "With rg_scope_enabled unset, no resource-group-scoped identity may be planned."
  }
}

run "on_is_the_customer_role_on_one_group" {
  command = plan
  variables {
    rg_scope_enabled = true
  }

  assert {
    condition     = azurerm_role_assignment.rg_scope_provisioner[0].scope == azurerm_resource_group.rg_scope[0].id
    error_message = "The Provisioner role must be assigned on the one group, nothing wider."
  }

  assert {
    condition     = length(azurerm_role_definition.rg_scope_provisioner[0].assignable_scopes) == 1 && tolist(azurerm_role_definition.rg_scope_provisioner[0].assignable_scopes)[0] == azurerm_resource_group.rg_scope[0].id
    error_message = "The role's only assignable scope must be the group."
  }

  assert {
    condition = alltrue([
      contains(azurerm_role_definition.rg_scope_provisioner[0].permissions[0].not_actions, "Microsoft.Resources/subscriptions/resourceGroups/delete"),
      contains(azurerm_role_definition.rg_scope_provisioner[0].permissions[0].actions, "Microsoft.ContainerService/managedClusters/*"),
    ])
    error_message = "The role must be the connector's set with the group subtractions (from permissions.json)."
  }

  assert {
    condition     = alltrue([for a in azurerm_role_definition.rg_scope_catalog_reader[0].permissions[0].actions : endswith(a, "/read")])
    error_message = "The one subscription grant must be read-only."
  }
}
