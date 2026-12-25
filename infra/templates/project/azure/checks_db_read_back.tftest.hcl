# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The azure-db module states what Azure reads back, so the plan right after an apply is empty.
#
# Azure max-config run 51678444724 deployed cleanly and then planned three in-place changes here:
#   · the PostgreSQL server: `authentication.tenant_id = <tenant> -> null` — Azure records the Entra
#     tenant, and azurerm 5.16.0 declares the attribute optional but NOT computed;
#   · the private DNS zone and its VNet link: `+ alethia:e2e-run`, `+ alethia:project-id`,
#     `+ alethia:environment-id` — Private DNS drops a tag key holding ':'.
#
# These runs drive modules/azure-db with mocked providers, so they need no credentials. What a real
# server reads back is observed only by the azure e2e idempotency leg.

mock_provider "azurerm" {
  mock_data "azurerm_client_config" {
    defaults = { tenant_id = "11111111-2222-3333-4444-555555555555" }
  }
  mock_resource "azurerm_private_dns_zone" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.Network/privateDnsZones/mock.private.database.azure.com" }
  }
  mock_resource "azurerm_mysql_flexible_server" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.DBforMySQL/flexibleServers/mock" }
  }
  mock_resource "azurerm_postgresql_flexible_server" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.DBforPostgreSQL/flexibleServers/mock" }
  }
}
mock_provider "random" {}

variables {
  location            = "spaincentral"
  environment         = "prod"
  project_name        = "alethia"
  resource_group_name = "rg-alethia-prod"
  subnet_id           = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.Network/virtualNetworks/mock/subnets/db"
  tags = {
    "Service"                = "alethia"
    "alethia:e2e-run"        = "e2e-1"
    "alethia:project-id"     = "e2e-1"
    "alethia:environment-id" = "00000000-0000-0000-0000-00000000000e"
  }
}

run "postgres_entra_auth_states_the_tenant" {
  command = plan
  module {
    source = "./modules/azure-db"
  }

  variables {
    engine   = "postgres"
    iam_auth = true
  }

  assert {
    condition     = azurerm_postgresql_flexible_server.this[0].authentication[0].tenant_id == "11111111-2222-3333-4444-555555555555"
    error_message = "With Entra auth on, the server must state the deploying identity's tenant; left unset it plans 'tenant_id -> null' after every apply."
  }
}

run "postgres_private_dns_sends_only_the_tags_azure_keeps" {
  command = plan
  module {
    source = "./modules/azure-db"
  }

  variables {
    engine = "postgres"
  }

  assert {
    condition     = alltrue([for k in keys(azurerm_private_dns_zone.postgres[0].tags) : !strcontains(k, ":")])
    error_message = "The private DNS zone must not send a ':' tag key: Private DNS drops it, so the next plan re-adds it forever."
  }

  assert {
    condition     = alltrue([for k in keys(azurerm_private_dns_zone_virtual_network_link.postgres[0].tags) : !strcontains(k, ":")])
    error_message = "The private DNS VNet link must not send a ':' tag key: Private DNS drops it, so the next plan re-adds it forever."
  }

  assert {
    condition     = azurerm_private_dns_zone.postgres[0].tags["Service"] == "alethia" && azurerm_private_dns_zone.postgres[0].tags["ManagedBy"] == "opentofu"
    error_message = "Only the ':' keys may be withheld from the private DNS zone; every other tag must still reach it."
  }

  assert {
    condition     = contains(keys(azurerm_postgresql_flexible_server.this[0].tags), "alethia:e2e-run")
    error_message = "The server itself keeps the ':' tags; only the DNS resources withhold them."
  }
}

run "mysql_private_dns_sends_only_the_tags_azure_keeps" {
  command = plan
  module {
    source = "./modules/azure-db"
  }

  variables {
    engine         = "mysql"
    engine_version = "8.0.21"
  }

  assert {
    condition     = alltrue([for k in concat(keys(azurerm_private_dns_zone.mysql[0].tags), keys(azurerm_private_dns_zone_virtual_network_link.mysql[0].tags)) : !strcontains(k, ":")])
    error_message = "The MySQL private DNS zone and link must not send a ':' tag key either."
  }
}
