# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The Azure database server's availability zone is OPTIONAL (founder ruling 2026-12-04).
#
# Both Flexible Servers were pinned to zone "1". When swedencentral zone 1 had no Burstable capacity,
# the keyless e2e failed its create with RegionalAllocationFailed (run 47315731817), although the
# other zones may have had room. Unpinned is now the default and Azure places the server. Setting
# azure_db_availability_zone keeps the old behaviour: "1" gives primary "1" and an HA standby in "2",
# exactly what shipped.
#
# These runs drive modules/azure-db directly with mocked providers, so they need no credentials.
# The MySQL server reads the same variable, but azurerm computes its `zone`, so a mocked plan fills
# in a value and cannot show "unset". Only the PostgreSQL server is asserted here.

mock_provider "azurerm" {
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
  location            = "swedencentral"
  environment         = "prod"
  project_name        = "alethia"
  resource_group_name = "rg-alethia-prod"
  subnet_id           = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.Network/virtualNetworks/mock/subnets/db"
}

run "postgres_is_unpinned_by_default" {
  command = plan
  module {
    source = "./modules/azure-db"
  }

  variables {
    engine = "postgres"
  }

  assert {
    condition     = azurerm_postgresql_flexible_server.this[0].zone == null
    error_message = "A postgres server with no zone set must not pin one; Azure chooses."
  }
}

run "postgres_pinned_zone_keeps_the_old_shape" {
  command = plan
  module {
    source = "./modules/azure-db"
  }

  variables {
    engine            = "postgres"
    availability_zone = "1"
    high_availability = true
  }

  assert {
    condition     = azurerm_postgresql_flexible_server.this[0].zone == "1"
    error_message = "availability_zone = \"1\" must pin the server to zone 1."
  }

  assert {
    condition     = azurerm_postgresql_flexible_server.this[0].high_availability[0].standby_availability_zone == "2"
    error_message = "With the primary pinned to zone 1, the HA standby must stay in zone 2, as before."
  }
}

run "postgres_unpinned_ha_leaves_the_standby_to_azure" {
  command = plan
  module {
    source = "./modules/azure-db"
  }

  variables {
    engine            = "postgres"
    high_availability = true
  }

  assert {
    condition     = azurerm_postgresql_flexible_server.this[0].high_availability[0].standby_availability_zone == null
    error_message = "An unpinned HA server must not pin its standby either."
  }
}

run "an_unknown_zone_is_refused" {
  command = plan
  module {
    source = "./modules/azure-db"
  }

  variables {
    engine            = "postgres"
    availability_zone = "4"
  }

  expect_failures = [var.availability_zone]
}
