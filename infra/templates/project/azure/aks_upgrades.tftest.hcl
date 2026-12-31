# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# AKS automatic upgrades (aks.tf, local.aks_upgrade_policy): the cluster patch channel, the node OS
# channel, and the weekly window both run in, read back from the PLANNED cluster through
# module.aks[0].upgrade_settings (modules/aks/outputs.tf). Left unset, AKS keeps the cluster channel
# at none and picks the time of node OS upgrades itself; the template states all three.
#
# Providers are mocked, so this needs no credentials.

mock_provider "azurerm" {
  # Azure resource IDs are PARSED by the provider before any API call, and the mock's generated
  # strings ("pRsp") parse into zero segments. Every id below is only required to be well-formed —
  # none of them is under test.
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
  mock_resource "azurerm_private_dns_zone" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.Network/privateDnsZones/mock.private.mysql.database.azure.com" }
  }

  # Managed identities: the ids are parsed, and client_id / principal_id are validated as GUIDs
  # where they flow into role assignments and federated credentials.
  mock_resource "azurerm_user_assigned_identity" {
    defaults = {
      id           = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.ManagedIdentity/userAssignedIdentities/mock"
      client_id    = "00000000-0000-0000-0000-0000000000dd"
      principal_id = "00000000-0000-0000-0000-0000000000ee"
    }
  }

  # One mock for BOTH keys (the AKS KMS key and the storage CMEK key). `versionless_id` is what the
  # storage account's customer_managed_key reads and `resource_versionless_id` is the SCOPE of the
  # CMEK identity's grant; both are parsed by the provider, so neither may be a generated string.
  mock_resource "azurerm_key_vault_key" {
    defaults = {
      id                      = "https://mock.vault.azure.net/keys/mock/00000000000000000000000000000001"
      versionless_id          = "https://mock.vault.azure.net/keys/mock"
      resource_versionless_id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.KeyVault/vaults/mock/keys/mock"
    }
  }

  # checks_secrets.tf asserts the vault URI starts with https://, which the generated string does not.
  mock_resource "azurerm_key_vault" {
    defaults = {
      id        = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.KeyVault/vaults/mock"
      vault_uri = "https://mock.vault.azure.net/"
    }
  }

  # Application Gateway lane. The gateway's `public_ip_address_id`, the gateway id (the SCOPE of
  # AGIC's Contributor grant) and the WAF policy id (bound as `firewall_policy_id`) are all PARSED
  # by the provider, so the generated strings will not do.
  mock_resource "azurerm_public_ip" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.Network/publicIPAddresses/mock" }
  }
  mock_resource "azurerm_application_gateway" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.Network/applicationGateways/mock" }
  }
  mock_resource "azurerm_web_application_firewall_policy" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.Network/applicationGatewayWebApplicationFirewallPolicies/mock" }
  }

  mock_resource "azurerm_mysql_flexible_server" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.DBforMySQL/flexibleServers/mock" }
  }
  mock_resource "azurerm_postgresql_flexible_server" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.DBforPostgreSQL/flexibleServers/mock" }
  }

  # The mock leaves computed NESTED BLOCKS as empty lists, and modules/aks/outputs.tf indexes
  # kube_config[0] to reach the endpoint and the client certs. The cluster id is also the SCOPE of
  # the runner's cluster-admin role assignment, which the provider parses as a resource id.
  mock_resource "azurerm_kubernetes_cluster" {
    defaults = {
      id              = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.ContainerService/managedClusters/mock"
      oidc_issuer_url = "https://westeurope.oic.prod-aks.azure.com/00000000-0000-0000-0000-0000000000aa/mock/"
      kube_config = [{
        host                   = "https://mock.hcp.westeurope.azmk8s.io:443"
        client_certificate     = "bW9jaw=="
        client_key             = "bW9jaw=="
        cluster_ca_certificate = "bW9jaw=="
        username               = "clusterUser_mock"
        password               = "mock"
      }]
    }
  }

  # The ids this suite asserts BY VALUE — that the diagnostic settings and the oms_agent point at the
  # workspace the template created, and the cache setting at the Redis DATABASE.
  mock_resource "azurerm_log_analytics_workspace" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.OperationalInsights/workspaces/template-ws" }
  }
  mock_resource "azurerm_monitor_data_collection_rule" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.Insights/dataCollectionRules/mock" }
  }
  mock_resource "azurerm_storage_account" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.Storage/storageAccounts/mock" }
  }
  mock_resource "azurerm_managed_redis" {
    defaults = {
      id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.Cache/redisEnterprise/mock"
    }
  }
}

