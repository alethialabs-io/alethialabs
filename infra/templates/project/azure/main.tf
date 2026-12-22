terraform {
  required_version = "~> 1.13.0"
  backend "http" {}

  required_providers {
    azurerm = {
      source = "hashicorp/azurerm"
      # Major 5 (#9048): 4.x is no longer released, so its last build cannot pick up fixes. What the
      # 5.0 upgrade guide changed in these templates is noted at each site that moved.
      version = ">= 5.0, < 6.0"
    }
    azuread = {
      source  = "hashicorp/azuread"
      version = ">= 2.0, < 4.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.0"
    }
  }
}

provider "azurerm" {
  # Resource-group scope (scope.tf): an identity whose role is assigned on ONE resource group holds no
  # action on `/subscriptions/<id>/providers/Microsoft.KeyVault/locations/<region>/deletedVaults/...`,
  # which is where a soft-deleted vault is read, recovered and purged. So in that mode azurerm neither
  # looks for one to recover on create nor purges on destroy; the vault is left soft-deleted for its
  # retention window, which is Azure's default and what Key Vault's own guidance recommends. The
  # subscription mode keeps the provider's defaults, byte-identical to before.
  features {
    key_vault {
      purge_soft_delete_on_destroy    = !local.resource_group_scoped
      recover_soft_deleted_key_vaults = !local.resource_group_scoped
    }
  }
  subscription_id = var.subscription_id

  # azurerm 5 registers NO Resource Providers by default; 4.x registered its `legacy` set at
  # start-up, and every apply of this template ran with that (#9048). Stated, so the major bump
  # does not also change what a first apply into a fresh subscription can create.
  #
  # Registration is a SUBSCRIPTION action (`<namespace>/register/action` on /subscriptions/<id>), so a
  # resource-group-scoped connection cannot perform it, and asking azurerm to try fails the plan with
  # a 403 on a provider that is very likely already registered. In that mode the connector setup
  # checks the namespaces up front, run by a person who can register them (scope.tf).
  resource_provider_registrations = local.resource_group_scoped ? "none" : "legacy"
}

provider "azuread" {}

provider "kubernetes" {
  host                   = try(module.aks[0].cluster_endpoint, null) != null ? module.aks[0].cluster_endpoint : ""
  client_certificate     = try(module.aks[0].client_certificate, null) != null ? base64decode(module.aks[0].client_certificate) : ""
  client_key             = try(module.aks[0].client_key, null) != null ? base64decode(module.aks[0].client_key) : ""
  cluster_ca_certificate = try(module.aks[0].cluster_ca_certificate, null) != null ? base64decode(module.aks[0].cluster_ca_certificate) : ""
}

provider "helm" {
  kubernetes = {
    host                   = try(module.aks[0].cluster_endpoint, null) != null ? module.aks[0].cluster_endpoint : ""
    client_certificate     = try(module.aks[0].client_certificate, null) != null ? base64decode(module.aks[0].client_certificate) : ""
    client_key             = try(module.aks[0].client_key, null) != null ? base64decode(module.aks[0].client_key) : ""
    cluster_ca_certificate = try(module.aks[0].cluster_ca_certificate, null) != null ? base64decode(module.aks[0].cluster_ca_certificate) : ""
  }
}

data "azurerm_client_config" "current" {}

# The project's own resource group — created only in the subscription mode. A resource-group-scoped
# connection deploys into the group the customer named instead (scope.tf), and every resource below
# reads `local.resource_group_name` / `local.resource_group_id`, which resolve to whichever one is in
# use.
resource "azurerm_resource_group" "main" {
  count = local.resource_group_scoped ? 0 : 1

  # Derived in checks_naming.tf (NAMING-002), not composed here: `rg-<project_name>-<environment>`
  # carried no budget against Azure's 90-character cap, and this is the one name whose overflow
  # fails the whole deploy rather than a single offer.
  name     = local.azure_resource_group_name
  location = var.location

  tags = local.azure_default_tags
}

# The group was a single resource before the resource-group mode existed. Without this, every live
# environment would plan to DESTROY `azurerm_resource_group.main` and create `[0]` — and a resource
# group delete takes everything in it.
moved {
  from = azurerm_resource_group.main
  to   = azurerm_resource_group.main[0]
}
