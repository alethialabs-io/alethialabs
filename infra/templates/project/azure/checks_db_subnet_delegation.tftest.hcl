# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The dedicated database subnet's delegation follows the database engine (#1450).
#
# It was hard-coded to Microsoft.DBforPostgreSQL/flexibleServers, so every MySQL database on Azure
# failed its create with "VnetSubnetMissingDelegation … Microsoft.DBforMySQL/flexibleServers" (the
# keyless azure·mysql e2e, run 47323816694). Postgres must keep the exact delegation it always had,
# or every existing Postgres subnet would plan a change.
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
}

mock_provider "azuread" {}
mock_provider "random" {}

variables {
  subscription_id = "00000000-0000-0000-0000-000000000001"
  location        = "swedencentral"
  environment     = "prod"
  project_name    = "alethia"
  provision_aks   = false
}

# The default engine. The delegation must be byte-identical to what shipped before #1450.
run "postgres_subnet_keeps_the_postgres_delegation" {
  command = plan

  assert {
    condition     = module.vnet[0].database_subnet_delegation == "Microsoft.DBforPostgreSQL/flexibleServers"
    error_message = "A postgres database subnet must stay delegated to Microsoft.DBforPostgreSQL/flexibleServers, got ${module.vnet[0].database_subnet_delegation}."
  }
}

# THE case from run 47323816694.
run "mysql_subnet_is_delegated_to_mysql" {
  command = plan

  variables {
    azure_db_engine = "mysql"
  }

  assert {
    condition     = module.vnet[0].database_subnet_delegation == "Microsoft.DBforMySQL/flexibleServers"
    error_message = "A mysql database subnet must be delegated to Microsoft.DBforMySQL/flexibleServers, got ${module.vnet[0].database_subnet_delegation}."
  }
}
