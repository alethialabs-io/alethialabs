# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# The per-service bucket identity (bucket_identity.tf, #10824), pinned on the PLANNED resources:
#   1. each bound service gets one identity and ONE federated credential whose subject is its own
#      ServiceAccount, literally, with audience api://AzureADTokenExchange and this cluster's issuer —
#      a second service's subject is on no other identity;
#   2. each role assignment is scoped to ONE CONTAINER (…/blobServices/default/containers/<name>),
#      never the account, with Reader for `read` and Contributor for `read-write`;
#   3. a design with no bucket binding plans no identity, credential or assignment, and a null output;
#   4. the guard refuses a container the project does not build and a binding without a cluster.
#
# BOUNDARY: every identity shares one mocked principal_id, so this cannot show two identities are
# distinct principals — that is Azure's (one azurerm_user_assigned_identity per service key, asserted
# by key). What it shows is which SCOPE and which SUBJECT each one is given.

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

  provision_aks          = true
  create_storage_account = true
  storage_containers     = [{ name = "assets" }, { name = "reports" }]
}

# 3. No binding: nothing at all.
run "no_binding_builds_nothing" {
  command = plan

  assert {
    condition = (
      length(azurerm_user_assigned_identity.bucket_identity) == 0 &&
      length(azurerm_federated_identity_credential.bucket_identity) == 0 &&
      length(azurerm_role_assignment.bucket_identity) == 0 &&
      length(terraform_data.bucket_identity_guard) == 0
    )
    error_message = "A design with no bucket binding must plan no bucket identity resource."
  }

  assert {
    condition     = output.bucket_binding_identities == null
    error_message = "With no binding the bucket_binding_identities output must be null."
  }
}

# 1 + 2. Two services in one namespace.
run "each_service_is_federated_to_itself_and_scoped_to_its_container" {
  command = plan

  variables {
    bucket_bindings = {
      web    = { service_account = "web-bucket", buckets = { assets = "read-write" } }
      report = { service_account = "report-bucket", buckets = { reports = "read" } }
    }
  }

  assert {
    condition     = toset(keys(azurerm_user_assigned_identity.bucket_identity)) == toset(["web", "report"]) && toset(keys(azurerm_federated_identity_credential.bucket_identity)) == toset(["web", "report"])
    error_message = "Each bound service needs exactly one identity and one federated credential."
  }

  assert {
    condition = (
      azurerm_federated_identity_credential.bucket_identity["web"].subject == "system:serviceaccount:default:web-bucket" &&
      azurerm_federated_identity_credential.bucket_identity["report"].subject == "system:serviceaccount:default:report-bucket" &&
      alltrue([for k, f in azurerm_federated_identity_credential.bucket_identity : length(f.audience) == 1 && one(f.audience) == "api://AzureADTokenExchange"]) &&
      alltrue([for k, f in azurerm_federated_identity_credential.bucket_identity : f.issuer == "https://westeurope.oic.prod-aks.azure.com/00000000-0000-0000-0000-0000000000aa/mock/"])
    )
    error_message = "Each federated credential must name exactly its own service's ServiceAccount, the token-exchange audience and this cluster's issuer."
  }

  assert {
    condition     = toset(keys(azurerm_role_assignment.bucket_identity)) == toset(["web/assets", "report/reports"])
    error_message = "One role assignment per (service, container) pair, and none across services."
  }

  assert {
    condition = (
      azurerm_role_assignment.bucket_identity["web/assets"].scope == "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.Storage/storageAccounts/mock/blobServices/default/containers/assets" &&
      azurerm_role_assignment.bucket_identity["web/assets"].role_definition_name == "Storage Blob Data Contributor" &&
      azurerm_role_assignment.bucket_identity["report/reports"].scope == "/subscriptions/00000000-0000-0000-0000-000000000001/resourceGroups/mock/providers/Microsoft.Storage/storageAccounts/mock/blobServices/default/containers/reports" &&
      azurerm_role_assignment.bucket_identity["report/reports"].role_definition_name == "Storage Blob Data Reader"
    )
    error_message = "Each assignment must be scoped to its container with the role of its access level."
  }

  assert {
    condition     = alltrue([for k, a in azurerm_role_assignment.bucket_identity : length(regexall("/blobServices/default/containers/[a-z0-9-]+$", a.scope)) == 1])
    error_message = "A bucket identity's role must never be scoped wider than one container."
  }

  assert {
    condition     = jsondecode(output.bucket_binding_identities)["web"].client_id == "00000000-0000-0000-0000-0000000000dd" && keys(jsondecode(output.bucket_binding_identities)["web"].buckets) == ["assets"]
    error_message = "The output must carry web's client id and only its bound container."
  }
}

