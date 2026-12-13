# SPDX-FileCopyrightText: 2026 Alethia Labs <legal@alethialabs.io>
# SPDX-License-Identifier: AGPL-3.0-only
#
# Alethia, self-hosted on one Linux VM in YOUR Azure subscription. The VM boots
# infra/selfhost/modules/bootstrap's cloud-init, which installs the pinned release with
# deploy/install.sh and waits until it is healthy. This file owns only what is Azure's:
#   · the VM (Trusted Launch, encryption at host, password login disabled). In direct mode it has no
#     managed identity: nothing on it calls an Azure API. In tunnel mode it has one user-assigned
#     identity that can read the secrets of one Key Vault, which holds the tunnel token, so the token
#     is never in the custom data;
#   · the NSG: 80 and 443 in direct mode, no inbound Allow rule at all in tunnel mode, never SSH;
#   · admin access through `az vm run-command` (the VM agent, no port) and the Serial Console;
#   · optional DNS: an A record in your own Azure DNS zone.
# The Standard public IP serves the web in direct mode and carries egress in both (Azure retired
# default outbound access, and a NAT gateway costs far more for one VM).

locals {
  tunnel = var.ingress_mode == "cloudflare_tunnel"

  tunnel_token_secret = "cloudflare-tunnel-token"

  tags = merge(var.extra_tags, {
    project = "alethia"
    role    = "selfhost-azure"
    managed = "opentofu"
  })

  # Direct mode only: Caddy needs 80 for the ACME HTTP challenge and the redirect, and 443 to serve.
  web_ingress = var.ingress_mode == "cloudflare_tunnel" ? {} : {
    http  = { port = 80, priority = 100 }
    https = { port = 443, priority = 110 }
  }

  # The record's name inside the zone: "@" at the apex, otherwise the labels before the zone name.
  dns_record_name = var.dns_zone == null ? null : (
    var.domain == var.dns_zone.name ? "@" : trimsuffix(var.domain, ".${var.dns_zone.name}")
  )
}

resource "azurerm_resource_group" "alethia" {
  count    = var.existing_resource_group == null ? 1 : 0
  name     = var.name
  location = var.location
  tags     = local.tags
}

# The group was a single resource before existing_resource_group existed; this keeps every
# existing deployment's group in place instead of planning a destroy and a re-create.
moved {
  from = azurerm_resource_group.alethia
  to   = azurerm_resource_group.alethia[0]
}

# existing_resource_group: deploy into a group someone else owns (for example a CI identity that is
# Contributor on one group only). Every resource then takes that group's location.
data "azurerm_resource_group" "existing" {
  count = var.existing_resource_group == null ? 0 : 1
  name  = var.existing_resource_group
}

locals {
  rg_name     = var.existing_resource_group == null ? azurerm_resource_group.alethia[0].name : data.azurerm_resource_group.existing[0].name
  rg_location = var.existing_resource_group == null ? azurerm_resource_group.alethia[0].location : data.azurerm_resource_group.existing[0].location
  rg_id       = var.existing_resource_group == null ? azurerm_resource_group.alethia[0].id : data.azurerm_resource_group.existing[0].id
}

# ── Cloudflare tunnel (tunnel mode only) ──────────────────────────────────────
module "tunnel" {
  source = "../modules/cloudflare-tunnel"
  count  = local.tunnel ? 1 : 0

  account_id = var.cloudflare.account_id
  zone_id    = var.cloudflare.zone_id
  domain     = var.domain
  name       = "${var.name}-azure"
}

module "bootstrap" {
  source = "../modules/bootstrap"

  alethia_version = var.alethia_version
  domain          = var.domain
  acme_email      = var.acme_email
  ingress_mode    = var.ingress_mode
  # The token is never in the custom data: the VM reads the Key Vault secret below with its identity.
  tunnel_token = null
  tunnel_token_source = local.tunnel ? {
    azure_key_vault = {
      vault_name         = azurerm_key_vault.alethia[0].name
      secret_name        = local.tunnel_token_secret
      identity_client_id = azurerm_user_assigned_identity.vm[0].client_id
    }
  } : null
}

