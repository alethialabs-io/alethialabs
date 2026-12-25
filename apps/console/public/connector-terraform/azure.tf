# Alethia Azure connector — OpenTofu parity with alethia-azure-setup.sh (keyless, customer-side).
#
# Azure federation is implemented by Entra ID, but there is NO platform app to register and NO
# client secret anywhere. This module creates, in YOUR subscription, a User-Assigned Managed
# Identity (a plain ARM resource — no App Registration, no directory-admin rights) with a
# federated-identity credential that trusts the Alethia OIDC issuer. Alethia authenticates AS
# that identity by presenting a short-lived assertion its issuer mints (subject: your
# organization's connector subject, audience `api://AzureADTokenExchange`). You grant the identity a
# least-privilege role on the subscription and paste three public ids back — parity with the
# GCP Workload Identity Federation model (no platform Entra app, no `ALETHIA_AZURE_CLIENT_ID`).
#
# Usage:
#   tofu init && tofu apply \
#     -var "subscription_id=YOUR_SUBSCRIPTION_ID" \
#     -var "alethia_connector_subject=alethia:connector:org:<organization id>" \
#     -var "issuer_url=https://alethialabs.io/api/oidc"   # your Alethia console's issuer
#   tofu output                 # tenant_id / subscription_id / client_id
#   (or Terraform: replace `tofu` with `terraform`)
#
# Resource-group scope (opt-in): add -var "resource_group_scope=<group>" and the role is assigned on
# that ONE resource group instead of the subscription, the managed identity stays in its own group
# (resource_group_name, or an existing identity_resource_group) that the role is never assigned on,
# and the role can neither change nor delete the scoped group. The scoped group is read;
# add -var "create_resource_group_scope=true" to create it (that needs rights on the subscription).
# A separate read-only catalog role (regions, VM sizes, quotas, versions — no resources) is assigned
# on the subscription unless -var "catalog_reader=false". The resource providers the templates use
# must be registered in the subscription (`required_resource_providers` output); the provisioner
# cannot register them from inside a group. Same behaviour as alethia-azure-setup.sh with
# ALETHIA_AZURE_RESOURCE_GROUP.
#
# Switching an existing apply from the subscription scope to resource_group_scope replaces the role
# assignment (its scope is ForceNew), so the subscription-wide assignment is destroyed in the same
# apply: the connection is confined, not widened. The setup script removes it explicitly instead.
#
# The identity cannot change itself, in either scope: a ReadOnly management lock on it (lock_identity,
# default true) inherits to its federated credentials and overrides every role, and the provisioner
# holds no Microsoft.Authorization/locks action. Azure RBAC cannot express this any other way — the
# templates need federated-credential write on the identities THEY create, and ABAC conditions exist
# only for Storage data actions. To change the trust later (a new issuer URL), apply once with
# -var "lock_identity=false", then again with the default.

terraform {
  required_providers {
    azurerm = {
      source = "hashicorp/azurerm"
      # 4.65 is the first release with `user_assigned_identity_id` on the federated credential (it
      # renamed `parent_id`); 5.0 then removed `parent_id` and `resource_group_name`. The upper bound
      # stops a future major from breaking this module the way 5.0 broke `>= 3.80` (#9686). CI
      # validates both ends: .github/workflows/infra-connector-assets.yml, job `connector-modules`.
      version = ">= 4.65, < 6.0"
    }
  }
}

provider "azurerm" {
  features {}
  subscription_id = var.subscription_id
}

variable "subscription_id" {
  type        = string
  description = "The Azure subscription Alethia will provision into."
}

variable "issuer_url" {
  type        = string
  description = "The Alethia OIDC issuer URL the managed identity federates off (your console's /api/oidc)."
  default     = "https://alethialabs.io/api/oidc"
}

variable "location" {
  type        = string
  description = "Azure region for the connector resource group + managed identity (metadata only; not where clusters go)."
  default     = "eastus"
}

variable "resource_group_name" {
  type        = string
  description = "Resource group that holds the Alethia connector managed identity."
  default     = "alethia-connector"
}

variable "resource_group_scope" {
  type        = string
  description = "Optional. Scope the provisioner to this ONE resource group instead of the subscription. Empty (the default) is the subscription scope."
  default     = ""

  validation {
    condition     = var.resource_group_scope == "" || (can(regex("^[-A-Za-z0-9_.()]{1,90}$", var.resource_group_scope)) && !endswith(var.resource_group_scope, "."))
    error_message = "resource_group_scope must be an Azure resource group name: 1-90 letters, digits, _ . ( ) -, not ending in a period."
  }
}

