output "account_name" {
  description = "The name of the storage account"
  value       = azurerm_storage_account.this.name
}

output "primary_blob_endpoint" {
  description = "The primary blob endpoint URL"
  value       = azurerm_storage_account.this.primary_blob_endpoint
}

output "primary_access_key" {
  description = "The primary access key for the storage account"
  value       = azurerm_storage_account.this.primary_access_key
  sensitive   = true
}

output "container_names" {
  description = "List of created container names"
  value       = [for c in azurerm_storage_container.this : c.name]
}

# Surfaced so the two bucket switches are legible from the plan — and so the root-level
# checks_storage.tftest.hcl can assert the PLANNED resource attributes. A *.tftest.hcl under
# modules/ is silently never executed, so a test here would prove nothing.
output "container_access_types" {
  description = "Map of container name to the container_access_type it is planned with"
  value       = { for k, c in azurerm_storage_container.this : k => c.container_access_type }
}

output "blob_versioning_enabled" {
  description = "Whether blob versioning is planned on the account (any container asking for it turns it on)"
  # Read off the PLANNED resource, not off local.blob_versioning: restating the input would assert
  # only that it equals itself, and would still report true if the block stopped reading it.
  value = azurerm_storage_account.this.blob_properties[0].versioning_enabled
}

output "allow_nested_items_to_be_public" {
  description = "Whether the account permits public containers — a public container is inert without it"
  value       = azurerm_storage_account.this.allow_nested_items_to_be_public
}

# Read off the PLANNED account, for checks_customize.tftest.hcl at the root. Null when the account
# keeps Microsoft-managed keys.
output "customer_managed_key_id" {
  description = "Key Vault key the account is encrypted with; null under Microsoft-managed keys"
  value       = one(azurerm_storage_account.this.customer_managed_key[*].key_vault_key_id)
}

output "customer_managed_key_identity_id" {
  description = "User-assigned identity the account unwraps its customer-managed key as; null under Microsoft-managed keys"
  value       = one(azurerm_storage_account.this.customer_managed_key[*].user_assigned_identity_id)
}

# Read off the PLANNED account, for checks_storage.tftest.hcl at the root (#5543). The ONE cors_rule
# the account carries, or null when no container allowed an origin (the module then renders none).
output "cors_rule" {
  description = "The account's blob CORS rule (the union of every container's cors_origins); null when no container allowed an origin"
  value       = one(azurerm_storage_account.this.blob_properties[0].cors_rule)
}

# The account's Resource Manager id, so the root can scope a role assignment to ONE container
# (`<account id>/blobServices/default/containers/<name>`) for a service's bucket identity (#10824).
output "account_id" {
  description = "Resource Manager id of the storage account"
  value       = azurerm_storage_account.this.id
}
