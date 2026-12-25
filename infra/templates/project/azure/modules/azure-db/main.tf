################################################################################
# Locals
################################################################################

locals {
  name_prefix = "${var.project_name}-${var.environment}"

  is_postgres = var.engine == "postgres"
  # Zone-redundant HA's standby goes in a different zone from the primary. With the primary pinned
  # it is the next zone ("1" → "2", as before); unpinned, Azure chooses both.
  standby_availability_zone = var.availability_zone == null ? null : (var.availability_zone == "2" ? "3" : "2")

  # Sanitize server name: Azure requires lowercase alphanumeric + hyphens only
  server_name = lower(replace("${local.name_prefix}-db", "_", "-"))

  db_name = replace("${var.project_name}_${var.environment}", "-", "_")

  common_tags = merge(var.tags, {
    Environment = var.environment
    Project     = var.project_name
    ManagedBy   = "opentofu"
  })

  # Private DNS zones and their VNet links take the same tags MINUS any key holding ':'. Azure DNS
  # tag names "don't support special and Unicode characters" (learn.microsoft.com/azure/
  # azure-resource-manager/management/tag-resources, Limitations), and the Private DNS provider does
  # not encode such a key the way public DNS does (`_x003A_`, modules/azure-dns, #9654): it accepts the
  # create and DROPS the key. MEASURED: azure max-config run 51678444724 — both the zone and the link
  # read back Environment/ManagedBy/Project/Service only, so the plan right after the apply re-added
  # `alethia:e2e-run`, `alethia:project-id` and `alethia:environment-id`, every time. Sending exactly
  # the set Azure keeps is the only config a read agrees with. Nothing is lost that exists today, and
  # nothing reads these keys here: the e2e sweep finds its handle on the RESOURCE GROUP
  # (scripts/e2e/azure-cleanup.sh), which deletes this zone with it.
  dns_tags = { for k, v in local.common_tags : k => v if !strcontains(k, ":") }
}

# The tenant the runner's identity signs in to — the one Entra auth on the PostgreSQL server uses.
data "azurerm_client_config" "current" {}

################################################################################
# Admin credentials
################################################################################

resource "random_password" "admin" {
  length  = 24
  special = true
}

################################################################################
# DNS Zone — required for private access on flexible server
################################################################################

resource "azurerm_private_dns_zone" "postgres" {
  count = local.is_postgres ? 1 : 0

  name                = "${local.server_name}.private.postgres.database.azure.com"
  resource_group_name = var.resource_group_name

  tags = local.dns_tags
}

resource "azurerm_private_dns_zone_virtual_network_link" "postgres" {
  count = local.is_postgres ? 1 : 0

  name = "${local.server_name}-dns-link"
  # azurerm 5 names the zone by ID; the name + resource group pair is gone (#9048).
  private_dns_zone_id = one(azurerm_private_dns_zone.postgres[*].id)
  virtual_network_id  = local.vnet_id_from_subnet

  tags = local.dns_tags
}

locals {
  # Extract the VNet ID from the subnet ID
  # Subnet ID format: /subscriptions/.../resourceGroups/.../providers/Microsoft.Network/virtualNetworks/<vnet>/subnets/<subnet>
  subnet_parts        = split("/", var.subnet_id)
  vnet_id_from_subnet = join("/", slice(local.subnet_parts, 0, length(local.subnet_parts) - 2))
}

################################################################################
# PostgreSQL Flexible Server
################################################################################