variable "create_resource_group_scope" {
  type        = bool
  description = "Create resource_group_scope in var.location instead of reading an existing group. Needs rights on the subscription."
  default     = false
}

variable "identity_resource_group" {
  type        = string
  description = "Optional, with resource_group_scope: an EXISTING group to hold the managed identity instead of creating resource_group_name. Never resource_group_scope: the role there could rewrite the identity's trust."
  default     = ""
}

variable "lock_identity" {
  type        = bool
  description = "Put a ReadOnly lock on the managed identity so nothing — the provisioner included — can change its federated credentials. Set false for one apply to change the trust."
  default     = true
}

variable "catalog_reader" {
  type        = bool
  description = "With resource_group_scope: also assign the read-only catalog role (regions, VM sizes, quotas, versions) on the subscription. No resource is readable through it."
  default     = true
}

variable "alethia_connector_subject" {
  type        = string
  description = "Your Alethia organization's connector subject (alethia:connector:org:<organization id>), shown in the Alethia connect sheet. The trust accepts this subject and no other."

  validation {
    condition     = can(regex("^alethia:connector:org:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$", var.alethia_connector_subject))
    error_message = "alethia_connector_subject must be alethia:connector:org:<organization id> — copy the command from the Alethia connect sheet."
  }
}

# The audience the Alethia issuer mints for Azure. MUST equal AZURE_TOKEN_AUDIENCE
# (lib/cloud-providers/session/azure.ts).
locals {
  token_audience = "api://AzureADTokenExchange"

  # The resource-group scope. Every value below resolves, in the subscription scope, to exactly what
  # this module created before the mode existed, so an existing apply plans no change.
  resource_group_scoped = var.resource_group_scope != ""
  scope_group_id = local.resource_group_scoped ? (
    var.create_resource_group_scope ? one(azurerm_resource_group.scope[*].id) : one(data.azurerm_resource_group.scope[*].id)
  ) : null
  provisioner_role_scope = local.resource_group_scoped ? local.scope_group_id : data.azurerm_subscription.current.id
  # Role names are unique across a TENANT, so a group-scoped role carries its group and subscription.
  provisioner_role_name = local.resource_group_scoped ? "${local.provisioner_base_role_name} - ${var.resource_group_scope} (${substr(var.subscription_id, 0, 8)})" : local.provisioner_base_role_name

  # Where the managed identity lives.
  identity_group_name     = var.identity_resource_group != "" ? one(data.azurerm_resource_group.identity[*].name) : one(azurerm_resource_group.alethia[*].name)
  identity_group_location = var.identity_resource_group != "" ? one(data.azurerm_resource_group.identity[*].location) : one(azurerm_resource_group.alethia[*].location)
}

data "azurerm_subscription" "current" {}

# Resource group holding the connector identity — its own group in both scopes. Metadata only —
# clusters land in their own groups.
resource "azurerm_resource_group" "alethia" {
  count    = var.identity_resource_group == "" ? 1 : 0
  name     = var.resource_group_name
  location = var.location
}

# It was a single resource before the resource-group scope existed; without this every existing apply
# would plan to destroy the group holding the identity.
moved {
  from = azurerm_resource_group.alethia
  to   = azurerm_resource_group.alethia[0]
}

# The one group the provisioner reaches in the resource-group scope: created or read.
resource "azurerm_resource_group" "scope" {
  count    = local.resource_group_scoped && var.create_resource_group_scope ? 1 : 0
  name     = var.resource_group_scope
  location = var.location
}

data "azurerm_resource_group" "scope" {
  count = local.resource_group_scoped && !var.create_resource_group_scope ? 1 : 0
  name  = var.resource_group_scope
}

data "azurerm_resource_group" "identity" {
  count = var.identity_resource_group != "" ? 1 : 0
  name  = var.identity_resource_group

  lifecycle {
    precondition {
      condition     = lower(var.identity_resource_group) != lower(var.resource_group_scope)
      error_message = "identity_resource_group cannot be resource_group_scope: the role there could rewrite the identity's trust."
    }
  }
}

# The customer-owned identity Alethia authenticates AS. A User-Assigned Managed Identity — created
# in YOUR subscription with no App Registration and no directory write. Its client id is per-customer
# (returned below), NOT a shared platform app id.
resource "azurerm_user_assigned_identity" "alethia" {
  name                = "alethia-provisioner"
  resource_group_name = local.identity_group_name
  location            = local.identity_group_location

  lifecycle {
    # Never in the group the provisioner is scoped to: the role there could rewrite this identity's
    # trust. Refused at plan, before anything is created.
    precondition {
      condition     = !local.resource_group_scoped || lower(coalesce(var.identity_resource_group, var.resource_group_name)) != lower(var.resource_group_scope)
      error_message = "The managed identity's group is the scoped group: set identity_resource_group (or resource_group_name) to another group."
    }
  }
}