# ── Tunnel token (tunnel mode only): Key Vault, read by the VM's identity ─────────────────────────
data "azurerm_client_config" "current" {}

# Key Vault names are global: a short random suffix keeps two subscriptions' stacks apart.
resource "random_string" "vault_suffix" {
  count = local.tunnel ? 1 : 0

  length  = 6
  upper   = false
  special = false
}

resource "azurerm_user_assigned_identity" "vm" {
  count = local.tunnel ? 1 : 0

  name                = "${var.name}-vm"
  location            = local.rg_location
  resource_group_name = local.rg_name
  tags                = local.tags
}

# Azure RBAC, so access is the two role assignments below and nothing else. Purge protection and a
# 7-day soft-delete window keep a deleted token recoverable. Network access stays public: every read
# is authenticated by Entra ID and authorized by RBAC, and the operator's apply writes from outside.
#trivy:ignore:AVD-AZU-0013
resource "azurerm_key_vault" "alethia" {
  count = local.tunnel ? 1 : 0

  name                       = "${trimsuffix(substr(var.name, 0, 17), "-")}-${random_string.vault_suffix[0].result}"
  location                   = local.rg_location
  resource_group_name        = local.rg_name
  tenant_id                  = data.azurerm_client_config.current.tenant_id
  sku_name                   = "standard"
  rbac_authorization_enabled = true
  purge_protection_enabled   = true
  soft_delete_retention_days = 7
  tags                       = local.tags
}

# The identity running the apply writes the secret.
resource "azurerm_role_assignment" "deployer_secrets_officer" {
  count = local.tunnel ? 1 : 0

  scope                = azurerm_key_vault.alethia[0].id
  role_definition_name = "Key Vault Secrets Officer"
  principal_id         = data.azurerm_client_config.current.object_id
}

# The VM reads it: secrets of this vault only.
resource "azurerm_role_assignment" "vm_secrets_user" {
  count = local.tunnel ? 1 : 0

  scope                = azurerm_key_vault.alethia[0].id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.vm[0].principal_id
  principal_type       = "ServicePrincipal"
}

# A new role assignment takes up to a minute or two to reach Key Vault's data plane; writing the
# secret before then is refused with 403.
resource "time_sleep" "vault_rbac" {
  count = local.tunnel ? 1 : 0

  create_duration = "90s"
  depends_on      = [azurerm_role_assignment.deployer_secrets_officer]
}

# No expiry date: the connector token does not expire on its own. Rotate it by setting a new version.
#trivy:ignore:AVD-AZU-0017
resource "azurerm_key_vault_secret" "tunnel_token" {
  count = local.tunnel ? 1 : 0

  name         = local.tunnel_token_secret
  value        = module.tunnel[0].tunnel_token
  key_vault_id = azurerm_key_vault.alethia[0].id
  content_type = "cloudflare-tunnel-token"

  depends_on = [time_sleep.vault_rbac]
}

# ── Network ───────────────────────────────────────────────────────────────────
resource "azurerm_virtual_network" "alethia" {
  name                = var.name
  location            = local.rg_location
  resource_group_name = local.rg_name
  address_space       = ["10.20.0.0/16"]
  tags                = local.tags
}

resource "azurerm_subnet" "alethia" {
  name                 = "default"
  resource_group_name  = local.rg_name
  virtual_network_name = azurerm_virtual_network.alethia.name
  address_prefixes     = ["10.20.1.0/24"]
}

resource "azurerm_public_ip" "alethia" {
  name                = var.name
  location            = local.rg_location
  resource_group_name = local.rg_name
  allocation_method   = "Static"
  sku                 = "Standard"
  tags                = local.tags
}

# Azure NSGs deny inbound by default, so the closed posture is the absence of Allow rules. Rules are
# separate resources so the set is exactly local.web_ingress.
resource "azurerm_network_security_group" "alethia" {
  name                = var.name
  location            = local.rg_location
  resource_group_name = local.rg_name
  tags                = local.tags
}