resource "azurerm_postgresql_flexible_server" "this" {
  count = local.is_postgres ? 1 : 0

  name                          = local.server_name
  location                      = var.location
  resource_group_name           = var.resource_group_name
  version                       = var.engine_version
  sku_name                      = var.sku_name
  storage_mb                    = var.storage_mb
  administrator_login           = "pgadmin"
  administrator_password        = random_password.admin.result
  backup_retention_days         = var.backup_retention_days
  delegated_subnet_id           = var.subnet_id
  private_dns_zone_id           = one(azurerm_private_dns_zone.postgres[*].id)
  public_network_access_enabled = false
  zone                          = var.availability_zone

  dynamic "authentication" {
    for_each = var.iam_auth ? [1] : []
    content {
      active_directory_auth_enabled = true
      password_auth_enabled         = true
      # Stated, not left to the service. With Entra auth on, Azure records the tenant it validates
      # tokens against and reads it back here, but azurerm 5.16.0 declares `tenant_id` optional and
      # NOT computed — so an unset value planned "tenant_id = <tenant> -> null" on the plan right
      # after every apply (MEASURED: azure max-config run 51678444724). It is the same tenant Azure
      # fills in: the one the deploying identity belongs to, which is the subscription's.
      tenant_id = data.azurerm_client_config.current.tenant_id
    }
  }

  dynamic "high_availability" {
    for_each = var.high_availability ? [1] : []
    content {
      mode                      = "ZoneRedundant"
      standby_availability_zone = local.standby_availability_zone
    }
  }

  tags = local.common_tags

  # A server keeps the zone it was created in. Unlike MySQL's, the PostgreSQL `zone` and standby
  # zone are not provider-computed, so without this every server created under the old hard-coded
  # "1"/"2" would plan a zone change to null when the pin became optional. Azure also moves them on
  # an HA failover, which is why azurerm's own docs recommend ignoring both.
  lifecycle {
    ignore_changes = [zone, high_availability[0].standby_availability_zone]
  }

  depends_on = [
    azurerm_private_dns_zone_virtual_network_link.postgres[0],
  ]
}

################################################################################
# PostgreSQL public-endpoint firewall allow-list (BYOC B4.1)
################################################################################

# One firewall rule per allow-listed CIDR. Created only when var.allowed_cidrs is
# non-empty, so the default (empty) leaves the server exactly as before — private,
# VNet-integrated, no public firewall rules. Each CIDR is expanded to its first/last
# address for the start/end IP range the resource requires.
resource "azurerm_postgresql_flexible_server_firewall_rule" "allowlist" {
  for_each = local.is_postgres ? { for cidr in var.allowed_cidrs : cidr => cidr } : {}

  name             = "allow-${replace(replace(each.value, "/", "-"), ".", "-")}"
  server_id        = one(azurerm_postgresql_flexible_server.this[*].id)
  start_ip_address = cidrhost(each.value, 0)
  end_ip_address   = cidrhost(each.value, -1)
}

################################################################################
# PostgreSQL Database
################################################################################

resource "azurerm_postgresql_flexible_server_database" "this" {
  count = local.is_postgres ? 1 : 0

  name      = local.db_name
  server_id = one(azurerm_postgresql_flexible_server.this[*].id)
  charset   = "UTF8"
  collation = "en_US.utf8"
}

################################################################################
# MySQL Flexible Server
################################################################################
#
# `azure-mysql` has been a first-class engine in the catalog, the canvas radio and the Azure
# capability lane (which enumerates real MySQL versions from ARM) since the beginning — while this
# block was a three-line placeholder ending in an ellipsis. Selecting MySQL on Azure did not fail: it
# provisioned NOTHING, every output resolved null, the binding was recorded unresolved, and the
# environment reported converged (#1382).
#
# It is not the PostgreSQL resource with a different name. Against azurerm 4.x the shapes differ in
# ways that each fail at apply if assumed:
#   · storage is a BLOCK (`storage { size_gb }`), not `storage_mb`
#   · public access is `public_network_access`, without PostgreSQL's `_enabled` suffix
#   · versions are only 5.7 / 8.0.21 / 8.4
#   · the private DNS zone suffix is `.mysql.database.azure.com`
#   · Entra auth needs a user-assigned identity ON the server plus a separate administrator
#     resource — where PostgreSQL takes an inline `authentication` block

