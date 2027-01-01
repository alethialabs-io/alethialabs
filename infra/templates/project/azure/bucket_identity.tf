# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Per-service bucket identity (#10824): a service bound to a bucket (a container of the project's
# storage account) gets a user-assigned managed identity that can reach THAT container and nothing
# else. No account key and no SAS ever reaches the workload.
#
# One identity per bound SERVICE: a pod runs as one ServiceAccount, and the workload-identity webhook
# reads one `azure.workload.identity/client-id` from it. A service bound to two containers gets one
# identity with one role assignment per container.
#
# What each piece is, and why it is the narrowest that works:
#   · the identity's ONE federated credential names the issuer of this environment's own cluster and
#     the literal subject `system:serviceaccount:<namespace>:<serviceaccount>`, audience
#     `api://AzureADTokenExchange`. Entra matches issuer and subject exactly and takes no wildcard
#     (https://learn.microsoft.com/en-us/azure/aks/workload-identity-overview), so a token for this
#     identity is issued only to a pod running as that ServiceAccount — a second service in the same
#     project, even in the same namespace, is not it;
#   · the role is `Storage Blob Data Reader` (access `read`) or `Storage Blob Data Contributor`
#     (`read-write`) scoped to the CONTAINER
#     (`<account id>/blobServices/default/containers/<name>`, the container scope Azure documents at
#     https://learn.microsoft.com/en-us/azure/storage/blobs/assign-azure-role-data-access), never to
#     the account, the resource group or the subscription. Both are data-plane roles: neither can read
#     the account keys (that is Microsoft.Storage/storageAccounts/listkeys/action, a control-plane
#     action neither holds).
#
# How a pod reaches it: packages/core/manifests/bucket_identity.go renders the service's own
# ServiceAccount (`<service>-bucket`) annotated with the client id from the `bucket_binding_identities`
# output below, labels the pod `azure.workload.identity/use: "true"` (the webhook keys on the pod),
# and sets the account and container names as plain env.
#
# Nothing here exists unless a design binds a service to a bucket or gives it a secret environment
# variable: every resource is keyed on var.bucket_bindings or var.secret_env_bindings, which the
# provider writes only when such a service exists, and the output is null otherwise — an existing
# project plans with no change at all.
#
# ONE IDENTITY PER SERVICE, shared by its containers and its secret variables (#10684): a pod runs as
# one ServiceAccount. The identity set is the union of the two maps' keys; a bucket-only service keeps
# exactly the identity and federated credential (names included) it had before. The Key Vault grant
# is a separate role assignment per secret (secret_env_identity.tf), made only for a service with
# secret variables, so no existing identity gains a permission.

locals {
  # The namespace every bound service's pod runs in: the app namespace the provisioner renders into
  # (manifests.BucketIdentityNamespace, which must equal it). A literal here, not a variable, so no
  # tfvar can point a trust at another namespace, and so the BYO reserved-namespace scan
  # (packages/core/argocd/byo_reserved_derived_test.go) can read it.
  bucket_identity_namespace = "default"

  # Every service with an identity, to its ServiceAccount. The guard refuses a service named in both
  # maps with two ServiceAccounts.
  service_identity_accounts = merge(
    { for svc, s in var.secret_env_bindings : svc => s.service_account },
    { for svc, b in var.bucket_bindings : svc => b.service_account },
  )

  bucket_identity_pairs = {
    for p in flatten([
      for svc, b in var.bucket_bindings : [for c, access in b.buckets : { service = svc, container = c, access = access }]
    ]) : "${p.service}/${p.container}" => p
  }
  bucket_identity_known_containers = [for c in var.storage_containers : c.name]
  bucket_identity_account_id       = try(module.storage_account[0].account_id, null) != null ? module.storage_account[0].account_id : ""
  bucket_identity_account_name     = try(module.storage_account[0].account_name, null) != null ? module.storage_account[0].account_name : ""
  bucket_identity_issuer           = try(module.aks[0].oidc_issuer_url, null) != null ? module.aks[0].oidc_issuer_url : ""
  bucket_identity_roles = {
    "read"       = "Storage Blob Data Reader"
    "read-write" = "Storage Blob Data Contributor"
  }
}