# Federated-identity credential: trusts the Alethia issuer for this organization's connector subject +
# the audience. This is
# what lets Alethia's minted assertion be exchanged for an Azure token as this identity — keyless.
resource "azurerm_federated_identity_credential" "alethia" {
  name                      = "alethia-connector"
  user_assigned_identity_id = azurerm_user_assigned_identity.alethia.id
  audience                  = [local.token_audience]
  issuer                    = var.issuer_url
  subject                   = var.alethia_connector_subject
}

# Least-privilege custom role — replaces subscription Contributor. Enumerates only the actions the
# Alethia project templates need. The set is VERSIONED: infra/connector/azure/permissions.json is the
# one source, written into this module and the Cloud Shell script alike, and the version is stamped in
# the role's description, so Alethia can tell a connection made from an older set and refuse a plan
# before anything is created. NOTE: this also FIXES a latent gap — Contributor excludes
# Microsoft.Authorization/roleAssignments/write, which the templates require (the external-dns DNS
# Zone Contributor assignment), so pure Contributor could not actually provision an AKS project. We
# add that write but CONSTRAIN it (below) to a single role.
# >>> generated:azure-role — from infra/connector/azure/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
resource "azurerm_role_definition" "alethia_provisioner" {
  name        = local.provisioner_role_name
  scope       = local.provisioner_role_scope
  description = local.connector_role_description

  permissions {
    actions = [
      # Resource groups + subscription reads + resource-provider registration.
      "Microsoft.Resources/subscriptions/resourceGroups/read",
      "Microsoft.Resources/subscriptions/resourceGroups/write",
      "Microsoft.Resources/subscriptions/resourceGroups/delete",
      "Microsoft.Resources/subscriptions/read",
      "Microsoft.Resources/subscriptions/resourceGroups/resources/read",
      "Microsoft.Resources/deployments/*",
      "*/register/action",
      # AKS (incl. kubeconfig list for the kubernetes/helm providers).
      "Microsoft.ContainerService/managedClusters/*",
      "Microsoft.ContainerService/locations/*/read",
      # Networking used by the templates.
      "Microsoft.Network/virtualNetworks/*",
      "Microsoft.Network/networkSecurityGroups/*",
      "Microsoft.Network/publicIPAddresses/*",
      "Microsoft.Network/natGateways/*",
      "Microsoft.Network/routeTables/*",
      "Microsoft.Network/dnsZones/*",
      "Microsoft.Network/privateDnsZones/*",
      "Microsoft.Network/ApplicationGatewayWebApplicationFirewallPolicies/*",
      # Data + registry + messaging + storage.
      "Microsoft.DBforPostgreSQL/flexibleServers/*",
      "Microsoft.Cache/redis/*",
      "Microsoft.ContainerRegistry/registries/*",
      "Microsoft.Storage/storageAccounts/*",
      "Microsoft.ServiceBus/namespaces/*",
      "Microsoft.DocumentDB/databaseAccounts/*",
      # Managed identity for workload identity.
      "Microsoft.ManagedIdentity/userAssignedIdentities/*",
      # Key Vault control plane + soft-delete purge (purge_protection reuses names).
      "Microsoft.KeyVault/vaults/*",
      # Read precedes purge: the provider reads the soft-deleted vault before it purges it, so without
      # this a destroy deletes the vault and then 403s, leaving it and its resource group behind.
      "Microsoft.KeyVault/locations/deletedVaults/read",
      "Microsoft.KeyVault/locations/deletedVaults/purge/action",
      "Microsoft.KeyVault/locations/operationResults/read",
      # Role assignments — needed for the external-dns identity; CONSTRAINED below.
      "Microsoft.Authorization/roleAssignments/read",
      "Microsoft.Authorization/roleAssignments/write",
      "Microsoft.Authorization/roleAssignments/delete",
      "Microsoft.Authorization/roleDefinitions/read",
    ]
    # Key Vault with RBAC authorization makes secret and key writes data-plane. keys/* is here because
    # KMS etcd encryption (#2092, on by default) creates the key that encrypts the cluster's Secrets
    # (#2262).
    data_actions = [
      "Microsoft.KeyVault/vaults/secrets/*",
      "Microsoft.KeyVault/vaults/keys/*",
    ]
    # The resource-group scope subtracts what would reach the customer's group itself or the
    # subscription (local.resource_group_scope_not_actions); the subscription mode adds nothing.
    not_actions = concat([], local.resource_group_scoped ? local.resource_group_scope_not_actions : [])
    # The provisioner MANAGES the KMS key it creates; it never USES it (AKS wraps with its own
    # identity). The role is assigned at subscription scope, so without these subtractions it could
    # decrypt with any key in any RBAC-authorized vault in the subscription. purge/action is
    # deliberately not subtracted: it is management, and denying it would fail teardown.
    not_data_actions = [
      "Microsoft.KeyVault/vaults/keys/decrypt/action",
      "Microsoft.KeyVault/vaults/keys/unwrap/action",
      "Microsoft.KeyVault/vaults/keys/sign/action",
      "Microsoft.KeyVault/vaults/keys/release/action",
    ]
  }

  assignable_scopes = [local.provisioner_role_scope]
}
# <<< generated:azure-role

