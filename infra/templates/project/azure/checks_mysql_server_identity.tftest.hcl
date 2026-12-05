# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The MySQL server's Entra lookup identity can be a STANDING, pre-granted identity (#8799).
#
# CREATE AADUSER fails with ERROR 9127 unless the identity attached to the MySQL SERVER holds Entra
# Directory Readers (run 47393296608). Granting that is tenant-wide, so mysql_server_identity_id lets
# an operator attach an identity a tenant admin has already granted. These runs pin the three claims
# the variable makes:
#   - set: the standing identity is the server's lookup identity, and the per-deploy db_admin is
#     STILL the administrator (login + object id) — the standing identity never becomes admin;
#   - unset: db_admin is both, exactly as before;
#   - a value that is not a user-assigned identity resource id is refused at plan.
#
# Providers are mocked and provision_aks is off, so this needs no credentials and runs on any PR.

mock_provider "azurerm" {
  mock_data "azurerm_client_config" {
    defaults = {
      tenant_id       = "00000000-0000-0000-0000-0000000000aa"
      subscription_id = "00000000-0000-0000-0000-000000000001"
      client_id       = "00000000-0000-0000-0000-0000000000bb"
      object_id       = "00000000-0000-0000-0000-0000000000cc"
    }
  }

  mock_resource "azurerm_resource_group" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock" }
  }
  mock_resource "azurerm_virtual_network" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.Network/virtualNetworks/mock" }
  }
  mock_resource "azurerm_subnet" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.Network/virtualNetworks/mock/subnets/mock" }
  }
  mock_resource "azurerm_network_security_group" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.Network/networkSecurityGroups/mock" }
  }
  mock_resource "azurerm_route_table" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.Network/routeTables/mock" }
  }
  mock_resource "azurerm_key_vault" {
    defaults = {
      id        = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.KeyVault/vaults/mock"
      vault_uri = "https://mock.vault.azure.net/"
    }
  }
  mock_resource "azurerm_private_dns_zone" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.Network/privateDnsZones/mock" }
  }
  mock_resource "azurerm_mysql_flexible_server" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.DBforMySQL/flexibleServers/mock" }
  }
  # The per-deploy db_admin identity. Every mocked user-assigned identity gets these values; only
  # db_admin exists with provision_aks off and engine=mysql.
  mock_resource "azurerm_user_assigned_identity" {
    defaults = {
      id           = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.ManagedIdentity/userAssignedIdentities/per-deploy-dbadmin"
      principal_id = "00000000-0000-0000-0000-0000000000dd"
      client_id    = "00000000-0000-0000-0000-0000000000ee"
    }
  }
}

mock_provider "azuread" {}
mock_provider "random" {}

variables {
  subscription_id   = "00000000-0000-0000-0000-000000000001"
  location          = "swedencentral"
  environment       = "prod"
  project_name      = "alethia"
  provision_aks     = false
  create_azure_db   = true
  azure_db_engine   = "mysql"
  azure_db_iam_auth = true
  # MySQL rejects the Postgres default version and SKU family.
  azure_db_engine_version = "8.0.21"
  azure_db_sku_name       = "B_Standard_B1ms"
}

run "unset_db_admin_is_server_identity_and_admin" {
  command = plan

  assert {
    condition     = azurerm_mysql_flexible_server_active_directory_administrator.db_admin[0].identity_id == azurerm_user_assigned_identity.db_admin[0].id
    error_message = "With mysql_server_identity_id unset, the per-deploy db_admin identity must stay the MySQL server's Entra identity."
  }
  assert {
    condition     = azurerm_mysql_flexible_server_active_directory_administrator.db_admin[0].object_id == azurerm_user_assigned_identity.db_admin[0].principal_id
    error_message = "db_admin must be the MySQL Entra administrator."
  }
}

run "set_standing_identity_is_server_identity_db_admin_stays_admin" {
  command = plan

  variables {
    mysql_server_identity_id = "/subscriptions/00000000-0000-0000-0000-000000000002/resourceGroups/alethia-e2e-meta/providers/Microsoft.ManagedIdentity/userAssignedIdentities/alethia-e2e-mysql-server-id"
  }

  assert {
    condition     = azurerm_mysql_flexible_server_active_directory_administrator.db_admin[0].identity_id == var.mysql_server_identity_id
    error_message = "With mysql_server_identity_id set, the standing identity must be the MySQL server's Entra lookup identity."
  }
  assert {
    condition     = azurerm_mysql_flexible_server_active_directory_administrator.db_admin[0].object_id == azurerm_user_assigned_identity.db_admin[0].principal_id
    error_message = "The standing identity must never become the administrator: db_admin stays the MySQL Entra administrator."
  }
  assert {
    condition     = azurerm_mysql_flexible_server_active_directory_administrator.db_admin[0].login == azurerm_user_assigned_identity.db_admin[0].name
    error_message = "The administrator login must stay db_admin's name."
  }
}

run "malformed_identity_id_is_refused" {
  command = plan

  variables {
    mysql_server_identity_id = "alethia-e2e-mysql-server-id"
  }

  expect_failures = [var.mysql_server_identity_id]
}