# Public web ingress is the product in direct mode: Caddy serves HTTPS to the world and answers the
# ACME challenge on 80. Tunnel mode creates none of these. The finding is accepted for exactly this
# rule, inline, so it keeps firing anywhere else.
#trivy:ignore:AVD-AZU-0047
resource "azurerm_network_security_rule" "web" {
  for_each = local.web_ingress

  name                        = "allow-${each.key}"
  resource_group_name         = local.rg_name
  network_security_group_name = azurerm_network_security_group.alethia.name
  priority                    = each.value.priority
  direction                   = "Inbound"
  access                      = "Allow"
  protocol                    = "Tcp"
  source_port_range           = "*"
  destination_port_range      = tostring(each.value.port)
  source_address_prefix       = "Internet"
  destination_address_prefix  = "*"
}

resource "azurerm_network_interface" "alethia" {
  name                = var.name
  location            = local.rg_location
  resource_group_name = local.rg_name
  tags                = local.tags

  ip_configuration {
    name                          = "primary"
    subnet_id                     = azurerm_subnet.alethia.id
    private_ip_address_allocation = "Dynamic"
    public_ip_address_id          = azurerm_public_ip.alethia.id
  }
}

resource "azurerm_network_interface_security_group_association" "alethia" {
  network_interface_id      = azurerm_network_interface.alethia.id
  network_security_group_id = azurerm_network_security_group.alethia.id
}

# ── The VM ────────────────────────────────────────────────────────────────────
resource "azurerm_linux_virtual_machine" "alethia" {
  name                            = var.name
  resource_group_name             = local.rg_name
  location                        = local.rg_location
  size                            = var.vm_size
  admin_username                  = var.admin_username
  network_interface_ids           = [azurerm_network_interface.alethia.id]
  disable_password_authentication = true
  encryption_at_host_enabled      = var.encryption_at_host
  custom_data                     = base64encode(module.bootstrap.cloud_init)
  tags                            = local.tags

  # Trusted Launch: secure boot and vTPM.
  secure_boot_enabled = true
  vtpm_enabled        = true

  # The Serial Console (break-glass) rides on managed boot diagnostics.
  boot_diagnostics {}

  # Tunnel mode only: the one identity, which can read the tunnel token and nothing else.
  dynamic "identity" {
    for_each = local.tunnel ? [1] : []
    content {
      type         = "UserAssigned"
      identity_ids = [azurerm_user_assigned_identity.vm[0].id]
    }
  }

  admin_ssh_key {
    username   = var.admin_username
    public_key = var.ssh_public_key
  }

  os_disk {
    caching              = "ReadWrite"
    storage_account_type = "StandardSSD_LRS"
    disk_size_gb         = var.os_disk_size
  }

  # Ubuntu 24.04 LTS, x86_64 Gen2.
  source_image_reference {
    publisher = "Canonical"
    offer     = "ubuntu-24_04-lts"
    sku       = "server"
    version   = "latest"
  }

  lifecycle {
    precondition {
      condition     = !local.tunnel || var.domain != ""
      error_message = "ingress_mode = \"cloudflare_tunnel\" needs domain."
    }
    precondition {
      condition     = var.dns_zone == null || (!local.tunnel && var.domain != "" && (var.domain == try(var.dns_zone.name, "") || endswith(var.domain, ".${try(var.dns_zone.name, "")}")))
      error_message = "dns_zone creates an A record for domain in direct mode: domain must be set and be the zone apex or inside the zone, or pass dns_zone = null (tunnel mode makes its own record at Cloudflare)."
    }

    # The OS disk IS the data, and a change to custom_data replaces the VM. cloud-init runs once;
    # upgrades go through deploy/install.sh on the VM (README.md, "Upgrade").
    ignore_changes = [custom_data]
  }

  # In tunnel mode the secret and the VM's read access exist before the VM first asks for them.
  depends_on = [azurerm_key_vault_secret.tunnel_token, azurerm_role_assignment.vm_secrets_user]
}

resource "azurerm_dns_a_record" "alethia" {
  count = !local.tunnel && var.dns_zone != null ? 1 : 0

  name                = local.dns_record_name
  zone_name           = var.dns_zone.name
  resource_group_name = var.dns_zone.resource_group_name
  ttl                 = 300
  target_resource_id  = azurerm_public_ip.alethia.id
  tags                = local.tags
}