# Built-in, least-privilege roles the Alethia project templates assign — the ONLY roles the provisioner
# may create/delete assignments for. Owner / Contributor / User Access Administrator are deliberately
# excluded, so there is no self-escalation path. A real apply proved the earlier DNS-only set too narrow
# (Key Vault + AKS assignments 403'd — #776).
# >>> generated:azure-locals — from infra/connector/azure/permissions.json by `pnpm gen:connector-permissions`. Edit that file, not this block.
locals {
  connector_permissions_version = "1"
  connector_role_description    = "Least-privilege provisioning role for Alethia — scoped to the services Alethia creates. (alethia:connector-version=1)"
  provisioner_assignable_role_ids = join(", ", [
    "befefa01-2a29-4197-83a8-272ff33ce314", # DNS Zone Contributor (external-dns)
    "4633458b-17de-408a-b874-0445c86b69e6", # Key Vault Secrets User (external-secrets workload id)
    "b86a8fe4-44ce-4948-aee5-eccb2c155cd7", # Key Vault Secrets Officer (provisioner seeds secrets)
    "b1ff04bb-8a4e-4dc4-8eb5-8693973ce19b", # Azure Kubernetes Service RBAC Cluster Admin
    "14b46e9e-c2b7-41b4-b07b-48a6ebf60603", # Key Vault Crypto Officer (provisioner creates the KMS key)
    "12338af0-0e69-4776-bea7-57ae8d297424", # Key Vault Crypto User (AKS identity wraps/unwraps)
  ])
  provisioner_base_role_name = "Alethia Provisioner"
  resource_group_scope_not_actions = [
    "Microsoft.Resources/subscriptions/resourceGroups/write",
    "Microsoft.Resources/subscriptions/resourceGroups/delete",
    "*/register/action",
    "Microsoft.KeyVault/locations/deletedVaults/read",
    "Microsoft.KeyVault/locations/deletedVaults/purge/action",
    "Microsoft.KeyVault/locations/operationResults/read",
  ]
  required_resource_providers = [
    "Microsoft.ContainerService",
    "Microsoft.Compute",
    "Microsoft.Network",
    "Microsoft.Storage",
    "Microsoft.KeyVault",
    "Microsoft.ManagedIdentity",
    "Microsoft.DBforPostgreSQL",
    "Microsoft.DBforMySQL",
    "Microsoft.Cache",
    "Microsoft.ContainerRegistry",
    "Microsoft.ServiceBus",
    "Microsoft.DocumentDB",
    "Microsoft.OperationalInsights",
    "Microsoft.Insights",
  ]
  catalog_reader_base_name   = "Alethia Catalog Reader"
  catalog_reader_description = "Read-only Azure catalog for an Alethia connection scoped to one resource group: regions, VM sizes, quotas and service versions. No resource in the subscription is readable through it."
  catalog_reader_actions = [
    "Microsoft.Resources/subscriptions/locations/read",             # The regions this subscription can deploy to (region picker, capability sync).
    "Microsoft.Resources/subscriptions/providers/read",             # Which resource providers are registered, so a design is refused before an apply that would fail with MissingSubscriptionRegistration.
    "Microsoft.Compute/skus/read",                                  # The VM sizes offered per region (node size picker).
    "Microsoft.Compute/locations/usages/read",                      # Per-family vCPU quota, so a cluster larger than the quota is refused at design time.
    "Microsoft.Network/locations/usages/read",                      # Network quotas (public IPs, load balancers) for the same reason.
    "Microsoft.ContainerService/locations/kubernetesversions/read", # The AKS versions a region supports.
    "Microsoft.DBforPostgreSQL/locations/capabilities/read",        # The PostgreSQL flexible-server versions and SKUs a region supports.
    "Microsoft.DBforMySQL/locations/capabilities/read",             # The MySQL flexible-server versions and SKUs a region supports.
  ]
}
# <<< generated:azure-locals

