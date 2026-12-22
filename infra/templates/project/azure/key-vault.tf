module "key_vault" {
  source = "./modules/key-vault"

  location = var.location
  # Derived, not composed — the readable "<project_name>-<environment>-kv" overflows Azure's 24-char
  # cap for any realistic name (#1873), and a name reused across a destroy and a redeploy collides
  # with the previous deployment's soft-deleted vault. See checks_naming.tf.
  vault_name          = local.azure_key_vault_name
  resource_group_name = local.resource_group_name
  tenant_id           = data.azurerm_client_config.current.tenant_id
  # Skip native Key Vault secret provisioning when a pluggable secrets provider
  # (Vault, Doppler, …) is selected — the composed module manages those instead,
  # otherwise the same secrets double-provision. The vault shell itself stays
  # (checks.tf requires vault_uri whenever AKS is up); only its contents are gated.
  secrets = var.secrets_provider == "native" ? var.custom_secrets : []

  # Rotation handle for the generated secrets above (aws/gcp parity). Empty by default, so this is a
  # new reachable knob rather than a change to any vault that already exists.
  secret_keepers = var.custom_secret_keepers

  # Reachable per project through provider_config passthrough. Defaults to true, which is what every
  # vault in the field already carries — see modules/key-vault/main.tf for why it cannot simply be
  # flipped, and why leaving it unreachable was the actual defect.
  purge_protection_enabled = var.key_vault_purge_protection_enabled

  tags = local.azure_default_tags
}

# The per-deployment suffix of the vault name (checks_naming.tf, local.azure_key_vault_name).
#
# Kept in state, so every apply of one deployment renders the same name; destroyed with the
# deployment, so a redeploy draws a new one instead of asking Azure for the name its previous,
# soft-deleted vault still holds for the retention window. No keepers: nothing but a destroy should
# ever change it, and on an existing vault a change would be ignored anyway (modules/key-vault keeps
# the name a vault was created with).
#
# Lowercase letters and digits only: Key Vault allows [a-zA-Z0-9-] and the name must end with a
# letter or digit, which every character here is.
resource "random_string" "key_vault_suffix" {
  length  = local.azure_key_vault_name_suffix_len
  upper   = false
  lower   = true
  numeric = true
  special = false
}