# Refuse at PLAN, naming the input, what Azure would otherwise accept and then leave useless: an
# identity federated to a cluster that does not exist, or a grant on a container this project does
# not build. Plain variables only, so this is decided before anything is created.
resource "terraform_data" "bucket_identity_guard" {
  count = length(local.service_identity_accounts) > 0 ? 1 : 0

  lifecycle {
    precondition {
      condition     = var.provision_aks
      error_message = "BUCKET-IDENTITY-001: bucket_bindings and secret_env_bindings need provision_aks = true. A service identity is federated to this environment's own cluster; without one there is nothing to trust."
    }
    precondition {
      condition     = alltrue([for svc, s in var.secret_env_bindings : !contains(keys(var.bucket_bindings), svc) || var.bucket_bindings[svc].service_account == s.service_account])
      error_message = "BUCKET-IDENTITY-003: a service is named in bucket_bindings and secret_env_bindings with two different ServiceAccounts. A pod runs as one ServiceAccount, so one service has one identity."
    }
    precondition {
      condition     = length(local.bucket_identity_pairs) == 0 || (var.create_storage_account && alltrue([for p in values(local.bucket_identity_pairs) : contains(local.bucket_identity_known_containers, p.container)]))
      error_message = "BUCKET-IDENTITY-002: a bucket_bindings entry names a container that is not in storage_containers, or create_storage_account is false. A service can only be bound to a container this project builds."
    }
  }
}

resource "azurerm_user_assigned_identity" "bucket_identity" {
  for_each = local.service_identity_accounts

  # A bucket-bound service keeps the name its identity always had.
  name                = contains(keys(var.bucket_bindings), each.key) ? "${local.aks_name}-bkt-${each.key}" : "${local.aks_name}-sec-${each.key}"
  resource_group_name = local.resource_group_name
  location            = var.location

  tags = local.azure_default_tags

  depends_on = [terraform_data.bucket_identity_guard]
}

resource "azurerm_federated_identity_credential" "bucket_identity" {
  for_each = local.service_identity_accounts

  name                      = contains(keys(var.bucket_bindings), each.key) ? "bucket-${each.key}" : "secret-env-${each.key}"
  user_assigned_identity_id = azurerm_user_assigned_identity.bucket_identity[each.key].id
  audience                  = ["api://AzureADTokenExchange"]
  issuer                    = local.bucket_identity_issuer
  subject                   = "system:serviceaccount:${local.bucket_identity_namespace}:${each.value}"
}

resource "azurerm_role_assignment" "bucket_identity" {
  for_each = local.bucket_identity_pairs

  scope                = "${local.bucket_identity_account_id}/blobServices/default/containers/${each.value.container}"
  role_definition_name = local.bucket_identity_roles[each.value.access]
  principal_id         = azurerm_user_assigned_identity.bucket_identity[each.value.service].principal_id
  # A new managed identity can take a while to replicate in Entra; naming its type skips the lookup
  # that fails on a principal Entra has not replicated yet.
  principal_type = "ServicePrincipal"
}

# What the renderer needs, as ONE string: the provisioner keeps only string outputs
# (packages/core/provisioner/manifests_gen.go strOutputs). Null — absent from state and from the plan
# — when no service is bound to a bucket. A client id is an identifier, not a credential: it is useful
# only to a pod the federated credential above already admits.
# A service with secret variables also carries `vault_uri` (the environment's Key Vault), `tenant_id`
# (the tenant its SecretStore authenticates in) and `secrets` (the names it may read). A bucket-only service's record is exactly what it was before.
output "bucket_binding_identities" {
  description = "JSON: service → {client_id, account, buckets: {container → container name}[, vault_uri, tenant_id, secrets: [name]]} for every service bound to a bucket or with secret variables; null when none is."
  value = length(local.service_identity_accounts) == 0 ? null : jsonencode({
    for svc, _ in local.service_identity_accounts : svc => merge(
      {
        client_id = azurerm_user_assigned_identity.bucket_identity[svc].client_id
        account   = local.bucket_identity_account_name
        buckets   = { for c, _ in try(var.bucket_bindings[svc].buckets, {}) : c => c }
      },
      # Encoded on both arms so the two results have one type; decoded back into the record.
      jsondecode(contains(keys(var.secret_env_bindings), svc) ? jsonencode({ vault_uri = module.key_vault.vault_uri, tenant_id = data.azurerm_client_config.current.tenant_id, secrets = sort(var.secret_env_bindings[svc].secrets) }) : "{}"),
    )
  })
}