# 4a. A container the project does not build.
run "a_binding_to_an_unknown_container_is_refused" {
  command = plan

  variables {
    bucket_bindings = {
      web = { service_account = "web-bucket", buckets = { nope = "read" } }
    }
  }

  expect_failures = [terraform_data.bucket_identity_guard]
}

# 4b. No cluster to federate to.
run "a_binding_without_a_cluster_is_refused" {
  command = plan

  variables {
    provision_aks = false
    bucket_bindings = {
      web = { service_account = "web-bucket", buckets = { assets = "read" } }
    }
  }

  expect_failures = [terraform_data.bucket_identity_guard]
}

# ── Secret environment variables (#10684) ─────────────────────────────────────────────────────────
#
# 5. Bucket bindings and no secret variable plan exactly as before: same identity and credential
#    names, no Key Vault assignment, no `vault_uri`/`secrets` in the record.
# 6. A service with secret variables gets "Key Vault Secrets User" scoped to each of ITS secrets and
#    no other, through its own identity; a secret-only service gets an identity federated only to its
#    own ServiceAccount; a bucket-only service gains nothing.
# 7. One service, one ServiceAccount.

run "bucket_bindings_without_secret_variables_plan_as_before" {
  command = plan

  variables {
    bucket_bindings = {
      web = { service_account = "web-bucket", buckets = { assets = "read-write" } }
    }
  }

  assert {
    condition     = length(azurerm_role_assignment.secret_env) == 0
    error_message = "With no secret variable no Key Vault assignment may be planned."
  }

  assert {
    condition     = azurerm_user_assigned_identity.bucket_identity["web"].name == "${local.aks_name}-bkt-web" && azurerm_federated_identity_credential.bucket_identity["web"].name == "bucket-web"
    error_message = "A bucket-bound service must keep its identity and credential names."
  }

  assert {
    condition     = keys(jsondecode(output.bucket_binding_identities)["web"]) == ["account", "buckets", "client_id"]
    error_message = "A bucket-only record must carry exactly the keys it had before."
  }
}

run "secret_variables_are_readable_only_by_their_own_service" {
  command = plan

  variables {
    bucket_bindings = {
      web    = { service_account = "web-bucket", buckets = { assets = "read-write" } }
      report = { service_account = "report-bucket", buckets = { reports = "read" } }
    }
    secret_env_bindings = {
      web = { service_account = "web-bucket", secrets = [
        "alethia-11111111222233334444555555555555-0123456789abcdef0123456789abcdef-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "alethia-11111111222233334444555555555555-0123456789abcdef0123456789abcdef-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      ] }
      worker = { service_account = "worker-bucket", secrets = [
        "alethia-11111111222233334444555555555555-fedcba9876543210fedcba9876543210-cccccccccccccccccccccccccccccccc",
      ] }
    }
  }

  assert {
    condition     = toset(keys(azurerm_user_assigned_identity.bucket_identity)) == toset(["web", "report", "worker"]) && length(azurerm_role_assignment.secret_env) == 3
    error_message = "Three services get identities and the three secrets get one assignment each."
  }

  assert {
    condition = alltrue([
      for k, a in azurerm_role_assignment.secret_env :
      a.role_definition_name == "Key Vault Secrets User" && a.scope == "${module.key_vault.vault_id}/secrets/${split("/", k)[1]}"
    ])
    error_message = "Each assignment must be Key Vault Secrets User scoped to exactly one secret, never the vault."
  }

  assert {
    condition     = azurerm_role_assignment.secret_env["worker/alethia-11111111222233334444555555555555-fedcba9876543210fedcba9876543210-cccccccccccccccccccccccccccccccc"].principal_id == azurerm_user_assigned_identity.bucket_identity["worker"].principal_id
    error_message = "worker's secret must be granted to worker's own identity."
  }

  assert {
    condition     = azurerm_user_assigned_identity.bucket_identity["worker"].name == "${local.aks_name}-sec-worker" && azurerm_federated_identity_credential.bucket_identity["worker"].subject == "system:serviceaccount:default:worker-bucket"
    error_message = "A secret-only service's identity must be federated to exactly its own ServiceAccount."
  }

  assert {
    condition     = !can(jsondecode(output.bucket_binding_identities)["report"].secrets) && length(jsondecode(output.bucket_binding_identities)["web"].secrets) == 2
    error_message = "Only a service with secret variables carries `secrets` in the output."
  }
}

run "one_service_one_service_account" {
  command = plan

  variables {
    bucket_bindings = {
      web = { service_account = "web-bucket", buckets = { assets = "read" } }
    }
    secret_env_bindings = {
      web = { service_account = "web-other", secrets = ["alethia-11111111222233334444555555555555-0123456789abcdef0123456789abcdef-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"] }
    }
  }

  expect_failures = [terraform_data.bucket_identity_guard]
}