mock_provider "azuread" {}
mock_provider "random" {}

variables {
  subscription_id = "00000000-0000-0000-0000-000000000001"
  location        = "westeurope"
  environment     = "production"
  project_name    = "alethia-nl"
  provision_aks   = true
}

run "the_default_cluster_takes_patches_and_node_images_in_a_sunday_window" {
  command = plan

  assert {
    condition = (
      module.aks[0].upgrade_settings.automatic_upgrade_channel == "patch" &&
      module.aks[0].upgrade_settings.node_os_upgrade_channel == "NodeImage"
    )
    error_message = "By default the cluster must be on the patch auto-upgrade channel (never a minor-moving one) and the NodeImage node OS channel."
  }

  assert {
    condition = alltrue([
      for w in [module.aks[0].upgrade_settings.maintenance_window_auto_upgrade, module.aks[0].upgrade_settings.maintenance_window_node_os] :
      length(w) == 1 &&
      w[0].frequency == "Weekly" && w[0].interval == 1 && w[0].day_of_week == "Sunday" &&
      w[0].start_time == "01:00" && w[0].duration == 6 && w[0].utc_offset == "+00:00"
    ])
    error_message = "Both maintenance windows must be weekly, Sunday 01:00 UTC for 6 hours, by default."
  }
}

run "automatic_cluster_upgrades_can_be_turned_off" {
  command = plan

  variables {
    aks_automatic_upgrade_channel = "none"
    aks_node_os_upgrade_channel   = "None"
  }

  assert {
    condition = (
      module.aks[0].upgrade_settings.automatic_upgrade_channel == null &&
      length(module.aks[0].upgrade_settings.maintenance_window_auto_upgrade) == 0 &&
      module.aks[0].upgrade_settings.node_os_upgrade_channel == "None" &&
      length(module.aks[0].upgrade_settings.maintenance_window_node_os) == 0
    )
    error_message = "With both channels off there must be no channel and no window."
  }
}

run "a_custom_window_reaches_both_schedules" {
  command = plan

  variables {
    aks_maintenance_window = {
      day_of_week = "Saturday"
      start_time  = "22:30"
      duration    = 4
      utc_offset  = "+01:00"
    }
  }

  assert {
    condition = alltrue([
      for w in [module.aks[0].upgrade_settings.maintenance_window_auto_upgrade, module.aks[0].upgrade_settings.maintenance_window_node_os] :
      w[0].day_of_week == "Saturday" && w[0].start_time == "22:30" && w[0].duration == 4 && w[0].utc_offset == "+01:00"
    ])
    error_message = "aks_maintenance_window must reach both the auto-upgrade and the node OS schedule."
  }
}

# Minor upgrades go only through aks_cluster_version, so the minor-moving channels are refused.
run "a_minor_moving_channel_is_refused" {
  command = plan

  variables {
    aks_automatic_upgrade_channel = "stable"
  }

  expect_failures = [var.aks_automatic_upgrade_channel]
}

run "a_window_shorter_than_four_hours_is_refused" {
  command = plan

  variables {
    aks_maintenance_window = {
      day_of_week = "Sunday"
      start_time  = "01:00"
      duration    = 3
      utc_offset  = "+00:00"
    }
  }

  expect_failures = [var.aks_maintenance_window]
}

run "a_malformed_window_time_is_refused" {
  command = plan

  variables {
    aks_maintenance_window = {
      day_of_week = "Sun"
      start_time  = "1am"
      duration    = 6
      utc_offset  = "UTC"
    }
  }

  expect_failures = [var.aks_maintenance_window]
}

run "an_unknown_node_os_channel_is_refused" {
  command = plan

  variables {
    aks_node_os_upgrade_channel = "Weekly"
  }

  expect_failures = [var.aks_node_os_upgrade_channel]
}
