# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Proof of the two scopes an Azure connection can have (scope.tf).
#
# The subscription mode is the default and must stay byte-for-byte what it was: the template creates
# its own resource group and every resource lands in it. The resource-group mode must create NO
# resource group, put everything in the customer's, derive the AKS node resource group from the
# customer's group, and refuse at plan a design that names something in another group — the
# connection's role does not reach it, so the apply would otherwise 403 half way through.
#
# Providers are mocked, so this needs no credentials and runs on any PR.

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

  # #2004: the AKS `key_management_service` block parses key_vault_key_id as a vault key URI, and
  # rejects the random string a mock otherwise generates ("expected 2 or 3 path segments"). A
  # mocked computed attribute has no shape unless one is given, and this one is parsed rather than
  # merely carried — the same reason azurerm_key_vault below is mocked.
  mock_resource "azurerm_key_vault_key" {
    defaults = {
      id                      = "https://mock-vault.vault.azure.net/keys/aks-secrets-encryption/00000000000000000000000000000001"
      resource_versionless_id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.KeyVault/vaults/mock/keys/aks-secrets-encryption"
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

  # The resource-group mode READS the customer's group; the id is parsed where it scopes a role
  # assignment, so the generated string will not do.
  mock_data "azurerm_resource_group" {
    defaults = {
      id       = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/team-payments"
      location = "westeurope"
    }
  }
  mock_data "azurerm_virtual_network" {
    defaults = {
      id      = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/team-payments/providers/Microsoft.Network/virtualNetworks/shared"
      subnets = ["aks"]
    }
  }
  mock_data "azurerm_subnet" {
    defaults = { id = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/team-payments/providers/Microsoft.Network/virtualNetworks/shared/subnets/aks" }
  }
}

mock_provider "azuread" {}
mock_provider "random" {}

variables {
  subscription_id = "00000000-0000-0000-0000-000000000001"
  location        = "westeurope"
  environment     = "prod"
  project_name    = "alethia"
  provision_aks   = false
}

################################################################################
# 1. The subscription mode is unchanged
################################################################################

run "the_subscription_mode_creates_its_own_group" {
  command = plan

  assert {
    condition     = length(azurerm_resource_group.main) == 1 && length(data.azurerm_resource_group.scope) == 0
    error_message = "With no existing_resource_group_name the template must create its own resource group and read none."
  }

  assert {
    condition     = azurerm_resource_group.main[0].name == "rg-alethia-prod" && local.resource_group_name == "rg-alethia-prod"
    error_message = "The subscription mode's group must keep its name (a rename replaces the group and everything in it), got ${local.resource_group_name}."
  }

  # The node resource group is ForceNew on the cluster: it must not move for any cluster that exists.
  assert {
    condition     = local.azure_aks_node_resource_group == "MC_rg-alethia-prod_${local.aks_name}_westeurope"
    error_message = "The subscription mode's AKS node resource group must stay Azure's own derivation, got ${local.azure_aks_node_resource_group}."
  }

  assert {
    condition     = output.resource_group_name == "rg-alethia-prod"
    error_message = "The resource_group_name output must name the group in use."
  }
}

################################################################################
# 2. The resource-group mode deploys into the customer's group and creates none
################################################################################

run "the_resource_group_mode_creates_no_group" {
  command = plan

  variables {
    existing_resource_group_name = "team-payments"
    provision_aks                = true
    create_storage_account       = true
  }

  assert {
    condition     = length(azurerm_resource_group.main) == 0 && length(data.azurerm_resource_group.scope) == 1
    error_message = "With existing_resource_group_name set the template must read that group and create none."
  }

  assert {
    condition     = local.resource_group_name == "team-payments" && output.resource_group_name == "team-payments"
    error_message = "Every resource must land in the customer's group, got ${local.resource_group_name}."
  }

  assert {
    condition = alltrue([
      azurerm_user_assigned_identity.external_dns[0].resource_group_name == "team-payments",
      azurerm_user_assigned_identity.external_secrets[0].resource_group_name == "team-payments",
    ])
    error_message = "The cluster and its workload identities must be created in the customer's group."
  }

  # AKS creates the node resource group itself; its name is derived from the group the cluster is in.
  assert {
    condition     = local.azure_aks_node_resource_group == "MC_team-payments_${local.aks_name}_westeurope"
    error_message = "The node resource group must be derived from the customer's group, got ${local.azure_aks_node_resource_group}."
  }
}

# The VNet the customer already has, in the SAME group (ARM compares group names case-insensitively).
run "an_existing_vnet_in_the_same_group_is_admitted" {
  command = plan

  variables {
    existing_resource_group_name = "team-payments"
    provision_vnet               = false
    vnet_id                      = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/Team-Payments/providers/Microsoft.Network/virtualNetworks/shared"
    subnet_ids                   = ["aks"]
  }

  assert {
    condition     = length(local.scope_outside_refs) == 0
    error_message = "A VNet inside the connection's group must be admitted."
  }
}

################################################################################
# 3. Anything outside the group is refused at plan
################################################################################

run "an_existing_vnet_in_another_group_is_refused" {
  command = plan

  variables {
    existing_resource_group_name = "team-payments"
    provision_vnet               = false
    vnet_id                      = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/network-hub/providers/Microsoft.Network/virtualNetworks/hub"
    subnet_ids                   = ["aks"]
  }

  expect_failures = [data.azurerm_resource_group.scope]
}

run "an_adopted_identity_in_another_group_is_refused" {
  command = plan

  variables {
    existing_resource_group_name             = "team-payments"
    provision_aks                            = true
    external_secrets_identity_name           = "eso"
    external_secrets_identity_resource_group = "platform-identities"
  }

  expect_failures = [data.azurerm_resource_group.scope]
}

# The same design is fine in the subscription mode, whose role reaches every group.
run "the_subscription_mode_admits_a_vnet_in_another_group" {
  command = plan

  variables {
    provision_vnet = false
    vnet_id        = "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/network-hub/providers/Microsoft.Network/virtualNetworks/hub"
    subnet_ids     = ["aks"]
  }

  assert {
    condition     = length(data.azurerm_resource_group.scope) == 0
    error_message = "The subscription mode must not read or gate on a customer group."
  }
}