resource "azurerm_private_dns_zone" "mysql" {
  count = local.is_postgres ? 0 : 1

  name                = "${local.server_name}.private.mysql.database.azure.com"
  resource_group_name = var.resource_group_name

  tags = local.dns_tags
}

resource "azurerm_private_dns_zone_virtual_network_link" "mysql" {
  count = local.is_postgres ? 0 : 1

  name = "${local.server_name}-dns-link"
  # azurerm 5 names the zone by ID; the name + resource group pair is gone (#9048).
  private_dns_zone_id = one(azurerm_private_dns_zone.mysql[*].id)
  virtual_network_id  = local.vnet_id_from_subnet

  tags = local.dns_tags
}

resource "azurerm_mysql_flexible_server" "this" {
  count = local.is_postgres ? 0 : 1

  name                   = local.server_name
  location               = var.location
  resource_group_name    = var.resource_group_name
  version                = var.engine_version
  sku_name               = var.sku_name
  administrator_login    = "mysqladmin"
  administrator_password = random_password.admin.result
  backup_retention_days  = var.backup_retention_days
  delegated_subnet_id    = var.subnet_id
  private_dns_zone_id    = one(azurerm_private_dns_zone.mysql[*].id)
  zone                   = var.availability_zone

  # Stated, not inherited. A VNet-integrated server is private because of the delegated subnet
  # above, and the attribute is optional+computed in azurerm 4.81.0 and 5.16.0 — so leaving it unset read back
  # whatever the service chose, and nothing in this module SAID the server is private (#1450). The
  # PostgreSQL server above states it as `public_network_access_enabled = false`. The literal is
  # pinned by TestAzureMySQLPublicNetworkAccessDisabled (test/e2e/t2_keyless_db_pure_test.go); what
  # a real server reports is only observed by the maintainer-run azure·mysql keyless apply.
  public_network_access = "Disabled"

  # Storage is a block here, and auto-grow is REQUIRED when high availability is on (the service
  # rejects the combination otherwise), so it follows the HA flag rather than being hardcoded.
  storage {
    size_gb           = ceil(var.storage_mb / 1024)
    auto_grow_enabled = var.high_availability ? true : var.storage_auto_grow
  }

  # Entra auth needs an identity ON the server; the administrator itself is a separate resource,
  # registered by the root module so the app identity never holds admin rights (#722).
  dynamic "identity" {
    for_each = var.iam_auth && var.aad_identity_id != "" ? [1] : []
    content {
      type         = "UserAssigned"
      identity_ids = [var.aad_identity_id]
    }
  }

  dynamic "high_availability" {
    for_each = var.high_availability ? [1] : []
    content {
      mode                      = "ZoneRedundant"
      standby_availability_zone = local.standby_availability_zone
    }
  }

  tags = local.common_tags

  depends_on = [
    azurerm_private_dns_zone_virtual_network_link.mysql[0],
  ]
}

################################################################################
# MySQL public-endpoint firewall allow-list (parity with the PostgreSQL branch)
################################################################################

resource "azurerm_mysql_flexible_server_firewall_rule" "allowlist" {
  for_each = local.is_postgres ? {} : { for cidr in var.allowed_cidrs : cidr => cidr }

  name                = "allow-${replace(replace(each.value, "/", "-"), ".", "-")}"
  resource_group_name = var.resource_group_name
  server_name         = one(azurerm_mysql_flexible_server.this[*].name)
  start_ip_address    = cidrhost(each.value, 0)
  end_ip_address      = cidrhost(each.value, -1)
}

################################################################################
# MySQL Database
################################################################################

resource "azurerm_mysql_flexible_database" "this" {
  count = local.is_postgres ? 0 : 1

  name                = local.db_name
  resource_group_name = var.resource_group_name
  server_name         = one(azurerm_mysql_flexible_server.this[*].name)
  charset             = "utf8mb4"
  collation           = "utf8mb4_unicode_ci"
}