# Assign the custom role to the managed identity, with an ABAC condition constraining roleAssignments
# write/delete to ONLY the least-privilege role set above. The connector can create the assignments the
# templates need — and nothing else (no self-grant of Owner). This is the escalation control.
resource "azurerm_role_assignment" "alethia_provisioner" {
  scope              = local.provisioner_role_scope
  role_definition_id = azurerm_role_definition.alethia_provisioner.role_definition_resource_id
  principal_id       = azurerm_user_assigned_identity.alethia.principal_id

  condition_version = "2.0"
  condition         = <<-EOT
    (
     (
      !(ActionMatches{'Microsoft.Authorization/roleAssignments/write'})
     )
     OR
     (
      @Request[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${local.provisioner_assignable_role_ids}}
     )
    )
    AND
    (
     (
      !(ActionMatches{'Microsoft.Authorization/roleAssignments/delete'})
     )
     OR
     (
      @Resource[Microsoft.Authorization/roleAssignments:RoleDefinitionId] ForAnyOfAnyValues:GuidEquals {${local.provisioner_assignable_role_ids}}
     )
    )
  EOT
}

# The read-only catalog role, resource-group scope only: Azure's catalog of regions, VM sizes, quotas
# and service versions is read under /subscriptions/<id>/..., which a group-scoped role cannot reach
# (RBAC inherits downward only). Nothing in it lists, reads or changes a resource. Each action's reason
# is beside it in local.catalog_reader_actions (permissions.json).
resource "azurerm_role_definition" "catalog_reader" {
  count       = local.resource_group_scoped && var.catalog_reader ? 1 : 0
  name        = "${local.catalog_reader_base_name} (${substr(var.subscription_id, 0, 8)})"
  scope       = data.azurerm_subscription.current.id
  description = local.catalog_reader_description

  permissions {
    actions = local.catalog_reader_actions
  }

  assignable_scopes = [data.azurerm_subscription.current.id]
}

resource "azurerm_role_assignment" "catalog_reader" {
  count              = local.resource_group_scoped && var.catalog_reader ? 1 : 0
  scope              = data.azurerm_subscription.current.id
  role_definition_id = one(azurerm_role_definition.catalog_reader[*].role_definition_resource_id)
  principal_id       = azurerm_user_assigned_identity.alethia.principal_id
}

# The identity reads itself — and so the lock on itself — which is how Alethia confirms it is locked.
# Built-in Reader at the identity's own scope: nothing else becomes readable.
resource "azurerm_role_assignment" "identity_self_reader" {
  scope                = azurerm_user_assigned_identity.alethia.id
  role_definition_name = "Reader"
  principal_id         = azurerm_user_assigned_identity.alethia.principal_id
}

# The identity cannot change itself: a ReadOnly lock inherits to its federated credentials and
# overrides every role assignment, and the provisioner holds no Microsoft.Authorization/locks action.
# Created after everything it would otherwise block (the trust, and the Reader assignment at this
# scope), so a destroy also removes it first.
resource "azurerm_management_lock" "identity" {
  count      = var.lock_identity ? 1 : 0
  name       = "alethia-identity-readonly"
  scope      = azurerm_user_assigned_identity.alethia.id
  lock_level = "ReadOnly"
  notes      = "Alethia: the provisioner may not change its own trust. Apply with lock_identity=false to update it."

  depends_on = [
    azurerm_federated_identity_credential.alethia,
    azurerm_role_assignment.identity_self_reader,
    azurerm_role_assignment.alethia_provisioner,
  ]
}

output "resource_group" {
  value       = var.resource_group_scope
  description = "Paste this into the Alethia connect sheet as Resource group (empty for the subscription scope)."
}

output "required_resource_providers" {
  value       = local.required_resource_providers
  description = "Resource providers the templates use. In the resource-group scope they must already be registered in the subscription (az provider register --namespace <ns>)."
}

output "tenant_id" {
  value       = data.azurerm_subscription.current.tenant_id
  description = "Paste this into the Alethia connect sheet as Tenant ID."
}

output "subscription_id" {
  value       = var.subscription_id
  description = "Paste this into the Alethia connect sheet as Subscription ID."
}

output "client_id" {
  value       = azurerm_user_assigned_identity.alethia.client_id
  description = "Paste this into the Alethia connect sheet as Client ID (the managed identity's application id)."
}
